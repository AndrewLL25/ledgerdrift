#!/usr/bin/env node
'use strict';

/**
 * Founder utility to generate signed offline-verifiable UseLedgerDrift License Keys.
 * Reads LICENSE_SIGNING_SECRET from environment or local ignored .env.license file.
 * Usage:
 *   node scripts/issue-license-key.js PRO 30
 *   node scripts/issue-license-key.js PRO 365
 *   node scripts/issue-license-key.js AGY 30
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let secret = process.env.LICENSE_SIGNING_SECRET;
if (!secret) {
  const envPath = path.join(__dirname, '..', '.env.license');
  if (fs.existsSync(envPath)) {
    const raw = fs.readFileSync(envPath, 'utf8');
    const m = raw.match(/^LICENSE_SIGNING_SECRET=(.+)$/m);
    if (m) secret = m[1].trim().replace(/^["']|["']$/g, '');
  }
}

const tier = (process.argv[2] || 'PRO').toUpperCase();
const days = parseInt(process.argv[3] || '30', 10);

if (!secret) {
  console.error('Error: Set LICENSE_SIGNING_SECRET env var or create .env.license in repo root.');
  process.exit(1);
}
if (!['PRO', 'AGY'].includes(tier)) {
  console.error('Error: Tier must be PRO or AGY.');
  process.exit(1);
}
if (!isFinite(days) || days < 1 || days > 1095) {
  console.error('Error: Days must be between 1 and 1095.');
  process.exit(1);
}

const exp = new Date(Date.now() + days * 86400 * 1000);
const ymd = exp.toISOString().slice(0, 10).replace(/-/g, '');
const base = `LD-${tier}-${ymd}`;
const sig = crypto.createHmac('sha256', secret).update(base).digest('hex').slice(0, 8).toUpperCase();
const key = `${base}-${sig}`;

console.log(`Tier:    ${tier === 'AGY' ? 'Agency / Bookkeeper Local Pack' : 'Local Pro Pass'}`);
console.log(`Expires: ${exp.toISOString().slice(0, 10)} (${days} days)`);
console.log(`Key:     ${key}`);
