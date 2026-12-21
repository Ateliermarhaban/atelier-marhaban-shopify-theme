// Facturen voor POS- en webverkopen aan klanten met een btw- of ondernemingsnummer.
//
// Het nummer komt uit (zie vatInfoFor): het btw-veld van Shopify in de checkout, het
// bedrijfsveld van de checkout, of bij POS custom.btw_nummer van de klant.
// Per bestelling met een nummer en zonder tag `factuur-odoo`:
//  1. PLAN (read-only, ook in dry-run): welk nummer, bedrijf, adres, Peppol, taks,
//     producten, totaal, eerste-5-regel. Daaruit één logregel [factuur].
//  2. ACTIE (alleen live): concept-factuur, of boeken + betaling (MISC), en
//     verzending volgens het plan. Daarna tag factuur-odoo.
//
// Welk nummer:
//   - geldig in VIES (BE + 10 cijfers)      -> btw-nummer in vat, Peppol-check
//   - niet in VIES, wel geldig ondernemingsnr (10 cijfers, mod 97) -> bedrijf op
//     additional_identifiers (BE_EN), vat leeg (vrijgesteld, art. 44)
//   - geen van beide                        -> concept, reden in log
//
// Actie per bestelling:
//   "boeken + Peppol + mail"            BE-btw-nummer, op Peppol: via Peppol + mail met PDF.
//   "boeken + mail"                     buitenlands of niet op Peppol: mail met PDF.
//   "boeken + mail (geen btw-nummer)"   ondernemingsnummer, enkel mail met PDF.
//   "boeken, niet versturen (PEPPOL-ONTBREEKT)"  BE-btw-nummer zonder Peppol.
//   "concept (reden)"                   blijft in concept.
// Verzending gebeurt alleen als INVOICE_SEND_ENABLED=true.
// Geen voorraadbeweging: die is al verwerkt door de voorraadsync.

import * as odoo from './odoo.js';
import { isFaireOrder } from './faire.js';
import * as shopify from './shopify.js';
import { config } from './config.js';
import { parseBeNumber, extractVatFromText } from './vat.js';

const INVOICE_TAG = 'factuur-odoo';
const SALES_JOURNAL_ID = 9; // Dagboek "Sales", code INV
const TAX_NAME = '21% incl.';
const FIRST_DRAFTS = 5;
// Bestellingen die bewust nooit gefactureerd worden (zoals #AM1009 in de voorraadsync).
const SKIP_ORDER_NAMES = new Set(['#AM1008']); // eigen testverkoop (TJM)
const OWN_VAT_DIGITS = '0562882189'; // TJM BV zelf: nooit aan onszelf factureren
const ERROR_TAG = 'factuur-fout';
const SEND_ENABLED = String(process.env.INVOICE_SEND_ENABLED || '').toLowerCase() === 'true';

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const normVat = (v) => String(v || '').replace(/[\s.]/g, '').toUpperCase();
const round2 = (n) => Math.round(n * 100) / 100;

const round4 = (n) => Math.round(n * 10000) / 10000;

/** VIES-naam in hoofdletters leesbaar maken: "BV ALEXANDER ORTHOPEDIE" -> "Alexander Orthopedie BV". */
export function tidyCompanyName(raw) {
  const name = String(raw || '').trim().replace(/\s+/g, ' ');
  if (!name || name !== name.toUpperCase()) return name;
  const m = name.match(/^(BVBA|BV|NV|CVBA|CV|VOF|COMMV|VZW|SRL|SPRL|SA|SC|ASBL)\s+(.+)$/);
  const body = (m ? m[2] : name).toLowerCase().replace(/(^|[\s\-'&.(])(\p{L})/gu, (_, a, b) => a + b.toUpperCase());
  if (m) return `${body} ${m[1] === 'COMMV' ? 'CommV' : m[1]}`;
  return body.replace(/\b(bvba|bv|nv|cvba|cv|vof|vzw|srl|sprl|sa|sc|asbl)$/i, (x) => x.toUpperCase());
}

/**
 * VIES-lookup (openbare EU-dienst). Alleen het nummer wordt verstuurd.
 * unavailable = VIES gaf geen antwoord over dit nummer (storing): dat is iets
 * anders dan een ongeldig nummer.
 */
async function viesLookup(vat) {
  const clean = normVat(vat);
  try {
    const res = await fetch(
      `https://ec.europa.eu/taxation_customs/vies/rest-api/ms/${clean.slice(0, 2)}/vat/${clean.slice(2)}`,
      { headers: { Accept: 'application/json' } }
    );
    if (!res.ok) return { valid: false, unavailable: true };
    const json = await res.json();
    const txt = (s) => (s && s.trim() !== '---' ? s.trim() : '');
    const lines = txt(json.address).split('\n').map((l) => l.trim()).filter(Boolean);
    const zipCity = (lines[lines.length - 1] || '').match(/^(\S+)\s+(.+)$/);
    return {
      valid: json.isValid === true,
      unavailable: json.isValid !== true && !!json.userError && !/^INVALID/.test(json.userError),
      name: tidyCompanyName(txt(json.name)),
      street: lines.length > 1 ? lines[0] : '',
      zip: zipCity ? zipCity[1] : '',
      city: zipCity ? zipCity[2] : '',
    };
  } catch (err) {
    log(`[factuur] VIES-lookup mislukt voor ${clean}:`, err.message);
    return { valid: false, unavailable: true };
  }
}

/** Betaalwijze uit de Shopify-gateway: cash of kaart. */
function paymentMethod(order) {
  const gateways = (order.payment_gateway_names || []).join(' ').toLowerCase();
  return /cash|kas|contant/.test(gateways) ? 'cash' : 'card';
}

/** Som van de kortingen op een regel of verzendlijn (ook automatische kortingen en sets). */
function discountOf(item) {
  if (Array.isArray(item.discount_allocations)) {
    return round2(item.discount_allocations.reduce((s, d) => s + Number(d.amount || 0), 0));
  }
  return Number(item.total_discount || 0);
}

/** Factuurregels (prijzen incl. btw, na korting). Read-only. */
async function buildLines(order, taxId) {
  const lines = [];
  const notes = [];
  for (const item of order.line_items || []) {
    const qty = Number(item.quantity) || 1;
    const discount = discountOf(item);
    const unit = round4((Number(item.price) * qty - discount) / qty);
    const note = discount > 0 ? `Korting van € ${discount.toFixed(2).replace('.', ',')} incl. btw verrekend` : '';
    const productId = item.sku ? await odoo.findProductBySku(item.sku) : null;
    if (!productId) notes.push(`product ${item.sku || item.title} niet in Odoo`);
    lines.push({
      // Odoo zet de productnaam er zelf voor; de omschrijving is dan enkel de korting.
      name: productId ? note : [item.name || item.title, note].filter(Boolean).join('\n'),
      quantity: qty,
      price_unit: unit,
      tax_ids: [[6, 0, [taxId]]],
      ...(productId ? { product_id: productId } : {}),
    });
  }
  const shipping = (order.shipping_lines || []).reduce((s, l) => s + Number(l.price || 0) - discountOf(l), 0);
  if (round2(shipping) > 0) {
    lines.push({ name: 'Verzending', quantity: 1, price_unit: round2(shipping), tax_ids: [[6, 0, [taxId]]] });
  }
  return { lines, notes };
}

/**
 * Plan per bestelling. Leest alleen (geen aanmaak, geen boeking), zodat dry-run
 * dezelfde beslissing oplevert als de live run.
 */
async function planOrder(order, info, taxId) {
  const ba = order.billing_address || {};
  const reasons = [];

  // 1. Welk nummer?
  const be = parseBeNumber(info.vat);
  // VIES-storing: Shopify controleerde het nummer zelf al bij de bestelling (info.valid).
  // Zonder die controle of zonder bedrijfsnaam: fout, dus niets boeken en volgende run opnieuw.
  const lookup = async (vat) => {
    const r = await viesLookup(vat);
    if (!r.unavailable) return r;
    if (info.valid && info.company) return { ...r, valid: true };
    throw new Error(`VIES niet bereikbaar voor ${vat}`);
  };
  let kind = null;      // 'vat' | 'registry'
  let vatValue = '';    // btw-nummer voor het vat-veld
  let digits = null;    // ondernemingsnummer
  let vies = null;
  if (be) {
    vies = await lookup(`BE${be}`);
    if (vies.valid) { kind = 'vat'; vatValue = `BE${be}`; }
    else { kind = 'registry'; digits = be; }
  } else {
    vies = await lookup(info.vat);
    if (vies.valid) { kind = 'vat'; vatValue = normVat(info.vat); }
    else reasons.push('geen geldig btw- of ondernemingsnummer');
  }

  const companyName = info.company || (vies && vies.name) || (order.source_name === 'pos' ? ba.company : '')
    || [ba.first_name, ba.last_name].filter(Boolean).join(' ')
    || [order.customer && order.customer.first_name, order.customer && order.customer.last_name].filter(Boolean).join(' ') || info.email;

  // 2. Bestaand bedrijf en adres.
  const existingId = kind === 'vat'
    ? await odoo.findCompanyIdByVat(vatValue)
    : kind === 'registry' ? await odoo.findCompanyIdByRegistry(digits) : null;
  let peppolState = null;
  let companyCountry = '';
  let hasAddress = false;
  if (existingId) {
    const f = await odoo.getCompanyFields(existingId);
    peppolState = f.peppol_verification_state || null;
    hasAddress = !!(f.street && f.zip && f.city);
    companyCountry = f.country_id ? await odoo.getCountryCodeById(f.country_id[0]) : '';
  }
  if (!hasAddress && ba.address1 && ba.zip && ba.city) hasAddress = true;
  if (!hasAddress && kind === 'vat' && vies.street) hasAddress = true;
  if (!hasAddress) reasons.push('geen adres');
  if (!taxId) reasons.push(`btw-taks "${TAX_NAME}" ontbreekt`);

  // 3. Regels en totaal.
  const { lines, notes } = taxId ? await buildLines(order, taxId) : { lines: [], notes: [] };
  reasons.push(...notes);
  const sum = lines.reduce((s, l) => s + l.price_unit * l.quantity, 0);
  const expected = Number(order.total_price);
  if (taxId && Math.abs(round2(sum) - expected) > 0.01) {
    reasons.push(`totaal ${round2(sum)} wijkt af van Shopify ${expected}`);
  }

  // De factuur rekent altijd 21 %. Klopt dat niet met Shopify (verlegde btw bij een
  // buitenlands bedrijf, ander tarief) of is er met een cadeaubon betaald (btw zat al
  // op de bon), dan blijft ze in concept.
  if (order.total_tax !== undefined && Math.abs(Number(order.total_tax) - (expected - expected / 1.21)) > 0.05) {
    reasons.push(`btw in Shopify (${order.total_tax}) is geen 21 %`);
  }
  if ((order.payment_gateway_names || []).some((g) => /gift_?\s?card|cadeau/i.test(g))) {
    reasons.push('betaald met cadeaubon');
  }

  const n = await odoo.countConnectorInvoices();
  if (n < FIRST_DRAFTS) reasons.push(`eerste ${FIRST_DRAFTS} facturen blijven in concept (nr ${n + 1})`);

  // 4. Peppol en actie.
  const isBE = (companyCountry || (kind === 'vat' ? vatValue.slice(0, 2) : 'BE')) === 'BE';
  const peppol = kind === 'vat' && isBE && peppolState === 'valid';
  const email = info.email || (order.customer && order.customer.email) || order.email || '';

  let action;
  if (reasons.length) action = `concept (${reasons.join('; ')})`;
  else if (kind === 'registry') action = 'boeken + mail (geen btw-nummer)';
  else if (peppol) action = 'boeken + Peppol + mail';
  else if (isBE) action = 'boeken, niet versturen (PEPPOL-ONTBREEKT)';
  else action = 'boeken + mail';

  return {
    kind, vatValue, digits, existingId, companyName, email, peppol, peppolState,
    method: paymentMethod(order), total: expected, action, reasons, lines, vies, isBE,
    nummer: kind === 'registry' ? `ondernemingsnr ${digits}` : `btw ${vatValue || normVat(info.vat)}`,
  };
}

function logPlan(order, plan) {
  const cust = [order.customer && order.customer.first_name, order.customer && order.customer.last_name].filter(Boolean).join(" ") || (order.billing_address && [order.billing_address.first_name, order.billing_address.last_name].filter(Boolean).join(" ")) || "";
  log(
    `[factuur] ${order.name} | klant ${cust || '-'} | bedrijf ${plan.companyName} | ${plan.nummer}` +
    ` | totaal ${plan.total.toFixed(2)} incl. btw | betaling ${plan.method}` +
    ` | partner ${plan.existingId ? plan.existingId : 'nieuw'}` +
    ` | Peppol ${plan.peppol ? 'ja' : 'nee'} (${plan.peppolState || 'onbekend'})` +
    ` | mail naar ${plan.email || '-'} | ${plan.action}`
  );
}

/** Live: uitvoeren van het plan. Alleen aangeroepen als niet dry-run. */
async function executePlan(order, plan) {
  const ref = `SHOP-${order.name.replace('#', '')}`;
  const date = (order.created_at || '').slice(0, 10);

  // Bedrijf: bestaand, of aanmaken op btw-nummer of ondernemingsnummer.
  const { id: companyId, created } = plan.kind === 'vat'
    ? await odoo.findOrCreateCompanyByVat({ name: plan.companyName, vat: plan.vatValue })
    : await odoo.findOrCreateCompanyByRegistry({ name: plan.companyName, digits: plan.digits });
  if (created) log(`[factuur] ${order.name}: bedrijf aangemaakt (${plan.nummer}).`);

  // Contactpersoon.
  const bill = order.billing_address || {};
  const personName = [bill.first_name || (order.customer && order.customer.first_name), bill.last_name || (order.customer && order.customer.last_name)]
    .filter(Boolean).join(' ') || plan.email;
  const personId = plan.email ? await odoo.findOrCreatePersonUnder(companyId, { name: personName, email: plan.email, orderDate: order.created_at }) : null;

  // Adres aanvullen (overschrijft niets).
  const ba = order.billing_address || {};
  const vies = plan.vies;
  const address = {
    street: ba.address1 || (vies && vies.street) || '',
    zip: ba.zip || (vies && vies.zip) || '',
    city: ba.city || (vies && vies.city) || '',
    countryCode: ba.country_code || (plan.kind === 'vat' ? plan.vatValue.slice(0, 2) : 'BE'),
  };
  await odoo.fillCompanyAddress(companyId, address);
  if (personId) await odoo.fillCompanyAddress(personId, address);

  // Factuur op de besteller als contactpersoon; Odoo boekt ze op het bedrijf.
  const invoiceId = await odoo.createDraftInvoice({
    partnerId: personId || companyId, journalId: SALES_JOURNAL_ID, ref, date, lines: plan.lines,
  });
  await odoo.setShopifyAnalytics(invoiceId);
  const inv = await odoo.readInvoice(invoiceId);
  if (Math.abs(inv.amount_total - plan.total) > 0.01) {
    log(`[factuur] ${order.name}: totaal Odoo ${inv.amount_total} <> Shopify ${plan.total}. Blijft concept.`);
    return;
  }
  if (plan.action.startsWith('concept')) {
    log(`[factuur] ${order.name}: concept aangemaakt (${inv.name || invoiceId}). ${plan.action}`);
    return;
  }

  // Boeken en betalen.
  await odoo.postInvoice(invoiceId);
  const payId = await odoo.createPaymentEntry({
    ref: `${ref}-betaling`, date, companyId, method: plan.method, amount: plan.total,
  });
  await odoo.postInvoice(payId);
  await odoo.reconcileWithInvoice(invoiceId, payId, companyId);
  log(`[factuur] ${order.name}: geboekt en betaald (${plan.method}).`);

  // Verzenden. Peppol wordt nu pas echt gecontroleerd, op het bedrijf zoals het
  // in Odoo staat (ook een net aangemaakt bedrijf, ook op ondernemingsnummer).
  const state = await odoo.checkPeppol(companyId);
  const viaPeppol = state === 'valid';
  let finalAction;
  if (viaPeppol) finalAction = 'boeken + Peppol + mail';
  else if (plan.kind === 'vat' && plan.isBE) finalAction = 'boeken, niet versturen (PEPPOL-ONTBREEKT)';
  else finalAction = 'boeken + mail';
  if (finalAction !== plan.action) log(`[factuur] ${order.name}: na Peppol-controle (${state || 'onbekend'}): ${finalAction}.`);
  if (finalAction.includes('PEPPOL-ONTBREEKT')) {
    log(`::warning::[factuur] ${order.name}: PEPPOL-ONTBREEKT. Belgisch btw-nummer ${plan.vatValue} staat niet op Peppol. Geboekt, niet verstuurd: neem contact op met de klant.`);
  }
  const sends = !finalAction.includes('PEPPOL-ONTBREEKT');
  if (viaPeppol) await odoo.setPeppolIfVerified(companyId);
  if (sends) {
    if (!SEND_ENABLED) {
      log(`[factuur] ${order.name}: verzending UIT (INVOICE_SEND_ENABLED). Zou ${viaPeppol ? 'via Peppol + ' : ''}mail naar ${plan.email} gaan.`);
    } else {
      await odoo.sendInvoice(invoiceId, { viaPeppol, mailPartnerId: personId });
      log(`[factuur] ${order.name}: verzonden ${viaPeppol ? 'via Peppol + ' : ''}per mail naar ${plan.email}.`);
    }
  }
}

/**
 * Btw-gegevens van een bestelling:
 *  - webshop: uit het bedrijfsveld van de checkout ("Bedrijfsnaam en btw-nummer"),
 *    eerst het factuuradres, dan het verzendadres; staat er daar geen, dan uit het
 *    btw-veld van Shopify zelf (tijdlijn van de bestelling);
 *  - POS: uit het klantgegevens-formulier (metafields), zoals voorheen.
 */
async function vatInfoFor(order) {
  if (order.source_name !== 'pos') {
    for (const addr of [order.billing_address, order.shipping_address]) {
      const hit = addr && extractVatFromText(addr.company);
      if (hit) return { vat: hit.vat, company: hit.company, email: order.email || order.contact_email || '' };
    }
    const hit = await shopify.getOrderVatFromEvents(order.id);
    if (!hit) return null;
    const company = [order.billing_address, order.shipping_address].map((a) => a && a.company).find(Boolean) || '';
    return { vat: hit.vat, valid: hit.valid, company, email: order.email || order.contact_email || '' };
  }
  if (!order.customer) return null; // anonieme POS-verkoop
  return shopify.getCustomerVatInfo(order.customer.id);
}

export async function syncInvoices() {
  const taxId = await odoo.getTaxIdByName(TAX_NAME);
  const orders = await shopify.listPosOrdersNeedingInvoice({ sinceDays: 7, invoiceTag: INVOICE_TAG, includeWeb: true });
  const dry = config.service.dryRun;
  let n = 0;

  for (const order of orders) {
    if (SKIP_ORDER_NAMES.has(order.name)) continue;
    // Faire factureert zelf op naam van TJM: nooit een factuur van de sync.
    if (isFaireOrder(order)) continue;
    let info;
    try {
      info = await vatInfoFor(order);
    } catch (err) {
      log(`[factuur] FOUT ${order.name} bij het lezen van het btw-nummer:`, err.message);
      continue;
    }
    if (!info || !normVat(info.vat)) continue; // geen nummer ingevuld
    const infoN = { ...info, vat: normVat(info.vat) };
    if (infoN.vat.replace(/^BE/, '') === OWN_VAT_DIGITS) {
      log(`[factuur] ${order.name}: btw-nummer van TJM zelf -> overslaan.`);
      continue;
    }
    n += 1;

    let plan;
    try {
      plan = await planOrder(order, infoN, taxId);
      logPlan(order, plan);
    } catch (err) {
      log(`[factuur] FOUT ${order.name} bij het plannen (niets geboekt, volgende run opnieuw):`, err.message);
      continue;
    }
    if (dry) continue;

    // Hoogstens één factuur per bestelling: het label komt VOOR het boeken.
    // Lukt het boeken of versturen niet, dan label factuur-fout en een
    // waarschuwing; die bestelling wordt nooit automatisch opnieuw gefactureerd.
    await shopify.tagOrderSynced(order, INVOICE_TAG);
    order.tags = [order.tags, INVOICE_TAG].filter(Boolean).join(', ');
    try {
      await executePlan(order, plan);
    } catch (err) {
      log(`::warning::[factuur] FOUT ${order.name} na het labelen: ${err.message}. Met de hand nakijken in Odoo.`);
      try { await shopify.tagOrderSynced(order, ERROR_TAG); } catch (e) { log('[factuur] label factuur-fout mislukt:', e.message); }
    }
  }
  log(`[factuur] ${n} bestelling(en) met btw- of ondernemingsnummer zonder factuur${dry ? ' (dry-run)' : ''}.`);
}
