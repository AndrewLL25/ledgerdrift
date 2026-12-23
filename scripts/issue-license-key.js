#!/usr/bin/env node
'use strict';

/**
 * Founder utility to generate signed offline-verifiable UseLedgerDrift License Keys.
 * Usage:
 *   LICENSE_SIGNING_SECRET="your-secret" node scripts/issue-license-key.js PRO 30
 *   LICENSE_SIGNING_SECRET="your-secret" node scripts/issue-license-key.js PRO 365
 *   LICENSE_SIGNING_SECRET="your-secret" node scripts/issue-license-key.js AGY 30
 */

const crypto = require('crypto');

const secret = process.env.LICENSE_SIGNING_SECRET;
const tier = (process.argv[2] || 'PRO').toUpperCase();
const days = parseInt(process.argv[3] || '30', 10);

if (!secret) {
  console.error('Error: Set LICENSE_SIGNING_SECRET environment variable first.');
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
