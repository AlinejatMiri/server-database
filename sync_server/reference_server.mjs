// Minimal reference sync server for Product Ledger.
//
// Requires Node.js 22.5+ (it uses the built-in `node:sqlite` module, so there
// is nothing to install).
//
//   node reference_server.mjs
//
// Environment variables:
//   PORT        port to listen on            (default 8080)
//   HOST        interface to bind            (default 0.0.0.0)
//   DB_PATH     SQLite file to store data in (default ./sync_server.db)
//   SYNC_TOKEN  when set, /sync/* requires `Authorization: Bearer <token>`
//
// API:
//   GET  /health                    -> { "ok": true }
//   POST /sync/push { "changes": [RemoteProduct, ...] }
//                                   -> { "products": [canonical RemoteProduct, ...] }
//   GET  /sync/pull?since=<cursor>  -> { "products": [RemoteProduct, ...], "cursor": "..." }
//
// Conflict resolution is last-write-wins on `updatedAt`. Timestamps are
// stored as fixed-width UTC ISO-8601 strings so they sort chronologically.

import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(here, 'sync_server.db');
const SYNC_TOKEN = (process.env.SYNC_TOKEN || '').trim();
const MAX_BODY_BYTES = 5 * 1024 * 1024;

const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    uuid TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    company TEXT NOT NULL,
    buy_price REAL NOT NULL DEFAULT 0,
    sell_price REAL NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'USD',
    quantity INTEGER NOT NULL DEFAULT 1,
    sold_quantity INTEGER NOT NULL DEFAULT 0,
    is_deleted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_products_updated_at ON products(updated_at);
`);

// Existing installations predate per-product currencies. Migrate them in
// place and preserve their existing amounts as USD.
const productColumns = db.prepare('PRAGMA table_info(products)').all();
if (!productColumns.some((column) => column.name === 'currency')) {
  db.exec("ALTER TABLE products ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'");
}

const selectByUuid = db.prepare('SELECT * FROM products WHERE uuid = ?');
const upsert = db.prepare(`
  INSERT INTO products (
    uuid, name, company, buy_price, sell_price,
    currency, quantity, sold_quantity, is_deleted, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(uuid) DO UPDATE SET
    name = excluded.name,
    company = excluded.company,
    buy_price = excluded.buy_price,
    sell_price = excluded.sell_price,
    currency = excluded.currency,
    quantity = excluded.quantity,
    sold_quantity = excluded.sold_quantity,
    is_deleted = excluded.is_deleted,
    created_at = excluded.created_at,
    updated_at = excluded.updated_at
  WHERE excluded.updated_at >= products.updated_at
`);
const selectAll = db.prepare(
  'SELECT * FROM products ORDER BY updated_at ASC, uuid ASC',
);
const selectSince = db.prepare(
  'SELECT * FROM products WHERE updated_at >= ? ORDER BY updated_at ASC, uuid ASC',
);

function toJson(row) {
  return {
    uuid: row.uuid,
    name: row.name,
    company: row.company,
    buyPrice: row.buy_price,
    sellPrice: row.sell_price,
    currency: row.currency === 'AFN' ? 'AFN' : 'USD',
    quantity: row.quantity,
    soldQuantity: row.sold_quantity,
    isDeleted: row.is_deleted !== 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toIso(value, fallback) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function normalizeProduct(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const uuid = String(raw.uuid ?? '').trim();
  if (!uuid) return null;

  const updatedAt = toIso(
    raw.updatedAt ?? raw.updated_at,
    new Date().toISOString(),
  );
  const createdAt = toIso(raw.createdAt ?? raw.created_at, updatedAt);

  return {
    uuid,
    name: String(raw.name ?? ''),
    company: String(raw.company ?? ''),
    buyPrice: Number(raw.buyPrice ?? raw.buy_price ?? 0) || 0,
    sellPrice: Number(raw.sellPrice ?? raw.sell_price ?? 0) || 0,
    currency: raw.currency === 'AFN' ? 'AFN' : 'USD',
    quantity: Math.trunc(Number(raw.quantity ?? 1)) || 0,
    soldQuantity: Math.trunc(Number(raw.soldQuantity ?? raw.sold_quantity ?? 0)) || 0,
    isDeleted: (raw.isDeleted ?? raw.is_deleted) ? 1 : 0,
    createdAt,
    updatedAt,
  };
}

function inTransaction(work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    ...corsHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large.'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('Request body must be valid JSON.'));
      }
    });
    request.on('error', reject);
  });
}

function isAuthorized(request) {
  if (!SYNC_TOKEN) return true;
  return request.headers.authorization === `Bearer ${SYNC_TOKEN}`;
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? '/', `http://${request.headers.host}`);

  if (request.method === 'OPTIONS') {
    response.writeHead(204, corsHeaders());
    response.end();
    return;
  }

  if (request.method === 'GET' && url.pathname === '/health') {
    sendJson(response, 200, { ok: true });
    return;
  }

  if (!isAuthorized(request)) {
    sendJson(response, 401, { error: 'Unauthorized' });
    return;
  }

  try {
    if (request.method === 'POST' && url.pathname === '/sync/push') {
      const body = await readJsonBody(request);
      if (!body || !Array.isArray(body.changes)) {
        sendJson(response, 400, {
          error: 'Expected a JSON body like {"changes": [...]}',
        });
        return;
      }

      const normalized = body.changes
        .map(normalizeProduct)
        .filter((product) => product !== null);

      const canonical = inTransaction(() => {
        for (const product of normalized) {
          upsert.run(
            product.uuid,
            product.name,
            product.company,
            product.buyPrice,
            product.sellPrice,
            product.currency,
            product.quantity,
            product.soldQuantity,
            product.isDeleted,
            product.createdAt,
            product.updatedAt,
          );
        }
        const stored = [];
        for (const product of normalized) {
          const row = selectByUuid.get(product.uuid);
          if (row) stored.push(toJson(row));
        }
        return stored;
      });

      sendJson(response, 200, { products: canonical });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/sync/pull') {
      const since = url.searchParams.get('since');
      const rows = since ? selectSince.all(since) : selectAll.all();
      const products = rows.map(toJson);
      const cursor =
        products.length > 0 ? products[products.length - 1].updatedAt : since;
      sendJson(response, 200, { products, cursor: cursor ?? null });
      return;
    }

    sendJson(response, 404, { error: 'Not found' });
  } catch (error) {
    console.error('Sync request failed:', error);
    sendJson(response, 500, { error: error?.message ?? 'Internal error' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Product Ledger sync server listening on http://${HOST}:${PORT}`);
  console.log(`SQLite database: ${DB_PATH}`);
  if (SYNC_TOKEN) {
    console.log('Bearer token authentication is enabled.');
  }
});
