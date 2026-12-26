/**
 * UseLedgerDrift Cloudflare Worker — Static Assets + Waffo Pancake MoR Payments & License API
 * Store ID: STO_5rH13FJzBMQW4cEaF2N60h
 *
 * Strict Privacy Contract:
 * - Zero invoice rows, filenames, headers, or financial figures ever touch any /api/* route.
 * - /api/checkout/create only receives { plan, buyerEmail }.
 * - /api/webhooks/waffo verifies Waffo RSA-SHA256 raw-body signatures and persists idempotently in D1.
 * - /api/checkout/claim returns the newly issued signed License Key for a completed checkout ref.
 * - /api/verify-license only receives { key, instance }.
 */

import { WaffoPancake, verifyWebhook, WebhookEventType } from '@waffo/pancake-ts';

const DEFAULT_STORE_ID = 'STO_5rH13FJzBMQW4cEaF2N60h';

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function resolvePrivateKey(env) {
  if (env.WAFFO_PRIVATE_KEY && String(env.WAFFO_PRIVATE_KEY).trim()) {
    return String(env.WAFFO_PRIVATE_KEY).trim();
  }
  if (env.WAFFO_PRIVATE_KEY_BASE64 && String(env.WAFFO_PRIVATE_KEY_BASE64).trim()) {
    return atob(String(env.WAFFO_PRIVATE_KEY_BASE64).trim());
  }
  return '';
}

function createWaffoClient(env) {
  const merchantId = String(env.WAFFO_MERCHANT_ID || '').trim();
  const privateKey = resolvePrivateKey(env);
  if (!merchantId || !privateKey) return null;
  const opts = { merchantId, privateKey };
  if (env.WAFFO_BASE_URL && String(env.WAFFO_BASE_URL).trim()) {
    opts.baseUrl = String(env.WAFFO_BASE_URL).trim();
  }
  return new WaffoPancake(opts);
}

function getPlanProductMap(env) {
  return {
    pro30: String(env.WAFFO_PROD_PRO30 || '').trim(),
    pro365: String(env.WAFFO_PROD_PRO365 || '').trim(),
    agency: String(env.WAFFO_PROD_AGENCY || '').trim(),
  };
}

function getExpectedEnv(env) {
  return String(env.WAFFO_ENVIRONMENT || 'test').trim().toLowerCase() === 'prod' ? 'prod' : 'test';
}

function getExpectedStoreId(env) {
  return String(env.WAFFO_STORE_ID || DEFAULT_STORE_ID).trim();
}

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function issueSignedLicenseKey(tier, days, secret) {
  const code = tier === 'agency' ? 'AGY' : 'PRO';
  const expDate = new Date(Date.now() + days * 86400 * 1000);
  const ymd = expDate.toISOString().slice(0, 10).replace(/-/g, '');
  const base = `LD-${code}-${ymd}`;
  const sig = (await hmacHex(secret, base)).slice(0, 8).toUpperCase();
  return {
    licenseKey: `${base}-${sig}`,
    expiresAt: `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T23:59:59Z`,
  };
}

async function verifyFounderKey(rawKey, secret) {
  // Format: LD-PRO-YYYYMMDD-XXXXXXXX or LD-AGY-YYYYMMDD-XXXXXXXX
  const m = rawKey.match(/^LD-(PRO|AGY)-(\d{8})-([A-F0-9]{8})$/);
  if (!m || !secret) return null;
  const [, code, ymd, providedSig] = m;
  const expectedSig = (await hmacHex(secret, `LD-${code}-${ymd}`)).slice(0, 8).toUpperCase();
  if (providedSig !== expectedSig) return { valid: false, error: 'Invalid license signature.' };

  const expIso = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}T23:59:59Z`;
  const expMs = Date.parse(expIso);
  if (!isFinite(expMs) || Date.now() > expMs) {
    return { valid: false, error: `License key expired on ${expIso.slice(0, 10)}.` };
  }
  return {
    valid: true,
    tier: code === 'AGY' ? 'agency' : 'pro',
    expiresAt: expIso,
    source: 'founder',
  };
}

function inferPlanFromWebhookData(data) {
  const metaPlan = String((data && data.orderMetadata && data.orderMetadata.plan) || '').toLowerCase();
  if (metaPlan === 'agency') return { planKey: 'agency', tier: 'agency', days: 35 };
  if (metaPlan === 'pro365') return { planKey: 'pro365', tier: 'pro', days: 365 };
  if (metaPlan === 'pro30') return { planKey: 'pro30', tier: 'pro', days: 30 };

  const pname = String((data && data.productName) || '').toLowerCase();
  if (/agency|bookkeeper|firm/.test(pname)) return { planKey: 'agency', tier: 'agency', days: 35 };
  if (/annual|year/.test(pname)) return { planKey: 'pro365', tier: 'pro', days: 365 };
  return { planKey: 'pro30', tier: 'pro', days: 30 };
}

// ---- Route Handlers ----

function handleCheckoutConfig(env) {
  const hasCreds = Boolean(String(env.WAFFO_MERCHANT_ID || '').trim() && resolvePrivateKey(env));
  const map = getPlanProductMap(env);
  const plans = {
    pro30: Boolean(hasCreds && map.pro30),
    pro365: Boolean(hasCreds && map.pro365),
    agency: Boolean(hasCreds && map.agency),
  };
  return jsonRes({
    provider: 'waffo',
    storeId: getExpectedStoreId(env),
    mode: getExpectedEnv(env),
    ready: Boolean(plans.pro30 || plans.pro365 || plans.agency),
    plans,
  });
}

async function handleCheckoutCreate(request, env, origin) {
  let body;
  try {
    body = await request.json();
  } catch {
    return jsonRes({ error: 'Invalid JSON payload.' }, 400);
  }

  const plan = String((body && body.plan) || 'pro30').trim();
  const buyerEmail = String((body && body.buyerEmail) || '').trim();
  if (!['pro30', 'pro365', 'agency'].includes(plan)) {
    return jsonRes({ error: 'Invalid plan selected.' }, 400);
  }

  const client = createWaffoClient(env);
  const map = getPlanProductMap(env);
  const productId = map[plan];
  if (!client || !productId) {
    return jsonRes({ error: 'Waffo checkout is not yet configured for this plan.' }, 503);
  }

  const ref = 'LD-' + crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase();
  const successUrl = `${origin}/?waffo_paid=1&ref=${encodeURIComponent(ref)}&plan=${encodeURIComponent(plan)}`;

  try {
    const params = {
      productId,
      currency: 'USD',
      orderMerchantExternalId: ref,
      allowPromotionCodes: true,
      successUrl,
      metadata: { plan, ref },
    };
    if (buyerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(buyerEmail)) {
      params.buyerEmail = buyerEmail;
    }

    const session = await client.checkout.anonymous.create(params);
    return jsonRes({
      checkoutUrl: session.checkoutUrl,
      sessionId: session.sessionId,
      ref,
      mode: getExpectedEnv(env),
    });
  } catch (err) {
    const msg = (err && err.errors && err.errors[0] && err.errors[0].message) || (err && err.message) || 'Could not create Waffo checkout session.';
    return jsonRes({ error: msg }, 502);
  }
}

async function handleWaffoWebhook(request, env) {
  // Always read unmodified raw body before any JSON parsing (required for RSA-SHA256 signature verification)
  const rawBody = await request.text();
  const signature = request.headers.get('x-waffo-signature');
  if (!signature) {
    return jsonRes({ error: 'Missing X-Waffo-Signature header.' }, 401);
  }

  const expectedEnv = getExpectedEnv(env);
  const expectedStoreId = getExpectedStoreId(env);

  let event;
  try {
    event = verifyWebhook(rawBody, signature, { environment: expectedEnv });
  } catch {
    return jsonRes({ error: 'Invalid webhook signature.' }, 401);
  }

  if (event.storeId !== expectedStoreId || event.mode !== expectedEnv) {
    return jsonRes({ error: 'Store ID or environment mismatch.' }, 403);
  }

  if (!env.DB) {
    return jsonRes({ error: 'D1 database binding missing.' }, 500);
  }
  if (!env.LICENSE_SIGNING_SECRET) {
    return jsonRes({ error: 'LICENSE_SIGNING_SECRET missing.' }, 500);
  }

  const nowIso = new Date().toISOString();
  const data = event.data || {};
  const orderId = String(data.orderId || event.eventId || '');
  const checkoutRef = String(
    data.orderMerchantExternalId || (data.orderMetadata && data.orderMetadata.ref) || ''
  ).trim() || null;
  const buyerEmail = String(data.buyerEmail || '').trim().toLowerCase() || null;
  const productName = String(data.productName || '').trim() || null;

  // Fast idempotency check for already-committed deliveries
  const existingEvt = await env.DB.prepare(
    'SELECT id FROM waffo_webhook_events WHERE store_id = ? AND mode = ? AND event_type = ? AND event_id = ?'
  )
    .bind(event.storeId, event.mode, event.eventType, event.eventId)
    .first();

  if (existingEvt) {
    return jsonRes({ ok: true, duplicate: true });
  }

  const insertEventStmt = env.DB.prepare(
    'INSERT INTO waffo_webhook_events (store_id, mode, event_type, event_id, order_id, received_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(event.storeId, event.mode, event.eventType, event.eventId, orderId, nowIso);

  const stmts = [insertEventStmt];

  if (
    event.eventType === WebhookEventType.OrderCompleted ||
    event.eventType === WebhookEventType.SubscriptionActivated ||
    event.eventType === WebhookEventType.SubscriptionRenewed ||
    event.eventType === WebhookEventType.SubscriptionRecovered
  ) {
    const planInfo = inferPlanFromWebhookData(data);
    const issued = await issueSignedLicenseKey(planInfo.tier, planInfo.days, env.LICENSE_SIGNING_SECRET);

    stmts.push(
      env.DB.prepare(
        `INSERT INTO waffo_licenses (
          checkout_ref, order_id, store_id, mode, buyer_email, plan_key, tier,
          license_key, expires_at, status, product_name, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        ON CONFLICT(order_id) DO UPDATE SET
          expires_at = excluded.expires_at,
          license_key = excluded.license_key,
          status = 'active',
          updated_at = excluded.updated_at`
      ).bind(
        checkoutRef,
        orderId,
        event.storeId,
        event.mode,
        buyerEmail,
        planInfo.planKey,
        planInfo.tier,
        issued.licenseKey,
        issued.expiresAt,
        productName,
        nowIso,
        nowIso
      )
    );
  } else if (
    event.eventType === WebhookEventType.SubscriptionCanceled ||
    event.eventType === WebhookEventType.RefundSucceeded
  ) {
    const newStatus = event.eventType === WebhookEventType.RefundSucceeded ? 'refunded' : 'canceled';
    if (orderId) {
      stmts.push(
        env.DB.prepare(
          'UPDATE waffo_licenses SET status = ?, updated_at = ? WHERE order_id = ? AND store_id = ? AND mode = ?'
        ).bind(newStatus, nowIso, orderId, event.storeId, event.mode)
      );
    }
  }

  try {
    // Commit webhook event deduplication row + business license state atomically in one transaction
    await env.DB.batch(stmts);
    return jsonRes({ ok: true, eventType: event.eventType });
  } catch (err) {
    const msg = String((err && err.message) || '');
    if (/UNIQUE constraint failed/i.test(msg)) {
      return jsonRes({ ok: true, duplicate: true });
    }
    return jsonRes({ error: 'Storage error persisting webhook event.' }, 500);
  }
}

async function handleCheckoutClaim(url, env) {
  const ref = String(url.searchParams.get('ref') || '').trim();
  if (!ref || !/^LD-[A-F0-9]{8,24}$/i.test(ref)) {
    return jsonRes({ status: 'invalid', error: 'Invalid checkout reference.' }, 400);
  }
  if (!env.DB) {
    return jsonRes({ status: 'pending' });
  }

  const row = await env.DB.prepare(
    'SELECT license_key, tier, plan_key, expires_at, status, mode FROM waffo_licenses WHERE checkout_ref = ? AND store_id = ?'
  )
    .bind(ref, getExpectedStoreId(env))
    .first();

  if (!row) {
    return jsonRes({ status: 'pending' });
  }
  if (row.status !== 'active') {
    return jsonRes({ status: row.status, error: `Order status is ${row.status}.` }, 403);
  }

  return jsonRes({
    status: 'ready',
    licenseKey: row.license_key,
    tier: row.tier,
    planKey: row.plan_key,
    expiresAt: row.expires_at,
    mode: row.mode,
  });
}

async function handleVerifyLicense(request, env) {
  let payload;
  try {
    payload = await request.json();
  } catch {
    return jsonRes({ valid: false, error: 'Invalid JSON payload.' }, 400);
  }

  const rawKey = String((payload && payload.key) || '').trim().toUpperCase();
  if (!rawKey || rawKey.length < 8 || rawKey.length > 128) {
    return jsonRes({ valid: false, error: 'Please enter a valid license key.' }, 400);
  }

  // 1. Check D1 Waffo-issued license records first (enforces revocation on refunds/cancellations)
  if (env.DB) {
    const dbRow = await env.DB.prepare(
      'SELECT tier, expires_at, status, mode FROM waffo_licenses WHERE license_key = ?'
    )
      .bind(rawKey)
      .first();

    if (dbRow) {
      if (dbRow.status !== 'active') {
        return jsonRes(
          { valid: false, error: `This license key was ${dbRow.status}. Contact ethan@useledgerdrift.com if this is unexpected.` },
          403
        );
      }
      if (Date.parse(dbRow.expires_at) <= Date.now()) {
        return jsonRes({ valid: false, error: `License key expired on ${String(dbRow.expires_at).slice(0, 10)}.` }, 403);
      }
      return jsonRes({
        valid: true,
        tier: dbRow.tier,
        expiresAt: dbRow.expires_at,
        source: 'waffo',
        mode: dbRow.mode,
      });
    }
  }

  // 2. Fallback to stateless founder-issued HMAC keys (manual B2B invoice / pilot clients)
  if (/^LD-(PRO|AGY)-\d{8}-[A-F0-9]{8}$/.test(rawKey)) {
    if (!env.LICENSE_SIGNING_SECRET) {
      return jsonRes({ valid: false, error: 'License verifier not initialized. Contact ethan@useledgerdrift.com.' }, 503);
    }
    const founderRes = await verifyFounderKey(rawKey, env.LICENSE_SIGNING_SECRET);
    if (founderRes) return jsonRes(founderRes, founderRes.valid ? 200 : 403);
  }

  return jsonRes(
    {
      valid: false,
      error: 'Unrecognized license key. Double-check your key or email ethan@useledgerdrift.com for instant activation.',
    },
    403
  );
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/checkout/config') {
      if (request.method !== 'GET') return jsonRes({ error: 'Method not allowed.' }, 405);
      return handleCheckoutConfig(env);
    }

    if (url.pathname === '/api/checkout/create') {
      if (request.method !== 'POST') return jsonRes({ error: 'Method not allowed.' }, 405);
      return handleCheckoutCreate(request, env, url.origin);
    }

    if (url.pathname === '/api/checkout/claim') {
      if (request.method !== 'GET') return jsonRes({ error: 'Method not allowed.' }, 405);
      return handleCheckoutClaim(url, env);
    }

    if (url.pathname === '/api/webhooks/waffo') {
      if (request.method !== 'POST') return jsonRes({ error: 'Method not allowed.' }, 405);
      return handleWaffoWebhook(request, env);
    }

    if (url.pathname === '/api/verify-license') {
      if (request.method !== 'POST') return jsonRes({ valid: false, error: 'Method not allowed.' }, 405);
      return handleVerifyLicense(request, env);
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
