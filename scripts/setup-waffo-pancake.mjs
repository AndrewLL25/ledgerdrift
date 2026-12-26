#!/usr/bin/env node
/**
 * One-command Waffo Pancake Store Provisioning Script for UseLedgerDrift
 * Store ID: STO_5rH13FJzBMQW4cEaF2N60h
 *
 * Reads WAFFO_MERCHANT_ID and WAFFO_PRIVATE_KEY (or WAFFO_PRIVATE_KEY_BASE64) from
 * environment variables or a local gitignored `.env.waffo` file in repo root.
 *
 * Usage:
 *   npm install
 *   node scripts/setup-waffo-pancake.mjs          # Test/Sandbox products + test webhook
 *   node scripts/setup-waffo-pancake.mjs --prod   # Also publishes products to live + prod webhook
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { WaffoPancake, BillingPeriod, TaxCategory } from '@waffo/pancake-ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(__dirname, '..');
const envPath = path.join(repoRoot, '.env.waffo');

function loadEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const fileEnv = loadEnvFile(envPath);
const merchantId = (process.env.WAFFO_MERCHANT_ID || fileEnv.WAFFO_MERCHANT_ID || '').trim();
const privateKeyRaw = (process.env.WAFFO_PRIVATE_KEY || fileEnv.WAFFO_PRIVATE_KEY || '').trim();
const privateKeyB64 = (process.env.WAFFO_PRIVATE_KEY_BASE64 || fileEnv.WAFFO_PRIVATE_KEY_BASE64 || '').trim();

function findPemFileOnDisk(dir) {
  const explicitPath = (process.env.WAFFO_PRIVATE_KEY_PATH || fileEnv.WAFFO_PRIVATE_KEY_PATH || '').trim();
  if (explicitPath) {
    const resolved = path.isAbsolute(explicitPath) ? explicitPath : path.join(dir, explicitPath);
    if (fs.existsSync(resolved)) return resolved;
  }
  const direct = path.join(dir, 'private.pem');
  if (fs.existsSync(direct)) return direct;
  const candidates = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.pem'))
    .map((name) => {
      const full = path.join(dir, name);
      return { name, full, mtime: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => {
      const aWaffo = a.name.startsWith('waffo-private-key-') ? 1 : 0;
      const bWaffo = b.name.startsWith('waffo-private-key-') ? 1 : 0;
      if (aWaffo !== bWaffo) return bWaffo - aWaffo;
      return b.mtime - a.mtime;
    });
  return candidates.length > 0 ? candidates[0].full : '';
}

const pemFilePath = findPemFileOnDisk(repoRoot);
const pemFromDisk = pemFilePath ? fs.readFileSync(pemFilePath, 'utf8').trim() : '';
const privateKey = privateKeyRaw || (privateKeyB64 ? Buffer.from(privateKeyB64, 'base64').toString('utf8') : '') || pemFromDisk;
const storeId = (process.env.WAFFO_STORE_ID || fileEnv.WAFFO_STORE_ID || 'STO_5rH13FJzBMQW4cEaF2N60h').trim();
const isProd = process.argv.includes('--prod');

if (!merchantId || !privateKey) {
  console.error('Error: Missing WAFFO_MERCHANT_ID or WAFFO_PRIVATE_KEY.');
  console.error('Place your downloaded waffo-private-key-*.pem in /Users/ethan/ledgerdrift/ and put WAFFO_MERCHANT_ID=MER_... in .env.waffo.');
  process.exit(1);
}
if (!privateKeyRaw && !privateKeyB64 && pemFilePath) {
  console.log(`Loaded private key from ${path.basename(pemFilePath)}`);
}

const client = new WaffoPancake({ merchantId, privateKey });

const WEBHOOK_URL = 'https://useledgerdrift.com/api/webhooks/waffo';
const WEBHOOK_EVENTS = [
  'order.completed',
  'subscription.activated',
  'subscription.renewed',
  'subscription.recovered',
  'subscription.canceled',
  'refund.succeeded',
];

async function main() {
  console.log(`\nConnecting to Waffo Pancake for store ${storeId} (${isProd ? 'PRODUCTION' : 'TEST/SANDBOX'})...`);

  // 1. Verify store exists
  const storeRes = await client.graphql.query({
    query: `query { stores { id name status } }`,
  });
  const stores = (storeRes.data && storeRes.data.stores) || [];
  const targetStore = stores.find((s) => s.id === storeId);
  if (!targetStore) {
    console.warn(`Warning: Store ${storeId} not listed in current API key scope. Available stores:`, stores);
  } else {
    console.log(`Verified store: ${targetStore.name} (${targetStore.id}, status: ${targetStore.status})`);
  }

  // 2. Create 3 UseLedgerDrift products idempotently
  const { product: pro30 } = await client.onetimeProducts.create(
    {
      storeId,
      name: 'UseLedgerDrift Local Pro Pass (30-Day)',
      description: '30-day unlimited browser-local 3PL CSV/XLSX invoice audits, 17-col CSV, CFO PDF, dual-bucket dispute email & Amazon FBM VTR notices. Zero auto-renewal.',
      prices: {
        USD: { amount: '39.00', taxCategory: TaxCategory.Software },
      },
      successUrl: 'https://useledgerdrift.com/',
      metadata: { plan: 'pro30', days: '30' },
    },
    { idempotencyKey: `useledgerdrift-pro30-${storeId}` }
  );

  const { product: pro365 } = await client.onetimeProducts.create(
    {
      storeId,
      name: 'UseLedgerDrift Local Pro Annual',
      description: '365-day unlimited browser-local 3PL CSV/XLSX invoice audits, 17-col CSV, CFO PDF, dual-bucket dispute email & Amazon FBM VTR notices.',
      prices: {
        USD: { amount: '149.00', taxCategory: TaxCategory.Software },
      },
      successUrl: 'https://useledgerdrift.com/',
      metadata: { plan: 'pro365', days: '365' },
    },
    { idempotencyKey: `useledgerdrift-pro365-${storeId}` }
  );

  const { product: agency } = await client.subscriptionProducts.create(
    {
      storeId,
      name: 'UseLedgerDrift Agency / Bookkeeper Local Pack',
      description: 'Monthly unlimited-client browser-local 3PL invoice auditing for e-commerce accounting firms & fractional CFOs. Includes white-label CFO PDF & 24h custom header priority.',
      billingPeriod: BillingPeriod.Monthly,
      prices: {
        USD: { amount: '99.00', taxCategory: TaxCategory.SaaS },
      },
      successUrl: 'https://useledgerdrift.com/',
      metadata: { plan: 'agency', days: '35' },
    },
    { idempotencyKey: `useledgerdrift-agency-${storeId}` }
  );

  console.log('\nProducts ready:');
  console.log(`  WAFFO_PROD_PRO30  = ${pro30.id}`);
  console.log(`  WAFFO_PROD_PRO365 = ${pro365.id}`);
  console.log(`  WAFFO_PROD_AGENCY = ${agency.id}`);

  if (isProd) {
    console.log('\nPublishing products to PRODUCTION (one-way)...');
    await client.onetimeProducts.publish({ id: pro30.id });
    await client.onetimeProducts.publish({ id: pro365.id });
    await client.subscriptionProducts.publish({ id: agency.id });
    console.log('Published all 3 products to production.');
  }

  // 3. Register HTTPS Webhook
  console.log(`\nRegistering ${isProd ? 'PRODUCTION' : 'TEST'} webhook -> ${WEBHOOK_URL}...`);
  try {
    const wh = await client.webhooks.add({
      storeId,
      channel: 'http',
      url: WEBHOOK_URL,
      events: WEBHOOK_EVENTS,
      testMode: !isProd,
    });
    console.log('Webhook registered:', wh);
  } catch (err) {
    console.warn('Webhook registration notice (may already exist):', err && err.message ? err.message : err);
  }

  // 4. Auto-update wrangler.jsonc vars with the 3 created Product IDs
  const wranglerPath = path.join(repoRoot, 'wrangler.jsonc');
  if (fs.existsSync(wranglerPath)) {
    const wr = JSON.parse(fs.readFileSync(wranglerPath, 'utf8'));
    wr.vars = Object.assign({}, wr.vars, {
      WAFFO_STORE_ID: storeId,
      WAFFO_ENVIRONMENT: isProd ? 'prod' : 'test',
      WAFFO_PROD_PRO30: pro30.id,
      WAFFO_PROD_PRO365: pro365.id,
      WAFFO_PROD_AGENCY: agency.id,
    });
    fs.writeFileSync(wranglerPath, JSON.stringify(wr, null, 2) + '\n', 'utf8');
    console.log('\nUpdated wrangler.jsonc automatically with all 3 Product IDs!');
  }

  console.log('\nFinal config written to wrangler.jsonc:');
  console.log(
    JSON.stringify(
      {
        WAFFO_STORE_ID: storeId,
        WAFFO_ENVIRONMENT: isProd ? 'prod' : 'test',
        WAFFO_PROD_PRO30: pro30.id,
        WAFFO_PROD_PRO365: pro365.id,
        WAFFO_PROD_AGENCY: agency.id,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error('Setup failed:', err);
  process.exit(1);
});
