/**
 * UseLedgerDrift Cloudflare Worker — Static Assets + Minimal License Key Verifier
 * Privacy Contract: /api/verify-license ONLY receives { key, instance }.
 * Zero invoice rows, filenames, headers, or financial figures ever hit this Worker.
 */

const JSON_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
};

function jsonRes(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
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

async function verifyCreemKey(rawKey, instance, apiKey) {
  if (!apiKey) return null;
  try {
    const res = await fetch('https://api.creem.io/v1/licenses/activate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
      },
      body: JSON.stringify({
        key: rawKey,
        instance_name: instance || 'browser',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && (data.status === 'active' || data.id || data.valid)) {
      const expiresAt = data.expires_at || new Date(Date.now() + 30 * 86400 * 1000).toISOString();
      const prodName = String((data.product && data.product.name) || '').toLowerCase();
      return {
        valid: true,
        tier: /agency|bookkeeper|firm/i.test(prodName) ? 'agency' : 'pro',
        expiresAt,
        source: 'creem',
      };
    }
    return { valid: false, error: data.message || 'License key could not be verified.' };
  } catch {
    return { valid: false, error: 'License verification service temporarily unreachable.' };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === '/api/verify-license') {
      if (request.method !== 'POST') {
        return jsonRes({ valid: false, error: 'Method not allowed.' }, 405);
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonRes({ valid: false, error: 'Invalid JSON payload.' }, 400);
      }

      const rawKey = String((payload && payload.key) || '').trim().toUpperCase();
      const instance = String((payload && payload.instance) || 'browser').slice(0, 64);

      if (!rawKey || rawKey.length < 8 || rawKey.length > 128) {
        return jsonRes({ valid: false, error: 'Please enter a valid license key.' }, 400);
      }

      // 1. Check founder-issued HMAC keys first (supports immediate Payoneer/B2B invoice clients)
      if (/^LD-(PRO|AGY)-\d{8}-[A-F0-9]{8}$/.test(rawKey)) {
        if (!env.LICENSE_SIGNING_SECRET) {
          return jsonRes({ valid: false, error: 'License verifier not yet initialized. Contact ethan@useledgerdrift.com.' }, 503);
        }
        const founderRes = await verifyFounderKey(rawKey, env.LICENSE_SIGNING_SECRET);
        if (founderRes) return jsonRes(founderRes, founderRes.valid ? 200 : 403);
      }

      // 2. Check Creem.io live License Key API if configured
      if (env.CREEM_API_KEY) {
        const creemRes = await verifyCreemKey(rawKey, instance, env.CREEM_API_KEY);
        if (creemRes) return jsonRes(creemRes, creemRes.valid ? 200 : 403);
      }

      return jsonRes(
        {
          valid: false,
          error: 'Unrecognized license key. Double-check your key or email ethan@useledgerdrift.com for instant activation.',
        },
        403
      );
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not Found', { status: 404 });
  },
};
