#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const eng = require(path.join(__dirname, 'engine.js'));

const expectedMap = {
  peak_demand_surcharge: 'Peak / Demand Surcharge',
  fuel_surcharge: 'Fuel / Energy Surcharge',
  admin_tech_fee: 'Account / Tech / Admin Fee',
  compliance_exception_fee: 'Compliance / Exception Fee',
  carrier_misc_surcharge: 'Carrier Surcharge / Adjustment',
};

// 1. Verify every alias in FEE_ALIASES maps to its expected canonical bucket
assert.ok(eng.FEE_ALIASES, 'FEE_ALIASES must be exported from engine.js');
let aliasCount = 0;
for (const [group, list] of Object.entries(eng.FEE_ALIASES)) {
  const expectedCanonical = expectedMap[group];
  assert.ok(expectedCanonical, `Unknown FEE_ALIASES group: ${group}`);
  for (const raw of list) {
    for (const variant of [raw, raw.toUpperCase(), `  ${raw.replace(/ /g, '  ')}  `]) {
      const res = eng.classifyFee(variant);
      assert.strictEqual(
        res.canonical,
        expectedCanonical,
        `Alias "${variant}" mapped to "${res.canonical}", expected "${expectedCanonical}"`
      );
    }
    aliasCount++;
  }
}

// 2. Verify ShipBob 3-month sample dataset exact reconciliation
const sbParsed = eng.parseCSV(eng.buildShipBobSampleCSV());
const sbCol = eng.detectColumns(sbParsed.headers).mapping;
const sbAudit = eng.runAudit(sbParsed.rows, sbCol, eng.DEFAULT_RATE_CARD);
const sbRuleSum = Math.round(sbAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
assert.strictEqual(sbAudit.summary.totalRows, 486, 'ShipBob row count');
assert.strictEqual(sbAudit.summary.totalSpend, 3994.34, 'ShipBob total spend');
assert.strictEqual(sbAudit.summary.recoverableTotal, 871.07, 'ShipBob recoverable total');
assert.strictEqual(sbRuleSum, sbAudit.summary.recoverableTotal, 'ShipBob penny reconciliation');

// 3. Verify Regional 3PL sample dataset exact reconciliation
const regParsed = eng.parseCSV(eng.buildRegional3PLSampleCSV());
const regCol = eng.detectColumns(regParsed.headers).mapping;
const regAudit = eng.runAudit(regParsed.rows, regCol, eng.DEFAULT_RATE_CARD);
const regRuleSum = Math.round(regAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
assert.strictEqual(regAudit.summary.totalRows, 210, 'Regional row count');
assert.strictEqual(regAudit.summary.totalSpend, 1558.35, 'Regional total spend');
assert.strictEqual(regAudit.summary.recoverableTotal, 369.49, 'Regional recoverable total');
assert.strictEqual(regRuleSum, regAudit.summary.recoverableTotal, 'Regional penny reconciliation');

// 4. Verify renamed surcharge drift & uncontracted compliance/admin detection
const syntheticCSV = [
  'Invoice ID,Transaction Date,Order ID,Tracking Number,Fulfillment Center,Transaction Type,Quantity,Invoice Amount',
  'INV-1,2026-10-05,ORD-1,TRK1,Dallas,Peak Season Surcharge,1,1.10',
  'INV-1,2026-10-05,ORD-1,TRK1,Dallas,Fuel Adj,1,0.95',
  'INV-1,2026-10-05,ORD-1,TRK1,Dallas,Protected Delivery,1,4.00',
  'INV-2,2026-11-05,ORD-2,TRK2,Dallas,Origin Demand Fee,1,1.85',
  'INV-2,2026-11-05,ORD-2,TRK2,Dallas,Carbon Adjustment,1,1.60',
  'INV-2,2026-11-05,ORD-2,TRK2,Dallas,Protected Delivery PIN,1,5.50',
  'INV-2,2026-11-28,,,Dallas,Label Reorientation Fee,1,85.00',
  'INV-2,2026-11-28,,,Dallas,ASN Mismatch Fee,1,125.00',
  'INV-2,2026-11-28,,,Dallas,Operational Surcharge,1,45.00',
  'INV-2,2026-11-28,,,Dallas,Handling Adjustment,1,60.00',
].join('\n');

const synParsed = eng.parseCSV(syntheticCSV);
const synAudit = eng.runAudit(synParsed.rows, eng.detectColumns(synParsed.headers).mapping, eng.DEFAULT_RATE_CARD);
const synRuleSum = Math.round(synAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
assert.strictEqual(synRuleSum, synAudit.summary.recoverableTotal, 'Synthetic penny reconciliation');
assert.strictEqual(synAudit.renamedAlerts.length, 3, 'Expected 3 renamed-fee alerts');

console.log(`PASS: ${aliasCount} FEE_ALIASES verified, ShipBob ($871.07) & Regional ($369.49) zero-regression, renamed drift OK.`);
