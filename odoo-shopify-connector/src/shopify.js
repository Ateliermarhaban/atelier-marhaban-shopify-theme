import crypto from 'node:crypto';
import { config } from './config.js';

const BASE = `https://${config.shopify.shop}/admin/api/${config.shopify.apiVersion}`;

// --- Authenticatie ---
// Ofwel een vast access token (SHOPIFY_ACCESS_TOKEN), ofwel client_credentials:
// met SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET vragen we per proces een token aan
// via /admin/oauth/access_token. Dat token is ~24u geldig; we cachen het in-memory
// voor de duur van deze run.
let cachedToken = null;
let cachedTokenExpiry = 0;

async function getAccessToken() {
  if (config.shopify.accessToken) return config.shopify.accessToken;

  if (cachedToken && Date.now() < cachedTokenExpiry - 60000) return cachedToken;

  if (!config.shopify.clientId || !config.shopify.clientSecret) {
    throw new Error(
      'Geen Shopify-authenticatie: zet SHOPIFY_ACCESS_TOKEN, of SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET.'
    );
  }

  const res = await fetch(`https://${config.shopify.shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: config.shopify.clientId,
      client_secret: config.shopify.clientSecret,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Shopify token-aanvraag (client_credentials) faalde (${res.status}): ${text}`);
  }
  const data = await res.json();
  cachedToken = data.access_token;
  cachedTokenExpiry = Date.now() + (data.expires_in ? data.expires_in * 1000 : 3600000);
  return cachedToken;
}

// Low-level request met retry op rate-limiting (429). Geeft json + de Link-header
// terug (die Link-header gebruiken we voor cursor-paginatie).
async function shopifyRequest(path, { method = 'GET', body } = {}) {
  const token = await getAccessToken();
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        'X-Shopify-Access-Token': token,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 429) {
      const wait = Number(res.headers.get('Retry-After') || 2) * 1000;
      await new Promise((r) => setTimeout(r, wait));
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Shopify API ${method} ${path} faalde (${res.status}): ${text}`);
    }
    const link = res.headers.get('link');
    const json = res.status === 204 ? null : await res.json();
    return { json, link };
  }
  throw new Error(`Shopify API ${method} ${path}: te vaak rate-limited (429).`);
}

async function shopifyFetch(path, opts = {}) {
  const { json } = await shopifyRequest(path, opts);
  return json;
}

// Haalt het page_info-cursorteken uit een Link-header (rel="next"), of null.
function parseNextPageInfo(linkHeader) {
  if (!linkHeader) return null;
  const next = linkHeader.split(',').find((s) => s.includes('rel="next"'));
  if (!next) return null;
  const url = next.match(/<([^>]+)>/);
  if (!url) return null;
  try {
    return new URL(url[1]).searchParams.get('page_info');
  } catch {
    return null;
  }
}

/**
 * Verifieer de HMAC-handtekening van een Shopify-webhook.
 * rawBody is de onbewerkte request body (Buffer/string), hmacHeader is X-Shopify-Hmac-Sha256.
 */
export function verifyWebhook(rawBody, hmacHeader) {
  if (!config.shopify.webhookSecret || !hmacHeader) return false;
  const digest = crypto
    .createHmac('sha256', config.shopify.webhookSecret)
    .update(rawBody, 'utf8')
    .digest('base64');
  try {
    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmacHeader));
  } catch {
    return false;
  }
}

/**
 * Zoek het inventory_item_id op dat bij een SKU hoort.
 */
export async function findInventoryItemBySku(sku) {
  const data = await shopifyFetch(`/variants.json?sku=${encodeURIComponent(sku)}`);
  // variants.json filtert niet altijd server-side op sku; dubbel checken.
  const variant = (data.variants || []).find((v) => v.sku === sku);
  return variant ? variant.inventory_item_id : null;
}

/**
 * Zet de absolute beschikbare voorraad voor een SKU op de geconfigureerde location.
 */
export async function setAvailableQty(sku, qty) {
  const inventoryItemId = await findInventoryItemBySku(sku);
  if (!inventoryItemId) {
    throw new Error(`Geen Shopify-variant gevonden voor SKU "${sku}".`);
  }
  if (!config.shopify.locationId) {
    throw new Error('SHOPIFY_LOCATION_ID is niet ingesteld.');
  }
  await shopifyFetch('/inventory_levels/set.json', {
    method: 'POST',
    body: {
      location_id: Number(config.shopify.locationId),
      inventory_item_id: inventoryItemId,
      available: qty,
    },
  });
  return qty;
}

/**
 * Haal de huidige beschikbare voorraad voor een SKU op (voor loop-guard/vergelijking).
 */
export async function getAvailableQty(sku) {
  const inventoryItemId = await findInventoryItemBySku(sku);
  if (!inventoryItemId) return null;
  const data = await shopifyFetch(
    `/inventory_levels.json?inventory_item_ids=${inventoryItemId}&location_ids=${config.shopify.locationId}`
  );
  const level = (data.inventory_levels || [])[0];
  return level ? level.available : null;
}

// --- Functies voor de gratis batch-variant (GitHub Actions cron) ---

/**
 * Alle Shopify-varianten met een SKU, inclusief hun inventory_item_id.
 * Volgt cursor-paginatie tot alle producten doorlopen zijn.
 */
export async function listAllVariantsWithSku() {
  const out = [];
  let path = `/products.json?limit=250`;
  while (path) {
    const { json, link } = await shopifyRequest(path);
    for (const product of json.products || []) {
      for (const variant of product.variants || []) {
        if (variant.sku) {
          out.push({ sku: variant.sku, inventoryItemId: variant.inventory_item_id });
        }
      }
    }
    const next = parseNextPageInfo(link);
    path = next ? `/products.json?limit=250&page_info=${next}` : null;
  }
  return out;
}

/**
 * Recente orders die nog niet het label `syncedTag` dragen (dus nog niet in Odoo
 * verwerkt). Het label dient als dedup-markering, zodat we zonder externe opslag
 * elke order precies één keer verwerken.
 */
export async function listUnsyncedOrders({ sinceDays = 7, syncedTag = 'odoo-synced' } = {}) {
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString();
  const out = [];
  let path = `/orders.json?status=any&limit=250&created_at_min=${encodeURIComponent(since)}`;
  while (path) {
    const { json, link } = await shopifyRequest(path);
    for (const order of json.orders || []) {
      const tags = (order.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
      if (!tags.includes(syncedTag)) out.push(order);
    }
    const next = parseNextPageInfo(link);
    path = next ? `/orders.json?limit=250&page_info=${next}` : null;
  }
  return out;
}

/**
 * Zet het dedup-label op een order zodat een volgende run hem overslaat.
 */
export async function tagOrderSynced(order, syncedTag = 'odoo-synced') {
  const tags = (order.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  if (tags.includes(syncedTag)) return;
  // tagsAdd voegt enkel toe en overschrijft geen labels die intussen door een
  // andere stap gezet zijn (de oude PUT verving de volledige taglijst).
  const mutation = `mutation($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
  }`;
  const data = await shopifyGraphql(mutation, { id: `gid://shopify/Order/${order.id}`, tags: [syncedTag] });
  const errs = data && data.tagsAdd ? data.tagsAdd.userErrors : [];
  if (errs && errs.length) {
    throw new Error(`Label '${syncedTag}' op order ${order.name || order.id} mislukt: ${errs.map((e) => e.message).join('; ')}`);
  }
}

/**
 * Markeert een variant als verkocht (metafield custom.verkocht = true).
 * De kaarsenpagina toont zulke varianten met het label "Verkocht" zolang de
 * voorraad 0 is; komt er weer voorraad, dan verschijnt het stuk gewoon terug.
 */
export async function markVariantSold(variantId) {
  const mutation = `mutation($m: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $m) { userErrors { field message } }
  }`;
  const data = await shopifyGraphql(mutation, { m: [{
    ownerId: `gid://shopify/ProductVariant/${variantId}`,
    namespace: 'custom', key: 'verkocht', type: 'boolean', value: 'true',
  }] });
  const errs = data && data.metafieldsSet ? data.metafieldsSet.userErrors : [];
  if (errs && errs.length) {
    throw new Error(`Verkocht-label op variant ${variantId} mislukt: ${errs.map((e) => e.message).join('; ')}`);
  }
}

/**
 * Beschikbare voorraad lezen/zetten rechtstreeks op inventory_item_id
 * (scheelt een extra SKU-lookup in de batch).
 */
export async function getAvailableByItem(inventoryItemId) {
  const data = await shopifyFetch(
    `/inventory_levels.json?inventory_item_ids=${inventoryItemId}&location_ids=${config.shopify.locationId}`
  );
  const level = (data.inventory_levels || [])[0];
  return level ? level.available : null;
}

/**
 * Bulk: beschikbare voorraad voor veel inventory_item_ids tegelijk (50 per call).
 * Geeft Map inventoryItemId -> available. Scheelt duizenden losse calls.
 */
export async function getAvailableLevelsBulk(inventoryItemIds) {
  const result = new Map();
  const chunkSize = 50;
  for (let i = 0; i < inventoryItemIds.length; i += chunkSize) {
    const chunk = inventoryItemIds.slice(i, i + chunkSize);
    const data = await shopifyFetch(
      `/inventory_levels.json?inventory_item_ids=${chunk.join(',')}` +
      `&location_ids=${config.shopify.locationId}&limit=250`
    );
    for (const level of data.inventory_levels || []) {
      result.set(level.inventory_item_id, level.available);
    }
  }
  return result;
}

export async function setAvailableByItem(inventoryItemId, qty) {
  if (!config.shopify.locationId) {
    throw new Error('SHOPIFY_LOCATION_ID is niet ingesteld.');
  }
  await shopifyFetch('/inventory_levels/set.json', {
    method: 'POST',
    body: {
      location_id: Number(config.shopify.locationId),
      inventory_item_id: inventoryItemId,
      available: qty,
    },
  });
  return qty;
}

// --- GraphQL (zelfde token als REST) ---

const GRAPHQL_PATH = `/graphql.json`;

async function shopifyGraphql(query, variables = {}) {
  const { json } = await shopifyRequest(GRAPHQL_PATH, { method: 'POST', body: { query, variables } });
  if (json && json.errors) {
    throw new Error(`Shopify GraphQL fout: ${JSON.stringify(json.errors)}`);
  }
  return json ? json.data : null;
}

// --- Klanten / adressen ---

// Metafield-veld (namespace custom) waar het /pages/klantgegevens-formulier
// bedrijfsnaam en btw-nummer in bewaart.
const MF_NAMESPACE = 'custom';
const MF_COMPANY_KEY = 'bedrijfsnaam';
const MF_VAT_KEY = 'btw_nummer';

/**
 * Alle Shopify-klanten (gepagineerd via GraphQL), inclusief standaardadres,
 * telefoon, marketingstatus en de metafields bedrijfsnaam/btw-nummer.
 * Geeft genormaliseerde objecten terug.
 */
export async function listAllCustomers() {
  const out = [];
  let after = null;
  const query = `query($cursor: String) {
    customers(first: 100, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      edges { node {
        id firstName lastName
        defaultEmailAddress { emailAddress marketingState marketingOptInLevel }
        defaultPhoneNumber { phoneNumber }
        defaultAddress { id address1 address2 city zip countryCodeV2 phone company }
        mfCompany: metafield(namespace: "${MF_NAMESPACE}", key: "${MF_COMPANY_KEY}") { value }
        mfVat: metafield(namespace: "${MF_NAMESPACE}", key: "${MF_VAT_KEY}") { value }
        tags
      } }
    }
  }`;
  while (true) {
    const data = await shopifyGraphql(query, { cursor: after });
    const conn = data.customers;
    for (const { node } of conn.edges) {
      const gid = node.id;
      const numericId = Number(gid.split('/').pop());
      const addr = node.defaultAddress || null;
      out.push({
        id: numericId,
        gid,
        email: node.defaultEmailAddress ? node.defaultEmailAddress.emailAddress : '',
        marketingState: node.defaultEmailAddress ? node.defaultEmailAddress.marketingState : 'NOT_SUBSCRIBED',
        first_name: node.firstName || '',
        last_name: node.lastName || '',
        phone: (node.defaultPhoneNumber && node.defaultPhoneNumber.phoneNumber) || (addr && addr.phone) || '',
        default_address: addr ? {
          id: addr.id ? Number(String(addr.id).match(/(\d+)/)[1]) : null,
          address1: addr.address1 || '',
          address2: addr.address2 || '',
          city: addr.city || '',
          zip: addr.zip || '',
          country_code: addr.countryCodeV2 || '',
          phone: addr.phone || '',
          company: addr.company || '',
        } : null,
        company_name: (node.mfCompany && node.mfCompany.value) || '',
        vat: (node.mfVat && node.mfVat.value) || '',
        tags: node.tags || [],
      });
    }
    if (!conn.pageInfo.hasNextPage) break;
    after = conn.pageInfo.endCursor;
  }
  return out;
}

/**
 * Maak een nieuwe Shopify-klant aan (REST). Optioneel met adres, metafields
 * (bedrijfsnaam/btw) en marketingtoestemming (single opt-in).
 */
/**
 * Voegt tags toe aan een Shopify-klant (tagsAdd). Verwijdert nooit tags.
 * gid: "gid://shopify/Customer/123".
 */
export async function addCustomerTags(gid, tags) {
  if (!tags || !tags.length) return;
  const mutation = `mutation($id: ID!, $tags: [String!]!) {
    tagsAdd(id: $id, tags: $tags) { userErrors { field message } }
  }`;
  const data = await shopifyGraphql(mutation, { id: gid, tags });
  const errs = data && data.tagsAdd ? data.tagsAdd.userErrors : [];
  if (errs && errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

/**
 * Zet e-mailmarketing op SUBSCRIBED met single opt-in. Alleen aanroepen als de
 * klant nu NOT_SUBSCRIBED of leeg is; uitgeschreven klanten nooit opnieuw inschrijven.
 */
export async function subscribeEmailMarketing(gid) {
  const mutation = `mutation($input: CustomerEmailMarketingConsentUpdateInput!) {
    customerEmailMarketingConsentUpdate(input: $input) {
      customer { id }
      userErrors { field message }
    }
  }`;
  const input = {
    customerId: gid,
    emailMarketingConsent: { marketingState: 'SUBSCRIBED', marketingOptInLevel: 'SINGLE_OPT_IN' },
  };
  const data = await shopifyGraphql(mutation, { input });
  const errs = data && data.customerEmailMarketingConsentUpdate
    ? data.customerEmailMarketingConsentUpdate.userErrors : [];
  if (errs && errs.length) throw new Error(errs.map((e) => e.message).join('; '));
}

export async function createCustomer({ email, firstName, lastName, phone, address, companyName, vat, subscribe }) {
  const customer = { email };
  if (firstName) customer.first_name = firstName;
  if (lastName) customer.last_name = lastName;
  if (phone) customer.phone = phone;
  if (address) customer.addresses = [address];

  const metafields = [];
  if (companyName) metafields.push({ namespace: MF_NAMESPACE, key: MF_COMPANY_KEY, type: 'single_line_text_field', value: companyName });
  if (vat) metafields.push({ namespace: MF_NAMESPACE, key: MF_VAT_KEY, type: 'single_line_text_field', value: vat });
  if (metafields.length) customer.metafields = metafields;

  if (subscribe) {
    customer.email_marketing_consent = {
      state: 'subscribed',
      opt_in_level: 'single_opt_in',
      consent_updated_at: new Date().toISOString(),
    };
  }
  const data = await shopifyFetch('/customers.json', { method: 'POST', body: { customer } });
  return data.customer;
}

/**
 * Vul lege native velden aan op een bestaande klant (REST PUT). Verandert nooit
 * de marketingtoestemming. Geeft terug of er iets geschreven is.
 */
export async function updateCustomerNative(id, { phone, address } = {}) {
  const customer = { id };
  if (phone) customer.phone = phone;
  if (address) customer.addresses = [address];
  if (!phone && !address) return false;
  await shopifyFetch(`/customers/${id}.json`, { method: 'PUT', body: { customer } });
  return true;
}

/**
 * Zet het telefoonnummer op het standaardadres van een klant (niet op de klant
 * zelf). Gebruikt de REST-adresendpoint; schrijft alleen het telefoonveld.
 */
export async function setAddressPhone(customerId, addressId, phone) {
  await shopifyFetch(`/customers/${customerId}/addresses/${addressId}.json`, {
    method: 'PUT',
    body: { address: { id: addressId, phone } },
  });
  return true;
}

/**
 * Zet (upsert) de metafields bedrijfsnaam/btw op een klant via GraphQL.
 * Alleen de meegegeven, niet-lege waarden worden geschreven.
 */
export async function setCustomerMetafields(gid, { companyName, vat } = {}) {
  const mf = [];
  if (companyName) mf.push({ ownerId: gid, namespace: MF_NAMESPACE, key: MF_COMPANY_KEY, type: 'single_line_text_field', value: companyName });
  if (vat) mf.push({ ownerId: gid, namespace: MF_NAMESPACE, key: MF_VAT_KEY, type: 'single_line_text_field', value: vat });
  if (!mf.length) return false;
  const mutation = `mutation($mf: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $mf) { userErrors { field message } }
  }`;
  const data = await shopifyGraphql(mutation, { mf });
  const errs = data && data.metafieldsSet && data.metafieldsSet.userErrors;
  if (errs && errs.length) throw new Error(`metafieldsSet: ${JSON.stringify(errs)}`);
  return true;
}

export { shopifyFetch, shopifyGraphql };

// --- Facturatie: POS-orders die nog geen factuur hebben ---

/**
 * POS-bestellingen van de laatste sinceDays dagen zonder de factuur-tag.
 */
export async function listPosOrdersNeedingInvoice({ sinceDays = 7, invoiceTag = 'factuur-odoo', includeWeb = false } = {}) {
  const since = new Date(Date.now() - sinceDays * 86400000).toISOString();
  const out = [];
  let path = `/orders.json?status=any&limit=250&created_at_min=${encodeURIComponent(since)}`;
  while (path) {
    const { json, link } = await shopifyRequest(path);
    for (const order of json.orders || []) {
      if (!includeWeb && order.source_name !== 'pos') continue;
      if (order.cancelled_at) continue;
      if (order.financial_status && !['paid', 'partially_refunded'].includes(order.financial_status)) continue;
      const tags = (order.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
      if (!tags.includes(invoiceTag) && !tags.includes('factuur-fout')) out.push(order);
    }
    const next = parseNextPageInfo(link);
    path = next ? `/orders.json?limit=250&page_info=${next}` : null;
  }
  return out;
}

/**
 * Btw-nummer dat de klant in het btw-veld van Shopify zelf invulde (checkout).
 * Dat nummer staat niet op de bestelling, wel in de tijdlijn: gebeurtenis
 * 'reverse_charge_exemption_applied' met arguments [nummer, btw verlegd?, status],
 * bv. ["BE0893434039", false, "VALID"]. Geeft { vat, valid } of null.
 */
export async function getOrderVatFromEvents(orderId) {
  let after = null;
  let hit = null;
  do {
    const data = await shopifyGraphql(`query($id: ID!, $after: String) {
      order(id: $id) {
        events(first: 100, after: $after) {
          nodes { ... on BasicEvent { action arguments } }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`, { id: `gid://shopify/Order/${orderId}`, after });
    const events = data && data.order && data.order.events;
    if (!events) return hit;
    for (const e of events.nodes || []) {
      if (!e || !/^reverse_charge_exemption/.test(e.action || '')) continue;
      const args = typeof e.arguments === 'string' ? JSON.parse(e.arguments) : e.arguments;
      const vat = String((args && args[0]) || '').replace(/[\s.]/g, '').toUpperCase();
      if (/^[A-Z]{2}[0-9A-Z]{6,12}$/.test(vat)) hit = { vat, valid: args[2] === 'VALID' };
    }
    after = events.pageInfo.hasNextPage ? events.pageInfo.endCursor : null;
  } while (after);
  return hit;
}

/**
 * Btw-nummer, bedrijfsnaam en e-mail van een klant (via GraphQL: de metafields
 * komen uit het klantgegevens-formulier).
 */
export async function getCustomerVatInfo(customerId) {
  const data = await shopifyGraphql(`query($id: ID!) {
    customer(id: $id) {
      defaultEmailAddress { emailAddress }
      mfVat: metafield(namespace: "${MF_NAMESPACE}", key: "${MF_VAT_KEY}") { value }
      mfCompany: metafield(namespace: "${MF_NAMESPACE}", key: "${MF_COMPANY_KEY}") { value }
    }
  }`, { id: `gid://shopify/Customer/${customerId}` });
  const c = data && data.customer;
  if (!c) return null;
  return {
    email: c.defaultEmailAddress ? c.defaultEmailAddress.emailAddress : '',
    vat: (c.mfVat && c.mfVat.value) || '',
    company: (c.mfCompany && c.mfCompany.value) || '',
  };
}
