import { corsHeaders } from '../src/lib/allowedOrigins.js';
import {
  ensureCustomerSchema,
  handleCustomerFn,
  customerFromToken,
  saveCheckoutAddress,
  activateMembershipForTransaction,
  creditPoints,
  getCustomer,
  expireStaleMemberships,
  runCardExpiryReminders,
} from './customers.js';
import { ensureMarketingSchema, getMarketingStatus, runMarketingCampaign, unsubscribeMarketing } from './marketing.js';
import {
  PRODUCTS_PER_PAGE,
  CATEGORY_ALIASES,
  PRODUCT_CATEGORY_OVERRIDES,
  CANONICAL_CATEGORIES,
  categoryKeysForFilter,
  categoryLabel,
  resolveProductCategory,
  productCategoryList,
  productTags,
  sanitizeProductMeta,
} from '../src/lib/categories.js';
import {
  POINTS_EARN_MIN_USD_KEY,
  POINTS_EARN_PER_USD_KEY,
  parseEarnSettings,
  pointsForPurchaseUsd,
} from '../src/lib/pointsTiers.js';
import { isComingSoon } from '../src/lib/comingSoon.js';

const MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
};

const DEFAULT_SETTINGS = [
  ['whatsapp_number', '0096181629538'],
  ['background_color', '#FFF8F0'],
  ['admin_password', '1234'],
  ['admin_email', ''],
  ['winwin_card_image', ''],
  ['customer_feedback', ''],
  [POINTS_EARN_PER_USD_KEY, '1'],
  [POINTS_EARN_MIN_USD_KEY, '15'],
];

let currentRequest = null;
let catalogChecked = false;
let customerSchemaChecked = false;

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { ...corsHeaders(currentRequest), 'Cache-Control': 'no-store' },
  });
}

function nowIso() {
  return new Date().toISOString();
}

function addDaysIso(days) {
  const d = new Date();
  d.setTime(d.getTime() + days * 24 * 60 * 60 * 1000);
  return d.toISOString();
}

function randomId() {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 24);
}

function randomToken() {
  return `${crypto.randomUUID()}${crypto.randomUUID().replace(/-/g, '')}`;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function productFromRow(row) {
  if (!row) return null;
  const categories = productCategoryList(row);
  return {
    ...row,
    category: categories[0] || resolveProductCategory(row),
    categories,
    tags: productTags(row),
    in_stock: Boolean(row.in_stock),
    coming_soon: isComingSoon(row),
    price: Number(row.price) || 0,
    points_price: Number(row.points_price) || 0,
  };
}

function stockFlags(body) {
  const explicit = body?.coming_soon === true || body?.coming_soon === 1 || body?.coming_soon === '1';
  const explicitOff = body?.coming_soon === false || body?.coming_soon === 0 || body?.coming_soon === '0';
  const unpricedOut = (body?.in_stock === false || body?.in_stock === 0) && (Number(body?.price) || 0) <= 0;
  const comingSoon = explicit || (!explicitOff && unpricedOut);
  const inStock = comingSoon ? 0 : (body?.in_stock === false || body?.in_stock === 0 ? 0 : 1);
  return { comingSoon: comingSoon ? 1 : 0, inStock };
}

function mimeFor(filename) {
  const ext = filename.slice(filename.lastIndexOf('.')).toLowerCase();
  return MIME[ext] || 'application/octet-stream';
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

async function fetchAsset(env, request, pathname) {
  const url = new URL(pathname, new URL(request.url).origin);
  url.search = '';
  return env.ASSETS.fetch(new Request(url.toString(), { method: 'GET' }));
}

async function ensureTransactions(env) {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS store_transactions (
      id TEXT PRIMARY KEY,
      customer_id TEXT,
      customer_email TEXT,
      customer_name TEXT,
      customer_phone TEXT,
      type TEXT NOT NULL DEFAULT 'PRODUCT_PURCHASE',
      status TEXT NOT NULL DEFAULT 'PENDING',
      amount_usd REAL NOT NULL DEFAULT 0,
      discount_usd REAL NOT NULL DEFAULT 0,
      items_json TEXT,
      product_ids TEXT,
      product_summary TEXT,
      calculated_points INTEGER NOT NULL DEFAULT 0,
      submitted_by TEXT,
      reviewed_by TEXT,
      reviewed_at TEXT,
      reject_reason TEXT,
      ambassador_code TEXT,
      member_price_requested INTEGER NOT NULL DEFAULT 0,
      created_date TEXT,
      delivery_json TEXT
    )`,
  ).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_store_transactions_status ON store_transactions (status, created_date)',
  ).run();
  try {
    await env.DB.prepare('ALTER TABLE store_transactions ADD COLUMN delivery_json TEXT').run();
  } catch {
    /* column already exists */
  }
  try {
    await env.DB.prepare('ALTER TABLE store_transactions ADD COLUMN giveaway_code TEXT').run();
  } catch {
    /* column already exists */
  }
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

async function loadEarnSettings(env) {
  const { results } = await env.DB.prepare(
    'SELECT setting_key, setting_value FROM settings WHERE setting_key IN (?, ?)',
  )
    .bind(POINTS_EARN_PER_USD_KEY, POINTS_EARN_MIN_USD_KEY)
    .all();
  const map = {};
  for (const row of results || []) map[row.setting_key] = row.setting_value;
  return parseEarnSettings(map);
}

function orderDisplayId(id) {
  return `WW-${String(id || '').slice(0, 8).toUpperCase()}`;
}

function txFromRow(row) {
  if (!row) return null;
  let items = [];
  try {
    items = JSON.parse(row.items_json || '[]');
  } catch {
    items = [];
  }
  let delivery = null;
  try {
    delivery = row.delivery_json ? JSON.parse(row.delivery_json) : null;
  } catch {
    delivery = null;
  }
  return {
    ...row,
    amount_usd: Number(row.amount_usd) || 0,
    discount_usd: Number(row.discount_usd) || 0,
    calculated_points: Number(row.calculated_points) || 0,
    member_price_requested: Boolean(row.member_price_requested),
    items,
    delivery,
    giveaway_code: row.giveaway_code || '',
    display_id: orderDisplayId(row.id),
  };
}

async function requireAdminFn(env, body, request) {
  const token = String(body?.admin_session_token || request.headers.get('X-Admin-Token') || '');
  if (!token) return null;
  const hash = await sha256(token);
  return env.DB.prepare(
    'SELECT * FROM admin_sessions WHERE token_hash = ? AND expires_at > ?',
  )
    .bind(hash, nowIso())
    .first();
}

async function submitCheckout(env, body) {
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (rawItems.length === 0) return json({ error: 'Your cart is empty' }, 400);
  if (rawItems.length > 30) return json({ error: 'Too many items in this order' }, 400);

  const customer_name = String(body.customer_name || '').trim();
  const customer_phone = String(body.customer_phone || '').replace(/[^\d+]/g, '').trim();
  const customer_email = String(body.customer_email || '').trim();
  if (customer_name.length < 2) return json({ error: 'Please enter your name' }, 400);
  if (customer_phone.replace(/\D/g, '').length < 8) {
    return json({ error: 'Please enter a valid phone number' }, 400);
  }

  const address = body.address && typeof body.address === 'object' ? body.address : {};
  const governorate = String(address.governorate || body.governorate || '').trim();
  const street = String(address.street || body.street || '').trim();
  if (!governorate || !street) {
    return json({ error: 'Please enter your delivery area and street' }, 400);
  }

  const sessionCustomer = await customerFromToken(env, body.session_token);
  const customerId = sessionCustomer?.id || '';

  const delivery = {
    full_name: customer_name,
    phone: customer_phone,
    governorate,
    area: String(address.area || body.area || '').trim(),
    street,
    building: String(address.building || body.building || '').trim(),
    floor: String(address.floor || body.floor || '').trim(),
    instructions: String(address.instructions || body.instructions || '').trim(),
  };

  const qtyById = new Map();
  for (const item of rawItems) {
    const id = String(item?.id || '');
    const qty = Math.max(0, Math.min(20, Math.floor(Number(item?.qty) || 0)));
    if (!id || qty < 1) continue;
    qtyById.set(id, (qtyById.get(id) || 0) + qty);
  }
  const ids = [...qtyById.keys()];
  if (ids.length === 0) return json({ error: 'Your cart is empty' }, 400);

  const placeholders = ids.map(() => '?').join(',');
  const { results } = await env.DB.prepare(`SELECT * FROM products WHERE id IN (${placeholders})`)
    .bind(...ids)
    .all();
  const products = new Map((results || []).map((row) => [row.id, productFromRow(row)]));

  const lines = [];
  let subtotal = 0;
  for (const id of ids) {
    const product = products.get(id);
    const qty = qtyById.get(id);
    if (!product) return json({ error: 'A product in your cart is no longer available' }, 400);
    if (product.coming_soon) return json({ error: `${product.name} is coming soon` }, 400);
    if (product.in_stock === false) return json({ error: `${product.name} is out of stock` }, 400);
    const unit = Number(product.price) || 0;
    const line = roundMoney(unit * qty);
    subtotal = roundMoney(subtotal + line);
    lines.push({
      id: product.id,
      name: product.name,
      qty,
      unit_price: unit,
      price: unit,
      line_total: line,
    });
  }

  const id = randomId();
  const summary = lines.map((line) => `${line.qty}× ${line.name}`).join(', ');
  const earn = await loadEarnSettings(env);
  await env.DB.prepare(
    `INSERT INTO store_transactions (
      id, customer_id, customer_email, customer_name, customer_phone, type, status,
      amount_usd, discount_usd, items_json, product_ids, product_summary, calculated_points,
      submitted_by, ambassador_code, member_price_requested, created_date, delivery_json, giveaway_code
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      customerId,
      customer_email,
      customer_name,
      customer_phone,
      'PRODUCT_PURCHASE',
      'PENDING',
      subtotal,
      0,
      JSON.stringify(lines),
      JSON.stringify(ids),
      summary,
      pointsForPurchaseUsd(subtotal, earn),
      'CUSTOMER',
      String(body.ambassador_code || '').trim(),
      body.member_price_requested ? 1 : 0,
      nowIso(),
      JSON.stringify(delivery),
      String(body.giveaway_code || '').trim(),
    )
    .run();

  if (body.save_address && customerId) {
    await saveCheckoutAddress(env, customerId, { ...delivery, id: address.id, label: address.label }, true);
  }

  const row = await env.DB.prepare('SELECT * FROM store_transactions WHERE id = ?').bind(id).first();
  return json({ success: true, transaction: txFromRow(row) }, 201);
}

async function listPendingTransactions(env, body) {
  const status = body.status ? String(body.status) : '';
  let rows = [];
  if (!status || status === 'ALL') {
    const result = await env.DB.prepare(
      'SELECT * FROM store_transactions ORDER BY created_date DESC LIMIT 300',
    ).all();
    rows = result.results || [];
  } else if (status === 'PENDING') {
    const result = await env.DB.prepare(
      `SELECT * FROM store_transactions
       WHERE status IN ('PENDING', 'PROCESSING')
       ORDER BY created_date DESC LIMIT 300`,
    ).all();
    rows = result.results || [];
  } else {
    const result = await env.DB.prepare(
      'SELECT * FROM store_transactions WHERE status = ? ORDER BY created_date DESC LIMIT 300',
    )
      .bind(status)
      .all();
    rows = result.results || [];
  }
  const q = String(body.q || '').trim().toLowerCase();
  const transactions = rows.map(txFromRow).filter((tx) => {
    if (!q) return true;
    const delivery = tx.delivery || {};
    const hay = [
      tx.display_id,
      tx.id,
      tx.customer_name,
      tx.customer_phone,
      tx.customer_email,
      tx.product_summary,
      tx.giveaway_code,
      tx.type,
      delivery.governorate,
      delivery.street,
      delivery.instructions,
    ].join(' ').toLowerCase();
    return hay.includes(q);
  });
  return json({ success: true, transactions });
}

async function adminStats(env) {
  const today = new Date().toISOString().slice(0, 10);
  const pending = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM store_transactions WHERE status IN ('PENDING', 'PROCESSING')`,
  ).first();
  const customers = await env.DB.prepare('SELECT COUNT(*) AS n FROM customers').first();
  const cards = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM customers
     WHERE has_winwin_card = 1 AND card_expiry_date IS NOT NULL AND card_expiry_date != ''
       AND substr(card_expiry_date, 1, 10) >= ?`,
  ).bind(today).first();
  let recovery = { n: 0 };
  try {
    recovery = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM recovery_requests WHERE status = 'PENDING'`,
    ).first();
  } catch {
    recovery = { n: 0 };
  }
  return json({
    success: true,
    pending_orders: Number(pending?.n) || 0,
    customers: Number(customers?.n) || 0,
    active_cards: Number(cards?.n) || 0,
    pending_recovery: Number(recovery?.n) || 0,
  });
}

async function hashAdminPassword(password) {
  const salt = crypto.randomUUID().replace(/-/g, '');
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' },
    key,
    256,
  );
  const hex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `pbkdf2$${salt}$${hex}`;
}

async function adminPasswordMatches(stored, password) {
  const value = String(stored || '');
  if (!value.startsWith('pbkdf2$')) return value === password;
  const [, salt, expected] = value.split('$');
  if (!salt || !expected) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: 100000, hash: 'SHA-256' },
    key,
    256,
  );
  const hex = [...new Uint8Array(bits)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex === expected;
}

async function approveTransaction(env, body, admin) {
  const txId = String(body.transaction_id || '');
  if (!txId) return json({ error: 'Missing transaction_id' }, 400);
  const row = await env.DB.prepare('SELECT * FROM store_transactions WHERE id = ?').bind(txId).first();
  if (!row) return json({ error: 'Transaction not found' }, 404);
  if (row.status === 'REJECTED') {
    return json({ error: 'Rejected transactions cannot be approved' }, 409);
  }
  if (row.status === 'APPROVED') {
    return json({ success: true, already_approved: true, transaction: txFromRow(row) });
  }

  let activation = null;
  if (row.type === 'LOYALTY_CARD') {
    if (!row.customer_id) return json({ error: 'This loyalty order is not linked to a customer' }, 400);
    const activationRes = await activateMembershipForTransaction(env, row, admin);
    activation = await activationRes.json();
    if (!activationRes.ok || activation?.error) {
      return json({ error: activation?.error || 'Could not activate membership' }, activationRes.status || 500);
    }
  } else if (row.customer_id) {
    const customer = await getCustomer(env, row.customer_id);
    const points = Math.max(0, Math.trunc(Number(row.calculated_points) || 0));
    if (customer && points > 0) {
      await creditPoints(env, {
        customer,
        amount: points,
        type: 'PURCHASE_REWARD',
        reason: `Approved purchase of $${Number(row.amount_usd || 0).toFixed(2)}`,
        source: 'PRODUCT_PURCHASE',
        idempotency_key: `PURCHASE_REWARD:${row.id}`,
        related_transaction_id: row.id,
        created_by_admin_id: admin.id,
      });
    }
  }

  await env.DB.prepare(
    'UPDATE store_transactions SET status = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ?',
  )
    .bind('APPROVED', admin.id, nowIso(), txId)
    .run();
  const updated = await env.DB.prepare('SELECT * FROM store_transactions WHERE id = ?').bind(txId).first();
  return json({ success: true, already_approved: false, transaction: txFromRow(updated), activation });
}

async function adminCreateTransaction(env, body) {
  const customer = await env.DB.prepare('SELECT * FROM customers WHERE id = ?')
    .bind(String(body.customer_id || ''))
    .first();
  if (!customer) return json({ error: 'Customer not found' }, 404);
  const type = String(body.type || '').toUpperCase() === 'LOYALTY_CARD' ? 'LOYALTY_CARD' : 'PRODUCT_PURCHASE';
  const amount_usd = roundMoney(Number(body.amount_usd) || (type === 'LOYALTY_CARD' ? 10 : 0));
  if (!amount_usd || amount_usd <= 0) return json({ error: 'Enter a valid amount' }, 400);
  const earn = await loadEarnSettings(env);
  const calculated_points = type === 'LOYALTY_CARD' ? 100 : pointsForPurchaseUsd(amount_usd, earn);
  const id = randomId();
  await env.DB.prepare(
    `INSERT INTO store_transactions (
      id, customer_id, customer_email, customer_name, customer_phone, type, status,
      amount_usd, discount_usd, items_json, product_ids, product_summary, calculated_points,
      submitted_by, ambassador_code, member_price_requested, created_date, delivery_json
    ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, 0, '[]', '[]', ?, ?, 'ADMIN', '', 0, ?, '')`,
  )
    .bind(
      id,
      customer.id,
      customer.email || '',
      customer.full_name || '',
      customer.mobile || '',
      type,
      amount_usd,
      String(body.product_summary || '').trim(),
      calculated_points,
      nowIso(),
    )
    .run();
  const row = await env.DB.prepare('SELECT * FROM store_transactions WHERE id = ?').bind(id).first();
  return json({ success: true, transaction: txFromRow(row) }, 201);
}

async function rejectTransaction(env, body, admin) {
  const txId = String(body.transaction_id || '');
  if (!txId) return json({ error: 'Missing transaction_id' }, 400);
  const row = await env.DB.prepare('SELECT * FROM store_transactions WHERE id = ?').bind(txId).first();
  if (!row) return json({ error: 'Transaction not found' }, 404);
  if (row.status === 'APPROVED') {
    return json({ error: 'Approved transactions cannot be rejected' }, 409);
  }
  if (row.status === 'REJECTED') {
    return json({ success: true, already_rejected: true, transaction: txFromRow(row) });
  }
  await env.DB.prepare(
    'UPDATE store_transactions SET status = ?, reviewed_by = ?, reviewed_at = ?, reject_reason = ? WHERE id = ?',
  )
    .bind('REJECTED', admin.id, nowIso(), String(body.reject_reason || '').trim(), txId)
    .run();
  const updated = await env.DB.prepare('SELECT * FROM store_transactions WHERE id = ?').bind(txId).first();
  return json({ success: true, transaction: txFromRow(updated) });
}

async function ensureSettings(env) {
  const setStmt = env.DB.prepare(
    'INSERT OR IGNORE INTO settings (setting_key, setting_value, id) VALUES (?, ?, ?)',
  );
  await env.DB.batch(DEFAULT_SETTINGS.map(([k, v]) => setStmt.bind(k, v, randomId())));
}

async function upsertProducts(env, products) {
  if (!Array.isArray(products) || products.length === 0) return;
  const stmt = env.DB.prepare(
    `INSERT OR REPLACE INTO products (id, name, description, price, points_price, category, categories, tags, image_url, in_stock, coming_soon, created_date, updated_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const batch = products
    .filter((p) => p && p.id && p.name)
    .map((p) => {
      const meta = sanitizeProductMeta(p);
      const stock = stockFlags(p);
      return stmt.bind(
        p.id,
        p.name,
        p.description || '',
        Number(p.price) || 0,
        Number(p.points_price) || 0,
        meta.category,
        JSON.stringify(meta.categories),
        JSON.stringify(meta.tags),
        p.image_url || '',
        stock.inStock,
        stock.comingSoon,
        p.created_date || nowIso(),
        p.updated_date || p.created_date || nowIso(),
      );
    });
  for (let i = 0; i < batch.length; i += 50) {
    await env.DB.batch(batch.slice(i, i + 50));
  }
}

async function ensureProductIndexes(env) {
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_products_category ON products (category)',
  ).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_products_created_date ON products (created_date)',
  ).run();
  for (const sql of [
    'ALTER TABLE products ADD COLUMN categories TEXT',
    'ALTER TABLE products ADD COLUMN tags TEXT',
    'ALTER TABLE products ADD COLUMN coming_soon INTEGER NOT NULL DEFAULT 0',
  ]) {
    try {
      await env.DB.prepare(sql).run();
    } catch {
      /* column already exists */
    }
  }
  await backfillComingSoon(env);
}

async function backfillComingSoon(env) {
  const key = 'coming_soon_backfill';
  const row = await env.DB.prepare('SELECT setting_value FROM settings WHERE setting_key = ?').bind(key).first();
  if (row?.setting_value === 'v1') return;
  await env.DB.prepare(
    `UPDATE products SET coming_soon = 1
     WHERE IFNULL(coming_soon, 0) = 0
       AND IFNULL(in_stock, 0) = 0
       AND IFNULL(price, 0) <= 0`,
  ).run();
  if (row) {
    await env.DB.prepare('UPDATE settings SET setting_value = ? WHERE setting_key = ?').bind('v1', key).run();
  } else {
    await env.DB.prepare('INSERT INTO settings (setting_key, setting_value, id) VALUES (?, ?, ?)')
      .bind(key, 'v1', randomId())
      .run();
  }
}

async function migrateCategories(env) {
  const version = 'v1';
  const row = await env.DB.prepare('SELECT setting_value FROM settings WHERE setting_key = ?')
    .bind('categories_norm')
    .first();
  if (row?.setting_value === version) return;

  for (const [id, category] of Object.entries(PRODUCT_CATEGORY_OVERRIDES)) {
    await env.DB.prepare('UPDATE products SET category = ?, updated_date = ? WHERE id = ?')
      .bind(category, nowIso(), id)
      .run();
  }

  for (const [from, to] of Object.entries(CATEGORY_ALIASES)) {
    if (!from || from === to) continue;
    await env.DB.prepare(
      'UPDATE products SET category = ?, updated_date = ? WHERE category = ? OR lower(trim(category)) = ?',
    )
      .bind(to, nowIso(), from, String(from).toLowerCase())
      .run();
  }

  await env.DB.prepare(
    "UPDATE products SET category = trim(replace(replace(replace(category, char(9), ' '), char(13), ' '), char(10), ' ')) WHERE category IS NOT NULL",
  ).run();
  await env.DB.prepare(
    "UPDATE products SET category = 'must_have', updated_date = ? WHERE category IS NULL OR trim(category) = ''",
  )
    .bind(nowIso())
    .run();

  if (row) {
    await env.DB.prepare('UPDATE settings SET setting_value = ? WHERE setting_key = ?')
      .bind(version, 'categories_norm')
      .run();
  } else {
    await env.DB.prepare('INSERT INTO settings (setting_key, setting_value, id) VALUES (?, ?, ?)')
      .bind('categories_norm', version, randomId())
      .run();
  }
}

async function categoryCountsFromDb(env) {
  const { results } = await env.DB.prepare('SELECT id, category, categories FROM products').all();
  const counts = {};
  for (const row of results || []) {
    for (const key of productCategoryList(row)) {
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  return counts;
}

function likeQuery(raw) {
  return `%${String(raw || '').replace(/[%_]/g, '')}%`;
}

async function listProductsPaged(env, url) {
  const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || PRODUCTS_PER_PAGE));
  let page = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const cat = url.searchParams.get('cat') || '';
  const q = String(url.searchParams.get('q') || '').trim();
  const sort = url.searchParams.get('sort') || 'featured';

  const keys = categoryKeysForFilter(cat);
  const where = [];
  const binds = [];

  if (cat === 'coming_soon') {
    where.push('coming_soon = 1');
  } else if (keys?.length) {
    const safeKeys = keys.filter((key) => /^[a-z0-9_]+$/.test(key));
    if (safeKeys.length) {
      const parts = [`category IN (${safeKeys.map(() => '?').join(',')})`];
      binds.push(...safeKeys);
      for (const key of safeKeys) {
        parts.push('categories LIKE ?');
        binds.push(`%"${key}"%`);
      }
      where.push(`(${parts.join(' OR ')})`);
    }
  }

  if (q) {
    const like = likeQuery(q);
    const labelKeys = CANONICAL_CATEGORIES.filter((key) => {
      const hay = `${key} ${categoryLabel(key)}`.toLowerCase();
      return hay.includes(q.toLowerCase());
    });
    if (labelKeys.length) {
      where.push(
        `(name LIKE ? OR description LIKE ? OR category LIKE ? OR categories LIKE ? OR tags LIKE ? OR category IN (${labelKeys.map(() => '?').join(',')}))`,
      );
      binds.push(like, like, like, like, like, ...labelKeys);
    } else {
      where.push('(name LIKE ? OR description LIKE ? OR category LIKE ? OR categories LIKE ? OR tags LIKE ?)');
      binds.push(like, like, like, like, like);
    }
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  let orderSql = 'ORDER BY datetime(created_date) DESC';
  if (sort === 'price_asc') orderSql = 'ORDER BY price ASC, datetime(created_date) DESC';
  if (sort === 'price_desc') orderSql = 'ORDER BY price DESC, datetime(created_date) DESC';

  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM products ${whereSql}`)
    .bind(...binds)
    .first();
  const total = Number(countRow?.n) || 0;
  const pageCount = Math.max(1, Math.ceil(total / limit) || 1);
  if (page > pageCount) page = pageCount;
  const offset = (page - 1) * limit;

  const { results } = await env.DB.prepare(
    `SELECT * FROM products ${whereSql} ${orderSql} LIMIT ? OFFSET ?`,
  )
    .bind(...binds, limit, offset)
    .all();

  return {
    items: (results || []).map(productFromRow),
    total,
    page,
    limit,
    page_count: pageCount,
    category_counts: await categoryCountsFromDb(env),
  };
}

async function ensureCatalogOnce(env, request) {
  if (catalogChecked) return;
  await ensureCatalog(env, request);
  catalogChecked = true;
}

async function ensureCustomerOnce(env) {
  if (customerSchemaChecked) return;
  await ensureTransactions(env);
  await ensureCustomerSchema(env);
  customerSchemaChecked = true;
}

async function ensureCatalog(env, request) {
  await ensureSettings(env);
  try {
    await ensureProductIndexes(env);
  } catch {
    /* products table may not exist yet */
  }
  // The live database is the owner's catalog: products he edits, re-photographs or
  // deletes in the admin must never be overwritten by the repo copy. The bundled
  // products.json only seeds a brand-new, empty database.
  let existing = null;
  try {
    existing = await env.DB.prepare('SELECT COUNT(*) AS n FROM products').first();
  } catch {
    existing = null;
  }
  if (existing && Number(existing.n) === 0) {
    const res = await fetchAsset(env, request, '/data/products.json');
    if (res.ok) {
      let products;
      try {
        products = JSON.parse(await res.text());
      } catch {
        products = null;
      }
      if (products) await upsertProducts(env, products);
    }
  }
  try {
    await migrateCategories(env);
  } catch {
    /* ignore until products table exists */
  }
}

async function requireAdmin(request, env) {
  const token = request.headers.get('X-Admin-Token') || '';
  if (!token) return null;
  const hash = await sha256(token);
  return env.DB.prepare(
    'SELECT * FROM admin_sessions WHERE token_hash = ? AND expires_at > ?',
  )
    .bind(hash, nowIso())
    .first();
}

function fnStub(name) {
  if (name === 'getLedger') return { entries: [] };
  if (name === 'getMyAccount') return { error: 'Customer accounts are not on Cloudflare yet' };
  if (name === 'loginCustomer' || name === 'registerCustomer') {
    return { error: 'Customer accounts are not on Cloudflare yet. Shop admin is at /admin-login.' };
  }
  return { error: 'This feature is not on Cloudflare yet' };
}

async function handleApi(request, env) {
  currentRequest = request;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method;

  if (method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders(request) });
  }

  await ensureCatalogOnce(env, request);
  if (path.startsWith('/api/fn/') || method !== 'GET') {
    await ensureCustomerOnce(env);
  }

  if (path === '/api/health' && method === 'GET') {
    const products = await env.DB.prepare('SELECT COUNT(*) AS n FROM products').first();
    return json({ ok: true, products: Number(products?.n) || 0 });
  }

  if (path === '/api/marketing/status' && method === 'GET') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    return json(await getMarketingStatus(env));
  }

  if (path === '/api/marketing/run' && method === 'POST') {
    const body = await readJson(request);
    if (!(await requireAdminFn(env, body, request))) return json({ error: 'unauthorized' }, 401);
    const marketing = await runMarketingCampaign(env);
    const expiry = await runCardExpiryReminders(env);
    return json({ marketing, expiry });
  }

  if (path === '/api/marketing/unsubscribe' && method === 'POST') {
    const body = await readJson(request);
    const result = await unsubscribeMarketing(env, body.token);
    return json(result, result.success ? 200 : 400);
  }

  if (path === '/api/products' && method === 'GET') {
    if (url.searchParams.has('page') || url.searchParams.has('limit')) {
      return json(await listProductsPaged(env, url));
    }
    const { results } = await env.DB.prepare(
      'SELECT * FROM products ORDER BY datetime(created_date) DESC',
    ).all();
    return json((results || []).map(productFromRow));
  }

  if (path === '/api/products' && method === 'POST') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    const body = await readJson(request);
    const id = body.id || randomId();
    const created = body.created_date || nowIso();
    const meta = sanitizeProductMeta(body);
    const stock = stockFlags(body);
    await env.DB.prepare(
      `INSERT INTO products (id, name, description, price, points_price, category, categories, tags, image_url, in_stock, coming_soon, created_date, updated_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        id,
        body.name || '',
        body.description || '',
        Number(body.price) || 0,
        Number(body.points_price) || 0,
        meta.category,
        JSON.stringify(meta.categories),
        JSON.stringify(meta.tags),
        body.image_url || '',
        stock.inStock,
        stock.comingSoon,
        created,
        nowIso(),
      )
      .run();
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    return json(productFromRow(row), 201);
  }

  const productMatch = path.match(/^\/api\/products\/([^/]+)$/);
  if (productMatch && method === 'GET') {
    const id = decodeURIComponent(productMatch[1]);
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    if (!row) return json({ error: 'not found' }, 404);
    return json(productFromRow(row));
  }

  if (productMatch && method === 'PUT') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    const id = decodeURIComponent(productMatch[1]);
    const body = await readJson(request);
    const current = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    if (!current) return json({ error: 'not found' }, 404);
    const next = { ...current, ...body, id, updated_date: nowIso() };
    const meta = sanitizeProductMeta(next);
    const stock = stockFlags(next);
    await env.DB.prepare(
      `UPDATE products SET name=?, description=?, price=?, points_price=?, category=?, categories=?, tags=?, image_url=?, in_stock=?, coming_soon=?, updated_date=?
       WHERE id=?`,
    )
      .bind(
        next.name || '',
        next.description || '',
        Number(next.price) || 0,
        Number(next.points_price) || 0,
        meta.category,
        JSON.stringify(meta.categories),
        JSON.stringify(meta.tags),
        next.image_url || '',
        stock.inStock,
        stock.comingSoon,
        next.updated_date,
        id,
      )
      .run();
    const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
    return json(productFromRow(row));
  }

  if (productMatch && method === 'DELETE') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    const id = decodeURIComponent(productMatch[1]);
    await env.DB.prepare('DELETE FROM products WHERE id = ?').bind(id).run();
    return json({ ok: true });
  }

  if (path === '/api/settings' && method === 'GET') {
    const { results } = await env.DB.prepare('SELECT * FROM settings').all();
    const rows = (results || []).filter((row) => row.setting_key !== 'admin_password');
    return json(rows);
  }

  if (path === '/api/settings' && method === 'POST') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    const body = await readJson(request);
    const key = String(body.setting_key || '');
    if (!key || key === 'catalog_hash') return json({ error: 'setting_key required' }, 400);
    let value = String(body.setting_value ?? '');
    if (key === 'admin_password') {
      value = value.trim();
      if (value.length < 4) return json({ error: 'Use at least 4 characters' }, 400);
      value = await hashAdminPassword(value);
    }
    const existing = await env.DB.prepare('SELECT * FROM settings WHERE setting_key = ?').bind(key).first();
    if (existing) {
      await env.DB.prepare('UPDATE settings SET setting_value = ? WHERE setting_key = ?')
        .bind(value, key)
        .run();
      if (key === 'admin_password') return json({ setting_key: key, updated: true });
      const row = await env.DB.prepare('SELECT * FROM settings WHERE setting_key = ?').bind(key).first();
      return json(row);
    }
    const id = randomId();
    await env.DB.prepare('INSERT INTO settings (setting_key, setting_value, id) VALUES (?, ?, ?)')
      .bind(key, value, id)
      .run();
    if (key === 'admin_password') return json({ setting_key: key, updated: true }, 201);
    return json({ setting_key: key, setting_value: value, id }, 201);
  }

  if (path === '/api/slides' && method === 'GET') {
    const { results } = await env.DB.prepare(
      'SELECT id, title, image_url, sort_order AS "order", created_date FROM slides ORDER BY sort_order ASC',
    ).all();
    return json(results || []);
  }

  if (path === '/api/slides' && method === 'POST') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    const body = await readJson(request);
    const id = randomId();
    const order = Number(body.order) || 1;
    await env.DB.prepare(
      'INSERT INTO slides (id, title, image_url, sort_order, created_date) VALUES (?, ?, ?, ?, ?)',
    )
      .bind(id, body.title || '', body.image_url || '', order, nowIso())
      .run();
    return json({ id, title: body.title || '', image_url: body.image_url || '', order }, 201);
  }

  const slideMatch = path.match(/^\/api\/slides\/([^/]+)$/);
  if (slideMatch && method === 'DELETE') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    await env.DB.prepare('DELETE FROM slides WHERE id = ?').bind(decodeURIComponent(slideMatch[1])).run();
    return json({ ok: true });
  }

  if (path === '/api/upload' && method === 'POST') {
    if (!(await requireAdmin(request, env))) return json({ error: 'unauthorized' }, 401);
    const form = await request.formData();
    const file = form.get('file');
    if (!file || typeof file === 'string') return json({ error: 'file required' }, 400);
    const original = file.name || 'upload.bin';
    const ext = original.includes('.') ? `.${original.split('.').pop().toLowerCase()}` : '';
    const filename = `${randomId().slice(0, 9)}_${Date.now()}${ext}`;
    const bytes = await file.arrayBuffer();
    if (env.IMAGES) {
      await env.IMAGES.put(filename, bytes);
    }
    if (env.PRODUCT_IMAGES) {
      await env.PRODUCT_IMAGES.put(`products/${filename}`, bytes, {
        httpMetadata: { contentType: file.type || MIME[ext] || 'application/octet-stream' },
      });
    }
    return json({ file_url: `/img/${filename}` });
  }

  if (path === '/api/fn/adminLogin' && method === 'POST') {
    const body = await readJson(request);
    const password = String(body.password || '').trim();
    const row = await env.DB.prepare('SELECT setting_value FROM settings WHERE setting_key = ?')
      .bind('admin_password')
      .first();
    const adminPass = String(row?.setting_value || '1234').trim();
    if (!password || !(await adminPasswordMatches(adminPass, password))) {
      return json({ error: 'Incorrect password' }, 401);
    }
    if (!adminPass.startsWith('pbkdf2$')) {
      const hashed = await hashAdminPassword(password);
      if (row) {
        await env.DB.prepare('UPDATE settings SET setting_value = ? WHERE setting_key = ?')
          .bind(hashed, 'admin_password')
          .run();
      } else {
        await env.DB.prepare('INSERT INTO settings (setting_key, setting_value, id) VALUES (?, ?, ?)')
          .bind('admin_password', hashed, randomId())
          .run();
      }
    }
    const token = randomToken();
    const id = randomId();
    await env.DB.prepare('INSERT INTO admin_sessions (id, token_hash, expires_at) VALUES (?, ?, ?)')
      .bind(id, await sha256(token), addDaysIso(30))
      .run();
    return json({ success: true, admin_session_token: token, admin_session_id: id });
  }

  if (path.startsWith('/api/fn/') && method === 'POST') {
    const name = path.slice('/api/fn/'.length);
    const body = await readJson(request);

    if (name === 'submitCheckout') {
      return submitCheckout(env, body);
    }
    if (name === 'adminCreateTransaction') {
      const admin = await requireAdminFn(env, body, request);
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return adminCreateTransaction(env, body);
    }
    if (name === 'listPendingTransactions') {
      const admin = await requireAdminFn(env, body, request);
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return listPendingTransactions(env, body);
    }
    if (name === 'adminStats') {
      const admin = await requireAdminFn(env, body, request);
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return adminStats(env);
    }
    if (name === 'approveTransaction') {
      const admin = await requireAdminFn(env, body, request);
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return approveTransaction(env, body, admin);
    }
    if (name === 'rejectTransaction') {
      const admin = await requireAdminFn(env, body, request);
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return rejectTransaction(env, body, admin);
    }

    const customerRes = await handleCustomerFn(env, name, body, request);
    if (customerRes) return customerRes;

    const stub = fnStub(name);
    const status = stub.error ? 501 : 200;
    return json(stub, status);
  }

  return json({ error: 'not found' }, 404);
}

function imageResponse(body, contentType) {
  const headers = new Headers();
  headers.set('Content-Type', contentType || 'application/octet-stream');
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  headers.set('Access-Control-Allow-Origin', '*');
  return new Response(body, { headers });
}

function imageNameCandidates(filename) {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return [filename];
  const base = filename.slice(0, dot);
  const ext = filename.slice(dot).toLowerCase();
  if (!['.webp', '.jpg', '.jpeg', '.png'].includes(ext)) return [filename];
  const siblings = ['.webp', '.jpg', '.jpeg', '.png', '.JPG', '.JPEG', '.PNG']
    .map((e) => `${base}${e}`)
    .filter((name) => name !== filename);
  return [filename, ...siblings];
}

async function handleImage(request, env, ctx) {
  const cache = caches.default;
  const cached = await cache.match(request);
  if (cached) return cached;

  const filename = decodeURIComponent(new URL(request.url).pathname.replace(/^\/img\//, ''));
  if (!filename || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return new Response('Not found', { status: 404 });
  }

  // Product photos live in Cloudflare storage (KV, plus R2 when bound), not in the
  // repo. Catalog rows may name a photo by its original .jpg/.png name or by the
  // .webp name from the conversion, so try the sibling names too.
  for (const name of imageNameCandidates(filename)) {
    if (env.IMAGES) {
      const data = await env.IMAGES.get(name, { type: 'arrayBuffer' });
      if (data && data.byteLength > 0) {
        const response = imageResponse(data, mimeFor(name));
        ctx?.waitUntil?.(cache.put(request, response.clone()));
        return response;
      }
    }

    if (env.PRODUCT_IMAGES) {
      const object =
        (await env.PRODUCT_IMAGES.get(`products/${name}`)) ||
        (await env.PRODUCT_IMAGES.get(name));
      if (object) {
        const contentType = object.httpMetadata?.contentType || mimeFor(name);
        const response = imageResponse(object.body, contentType);
        ctx?.waitUntil?.(cache.put(request, response.clone()));
        return response;
      }
    }
  }

  const asset = await fetchAsset(env, request, `/img/${filename}`);
  const type = asset.headers.get('content-type') || '';
  if (asset.ok && !type.includes('text/html')) {
    const headers = new Headers(asset.headers);
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    const response = new Response(asset.body, { status: 200, headers });
    ctx?.waitUntil?.(cache.put(request, response.clone()));
    return response;
  }

  return new Response('Not found', { status: 404 });
}

export default {
  async fetch(request, env, ctx) {
    currentRequest = request;
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        return await handleApi(request, env);
      } catch (err) {
        return json({ error: err.message || 'server error' }, 500);
      }
    }
    if (url.pathname.startsWith('/img/')) {
      return handleImage(request, env, ctx);
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil((async () => {
      try {
        await ensureCustomerSchema(env);
        await ensureMarketingSchema(env);
        await runMarketingCampaign(env);
      } catch (error) {
        console.error('[WinWin marketing] scheduled job failed', {
          reason: String(error?.name || 'scheduled_error').slice(0, 60),
        });
      }
      try {
        await runCardExpiryReminders(env);
      } catch (error) {
        console.error('[WinWin loyalty] expiry reminder failed', {
          reason: String(error?.name || 'scheduled_error').slice(0, 60),
        });
      }
      try {
        await expireStaleMemberships(env);
      } catch (error) {
        console.error('[WinWin loyalty] card expiry sweep failed', {
          reason: String(error?.name || 'scheduled_error').slice(0, 60),
        });
      }
    })());
  },
};
