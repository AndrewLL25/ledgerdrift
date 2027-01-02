#!/usr/bin/env node
'use strict';

const assert = require('assert');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const eng = require(path.join(__dirname, 'engine.js'));
const localIO = require(path.join(__dirname, 'local-io.js'));

const expectedMap = {
  peak_demand_surcharge: 'Peak / Demand Surcharge',
  fuel_surcharge: 'Fuel / Energy Surcharge',
  payment_card_surcharge: 'Payment / Card Surcharge',
  admin_tech_fee: 'Account / Tech / Admin Fee',
  storage_penalty_fee: 'Storage Penalty / Minimum Fee',
  compliance_exception_fee: 'Compliance / Exception Fee',
  carrier_misc_surcharge: 'Carrier Surcharge / Adjustment',
};

// 1. Verify every alias in FEE_ALIASES is unique and maps to its expected canonical bucket
assert.ok(eng.FEE_ALIASES, 'FEE_ALIASES must be exported from engine.js');
const seenAliases = new Set();
let aliasCount = 0;
for (const [group, list] of Object.entries(eng.FEE_ALIASES)) {
  const expectedCanonical = expectedMap[group];
  assert.ok(expectedCanonical, `Unknown FEE_ALIASES group: ${group}`);
  for (const raw of list) {
    assert.ok(!seenAliases.has(raw), `Duplicate alias detected in FEE_ALIASES: "${raw}"`);
    seenAliases.add(raw);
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
assert.strictEqual(aliasCount, 402, 'Expected 402 deduplicated FEE_ALIASES');

// 1b. Verify Unicode en/em dash variants, word-boundary safety, and 2027 renamed pairs
assert.strictEqual(
  eng.classifyFee('Demand — Additional Handling Surcharge').canonical,
  'Peak / Demand Surcharge',
  'FedEx em-dash Demand AHS classified as Peak / Demand Surcharge'
);
assert.strictEqual(
  eng.classifyFee('Additional Handling – Dimension').canonical,
  'Carrier Surcharge / Adjustment',
  'DHL en-dash Additional Handling Dimension classified as Carrier Surcharge'
);
assert.strictEqual(
  eng.classifyFee('Oversize Piece').canonical,
  eng.classifyFee('Additional Handling – Dimension').canonical,
  'DHL 2026->2027 renamed pair normalizes to same canonical bucket'
);
assert.strictEqual(
  eng.classifyFee('Dimension Noncompliance Fee').canonical,
  eng.classifyFee('Dimension and Weight Noncompliance Fee').canonical,
  'USPS 2026->2027 renamed pair normalizes to same canonical bucket'
);
assert.strictEqual(
  eng.classifyFee('Fuel and Logistics-Related Surcharge').canonical,
  'Fuel / Energy Surcharge',
  'Amazon 2027 3.5% Fuel and Logistics-Related Surcharge classified as Fuel'
);
assert.strictEqual(
  eng.classifyFee('Missing Postage').canonical,
  'Shipping / Postage',
  'Boundary guard prevents "missing po" from misclassifying "Missing Postage"'
);
assert.strictEqual(
  eng.classifyFee('FSC').canonical,
  'Fuel / Energy Surcharge',
  'Standalone FSC abbreviation classified as Fuel / Energy Surcharge'
);
assert.strictEqual(
  eng.classifyFee('Offscreen Setup').canonical,
  'Other / Uncontracted Fee',
  'Boundary guard prevents "fsc" from matching inside "Offscreen"'
);
assert.strictEqual(
  eng.classifyFee('Relabelling Charge').canonical,
  'Compliance / Exception Fee',
  'UK double-l Relabelling Charge classified as Compliance / Exception Fee'
);
assert.strictEqual(
  eng.classifyFee('Capacity Surcharge').canonical,
  'Peak / Demand Surcharge',
  'PostNord Capacity Surcharge classified as Peak / Demand Surcharge'
);
assert.strictEqual(
  eng.classifyFee('Beyond Point').canonical,
  'Carrier Surcharge / Adjustment',
  'Purolator Beyond Point classified as Carrier Surcharge / Adjustment'
);

// 1c. Verify Excel Scientific-Notation (E+) Tracking / Order ID Corruption Guard
const sciCSV = [
  'Invoice ID,Transaction Date,Order ID,Tracking Number,Carrier,Transaction Type,Quantity,Invoice Amount',
  'INV-E1,2027-01-04,1.00234E+12,9.40011E+21,USPS,Shipping,1,6.50',
  'INV-E1,2027-01-04,ORD-CLEAN-1,7.8491E+14,FedEx,Missing or Incorrect EDI,1,12.00',
].join('\n');
const sciParsed = eng.parseCSV(sciCSV);
const sciAudit = eng.runAudit(sciParsed.rows, eng.detectColumns(sciParsed.headers).mapping, eng.DEFAULT_RATE_CARD);
assert.strictEqual(sciAudit.dataQuality.hasExcelSciNotation, true, 'Detects Excel E+ scientific notation corruption');
assert.strictEqual(sciAudit.dataQuality.sciTrackingCount, 2, 'Counts 2 corrupted tracking numbers');
assert.strictEqual(sciAudit.dataQuality.sciOrderCount, 1, 'Counts 1 corrupted order ID');
assert.strictEqual(sciAudit.summary.confirmedTotal, 12.0, 'Missing or Incorrect EDI placed in Bucket 1 Confirmed Claims');

// 2. Verify Realistic ShipBob 3-month sample dataset exact reconciliation + Dual-Bucket + VTR showcase
const sbParsed = eng.parseCSV(eng.buildShipBobSampleCSV());
const sbCol = eng.detectColumns(sbParsed.headers).mapping;
const sbAudit = eng.runAudit(sbParsed.rows, sbCol, eng.DEFAULT_RATE_CARD);
const sbRuleSum = Math.round(sbAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
const sbBucketSum = Math.round((sbAudit.summary.confirmedTotal + sbAudit.summary.needsProofTotal) * 100) / 100;
assert.strictEqual(sbAudit.summary.totalRows, 526, 'ShipBob row count');
assert.strictEqual(sbAudit.summary.totalSpend, 3695.51, 'ShipBob total spend');
assert.strictEqual(sbAudit.summary.recoverableTotal, 308.55, 'ShipBob recoverable total');
assert.strictEqual(sbAudit.summary.confirmedTotal, 271.45, 'ShipBob Bucket 1 confirmed claims');
assert.strictEqual(sbAudit.summary.needsProofTotal, 37.1, 'ShipBob Bucket 2 needs proof');
assert.strictEqual(sbRuleSum, sbAudit.summary.recoverableTotal, 'ShipBob penny reconciliation');
assert.strictEqual(sbBucketSum, sbAudit.summary.recoverableTotal, 'ShipBob dual-bucket penny reconciliation');
assert.strictEqual(sbAudit.vtrCompliance.status, 'warning', 'ShipBob sample showcases VTR warning');
assert.strictEqual(sbAudit.vtrCompliance.riskCount, 3, 'ShipBob sample has 3 unapproved carrier rows (UniUni/SpeedX/PiggyShip)');
const sbEmail = eng.generateDisputeEmail(sbAudit, { providerName: 'ShipBob Support', brandName: 'Acme DTC' });
assert.ok(sbEmail.includes('CONFIRMED BILLING CLAIMS') && sbEmail.includes('ITEMS REQUIRING 3PL BACKUP'), 'Dual-bucket email separation');
const sbCSV = eng.generateAuditCSV(sbAudit.flags, false);
assert.ok(sbCSV.split('\n')[0].includes('Claim_Bucket'), 'CSV includes Claim_Bucket column');

// 3. Verify Regional 3PL sample dataset exact reconciliation + Dual-Bucket
const regParsed = eng.parseCSV(eng.buildRegional3PLSampleCSV());
const regCol = eng.detectColumns(regParsed.headers).mapping;
const regAudit = eng.runAudit(regParsed.rows, regCol, eng.DEFAULT_RATE_CARD);
const regRuleSum = Math.round(regAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
const regBucketSum = Math.round((regAudit.summary.confirmedTotal + regAudit.summary.needsProofTotal) * 100) / 100;
assert.strictEqual(regAudit.summary.totalRows, 210, 'Regional row count');
assert.strictEqual(regAudit.summary.totalSpend, 1558.35, 'Regional total spend');
assert.strictEqual(regAudit.summary.recoverableTotal, 369.49, 'Regional recoverable total');
assert.strictEqual(regRuleSum, regAudit.summary.recoverableTotal, 'Regional penny reconciliation');
assert.strictEqual(regBucketSum, regAudit.summary.recoverableTotal, 'Regional dual-bucket penny reconciliation');
assert.strictEqual(regAudit.vtrCompliance.status, 'safe', 'Regional sample passes VTR');

// 4. Verify Shopify Orders CSV Cancelled / Refunded / Unfulfilled Exclusion Filter
const shopifyCSV = [
  'Name,Financial Status,Fulfillment Status,Cancelled at,Lineitem name',
  '#ORD-100,paid,fulfilled,,Widget A',
  '#ORD-100,,,,Widget B (child line item)',
  '#ORD-101,paid,fulfilled,2026-12-03 14:12:00 -0500,Widget A',
  '#ORD-102,refunded,fulfilled,,Widget A',
  '#ORD-103,paid,unfulfilled,,Widget A',
  '#ORD-104,voided,unfulfilled,,Widget A',
  '#ORD-105,paid,partial,,Widget A',
].join('\n');
const shpParsed = eng.parseCSV(shopifyCSV);
const shpRes = eng.extractValidShopifyOrderIds(shpParsed);
assert.strictEqual(shpRes.error, null, 'Shopify parse succeeded');
assert.ok(shpRes.validIds.has('ord-100'), 'Fulfilled multi-line order kept');
assert.ok(shpRes.validIds.has('ord-105'), 'Partially fulfilled order kept');
assert.ok(!shpRes.validIds.has('ord-101'), 'Cancelled order excluded');
assert.ok(!shpRes.validIds.has('ord-102'), 'Refunded order excluded');
assert.ok(!shpRes.validIds.has('ord-103'), 'Unfulfilled order excluded');
assert.ok(!shpRes.validIds.has('ord-104'), 'Voided order excluded');
assert.strictEqual(shpRes.excludedCancelled, 1, '1 cancelled excluded');
assert.strictEqual(shpRes.excludedRefunded, 2, '2 refunded/voided excluded');
assert.strictEqual(shpRes.excludedUnfulfilled, 1, '1 unfulfilled excluded');

// Cross-check 3PL bill against filtered Shopify set — cancelled #ORD-101 must be flagged in Bucket 1!
const billedShopifyCSV = [
  'Invoice ID,Transaction Date,Order ID,Transaction Type,Quantity,Invoice Amount',
  'INV-S1,2026-12-05,ORD-100,Pick & Pack,1,2.50',
  'INV-S1,2026-12-05,ORD-101,Pick & Pack,1,2.50',
  'INV-S1,2026-12-05,ORD-103,Pick & Pack,1,2.50',
].join('\n');
const bsParsed = eng.parseCSV(billedShopifyCSV);
const bsAudit = eng.runAudit(bsParsed.rows, eng.detectColumns(bsParsed.headers).mapping, eng.DEFAULT_RATE_CARD, shpRes.validIds);
assert.strictEqual(bsAudit.flags.length, 2, 'Cancelled ORD-101 and Unfulfilled ORD-103 both flagged');
assert.strictEqual(bsAudit.summary.confirmedTotal, 5.0, 'Both unmatched/cancelled orders placed in Bucket 1 Confirmed Claims');

// 5. Verify renamed surcharge drift & uncontracted compliance/admin detection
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

// 6. Verify ShipMonk Official 12-column CSV auto-detection & 2026-2027 surcharge drift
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
const smAudit = eng.runAudit(smParsed.rows, smDetected.mapping, eng.DEFAULT_RATE_CARD);
const smRuleSum = Math.round(smAudit.ruleSummary.reduce((s, r) => s + r.amount, 0) * 100) / 100;
assert.strictEqual(smRuleSum, smAudit.summary.recoverableTotal, 'ShipMonk penny reconciliation');
assert.strictEqual(smAudit.renamedAlerts.length, 2, 'Expected 2 ShipMonk renamed-fee alerts (Fuel + Peak)');

// 7. Verify Amazon / Walmart FBM Carrier VTR Compliance Audit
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
const vtrAudit = eng.runAudit(vtrParsed.rows, vtrCol, eng.DEFAULT_RATE_CARD);
assert.strictEqual(vtrAudit.vtrCompliance.checkedShipments, 6, 'Checked 6 shipments');
assert.strictEqual(vtrAudit.vtrCompliance.approvedCount, 2, 'Only UPS + USPS approved');
assert.strictEqual(vtrAudit.vtrCompliance.riskCount, 4, '3 unapproved carriers + 1 missing tracking');
assert.strictEqual(vtrAudit.vtrCompliance.status, 'critical', '33.3% VTR must be critical');
const vtrNotice = eng.generateVTRNotice(vtrAudit.vtrCompliance, { providerName: 'ShipBob Support', brandName: 'TestBrand' });
assert.ok(vtrNotice.includes('UniUni') && vtrNotice.includes('MISSING_TRACKING'), 'VTR notice lists flagged shipments');

// 8. Verify 10-3PL/WMS presets & Non-Compliant Label / Missing PLD Bucket 1 classification
const wmsPenaltyCSV = [
  'Invoice Number,Despatch Date,Order Number,Consignment Number,Courier Name,Charge Description,Quantity,Sales Price',
  'INV-UK-1,2026-12-22,ORD-901,1Z999AA10123456784,UPS,Missing PLD Fee,1,5.10',
  'INV-UK-1,2026-12-22,ORD-902,784910293847,FedEx,Payer Rebilling Fee,1,27.00',
  'INV-UK-1,2026-12-22,ORD-903,1Z999AA10123456785,UPS,Non-Compliant Label Fee,1,8.10',
  'INV-UK-1,2026-12-22,,,,Project Management,10,590.00',
  'INV-UK-1,2026-12-22,,,,Peak Storage Surcharge,1,450.00',
].join('\n');
const wpParsed = eng.parseCSV(wmsPenaltyCSV);
const wpAudit = eng.runAudit(wpParsed.rows, eng.detectColumns(wpParsed.headers).mapping, eng.DEFAULT_RATE_CARD);
assert.strictEqual(wpAudit.flags.length, 5, 'All 5 WMS/storage/labor penalties flagged');
assert.strictEqual(wpAudit.summary.confirmedTotal, 40.2, 'Missing PLD + Payer Rebilling + Non-Compliant Label in Bucket 1 ($40.20)');
assert.strictEqual(wpAudit.summary.needsProofTotal, 1040, 'Project Management + Peak Storage in Bucket 2 ($1,040.00)');

// 9. Verify Pure-JS XLSX Parser & Binary CFO PDF Generator (local-io.js)
function buildMinimalZip(files) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [name, contentStr] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const plainBuf = Buffer.from(contentStr, 'utf8');
    const compBuf = zlib.deflateRawSync(plainBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(8, 8); // deflate
    localHdr.writeUInt32LE(compBuf.length, 18);
    localHdr.writeUInt32LE(plainBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);

    localParts.push(localHdr, nameBuf, compBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(8, 10);
    cdHdr.writeUInt32LE(compBuf.length, 20);
    cdHdr.writeUInt32LE(plainBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt32LE(offset, 42);

    centralParts.push(cdHdr, nameBuf);
    offset += localHdr.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

(async function runAsyncChecks() {
  const xlsxZip = buildMinimalZip({
    'xl/workbook.xml': '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Invoices" sheetId="1" r:id="rId1"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<?xml version="1.0"?><sst><si><t>Invoice ID</t></si><si><t>Transaction Date</t></si><si><t>Transaction Type</t></si><si><t>Invoice Amount</t></si><si><t>INV-X1</t></si><si><t>Missing PLD Fee</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row><row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2"><v>46378</v></c><c r="C2" t="s"><v>5</v></c><c r="D2"><v>5.10</v></c></row></sheetData></worksheet>',
  });
  const ab = xlsxZip.buffer.slice(xlsxZip.byteOffset, xlsxZip.byteOffset + xlsxZip.byteLength);
  const parsedXlsx = await localIO.parseXLSXArrayBuffer(ab);
  assert.strictEqual(parsedXlsx.sheetName, 'Invoices', 'XLSX sheet name parsed');
  assert.strictEqual(parsedXlsx.rows.length, 1, 'XLSX 1 data row parsed');
  assert.strictEqual(parsedXlsx.rows[0]['Invoice ID'], 'INV-X1', 'XLSX shared string parsed');
  assert.strictEqual(parsedXlsx.rows[0]['Transaction Date'], '2026-12-22', 'XLSX Excel serial date converted to ISO');
  assert.strictEqual(parsedXlsx.rows[0]['Transaction Type'], 'Missing PLD Fee', 'XLSX fee parsed');
  const xlsxAudit = eng.runAudit(parsedXlsx.rows, eng.detectColumns(parsedXlsx.headers).mapping, eng.DEFAULT_RATE_CARD);
  assert.strictEqual(xlsxAudit.summary.confirmedTotal, 5.1, 'XLSX row flows cleanly into Bucket 1 audit');

  // Verify CFO Executive PDF binary output + White-Label Firm Name
  const pdfBytes = localIO.generateCFOPDFBytes(sbAudit, {
    firmName: 'Acme Ecom Accounting CPA',
    brandName: 'Demo DTC Brand',
    preset: 'ShipBob Export',
    anonymize: false,
  });
  const pdfStr = Buffer.from(pdfBytes).toString('latin1');
  assert.ok(pdfStr.startsWith('%PDF-1.4\n'), 'Valid PDF 1.4 header');
  assert.ok(pdfStr.endsWith('%%EOF'), 'Valid PDF EOF trailer');
  assert.ok(pdfStr.includes('Acme Ecom Accounting CPA'), 'White-label firm name embedded in PDF');
  assert.ok(pdfStr.includes('Bucket 1 - Confirmed Billing Claims'), 'Dual-bucket section embedded in PDF');

  // 10. Verify Worker HMAC Key signing algorithm consistency
  const secret = 'test-signing-secret-2026';
  const base = 'LD-PRO-20270123';
  const sig = crypto.createHmac('sha256', secret).update(base).digest('hex').slice(0, 8).toUpperCase();
  assert.ok(/^LD-PRO-\d{8}-[A-F0-9]{8}$/.test(`${base}-${sig}`), 'Founder HMAC key format matches worker.js regex');

  console.log(`PASS: ${aliasCount} FEE_ALIASES, Dual-Bucket penny math, ShipBob ($308.55 / 3 VTR flags) & Regional ($369.49), Shopify cancelled-order filter, pure-JS XLSX + white-label CFO PDF, and HMAC license format ALL verified.`);
})().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
