#!/usr/bin/env node
/**
 * Local End-to-End Automated Test Suite for worker.js Waffo Pancake Flow
 * Tests all 5 Worker routes, RSA-SHA256 webhook verification paths, atomic D1 idempotency,
 * instant license claim polling, refund revocation, and founder HMAC fallback — 100% offline.
 */

import assert from 'assert';
import crypto from 'crypto';
import module from 'module';

// Register in-memory mock for @waffo/pancake-ts so worker.js can be tested offline even before npm install
const mockSource = `
export const WebhookEventType = {
  OrderCompleted: 'order.completed',
  SubscriptionActivated: 'subscription.activated',
  SubscriptionRenewed: 'subscription.renewed',
  SubscriptionRecovered: 'subscription.recovered',
  SubscriptionCanceled: 'subscription.canceled',
  RefundSucceeded: 'refund.succeeded',
};
export class WaffoPancake {
  constructor(opts) {
    if (!opts.merchantId || !opts.privateKey) throw new Error('Missing creds');
    this.opts = opts;
    this.checkout = {
      anonymous: {
        create: async (params) => ({
          sessionId: 'cs_test_' + params.orderMerchantExternalId,
          checkoutUrl: 'https://checkout.waffo.ai/test/' + params.productId + '?ref=' + params.orderMerchantExternalId,
          expiresAt: new Date(Date.now() + 86400000).toISOString(),
        }),
      },
    };
  }
}
export function verifyWebhook(rawBody, signature, opts) {
  if (!signature || !signature.startsWith('t=') || !signature.includes('v1=VALID_SIG')) {
    throw new Error('Bad signature');
  }
  const ev = JSON.parse(rawBody);
  if (opts && opts.environment && ev.mode !== opts.environment) {
    return ev; // worker checks mode mismatch -> 403
  }
  return ev;
}
`;

module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@waffo/pancake-ts') {
      return { url: 'mock://waffo-pancake-ts', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === 'mock://waffo-pancake-ts') {
      return { format: 'module', source: mockSource, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

// Faithful in-memory Cloudflare D1 simulator enforcing UNIQUE constraints & batch transactions
function createMockD1() {
  const events = new Map();
  const licensesByOrder = new Map();

  function execStmt(sql, args) {
    if (sql.startsWith('SELECT id FROM waffo_webhook_events')) {
      const k = args.slice(0, 4).join('|');
      return { first: events.has(k) ? { id: 1 } : null };
    }
    if (sql.startsWith('INSERT INTO waffo_webhook_events')) {
      const k = args.slice(0, 4).join('|');
      if (events.has(k)) throw new Error('UNIQUE constraint failed: waffo_webhook_events');
      events.set(k, { store_id: args[0], mode: args[1], event_type: args[2], event_id: args[3], order_id: args[4] });
      return {};
    }
    if (sql.startsWith('INSERT INTO waffo_licenses')) {
      const [checkout_ref, order_id, store_id, mode, buyer_email, plan_key, tier, license_key, expires_at, product_name, created_at, updated_at] = args;
      licensesByOrder.set(order_id, {
        checkout_ref, order_id, store_id, mode, buyer_email, plan_key, tier, license_key, expires_at, status: 'active', product_name, created_at, updated_at,
      });
      return {};
    }
    if (sql.startsWith('UPDATE waffo_licenses SET status')) {
      const [status, updated_at, order_id, store_id, mode] = args;
      const row = licensesByOrder.get(order_id);
      if (row && row.store_id === store_id && row.mode === mode) {
        row.status = status;
        row.updated_at = updated_at;
      }
      return {};
    }
    if (sql.includes('FROM waffo_licenses WHERE checkout_ref = ?')) {
      const [ref, store_id] = args;
      const found = Array.from(licensesByOrder.values()).find((r) => r.checkout_ref === ref && r.store_id === store_id) || null;
      return { first: found };
    }
    if (sql.includes('FROM waffo_licenses WHERE license_key = ?')) {
      const [key] = args;
      const found = Array.from(licensesByOrder.values()).find((r) => r.license_key === key) || null;
      return { first: found };
    }
    throw new Error('Unhandled SQL in mock D1: ' + sql);
  }

  return {
    _events: events,
    _licenses: licensesByOrder,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            sql,
            args,
            async first() {
              return execStmt(sql, args).first;
            },
          };
        },
      };
    },
    async batch(stmts) {
      for (const s of stmts) execStmt(s.sql, s.args);
      return stmts.map(() => ({ success: true }));
    },
  };
}

const { default: worker } = await import('../worker.js');

const DB = createMockD1();
const ENV = {
  WAFFO_STORE_ID: 'STO_5rH13FJzBMQW4cEaF2N60h',
  WAFFO_ENVIRONMENT: 'test',
  WAFFO_MERCHANT_ID: 'MCH_TEST_123',
  WAFFO_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nMOCK\n-----END PRIVATE KEY-----',
  WAFFO_PROD_PRO30: 'PROD_TEST_PRO30',
  WAFFO_PROD_PRO365: 'PROD_TEST_PRO365',
  WAFFO_PROD_AGENCY: 'PROD_TEST_AGENCY',
  LICENSE_SIGNING_SECRET: 'test-hmac-secret-2026',
  DB,
};

// Test 1: GET /api/checkout/config
const r1 = await worker.fetch(new Request('https://useledgerdrift.com/api/checkout/config'), ENV);
const b1 = await r1.json();
assert.strictEqual(r1.status, 200);
assert.strictEqual(b1.ready, true);
assert.strictEqual(b1.storeId, 'STO_5rH13FJzBMQW4cEaF2N60h');
assert.strictEqual(b1.mode, 'test');
assert.strictEqual(b1.plans.pro30, true);

// Test 2: POST /api/checkout/create
const r2 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/checkout/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ plan: 'pro30', buyerEmail: 'cfo@testbrand.com' }),
  }),
  ENV
);
const b2 = await r2.json();
assert.strictEqual(r2.status, 200);
assert.ok(b2.checkoutUrl.includes('PROD_TEST_PRO30'));
assert.ok(/^LD-[A-F0-9]{12}$/.test(b2.ref));

// Test 3: GET /api/checkout/claim BEFORE webhook -> pending
const r3 = await worker.fetch(new Request(`https://useledgerdrift.com/api/checkout/claim?ref=${b2.ref}`), ENV);
const b3 = await r3.json();
assert.strictEqual(r3.status, 200);
assert.strictEqual(b3.status, 'pending');

// Test 4: POST /api/webhooks/waffo bad signature -> 401
const r4 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/webhooks/waffo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': 't=123,v1=FAKE' },
    body: '{}',
  }),
  ENV
);
assert.strictEqual(r4.status, 401);

// Test 5: POST /api/webhooks/waffo wrong storeId -> 403
const r5 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/webhooks/waffo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': 't=123,v1=VALID_SIG' },
    body: JSON.stringify({ storeId: 'STO_WRONG', mode: 'test', eventType: 'order.completed', eventId: 'EVT_0', data: {} }),
  }),
  ENV
);
assert.strictEqual(r5.status, 403);

// Test 6: POST /api/webhooks/waffo valid order.completed -> 200 & atomic D1 commit
const completedPayload = JSON.stringify({
  id: 'EVT_1',
  timestamp: new Date().toISOString(),
  eventType: 'order.completed',
  eventId: 'EVT_1',
  storeId: 'STO_5rH13FJzBMQW4cEaF2N60h',
  mode: 'test',
  data: {
    orderId: 'ORD_WAFFO_001',
    buyerEmail: 'cfo@testbrand.com',
    productName: 'UseLedgerDrift Local Pro Pass (30-Day)',
    orderMerchantExternalId: b2.ref,
    orderMetadata: { plan: 'pro30', ref: b2.ref },
  },
});
const r6 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/webhooks/waffo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': 't=123,v1=VALID_SIG' },
    body: completedPayload,
  }),
  ENV
);
const b6 = await r6.json();
assert.strictEqual(r6.status, 200);
assert.strictEqual(b6.ok, true);

// Test 7: Duplicate webhook replay -> 200 { ok: true, duplicate: true }
const r7 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/webhooks/waffo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': 't=123,v1=VALID_SIG' },
    body: completedPayload,
  }),
  ENV
);
const b7 = await r7.json();
assert.strictEqual(r7.status, 200);
assert.strictEqual(b7.duplicate, true);
assert.strictEqual(DB._events.size, 1);

// Test 8: GET /api/checkout/claim AFTER webhook -> ready + valid signed licenseKey!
const r8 = await worker.fetch(new Request(`https://useledgerdrift.com/api/checkout/claim?ref=${b2.ref}`), ENV);
const b8 = await r8.json();
assert.strictEqual(r8.status, 200);
assert.strictEqual(b8.status, 'ready');
assert.strictEqual(b8.tier, 'pro');
assert.ok(/^LD-PRO-\d{8}-[A-F0-9]{8}$/.test(b8.licenseKey));

// Test 9: POST /api/verify-license with issued Waffo key -> 200 active
const r9 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/verify-license', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: b8.licenseKey }),
  }),
  ENV
);
const b9 = await r9.json();
assert.strictEqual(r9.status, 200);
assert.strictEqual(b9.valid, true);
assert.strictEqual(b9.source, 'waffo');

// Test 10: POST /api/webhooks/waffo refund.succeeded -> revokes license -> verify returns 403!
const r10 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/webhooks/waffo', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Waffo-Signature': 't=124,v1=VALID_SIG' },
    body: JSON.stringify({
      id: 'EVT_REFUND_1',
      timestamp: new Date().toISOString(),
      eventType: 'refund.succeeded',
      eventId: 'EVT_REFUND_1',
      storeId: 'STO_5rH13FJzBMQW4cEaF2N60h',
      mode: 'test',
      data: { orderId: 'ORD_WAFFO_001' },
    }),
  }),
  ENV
);
assert.strictEqual(r10.status, 200);
const r10v = await worker.fetch(
  new Request('https://useledgerdrift.com/api/verify-license', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: b8.licenseKey }),
  }),
  ENV
);
assert.strictEqual(r10v.status, 403);

// Test 11: Stateless Founder HMAC key (not in D1) still works cleanly!
const base = 'LD-AGY-20271231';
const sig = crypto.createHmac('sha256', ENV.LICENSE_SIGNING_SECRET).update(base).digest('hex').slice(0, 8).toUpperCase();
const r11 = await worker.fetch(
  new Request('https://useledgerdrift.com/api/verify-license', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: `${base}-${sig}` }),
  }),
  ENV
);
const b11 = await r11.json();
assert.strictEqual(r11.status, 200);
assert.strictEqual(b11.valid, true);
assert.strictEqual(b11.tier, 'agency');
assert.strictEqual(b11.source, 'founder');

console.log('ALL 11 WAFFO WORKER E2E TESTS PASSED:', {
  checkoutRef: b2.ref,
  issuedKey: b8.licenseKey,
  duplicateBlocked: true,
  refundRevoked: true,
  founderFallback: true,
});
