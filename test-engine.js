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
  storage_penalty_fee: 'Storage Penalty / Minimum Fee',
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

// 7. Verify ShipBob 10-col (Fee Type vs Transaction Type + Credit sign), Flexport, ShipHero, Extensiv, Red Stag
const sb10CSV = [
  'Transaction ID,Invoice Date,Invoice Type,Transaction Type,Fee Type,Store Order ID,Tracking Number,Billed Weight,Charge For Date,Amount',
  'TX-1,2026-12-01,Additional Fees,Charge,Per Pick Fee,SB-101,1Z999AA10123456784,1.5,2026-11-30,2.50',
  'TX-2,2026-12-01,Shipping,Charge,Shipping Correction Surcharge,SB-101,1Z999AA10123456784,3.0,2026-11-30,14.20',
  'TX-3,2026-12-02,Credits,Credit,Per Pick Fee,SB-101,1Z999AA10123456784,1.5,2026-11-30,12.50',
].join('\n');
const sb10Parsed = eng.parseCSV(sb10CSV);
const sb10Det = eng.detectColumns(sb10Parsed.headers);
assert.strictEqual(sb10Det.preset, 'ShipBob Transactions Export (10-Col)', 'ShipBob 10-col preset');
assert.strictEqual(sb10Det.mapping.feeType, 'Fee Type', 'ShipBob 10-col picks Fee Type over Transaction Type');
assert.strictEqual(sb10Det.mapping.orderId, 'Store Order ID', 'ShipBob 10-col Store Order ID');
const sb10Audit = eng.runAudit(sb10Parsed.rows, sb10Det.mapping, eng.DEFAULT_RATE_CARD);
assert.strictEqual(sb10Audit.summary.totalCredits, 12.5, 'Positive Credit row normalized to totalCredits');
assert.strictEqual(sb10Audit.summary.recoverableTotal, 14.2, 'Only Shipping Correction Surcharge flagged');

const flexCSV = [
  'Invoice Number,Charge Category,Charge Description,DSKU,MSKU,Order ID,QTY,Shipping weight (lbs),Service Level,Charged Date,Amount',
  'FLX-9001,STORAGE,Minimum Storage Charge per DSKU,D12345678901,SKU-A,,1,0,Standard,2026-12-01,3.10',
  'FLX-9001,STORAGE,Reserve Storage,D12345678901,SKU-A,,1,0,Standard,2026-12-01,15.00',
].join('\n');
const flexParsed = eng.parseCSV(flexCSV);
const flexDet = eng.detectColumns(flexParsed.headers);
assert.strictEqual(flexDet.preset, 'Flexport Fulfillment Export', 'Flexport preset');
assert.strictEqual(flexDet.mapping.feeType, 'Charge Description', 'Flexport Charge Description');
assert.strictEqual(flexDet.mapping.invoiceId, 'Invoice Number', 'Flexport Invoice Number');
assert.strictEqual(flexDet.mapping.carrier, 'Service Level', 'Flexport Service Level');
assert.strictEqual(eng.classifyFee('Reserve Storage').canonical, 'Storage (Pallet / Bin)', 'Reserve Storage stays Storage');
assert.strictEqual(eng.classifyFee('Minimum Storage Charge per DSKU').canonical, 'Storage Penalty / Minimum Fee', 'DSKU minimum caught as penalty');

const shDet = eng.detectColumns(['bill_id','bill_status','bill_profile_name','bill_customer_name','bill_amount','bill_billing_period_start','bill_billing_period_end','tracking_number','carrier','service_level','billed_weight','zone','base_charge','surcharges','total_cost','description']);
assert.strictEqual(shDet.preset, 'ShipHero Billing Export', 'ShipHero preset');
assert.strictEqual(shDet.mapping.invoiceId, 'bill_id', 'ShipHero bill_id');
assert.strictEqual(shDet.mapping.amount, 'total_cost', 'ShipHero total_cost');
assert.strictEqual(shDet.mapping.carrier, 'carrier', 'ShipHero carrier');

const extDet = eng.detectColumns(['InvoiceNumber','InvoiceDate','LineNo','ChargeCode','Description','Quantity','Rate','ExtAmount','OrderNo','ReceiptNo','SKU','PalletCount','StorageDays']);
assert.strictEqual(extDet.preset, 'Extensiv (3PL Central) Export', 'Extensiv preset');
assert.strictEqual(extDet.mapping.feeType, 'ChargeCode', 'Extensiv ChargeCode');
assert.strictEqual(extDet.mapping.amount, 'ExtAmount', 'Extensiv ExtAmount');
assert.strictEqual(extDet.mapping.orderId, 'OrderNo', 'Extensiv OrderNo');

const rsDet = eng.detectColumns(['ClientReferenceID','OrderNumber','TrackingNumber','SKU','FeeType','Weight','Length','Width','Height','CubicFeet','UnitCost','QuantityBilled','TotalCharge','OrderDate','ShipDate','BillingPeriod']);
assert.strictEqual(rsDet.preset, 'Red Stag Fulfillment Export', 'Red Stag preset');
assert.strictEqual(rsDet.mapping.feeType, 'FeeType', 'Red Stag FeeType');
assert.strictEqual(rsDet.mapping.amount, 'TotalCharge', 'Red Stag TotalCharge');
assert.strictEqual(rsDet.mapping.orderId, 'OrderNumber', 'Red Stag OrderNumber');
assert.strictEqual(rsDet.mapping.quantity, 'QuantityBilled', 'Red Stag QuantityBilled');

// 8. Verify Mintsoft, Packiyo, Logiwa, Infoplus WMS headers & single-month WMS data-sync / Project Management interception
const msDet = eng.detectColumns(['Client','Order Number','Consignment Number','Despatch Date','Courier Name','Charge Description','Quantity','Cost Price','Sales Price','Invoice Reference']);
assert.strictEqual(msDet.preset, 'Access Mintsoft Export', 'Mintsoft preset');
assert.strictEqual(msDet.mapping.date, 'Despatch Date', 'Mintsoft Despatch Date');
assert.strictEqual(msDet.mapping.tracking, 'Consignment Number', 'Mintsoft Consignment Number');
assert.strictEqual(msDet.mapping.amount, 'Sales Price', 'Mintsoft picks Sales Price over Cost Price');
assert.strictEqual(msDet.mapping.invoiceId, 'Invoice Reference', 'Mintsoft Invoice Reference');
assert.strictEqual(msDet.mapping.carrier, 'Courier Name', 'Mintsoft Courier Name');

const pkDet = eng.detectColumns(['Client Name','Invoice Number','Invoice Date','Activity Type','Reference ID','SKU','Quantity','Rate','Line Total','Currency']);
assert.strictEqual(pkDet.preset, 'Packiyo WMS Export', 'Packiyo preset');
assert.strictEqual(pkDet.mapping.feeType, 'Activity Type', 'Packiyo Activity Type');
assert.strictEqual(pkDet.mapping.amount, 'Line Total', 'Packiyo Line Total');
assert.strictEqual(pkDet.mapping.orderId, 'Reference ID', 'Packiyo Reference ID');

const lgDet = eng.detectColumns(['ClientCode','InvoiceNumber','BillingPeriodStartDate','BillingPeriodEndDate','TransactionType','ServiceCategory','ReferenceDocument','ItemSKU','Quantity','UOM','UnitRate','TotalAmount']);
assert.strictEqual(lgDet.preset, 'Logiwa 3PL Export', 'Logiwa preset');
assert.strictEqual(lgDet.mapping.orderId, 'ReferenceDocument', 'Logiwa ReferenceDocument');
assert.strictEqual(lgDet.mapping.amount, 'TotalAmount', 'Logiwa TotalAmount');

const ipDet = eng.detectColumns(['InvoiceWorksheetNo','BillingRuleName','BillingCode','ActivitySource','OrderNo','TrackingNumber','Quantity','ExtendedCharge']);
assert.strictEqual(ipDet.preset, 'Infoplus WMS Export', 'Infoplus preset');
assert.strictEqual(ipDet.mapping.invoiceId, 'InvoiceWorksheetNo', 'Infoplus InvoiceWorksheetNo');
assert.strictEqual(ipDet.mapping.feeType, 'BillingRuleName', 'Infoplus BillingRuleName');
assert.strictEqual(ipDet.mapping.amount, 'ExtendedCharge', 'Infoplus ExtendedCharge');

const wmsPenaltyCSV = [
  'Invoice Number,Despatch Date,Order Number,Consignment Number,Courier Name,Charge Description,Quantity,Sales Price',
  'INV-UK-1,2026-12-22,ORD-901,1Z999AA10123456784,UPS,Missing PLD Fee,1,5.10',
  'INV-UK-1,2026-12-22,ORD-902,784910293847,FedEx,Payer Rebilling Fee,1,27.00',
  'INV-UK-1,2026-12-22,,,,Project Management,10,590.00',
  'INV-UK-1,2026-12-22,,,,Peak Storage Surcharge,1,450.00',
].join('\n');
const wpParsed = eng.parseCSV(wmsPenaltyCSV);
const wpAudit = eng.runAudit(wpParsed.rows, eng.detectColumns(wpParsed.headers).mapping, eng.DEFAULT_RATE_CARD);
assert.strictEqual(wpAudit.flags.length, 4, 'All 4 WMS/storage/labor penalties flagged on single-month bill');
assert.strictEqual(wpAudit.summary.recoverableTotal, 1072.1, 'Exact penny total $1072.10');

console.log(`PASS: ${aliasCount} FEE_ALIASES verified, ShipBob ($871.07) & Regional ($369.49) zero-regression, 10-3PL/WMS presets & VTR compliance OK.`);
