#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const eng = require(path.join(__dirname, 'engine.js'));

const expectedMap = {
  peak_demand_surcharge: 'Peak / Demand Surcharge',
  fuel_surcharge: 'Fuel / Energy Surcharge',
  payment_card_surcharge: 'Payment / Card Surcharge',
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

// 5. Verify ShipMonk Official 12-column CSV auto-detection & 2026-2027 surcharge drift
const shipMonkCSV = [
  'Category,Subcategory,Transaction,Reference,Tracking Number,Quantity,Unit price,Total price,Date,Description,Warehouse,Store',
  'Orders,Pick & Pack,TX-1001,SM-5001,1Z888A01,1,2.50,2.50,2026-11-10,Standard DTC order,PA-East,Main Shopify',
  'Shipping,Transportation-Related Price Adjustment,TX-1002,SM-5001,1Z888A01,1,0.90,0.90,2026-11-10,USPS temporary fuel adjustment,PA-East,Main Shopify',
  'Shipping,Peak Season Surcharge,TX-1003,SM-5001,1Z888A01,1,1.25,1.25,2026-11-10,Holiday carrier peak,PA-East,Main Shopify',
  'Orders,Pick & Pack,TX-2001,SM-5002,1Z888B02,1,2.50,2.50,2026-12-22,Standard DTC order,PA-East,Main Shopify',
  'Shipping,Outsourced Fuel Surcharge,TX-2002,SM-5002,1Z888B02,1,1.55,1.55,2026-12-22,Carrier fuel pass-through,PA-East,Main Shopify',
  'Shipping,AHS Peak Season,TX-2003,SM-5002,1Z888B02,1,2.10,2.10,2026-12-22,UPS 50 lb AHS peak,PA-East,Main Shopify',
  'Shipping,Period Shipping Adjustments,TX-2004,SM-5002,1Z888B02,1,18.40,18.40,2026-12-28,Retroactive DIM re-weigh,PA-East,Main Shopify',
  'Special Projects,Special Project Fee,TX-2005,ASN-901,,1,75.00,75.00,2026-12-28,Manual pallet relabeling,PA-East,Main Shopify',
  'Admin,Credit Card Processing Fee,TX-2006,,,1,42.50,42.50,2026-12-30,3% card fee,PA-East,Main Shopify',
  'Admin,Monthly Minimum Fee,TX-2007,,,1,150.00,150.00,2026-12-30,Volume shortfall charge,PA-East,Main Shopify',
].join('\n');

const smParsed = eng.parseCSV(shipMonkCSV);
const smDetected = eng.detectColumns(smParsed.headers);
assert.strictEqual(smDetected.preset, 'ShipMonk Official Billing Export', 'ShipMonk preset detection');
assert.strictEqual(smDetected.mapping.feeType, 'Subcategory', 'ShipMonk feeType column');
assert.strictEqual(smDetected.mapping.amount, 'Total price', 'ShipMonk amount column');
assert.strictEqual(smDetected.mapping.orderId, 'Reference', 'ShipMonk orderId column');
assert.strictEqual(smDetected.mapping.tracking, 'Tracking Number', 'ShipMonk tracking column');
assert.strictEqual(smDetected.mapping.date, 'Date', 'ShipMonk date column');
assert.strictEqual(smDetected.mapping.quantity, 'Quantity', 'ShipMonk quantity column');
assert.strictEqual(smDetected.mapping.warehouse, 'Warehouse', 'ShipMonk warehouse column');
assert.strictEqual(smDetected.mapping.notes, 'Description', 'ShipMonk notes column');

const smAudit = eng.runAudit(smParsed.rows, smDetected.mapping, eng.DEFAULT_RATE_CARD);
const smRuleSum = Math.round(smAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
assert.strictEqual(smRuleSum, smAudit.summary.recoverableTotal, 'ShipMonk penny reconciliation');
assert.strictEqual(smAudit.renamedAlerts.length, 2, 'Expected 2 ShipMonk renamed-fee alerts (Fuel + Peak)');

// 6. Verify #46 Amazon / Walmart FBM Carrier VTR Compliance Audit
assert.strictEqual(sbAudit.vtrCompliance.status, 'safe', 'ShipBob sample should pass VTR');
assert.strictEqual(sbAudit.vtrCompliance.vtrPct, 100, 'ShipBob sample VTR should be 100%');
assert.strictEqual(regAudit.vtrCompliance.status, 'safe', 'Regional sample should pass VTR');

const vtrCSV = [
  'Invoice ID,Transaction Date,Order ID,Tracking Number,Carrier,Transaction Type,Quantity,Invoice Amount',
  'INV-1,2026-11-10,AMZ-1,1Z999AA10123456784,UPS Ground,Shipping,1,9.50',
  'INV-1,2026-11-10,AMZ-2,9400111899223344556677,USPS Ground Advantage,Shipping,1,6.20',
  'INV-1,2026-11-11,AMZ-3,UUS55A987654321,UniUni,Shipping,1,5.10',
  'INV-1,2026-11-11,AMZ-4,GFUS1234567890,GOFO Express,Shipping,1,5.40',
  'INV-1,2026-11-12,AMZ-5,,UPS Ground,Shipping,1,9.10',
  'INV-1,2026-11-12,AMZ-6,SPX9988776655,SpeedX,Shipping,1,5.30',
].join('\n');

const vtrParsed = eng.parseCSV(vtrCSV);
const vtrCol = eng.detectColumns(vtrParsed.headers).mapping;
assert.strictEqual(vtrCol.carrier, 'Carrier', 'Carrier column auto-detected');
const vtrAudit = eng.runAudit(vtrParsed.rows, vtrCol, eng.DEFAULT_RATE_CARD);
assert.strictEqual(vtrAudit.vtrCompliance.checkedShipments, 6, 'Checked 6 shipments');
assert.strictEqual(vtrAudit.vtrCompliance.approvedCount, 2, 'Only UPS + USPS approved');
assert.strictEqual(vtrAudit.vtrCompliance.riskCount, 4, '3 unapproved carriers + 1 missing tracking');
assert.strictEqual(vtrAudit.vtrCompliance.status, 'critical', '33.3% VTR must be critical');
const vtrNotice = eng.generateVTRNotice(vtrAudit.vtrCompliance, { providerName: 'ShipBob Support', brandName: 'TestBrand' });
assert.ok(vtrNotice.includes('UniUni') && vtrNotice.includes('MISSING_TRACKING'), 'VTR notice lists flagged shipments');

console.log(`PASS: ${aliasCount} FEE_ALIASES verified, ShipBob ($871.07) & Regional ($369.49) zero-regression, ShipMonk 12-col & VTR compliance (4/6 risks caught) OK.`);
