// Faire-bestellingen als verkooporder in Odoo (beslissing Thomas 07/12/2026).
//
// Een Faire-bestelling komt via het Shopify-kanaal "Faire: Sell Wholesale" in
// Shopify binnen (source_name 'faire', label Faire). Vroeger boekte de sync ze
// af als voorraadaanpassing. Nu:
//   1. De sync maakt in Odoo een bevestigde verkooporder (referentie "Faire #...").
//      Odoo reserveert de stuks, de vrije voorraad zakt meteen en gaat zo naar
//      Shopify en Faire. Er wordt NIETS meer als voorraadaanpassing afgeboekt.
//   2. Thomas drukt de leverbon af in Odoo, past de levering aan als de klant een
//      vervanger neemt, en valideert ze. Pas dan gaat de stock eruit.
//   3. Controle: na validatie vergelijkt de sync wat geleverd is met wat Faire
//      besteld heeft. Wijkt het af, dan krijgt Thomas in Odoo een to-do om de
//      bestelling ook in Faire aan te passen (Faire factureert en betaalt uit).
//      Een levering die na 2 dagen nog openstaat, geeft ook een to-do.

import * as odoo from './odoo.js';
import { config } from './config.js';

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

const REF_PREFIX = 'Faire ';
const THOMAS_USER_ID = 2;
const TODO_TYPE_ID = 4; // mail.activity.type "To-Do"
const TAG_OK = 'faire-gecontroleerd';
const TAG_AFWIJKING = 'faire-afwijking';
const TAG_HERINNERD = 'faire-levering-herinnerd';
const OPEN_DAYS = 2;

const isNoneFault = (err) => /cannot marshal None/i.test(String(err && err.message));

export function isFaireOrder(order) {
  if (String(order.source_name || '').toLowerCase() === 'faire') return true;
  const tags = String(order.tags || '').split(',').map((t) => t.trim().toLowerCase());
  return tags.includes('faire');
}

/** Faire-bestelnummer, bv. "#8R2MDZBRTU". */
export function faireNumber(order) {
  const attr = (order.note_attributes || []).find((a) => /faire order number/i.test(a.name || ''));
  return (attr && String(attr.value).trim()) || String(order.name || '').trim();
}

export function faireRef(order) {
  return `${REF_PREFIX}${faireNumber(order)}`;
}

function storeName(order) {
  const attr = (order.note_attributes || []).find((a) => /store name/i.test(a.name || ''));
  const addr = order.shipping_address || order.billing_address || {};
  return (attr && String(attr.value).trim()) || addr.company || addr.name || faireNumber(order);
}

/** Bestaand bedrijf van de winkel (op relay-mail of exacte naam), anders aanmaken. */
async function findOrCreateStore(order) {
  const email = String(order.email || order.contact_email || '').trim();
  if (email) {
    const hits = await odoo.execute('res.partner', 'search_read', [[['email', '=ilike', email]]], {
      fields: ['commercial_partner_id'], limit: 1,
    });
    if (hits.length) return hits[0].commercial_partner_id[0];
  }
  const name = storeName(order);
  const byName = await odoo.execute('res.partner', 'search_read', [[['name', '=ilike', name], ['parent_id', '=', false]]], {
    fields: ['id'], limit: 1,
  });
  if (byName.length) return byName[0].id;
  const addr = order.shipping_address || {};
  const values = { name, is_company: true, customer_rank: 1 };
  if (addr.address1) values.street = addr.address1;
  if (addr.address2) values.street2 = addr.address2;
  if (addr.city) values.city = addr.city;
  if (addr.zip) values.zip = addr.zip;
  if (addr.phone) values.phone = addr.phone;
  const countryId = await odoo.getCountryIdByCode(addr.country_code);
  if (countryId) values.country_id = countryId;
  if (email) values.email = email;
  return odoo.execute('res.partner', 'create', [values]);
}

/**
 * Maakt de verkooporder voor een Faire-bestelling en bevestigt ze.
 * Bestaat er al een order met dezelfde referentie, dan gebeurt er niets.
 */
export async function createFaireSaleOrder(order) {
  const ref = faireRef(order);
  const existing = await odoo.execute('sale.order', 'search_read', [[['client_order_ref', '=', ref]]], {
    fields: ['name'], limit: 1,
  });
  if (existing.length) return { name: existing[0].name, created: false };

  // Eerst alle producten opzoeken: ontbreekt er één, dan maken we niets aan.
  const lines = [];
  for (const item of order.line_items || []) {
    if (!item.sku) throw new Error(`regel zonder SKU (${item.title})`);
    const productId = await odoo.findProductBySku(item.sku);
    if (!productId) throw new Error(`SKU ${item.sku} niet gevonden in Odoo`);
    lines.push([0, 0, {
      product_id: productId,
      product_uom_qty: item.quantity,
      price_unit: Number(item.price),
      tax_ids: [[6, 0, []]], // btw volgt de factuur van Faire, niet deze order
    }]);
  }
  if (!lines.length) throw new Error('bestelling zonder regels');

  const partnerId = await findOrCreateStore(order);
  const soId = await odoo.execute('sale.order', 'create', [{
    partner_id: partnerId,
    client_order_ref: ref,
    origin: ref,
    user_id: THOMAS_USER_ID,
    note: 'Faire-bestelling. Faire factureert de winkel. Neemt de klant een vervanger, pas dan de levering hier aan en de bestelling in Faire (verzendlabel annuleren, dan Bewerken).',
    order_line: lines,
  }]);
  try {
    await odoo.execute('sale.order', 'action_confirm', [[soId]]);
  } catch (err) {
    if (!isNoneFault(err)) throw err;
  }
  const [so] = await odoo.execute('sale.order', 'read', [[soId], ['name', 'state']]);
  if (!so || so.state !== 'sale') {
    throw new Error(`verkooporder ${so ? so.name : soId} aangemaakt maar niet bevestigd (status ${so && so.state})`);
  }
  return { name: so.name, created: true };
}

// --- Controle ---

const tagCache = new Map();
async function tagId(name) {
  if (tagCache.has(name)) return tagCache.get(name);
  const ids = await odoo.execute('crm.tag', 'search', [[['name', '=', name]]], { limit: 1 });
  const id = ids.length ? ids[0] : await odoo.execute('crm.tag', 'create', [{ name }]);
  tagCache.set(name, id);
  return id;
}

async function addTag(soId, name) {
  await odoo.execute('sale.order', 'write', [[soId], { tag_ids: [[4, await tagId(name)]] }]);
}

let saleOrderModelId = null;
async function todo(soId, summary, note) {
  if (!saleOrderModelId) {
    const ids = await odoo.execute('ir.model', 'search', [[['model', '=', 'sale.order']]], { limit: 1 });
    saleOrderModelId = ids[0];
  }
  return odoo.execute('mail.activity', 'create', [{
    res_model_id: saleOrderModelId,
    res_id: soId,
    activity_type_id: TODO_TYPE_ID,
    user_id: THOMAS_USER_ID,
    summary,
    note,
    date_deadline: new Date().toISOString().slice(0, 10),
  }]);
}

/** Vergelijk besteld (orderregels) met geleverd (afgewerkte bewegingen), per product. */
export function compareDelivery(orderLines, doneMoves, nameById) {
  const ordered = new Map();
  for (const l of orderLines) {
    if (!l.product_id) continue;
    ordered.set(l.product_id[0], (ordered.get(l.product_id[0]) || 0) + (l.product_uom_qty || 0));
  }
  const delivered = new Map();
  for (const m of doneMoves) {
    delivered.set(m.product_id[0], (delivered.get(m.product_id[0]) || 0) + (m.quantity || 0));
  }
  const diffs = [];
  for (const id of new Set([...ordered.keys(), ...delivered.keys()])) {
    const o = ordered.get(id) || 0;
    const d = delivered.get(id) || 0;
    if (o !== d) diffs.push({ product: nameById.get(id) || String(id), besteld: o, geleverd: d });
  }
  return diffs;
}

/**
 * Elke run: Faire-orders nakijken.
 *  - levering afgewerkt: besteld = geleverd? Zo niet, to-do "pas aan in Faire".
 *  - levering staat na 2 dagen nog open: to-do "valideer de levering".
 * Elke order krijgt hoogstens één to-do per soort (label op de order).
 */
export async function checkFaireOrders() {
  const since = new Date(Date.now() - 60 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const okId = await tagId(TAG_OK);
  const afwId = await tagId(TAG_AFWIJKING);
  const orders = await odoo.execute('sale.order', 'search_read', [[
    ['client_order_ref', '=like', `${REF_PREFIX}%`],
    ['state', '=', 'sale'],
    ['create_date', '>=', since],
    ['tag_ids', 'not in', [okId, afwId]],
  ]], { fields: ['name', 'client_order_ref', 'picking_ids', 'tag_ids', 'order_line'] });

  for (const so of orders) {
    const pickings = so.picking_ids.length
      ? await odoo.execute('stock.picking', 'read', [so.picking_ids, ['name', 'state', 'create_date', 'picking_type_code']])
      : [];
    const out = pickings.filter((p) => p.picking_type_code === 'outgoing');
    const open = out.filter((p) => !['done', 'cancel'].includes(p.state));

    if (open.length) {
      const oldest = Math.min(...open.map((p) => Date.parse(p.create_date.replace(' ', 'T') + 'Z')));
      const ageDays = (Date.now() - oldest) / 86400000;
      const herinnerdId = await tagId(TAG_HERINNERD);
      if (ageDays >= OPEN_DAYS && !so.tag_ids.includes(herinnerdId)) {
        log(`::warning::[faire] ${so.client_order_ref} (${so.name}): levering ${open.map((p) => p.name).join(', ')} staat al ${Math.floor(ageDays)} dagen open.`);
        if (!config.service.dryRun) {
          await todo(so.id, `Levering ${so.client_order_ref} valideren`,
            `<p>De levering ${open.map((p) => p.name).join(', ')} staat nog open. Is de doos vertrokken, valideer de levering dan, zodat de stock klopt.</p>`);
          await addTag(so.id, TAG_HERINNERD);
        }
      }
      continue;
    }
    if (!out.some((p) => p.state === 'done')) continue;

    const lines = await odoo.execute('sale.order.line', 'read', [so.order_line, ['product_id', 'product_uom_qty', 'display_type']]);
    const moves = await odoo.execute('stock.move', 'search_read', [[
      ['picking_id', 'in', out.map((p) => p.id)], ['state', '=', 'done'],
    ]], { fields: ['product_id', 'quantity'] });
    const nameById = new Map();
    for (const r of [...lines, ...moves]) if (r.product_id) nameById.set(r.product_id[0], r.product_id[1]);
    const diffs = compareDelivery(lines.filter((l) => !l.display_type), moves, nameById);

    if (!diffs.length) {
      log(`[faire] ${so.client_order_ref} (${so.name}): geleverd zoals besteld.`);
      if (!config.service.dryRun) await addTag(so.id, TAG_OK);
      continue;
    }
    const txt = diffs.map((d) => `${d.product}: besteld ${d.besteld}, geleverd ${d.geleverd}`).join('; ');
    log(`::warning::[faire] ${so.client_order_ref} (${so.name}): geleverd wijkt af van de bestelling in Faire: ${txt}.`);
    if (!config.service.dryRun) {
      const items = diffs.map((d) => `<li>${d.product}: besteld ${d.besteld}, geleverd ${d.geleverd}</li>`).join('');
      await todo(so.id, `${so.client_order_ref} aanpassen in Faire`,
        `<p>Er is iets anders geleverd dan in Faire besteld. Pas de bestelling in Faire aan: verzendlabel annuleren, dan Bewerken, het stuk vervangen en een nieuw label maken. Zo kloppen factuur en uitbetaling.</p><ul>${items}</ul>`);
      await addTag(so.id, TAG_AFWIJKING);
    }
  }
}
