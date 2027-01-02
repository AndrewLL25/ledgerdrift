/**
 * 3PL Bill Auditor — Deterministic Client-Side Audit Engine (Step 0 MVP)
 * Runs 100% in the browser: zero data leaves the merchant's computer.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ThreePLAuditEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---- 1. RFC-4180 CSV Parser (handles quoted commas, newlines, BOM) ----
  function parseCSV(text) {
    if (!text) return { headers: [], rows: [] };
    const clean = text.replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      const next = clean[i + 1];

      if (inQuotes) {
        if (ch === '"' && next === '"') {
          field += '"';
          i++;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          field += ch;
        }
      } else {
        if (ch === '"') {
          inQuotes = true;
        } else if (ch === ',') {
          row.push(field.trim());
          field = '';
        } else if (ch === '\r' && next === '\n') {
          row.push(field.trim());
          if (row.some((v) => v !== '')) rows.push(row);
          row = [];
          field = '';
          i++;
        } else if (ch === '\n' || ch === '\r') {
          row.push(field.trim());
          if (row.some((v) => v !== '')) rows.push(row);
          row = [];
          field = '';
        } else {
          field += ch;
        }
      }
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field.trim());
      if (row.some((v) => v !== '')) rows.push(row);
    }

    if (rows.length < 2) return { headers: rows[0] || [], rows: [] };
    const headers = rows[0].map((h) => h.trim());
    const records = rows.slice(1).map((r, idx) => {
      const obj = { __rowNum: idx + 2 };
      headers.forEach((h, c) => {
        obj[h] = r[c] !== undefined ? r[c] : '';
      });
      return obj;
    });
    return { headers, rows: records };
  }

  // ---- 2. Value Normalizers ----
  function parseMoney(val) {
    if (typeof val === 'number') return isFinite(val) ? val : 0;
    if (!val) return 0;
    let s = String(val).trim();
    const isParenNeg = /^\(.*\)$/.test(s);
    s = s.replace(/[$,€£\s()]/g, '');
    if (/^-?\d+,\d{2}$/.test(s)) s = s.replace(',', '.');
    else s = s.replace(/,/g, '');
    const num = parseFloat(s);
    if (isNaN(num)) return 0;
    return isParenNeg ? -Math.abs(num) : num;
  }

  function parseQty(val) {
    const n = parseFloat(String(val || '').replace(/[^0-9.-]/g, ''));
    return isFinite(n) && n > 0 ? n : 1;
  }

  function parseMonthKey(val) {
    if (!val) return 'Unknown';
    const s = String(val).trim();
    let m = s.match(/^(\d{4})[-/](\d{1,2})/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
    m = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})/);
    if (m) {
      const yr = m[3].length === 2 ? '20' + m[3] : m[3];
      return `${yr}-${m[1].padStart(2, '0')}`;
    }
    const d = new Date(s);
    if (!isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    }
    return 'Unknown';
  }

  // ---- 3. Fuzzy Header Auto-Detector (ShipBob, ShipMonk, Flexport, ShipHero, Extensiv, Red Stag, Mintsoft, Packiyo, Logiwa, Infoplus) ----
  const COLUMN_PATTERNS = {
    invoiceId: [/invoice[\s_]*(id|#|no|num|ref|worksheet[\s_]*no)/i, /^inv$/i, /bill[\s_]*(id|#|no|num)/i],
    date: [/transaction[\s_]*date/i, /invoice[\s_]*date/i, /ship[\s_]*date/i, /d[ei]spatch[\s_]*date/i, /billing[\s_]*date/i, /billed[\s_]*date/i, /charg(ed|e[\s_]*for)[\s_]*date/i, /order[\s_]*date/i, /^date$/i, /created/i, /bill(ing)?[\s_]*period[\s_]*(end|start)/i],
    orderId: [/order[\s_]*(id|#|no|num|ref)/i, /cust(omer)?[\s_]*ref(erence)?/i, /client[\s_]*ref(erence)?[\s_]*id/i, /reference[\s_]*(id|#|document)/i, /shopify[\s_]*order/i, /^order$/i, /^reference$/i],
    tracking: [/tracking[\s_]*(#|num|no|id)?/i, /consignment[\s_]*(#|num|no|id)?/i, /shipment[\s_]*id/i, /waybill/i],
    feeType: [/fee[\s_]*(type|name|code|description)/i, /billing[\s_]*(item|rule[\s_]*name|code)/i, /charge[\s_]*description/i, /charge[\s_]*(type|code|name|category)/i, /activity[\s_]*(type|code|name)/i, /transaction[\s_]*type/i, /service[\s_]*(type|name|code|category)/i, /sub-?category/i, /description/i, /line[\s_]*item/i, /category/i, /^transaction$/i],
    amount: [/invoice[\s_]*amount/i, /total[\s_]*(amount|charge|cost|fee|price)/i, /ext(ended)?[\s_]*(amount|price|charge)/i, /line[\s_]*total/i, /sales[\s_]*price/i, /net[\s_]*amount/i, /bill(ed)?[\s_]*amount/i, /^amount$/i, /^charge$/i, /^cost$/i, /^total$/i],
    quantity: [/qty/i, /quantity/i, /units/i, /items/i, /picks/i, /count/i],
    warehouse: [/fulfillment[\s_]*center/i, /warehouse/i, /facility/i, /location/i, /fc/i],
    carrier: [/carrier/i, /shipping[\s_]*method/i, /service[\s_]*level/i, /ship[\s_]*via/i, /courier/i],
    notes: [/detail/i, /memo/i, /notes?/i, /comment/i, /msku|dsku|sku/i, /description/i],
  };

  function detectColumns(headers) {
    const mapping = {};
    const used = new Set();
    for (const [key, regexes] of Object.entries(COLUMN_PATTERNS)) {
      let found = '';
      for (const rx of regexes) {
        const match = headers.find((h) => !used.has(h) && rx.test(h));
        if (match) {
          found = match;
          used.add(match);
          break;
        }
      }
      mapping[key] = found;
    }
    let preset = 'Generic 3PL CSV';
    const joined = headers.join('|').toLowerCase();
    if (joined.includes('fee type') && joined.includes('transaction type') && (joined.includes('store order id') || joined.includes('charge for date') || joined.includes('billed weight'))) {
      preset = 'ShipBob Transactions Export (10-Col)';
    } else if (joined.includes('fulfillment center') && joined.includes('transaction type')) {
      preset = 'ShipBob Billing Export';
    } else if (joined.includes('subcategory') && joined.includes('total price') && joined.includes('warehouse')) {
      preset = 'ShipMonk Official Billing Export';
    } else if (joined.includes('dsku') && (joined.includes('charge category') || joined.includes('charge description') || joined.includes('charge for date'))) {
      preset = 'Flexport Fulfillment Export';
    } else if (joined.includes('bill_id') && (joined.includes('total_cost') || joined.includes('bill_amount'))) {
      preset = 'ShipHero Billing Export';
    } else if ((joined.includes('chargecode') || joined.includes('activitycode')) && joined.includes('extamount')) {
      preset = 'Extensiv (3PL Central) Export';
    } else if (joined.includes('clientreferenceid') && joined.includes('feetype') && joined.includes('totalcharge')) {
      preset = 'Red Stag Fulfillment Export';
    } else if (joined.includes('despatch date') && (joined.includes('consignment') || joined.includes('sales price') || joined.includes('courier'))) {
      preset = 'Access Mintsoft Export';
    } else if (joined.includes('activity type') && (joined.includes('line total') || joined.includes('client name'))) {
      preset = 'Packiyo WMS Export';
    } else if (joined.includes('referencedocument') && (joined.includes('servicecategory') || joined.includes('itemsku'))) {
      preset = 'Logiwa 3PL Export';
    } else if (joined.includes('invoiceworksheetno') && joined.includes('extendedcharge')) {
      preset = 'Infoplus WMS Export';
    } else if (joined.includes('charge type') && joined.includes('warehouse')) {
      preset = 'ShipMonk / Regional 3PL Export';
    }
    return { mapping, preset };
  }

  // ---- 4. Fee Normalization & Renamed-Fee Synonym Dictionary (FEE_ALIASES / FEE_FAMILIES) ----
  const FEE_ALIASES = {
    peak_demand_surcharge: [
      'demand surcharge',
      'peak season surcharge',
      'peak surcharge',
      'peak charge',
      'capacity surcharge',
      'network peak fee',
      'origin surge fee',
      'origin demand fee',
      'ground economy demand surcharge',
      'ahs peak season',
      'lps peak season',
      'spike protection fee',
      'temporary holiday price change',
      'demand unauthorized charge',
      'demand oversize charge',
      'demand surcharge addl handling',
      'demand residential',
      'residential demand surcharge',
      'demand additional handling',
      'demand unauthorized',
      'demand - additional handling surcharge',
      'demand - oversize charge',
      'demand - ground unauthorized package charge',
      'surge emergency fee',
    ],
    fuel_surcharge: [
      'fuel surcharge',
      'usps fuel surcharge',
      'export fuel surcharge',
      'import fuel surcharge',
      'fuel surcharges (fsc)',
      'fsc',
      'fuel adj',
      'fuel pass-through',
      'admin fuel fee',
      'energy recovery',
      'energy recovery fee',
      'energy surcharge',
      'global energy surcharge',
      'environmental surcharge',
      'green surcharge',
      'sulphur surcharge',
      'fuel, sulphur and currency surcharge',
      'transportation adjustment',
      'carbon adjustment',
      'outsourced fuel surcharge',
      'transportation-related price adjustment',
      'transportation price adjustment',
      'transportation-related price increase',
      'temporary price adjustment',
      'fuel and logistics surcharge',
      'fuel and logistics-related surcharge',
      'temporary emergency fuel surcharge',
      'emergency fuel surcharge',
    ],
    payment_card_surcharge: [
      'credit card surcharge',
      'credit card processing fee',
      'credit card fee',
      'payment processing surcharge',
      'convenience fee',
      'ach fee',
    ],
    admin_tech_fee: [
      'technology fee',
      'tech fee',
      'account management fee',
      'account management surcharge',
      'account maintenance fee',
      'admin fee',
      'administrative fee',
      'administration fee',
      'duties & taxes prepaid admin fee',
      'copy customs documentation administration fee',
      'operational surcharge',
      'platform fee',
      'portal fee',
      'per-user login fee',
      'software licensing fee',
      'seat license fee',
      'monthly minimum fee',
      'min invoice charge',
      'minimum shortfall fee',
      'minimum spend adjustment',
      'minimum top-up',
      'green initiative/paper invoice',
      'integration fee',
      'edi fee',
      'edi connection maintenance',
      'wholesale portal management fee',
      'monthly portal management fee',
      'sku maintenance fee',
      'sku setup fee',
      'catalog management fee',
      'master data maintenance fee',
      'active-item surcharge',
      'inactive account fee',
      'onboarding fee',
      'implementation fee',
      'custom integration setup',
      'wms mapping labor',
      'wms transaction fee',
      'wms tech fee',
      'interface fee',
      'api fee',
      'client success fee',
      'late payment fee',
    ],
    storage_penalty_fee: [
      'aged inventory surcharge',
      'long-term storage surcharge',
      'stagnant inventory fee',
      'inactive storage surcharge',
      'space overage fee',
      'space occupancy surcharge',
      'overage penalty fee',
      'minimum storage charge',
      'minimum storage charge per dsku',
      'bin minimum',
      'inventory placement fee',
      'peak storage surcharge',
      'seasonal storage surcharge',
      'climate-controlled storage surcharge',
      'thermal protection fee',
      'storage utilization surcharge',
      'low-inventory-level fee',
      'bonded storage fee',
      'bonded storage',
    ],
    compliance_exception_fee: [
      'label reorientation fee',
      'unreadable label',
      'dock congestion surcharge',
      'special projects fee',
      'special project fee',
      'special handling',
      'manual handling',
      'misc labor',
      'project management fee',
      'project management',
      'non-compliance penalty',
      'asn mismatch fee',
      'asn non-compliance fee',
      'un-manifested sku surcharge',
      'non-manifested item surcharge',
      'missing or incorrect edi',
      'uro fee',
      'unidentified receiving order fee',
      'wro fee',
      'wro non-compliance fee',
      'compliance fee',
      'handling adjustment',
      'period shipping adjustments',
      'shipping adjustments',
      'shipping correction surcharge',
      'shipping charge correction',
      'shipping charge correction audit fee',
      'label reconciliation',
      'carrier reconciliation',
      'reconciliation fee',
      'detention charge',
      'offboarding fee',
      'exit fee',
      'inventory release fee',
      'inventory removal fee',
      'removal fee',
      'inventory sweep fee',
      'custom packaging surcharge',
      'custom packaging fee',
      'non-sipp packaging fee',
      'overbox fee',
      'consumables',
      'consumables fee',
      'packaging materials',
      'receiving discrepancy fee',
      'inbound handling charge',
      'breakdown charge',
      'container unloading fee',
      'deconsolidation fee',
      'palletization fee',
      'oversized pallet surcharge',
      'put-away fee',
      'd2c prep: pick & putaway fee',
      'pick & putaway fee',
      'return inspection fee',
      'restocking fee',
      'disposition fee',
      'item grading fee',
      'disposal fee',
      'destruction fee',
      'damaged returns disposals',
      '3rd party shipping fee',
      'third-party shipping surcharge',
      'third-party label surcharge',
      'routing guide penalty',
      'unscheduled inbound fee',
      'after-hours surcharge',
      'overtime labor fee',
      'weekend receiving fee',
      'cycle count fee',
      'inventory verification audit',
      'lot tracking fee',
      'illegible lot and/or expiration date',
      'fefo enforcement fee',
      'dunnage fee',
      'void fill material allocation',
      'stretch wrapping fee',
      'unitization surcharge',
      'order cancellation fee',
      'abort pick fee',
      'order processing fee',
      'wave pick fee',
      'rush order fee',
      'priority order surcharge',
      'manual order entry fee',
      'non-integrated order fee',
      'ucc-128 label fee',
      'gs1 label fee',
      'barcode labeling fee',
      'relabeling fee',
      'relabelling charge',
      'missing container label',
      'non-scannable, incorrect, or missing barcode',
      'missing barcode',
      'missing po',
      'hazmat handling fee',
      'dangerous goods surcharge',
      'battery handling fee',
      'lithium battery fee',
      'kitting fee',
      'de-kitting',
      'de-kitting fee',
      'polybagging fee',
      'cartonization fee',
      'floor loaded container fee',
      'floor loaded fee',
      'pallet in/out fee',
      'pallet handling fee',
      'pallet rehandling',
      'marketing insert fee',
      'insert pick fee',
      'retail chargeback fee',
      'vendor chargeback',
    ],
    carrier_misc_surcharge: [
      'protected delivery',
      'protected delivery pin',
      'paper document fee',
      'paper trade document fee',
      'paper clearance document fee',
      'air waybill fee',
      'paper air waybill fee',
      'paper airbill fee',
      'air shipping document surcharge',
      'ground shipping document surcharge',
      'electronic label fee',
      'data entry',
      'residential surcharge',
      'residential delivery surcharge',
      'residential delivery charge',
      'ground residential extended',
      'residential reclassification',
      'international residential delivery charge',
      'private person/private address',
      'remote area surcharge',
      'remote rural',
      'beyond point',
      'restricted destination',
      'congestion charge (london)',
      'delivery area surcharge',
      'extended delivery area surcharge',
      'pickup area surcharge',
      'limited-access locations',
      'limited access fee',
      'inside pickup or delivery',
      'inside delivery',
      'additional handling surcharge',
      'additional handling surcharge - dimension',
      'additional handling - dimension',
      'additional handling - weight',
      'additional handling - packaging',
      'additional handling',
      'large package surcharge',
      'large package fee',
      'over maximum limits',
      'over max limits surcharge',
      'extra heavy package fee',
      'overweight piece',
      '>10lb weight surcharge',
      'ground unauthorized package charge',
      'unauthorized oversize-commercial',
      'unauthorized package',
      'out-of-spec surcharge',
      'oversize surcharge',
      'oversize charge',
      'oversize piece',
      'oversize return',
      'oversized / overweight charge',
      'overweight or oversize item fee',
      'over length',
      'overmax handling fee',
      'flat product and overhang handling fee',
      'overhang handling fee',
      'non-conveyable piece',
      'non-conveyable piece (ncp)',
      'non-conveyable piece - irregular',
      'non compatible charge',
      'non-stackable surcharge',
      'non-stackable ahc',
      'non stackable pallet',
      'address correction fee',
      'address correction',
      'barcode label and address correction fee',
      'delivery intervention required',
      'delivery intercept fee',
      'delivery intercept',
      'package intercept',
      'redelivery fee',
      'second delivery',
      'delivery by appointment',
      'pre-booked delivery',
      'notification prior to delivery',
      'service switch-over',
      'dimensions non-standard',
      'non-standard fee',
      'non-standard packaging surcharge',
      'non-standard packaging',
      'nonstandard characteristic',
      'nonstandard length surcharge',
      'nonstandard volume surcharge',
      'non-machinable surcharge',
      'network adjustment',
      'handling surcharge',
      'carriage surcharge',
      'estimated_other_surcharges',
      'elevated risk surcharge',
      'dimensional factor adjustment',
      'dimensional weight correction fee',
      'dim correction fee',
      'cube weight surcharge',
      'hub re-weigh',
      'weight correction',
      're-weigh fee',
      'weight adjustment',
      'shipping weight adjustment',
      'usps apv adjustment',
      'apv adjustment',
      'weight (reweigh) and freight (inspection) validation',
      'reweigh and inspection',
      'missing pld fee',
      'missing package level detail',
      'mpd fee',
      'missing dimensions fee',
      'ground saver missing dimensions fee',
      'parcel dimensional compliance',
      'dimension noncompliance fee',
      'dimension and weight noncompliance fee',
      'shipping label noncompliance fee',
      'payer rebilling fee',
      'missing or invalid account number',
      'third-party billing',
      'non-compliant label fee',
      'shipment correction audit fee',
      'excessive audit fee',
      'audit fee',
      'repricing fee',
      'reschedule delivery charge',
      'package shield',
      'declared value charge',
      'direct delivery only',
      'signature required',
      'direct signature required',
      'indirect signature',
      'adult signature required',
      'residential signature required',
      'signature fee',
      'on call pu fee',
      'weekly pu fee',
      'scheduled pickup fee',
      'pickup on demand',
      'ad hoc pick-up',
      'nothing to collect',
      'no pick up',
      'dry ice surcharge',
      'protection from freezing service',
      'protect from freeze',
      'california compliance surcharge',
      'liftgate fee',
      'liftgate surcharge',
      'liftgate service',
      'tailgate',
      'amzl block surcharge',
      'disbursement fee',
      'advancement fee',
      'duty handling fee',
      'duty and tax forwarding fee',
      'duty tax processing',
      'duty tax processing account holder',
      'duty tax processing non-account holder',
      'processing import customs duties / taxes',
      'brokerage fee',
      'inbound processing fee',
      'merchandise processing fee',
      'harbor maintenance fee',
      'u.s./canada cross-border processing fee',
      'eu clearance fee',
      'clearance amendment fee',
      'non routine clearance processing',
      'food and drug administration clearance fee',
      'fda clearance fee',
      'excess line fee',
      'excess line fee charge',
      'multiline entry',
      'multiline entry surcharge',
    ],
  };

  const FEE_FAMILIES = [
    {
      canonical: 'Base Pick & Pack',
      rateKey: 'basePick',
      patterns: [
        /base\s*pick/i, /pick\s*(&|and)?\s*pack/i, /order\s*fulfillment/i,
        /first\s*(item|unit|pick)/i, /standard\s*fulfillment/i, /fulfillment\s*fee/i,
        /per\s*pick\s*fee/i,
      ],
    },
    {
      canonical: 'Additional Item Pick',
      rateKey: 'extraPick',
      patterns: [/additional\s*(pick|item|unit)/i, /extra\s*(pick|item|unit)/i, /per\s*item\s*pick/i, /add-?on\s*pick/i],
    },
    {
      canonical: 'Shipping / Postage',
      rateKey: 'shippingCap',
      patterns: [/^shipping$/i, /postage/i, /carrier\s*charge/i, /freight\s*charge/i, /label\s*cost/i, /parcel\s*shipping/i, /outbound\s*shipping/i],
    },
    {
      canonical: 'Fuel / Energy Surcharge',
      rateKey: 'fuelCap',
      aliases: FEE_ALIASES.fuel_surcharge,
      patterns: [
        /fuel/i, /energy\s*recovery/i, /carrier\s*index/i, /diesel/i,
        /environmental\s*surcharge/i, /sustainability\s*fee/i,
        /transportation(-related)?\s*(price\s*)?(adj(ustment)?|increase)/i,
        /temporary\s*price\s*adj(ustment)?/i, /carbon\s*adj(ustment)?/i,
      ],
    },
    {
      canonical: 'Peak / Demand Surcharge',
      rateKey: null,
      aliases: FEE_ALIASES.peak_demand_surcharge,
      patterns: [
        /demand\s*surcharge/i, /peak\s*(season\s*)?surcharge/i,
        /(ahs|lps)\s*peak\s*season/i, /spike\s*protection/i,
        /temporary\s*holiday\s*price/i,
        /network\s*peak\s*fee/i, /origin\s*(surge|demand)\s*fee/i,
      ],
    },
    {
      canonical: 'Storage Penalty / Minimum Fee',
      rateKey: null,
      aliases: FEE_ALIASES.storage_penalty_fee,
      patterns: [
        /aged\s*inventory/i, /long-?term\s*storage/i, /stagnant\s*inventory/i,
        /inactive\s*storage/i, /space\s*overage/i, /overage\s*penalty/i,
        /minimum\s*storage/i, /bin\s*minimum/i, /inventory\s*placement\s*fee/i,
      ],
    },
    {
      canonical: 'Storage (Pallet / Bin)',
      rateKey: 'storageRate',
      patterns: [/storage/i, /pallet\s*fee/i, /bin\s*(fee|rental|storage)/i, /shelf\s*storage/i, /warehousing/i, /sku\s*slot/i],
    },
    {
      canonical: 'Receiving (WRO / Inbound)',
      rateKey: 'receivingRate',
      patterns: [/receiving/i, /wro/i, /inbound/i, /unloading/i, /putaway/i],
    },
    {
      canonical: 'Returns Processing',
      rateKey: 'returnRate',
      patterns: [/return/i, /rma/i, /restock/i],
    },
    {
      canonical: 'Packaging / Dunnage',
      rateKey: 'packagingRate',
      patterns: [/packaging/i, /box\s*fee/i, /mailer/i, /dunnage/i, /corrugate/i, /bubble/i, /supplies/i],
    },
    {
      canonical: 'Payment / Card Surcharge',
      rateKey: null,
      aliases: FEE_ALIASES.payment_card_surcharge,
      patterns: [/credit\s*card/i, /card\s*surcharge/i, /payment\s*processing/i, /convenience\s*fee/i, /ach\s*fee/i],
    },
    {
      canonical: 'Account / Tech / Admin Fee',
      rateKey: null,
      aliases: FEE_ALIASES.admin_tech_fee,
      patterns: [
        /account\s*(mgmt|management|maintenance|min|fee)/i, /tech(nology)?\s*fee/i,
        /platform\s*fee/i, /portal\s*(management\s*)?fee/i, /(software|seat)\s*licens(ing|e)\s*fee/i,
        /admin(istrative|istration)?\s*fee/i, /minimum\s*(shortfall\s*)?fee/i,
        /integration\s*fee/i, /\bedi\s*(fee|connection)/i,
        /operational\s*surcharge/i, /misc/i,
      ],
    },
    {
      canonical: 'Compliance / Exception Fee',
      rateKey: null,
      aliases: FEE_ALIASES.compliance_exception_fee,
      patterns: [
        /label\s*reorientation/i, /dock\s*congestion/i, /special\s*projects?/i,
        /non-?compliance/i, /asn\s*mismatch/i, /compliance\s*fee/i, /routing\s*guide\s*penalty/i,
        /handling\s*adj(ustment)?/i, /(period\s*)?shipping\s*adj(ustments?)?/i,
        /shipping\s*(charge\s*)?correction/i, /(label|carrier)\s*reconciliation/i,
        /reconciliation\s*fee/i, /detention\s*(charge|fee)/i,
        /offboarding\s*fee/i, /exit\s*fee/i, /inventory\s*release\s*fee/i,
        /custom\s*packaging/i, /receiving\s*discrepancy/i, /container\s*unloading/i,
        /deconsolidation\s*fee/i, /palletization\s*fee/i, /put-?away\s*fee/i,
        /return\s*inspection\s*fee/i, /restocking\s*fee/i,
        /(3rd|third)[- ]party\s*(shipping|label)/i,
      ],
    },
    {
      canonical: 'Carrier Surcharge / Adjustment',
      rateKey: null,
      aliases: FEE_ALIASES.carrier_misc_surcharge,
      patterns: [
        /dim\s*weight/i, /dimensions?\s*non-?standard/i, /additional\s*handling/i,
        /large\s*package/i, /over\s*max(imum)?\s*limits/i, /address\s*correction/i,
        /residential/i, /oversize/i, /(extended\s*)?delivery\s*area\s*surcharge/i,
        /remote\s*area\s*surcharge/i, /protected\s*delivery/i,
        /paper\s*(document|air\s*waybill)\s*fee/i, /air\s*waybill\s*fee/i,
        /network\s*adj(ustment)?/i, /handling\s*surcharge/i, /estimated_other_surcharges/i,
        /adjustment/i,
      ],
    },
  ];

  const TRAILING_BOUNDARY_ALIASES = new Set([
    'missing po',
    'api fee',
    'mpd fee',
    'ach fee',
    'audit fee',
    'fsc',
    'uro fee',
    'wro fee',
    'over length',
    'data entry',
    'tailgate',
  ]);

  function matchesAlias(lower, alias) {
    const checkEnd = TRAILING_BOUNDARY_ALIASES.has(alias);
    const startsAlphaNum = /[a-z0-9]/.test(alias[0]);
    const endsAlphaNum = /[a-z0-9]/.test(alias[alias.length - 1]);
    let pos = 0;
    while (true) {
      const idx = lower.indexOf(alias, pos);
      if (idx === -1) return false;
      const before = idx > 0 ? lower[idx - 1] : '';
      const after = idx + alias.length < lower.length ? lower[idx + alias.length] : '';
      const okBefore = !startsAlphaNum || !before || !/[a-z0-9]/.test(before);
      const okAfter = !checkEnd || !endsAlphaNum || !after || !/[a-z0-9]/.test(after);
      if (okBefore && okAfter) return true;
      pos = idx + 1;
    }
  }

  function classifyFee(rawFee) {
    const s = String(rawFee || '').trim();
    if (!s) return { canonical: 'Uncategorized Fee', rateKey: null };
    const lower = s.toLowerCase().replace(/[—–]/g, '-').replace(/\s+/g, ' ');
    // Pass 1: Specific alias dictionary takes precedence over generic regex buckets
    for (const fam of FEE_FAMILIES) {
      if (fam.aliases && fam.aliases.some((alias) => matchesAlias(lower, alias))) {
        return { canonical: fam.canonical, rateKey: fam.rateKey };
      }
    }
    // Pass 2: Broad regex family fallback
    for (const fam of FEE_FAMILIES) {
      if (fam.patterns && fam.patterns.some((rx) => rx.test(s))) {
        return { canonical: fam.canonical, rateKey: fam.rateKey };
      }
    }
    return { canonical: 'Other / Uncontracted Fee', rateKey: null };
  }

  // ---- 5. Default Editable Contract Rate Card ----
  const DEFAULT_RATE_CARD = {
    basePick: 2.50,
    extraPick: 0.45,
    storageRate: 15.00,
    receivingRate: 35.00,
    returnRate: 3.00,
    packagingRate: 0.85,
    shippingCap: 12.00,
    fuelCap: 1.20,
    driftTolerancePct: 5,
    allowCardSurcharge: false,
    allowAdminFees: false,
  };

  // Rule precedence so every flagged row has exactly ONE primary accounting category (zero double-counting!)
  const RULE_PRIORITY = {
    DUPLICATE: 1,
    UNMATCHED_ORDER: 2,
    UNCONTRACTED: 3,
    RENAMED_DRIFT: 4,
    RATE_BREACH: 5,
    SHIPPING_SPIKE: 6,
    RATE_DRIFT: 7,
  };

  // ---- 6. Core Deterministic Audit Engine ----
  function runAudit(records, colMap, rateCardInput, shopifyOrderIds) {
    const rc = Object.assign({}, DEFAULT_RATE_CARD, rateCardInput || {});
    const shopifySet = shopifyOrderIds && shopifyOrderIds.size > 0 ? shopifyOrderIds : null;

    const normalized = records.map((r, i) => {
      const invoiceId = colMap.invoiceId ? String(r[colMap.invoiceId] || '').trim() : `INV-${i + 1}`;
      const rawDate = colMap.date ? String(r[colMap.date] || '').trim() : '';
      const month = parseMonthKey(rawDate);
      const orderId = colMap.orderId ? String(r[colMap.orderId] || '').trim() : '';
      const tracking = colMap.tracking ? String(r[colMap.tracking] || '').trim() : '';
      const rawFee = colMap.feeType ? String(r[colMap.feeType] || '').trim() : 'Unknown';
      let amount = colMap.amount ? parseMoney(r[colMap.amount]) : 0;
      const txTypeKey = Object.keys(r).find((k) => /^transaction[\s_]*type$/i.test(k));
      if (txTypeKey && colMap.feeType !== txTypeKey && /^(credit|refund)$/i.test(String(r[txTypeKey] || '').trim())) {
        amount = -Math.abs(amount);
      }
      const qty = colMap.quantity ? parseQty(r[colMap.quantity]) : 1;
      const warehouse = colMap.warehouse ? String(r[colMap.warehouse] || '').trim() : 'Primary FC';
      const carrier = colMap.carrier ? String(r[colMap.carrier] || '').trim() : '';
      const notes = colMap.notes ? String(r[colMap.notes] || '').trim() : '';
      const unitRate = qty > 0 ? amount / qty : amount;
      const feeInfo = classifyFee(rawFee);

      return {
        rowNum: r.__rowNum || i + 2,
        invoiceId,
        rawDate,
        month,
        orderId,
        tracking,
        rawFee,
        canonicalFee: feeInfo.canonical,
        rateKey: feeInfo.rateKey,
        amount,
        qty,
        unitRate,
        warehouse,
        carrier,
        notes,
      };
    });

    // Collect all findings per row first, then pick ONE primary finding + attach secondary tags
    // Honest Dual-Bucket separation (Confirmed Billing Claims vs. Items Requiring 3PL Proof)
    function classifyBucket(ruleCode, canonicalFee, rawFee) {
      if (ruleCode === 'DUPLICATE' || ruleCode === 'RATE_BREACH' || ruleCode === 'UNMATCHED_ORDER') {
        return { bucket: 'confirmed', bucketLabel: 'Confirmed Billing Claim' };
      }
      if (ruleCode === 'UNCONTRACTED') {
        if (
          canonicalFee === 'Payment / Card Surcharge' ||
          canonicalFee === 'Account / Tech / Admin Fee' ||
          (canonicalFee === 'Compliance / Exception Fee' &&
            /missing\s*or\s*incorrect\s*edi|unreadable\s*label/i.test(rawFee)) ||
          (canonicalFee === 'Carrier Surcharge / Adjustment' &&
            /missing\s*(pld|package\s*level\s*detail|dimensions)|mpd\s*fee|parcel\s*dimensional\s*compliance|payer\s*rebilling|missing\s*or\s*invalid\s*account\s*number|non-?compliant\s*label|shipping\s*label\s*noncompliance|dimension(\s*and\s*weight)?\s*noncompliance/i.test(rawFee))
        ) {
          return { bucket: 'confirmed', bucketLabel: 'Confirmed Billing Claim' };
        }
        return { bucket: 'needs_proof', bucketLabel: 'Needs 3PL Proof' };
      }
      return { bucket: 'needs_proof', bucketLabel: 'Needs 3PL Proof' };
    }

    const findingsByRow = new Map();
    function recordFinding(item, ruleCode, ruleLabel, severity, expected, evidence) {
      const overcharge = Math.max(0, round2(item.amount - expected));
      if (overcharge <= 0) return;
      const bInfo = classifyBucket(ruleCode, item.canonicalFee, item.rawFee);
      const entry = {
        rowNum: item.rowNum,
        invoiceId: item.invoiceId,
        date: item.rawDate,
        month: item.month,
        orderId: item.orderId || '—',
        tracking: item.tracking || '—',
        warehouse: item.warehouse,
        rawFee: item.rawFee,
        canonicalFee: item.canonicalFee,
        qty: item.qty,
        invoiced: round2(item.amount),
        expected: round2(expected),
        overcharge,
        ruleCode,
        ruleLabel,
        bucket: bInfo.bucket,
        bucketLabel: bInfo.bucketLabel,
        severity,
        evidence,
        priority: RULE_PRIORITY[ruleCode] || 99,
      };
      if (!findingsByRow.has(item.rowNum)) findingsByRow.set(item.rowNum, []);
      findingsByRow.get(item.rowNum).push(entry);
    }

    // ---- Pass A: Composite-Key Duplicate Detection (Split-Shipment Safe) ----
    const dupMap = new Map();
    for (const item of normalized) {
      if (item.amount <= 0) continue;
      const isOrderScoped = item.orderId !== '';
      const isSplitShipping = item.canonicalFee === 'Shipping / Postage' && item.tracking !== '';
      const compositeKey = isOrderScoped
        ? `${item.orderId.toLowerCase()}|${isSplitShipping ? item.tracking.toLowerCase() : ''}|${item.canonicalFee}|${item.amount.toFixed(2)}`
        : `${item.month}|${item.warehouse.toLowerCase()}|${item.canonicalFee}|${item.qty}|${item.amount.toFixed(2)}`;

      if (dupMap.has(compositeKey)) {
        const first = dupMap.get(compositeKey);
        if (isOrderScoped || first.rawDate === item.rawDate || first.invoiceId !== item.invoiceId || item.canonicalFee === 'Storage (Pallet / Bin)') {
          recordFinding(
            item,
            'DUPLICATE',
            'Duplicate Billing',
            'high',
            0,
            `Matches row #${first.rowNum} (${first.invoiceId}, ${first.rawDate}) with identical ${isOrderScoped ? 'Order ID & charge' : 'warehouse, period, qty & amount'}.`
          );
        }
      } else {
        dupMap.set(compositeKey, item);
      }
    }

    // ---- Pass B: Contract Rate-Card Verification & Uncontracted Fees ----
    for (const item of normalized) {
      if (item.amount <= 0) continue;

      if (item.canonicalFee === 'Payment / Card Surcharge' && !rc.allowCardSurcharge) {
        recordFinding(
          item,
          'UNCONTRACTED',
          'Uncontracted / Hidden Fee',
          'high',
          0,
          `"${item.rawFee}" billed without rate-card authorization (avoidable via ACH/wire or dispute).`
        );
        continue;
      }

      if (item.canonicalFee === 'Account / Tech / Admin Fee' && !rc.allowAdminFees) {
        recordFinding(
          item,
          'UNCONTRACTED',
          'Uncontracted / Hidden Fee',
          'high',
          0,
          `Surprise recurring/admin fee "${item.rawFee}" not authorized in your active rate card.`
        );
        continue;
      }

      if (item.canonicalFee === 'Storage Penalty / Minimum Fee' && !rc.allowAdminFees) {
        recordFinding(
          item,
          'UNCONTRACTED',
          'Uncontracted / Hidden Fee',
          'high',
          0,
          `Storage penalty or minimum fee "${item.rawFee}" — verify SKU aging, bin minimums, or placement rules against your signed MSA.`
        );
        continue;
      }

      if (item.canonicalFee === 'Compliance / Exception Fee' && !rc.allowAdminFees) {
        recordFinding(
          item,
          'UNCONTRACTED',
          'Uncontracted / Hidden Fee',
          'high',
          0,
          `Compliance/exception charge "${item.rawFee}" billed without pre-approval — request photo/ASN backup proof or dispute.`
        );
        continue;
      }

      if (
        item.canonicalFee === 'Carrier Surcharge / Adjustment' &&
        /missing\s*(pld|package\s*level\s*detail|dimensions)|payer\s*rebilling|non-?compliant\s*label/i.test(item.rawFee)
      ) {
        recordFinding(
          item,
          'UNCONTRACTED',
          'Uncontracted / Hidden Fee',
          'high',
          0,
          `Warehouse WMS data-sync / label penalty "${item.rawFee}" — caused by missing electronic carrier/billing data or non-compliant thermal labels from the 3PL (high-win-rate dispute).`
        );
        continue;
      }

      if (item.canonicalFee === 'Other / Uncontracted Fee') {
        recordFinding(
          item,
          'UNCONTRACTED',
          'Uncontracted / Hidden Fee',
          'medium',
          0,
          `Unrecognized line item "${item.rawFee}" — verify whether this code exists in your signed MSA/rate card.`
        );
        continue;
      }

      if (item.rateKey && rc[item.rateKey] > 0) {
        const contractUnit = Number(rc[item.rateKey]);
        const expectedTotal = round2(contractUnit * item.qty);
        if (item.amount > expectedTotal + 0.02) {
          const pctOver = ((item.amount - expectedTotal) / expectedTotal) * 100;
          const isShipping = item.canonicalFee === 'Shipping / Postage';
          recordFinding(
            item,
            isShipping ? 'SHIPPING_SPIKE' : 'RATE_BREACH',
            isShipping ? 'Shipping Markup / Outlier' : 'Rate-Card Breach',
            pctOver >= 15 || (item.amount - expectedTotal) >= 10 ? 'high' : 'medium',
            expectedTotal,
            isShipping
              ? `Billed $${item.amount.toFixed(2)} exceeds your $${contractUnit.toFixed(2)}/parcel benchmark by +${pctOver.toFixed(1)}% (check carrier markup or DIM jump).`
              : `Unit rate $${item.unitRate.toFixed(2)} vs. contracted $${contractUnit.toFixed(2)} (+${pctOver.toFixed(1)}% over contract across qty ${item.qty}).`
          );
        }
      }
    }

    // ---- Pass C: Cross-Month Silent Rate Drift & Fee Renaming Detection ----
    const monthsSet = new Set();
    const byFamilyMonth = new Map();
    const labelsByFamilyMonth = new Map();

    for (const item of normalized) {
      if (item.amount <= 0 || item.month === 'Unknown') continue;
      monthsSet.add(item.month);
      const fk = `${item.canonicalFee}||${item.month}`;
      if (!byFamilyMonth.has(fk)) byFamilyMonth.set(fk, []);
      byFamilyMonth.get(fk).push(item);

      if (!labelsByFamilyMonth.has(item.canonicalFee)) {
        labelsByFamilyMonth.set(item.canonicalFee, new Map());
      }
      const lm = labelsByFamilyMonth.get(item.canonicalFee);
      if (!lm.has(item.month)) lm.set(item.month, new Set());
      lm.get(item.month).add(item.rawFee);
    }

    const sortedMonths = Array.from(monthsSet).sort();
    const driftInsights = [];
    const renamedAlerts = [];

    if (sortedMonths.length >= 2) {
      const families = Array.from(new Set(normalized.map((n) => n.canonicalFee)));
      for (const fam of families) {
        const monthStats = [];
        for (const m of sortedMonths) {
          const items = byFamilyMonth.get(`${fam}||${m}`) || [];
          if (items.length > 0) {
            const totalAmt = items.reduce((s, x) => s + x.amount, 0);
            const totalQty = items.reduce((s, x) => s + x.qty, 0);
            const avgUnit = totalQty > 0 ? totalAmt / totalQty : 0;
            const labels = Array.from((labelsByFamilyMonth.get(fam) && labelsByFamilyMonth.get(fam).get(m)) || []);
            monthStats.push({ month: m, count: items.length, totalAmt, avgUnit, labels, items });
          }
        }
        if (monthStats.length < 2) continue;

        const baseline = monthStats[0];
        const latest = monthStats[monthStats.length - 1];

        const baseLabelsLower = new Set(baseline.labels.map((x) => x.toLowerCase()));
        const newLabels = latest.labels.filter((x) => !baseLabelsLower.has(x.toLowerCase()));
        if (newLabels.length > 0 && baseline.labels.length > 0) {
          renamedAlerts.push({
            canonicalFee: fam,
            fromLabel: baseline.labels[0],
            toLabel: newLabels[0],
            fromMonth: baseline.month,
            toMonth: latest.month,
            baselineUnit: round2(baseline.avgUnit),
            latestUnit: round2(latest.avgUnit),
            pctChange: baseline.avgUnit > 0 ? round1(((latest.avgUnit - baseline.avgUnit) / baseline.avgUnit) * 100) : 0,
          });
        }

        if (baseline.avgUnit > 0) {
          const driftPct = ((latest.avgUnit - baseline.avgUnit) / baseline.avgUnit) * 100;
          if (driftPct >= rc.driftTolerancePct) {
            driftInsights.push({
              canonicalFee: fam,
              fromMonth: baseline.month,
              toMonth: latest.month,
              baselineUnit: round2(baseline.avgUnit),
              latestUnit: round2(latest.avgUnit),
              driftPct: round1(driftPct),
              latestTotalSpend: round2(latest.totalAmt),
              renamedFrom: newLabels.length > 0 ? baseline.labels[0] : null,
              renamedTo: newLabels.length > 0 ? newLabels[0] : null,
            });

            for (const ms of monthStats.slice(1)) {
              for (const item of ms.items) {
                if (item.unitRate > baseline.avgUnit * (1 + rc.driftTolerancePct / 100) + 0.02) {
                  const isRenamed = !baseLabelsLower.has(item.rawFee.toLowerCase());
                  const exp = round2(baseline.avgUnit * item.qty);
                  recordFinding(
                    item,
                    isRenamed ? 'RENAMED_DRIFT' : 'RATE_DRIFT',
                    isRenamed ? 'Renamed Fee + Rate Drift' : 'Silent MoM Rate Drift',
                    driftPct >= 12 ? 'high' : 'medium',
                    exp,
                    isRenamed
                      ? `Fee renamed from "${baseline.labels[0]}" (${baseline.month}, $${baseline.avgUnit.toFixed(2)}) to "${item.rawFee}" ($${item.unitRate.toFixed(2)}, +${round1(((item.unitRate - baseline.avgUnit) / baseline.avgUnit) * 100)}%).`
                      : `Unit rate drifted from $${baseline.avgUnit.toFixed(2)} in ${baseline.month} to $${item.unitRate.toFixed(2)} in ${item.month} (+${round1(((item.unitRate - baseline.avgUnit) / baseline.avgUnit) * 100)}%).`
                  );
                }
              }
            }
          }
        }
      }
    }

    // ---- Pass D: Optional Shopify Order Cross-Check (Excludes Cancelled / Refunded / Unfulfilled) ----
    if (shopifySet) {
      for (const item of normalized) {
        if (item.amount > 0 && item.orderId) {
          const normId = item.orderId.replace(/^#/, '').toLowerCase();
          if (!shopifySet.has(normId)) {
            recordFinding(
              item,
              'UNMATCHED_ORDER',
              'Unmatched / Cancelled Shopify Order',
              'high',
              0,
              `Order "${item.orderId}" was billed by your 3PL but is missing, cancelled, refunded, or unfulfilled in your Shopify Orders export.`
            );
          }
        }
      }
    }

    // ---- Pass E: Consolidate to ONE Primary Flag per Row (CFO-Grade Exact Reconciliation) ----
    const flags = [];
    for (const [, list] of findingsByRow.entries()) {
      list.sort((a, b) => a.priority - b.priority || b.overcharge - a.overcharge);
      const primary = list[0];
      const secondaryTags = list.slice(1).map((x) => x.ruleLabel);
      flags.push(Object.assign({}, primary, { secondaryTags }));
    }

    flags.sort((a, b) => b.overcharge - a.overcharge || a.rowNum - b.rowNum);

    // ---- Pass F: Monthly Summary & KPI Aggregation ----
    const totalSpend = round2(normalized.filter((x) => x.amount > 0).reduce((s, x) => s + x.amount, 0));
    const totalCredits = round2(normalized.filter((x) => x.amount < 0).reduce((s, x) => s + Math.abs(x.amount), 0));
    const recoverableTotal = round2(flags.reduce((s, f) => s + f.overcharge, 0));
    const confirmedFlags = flags.filter((f) => f.bucket === 'confirmed');
    const needsProofFlags = flags.filter((f) => f.bucket !== 'confirmed');
    const confirmedTotal = round2(confirmedFlags.reduce((s, f) => s + f.overcharge, 0));
    const needsProofTotal = round2(needsProofFlags.reduce((s, f) => s + f.overcharge, 0));
    const uniqueOrders = new Set(normalized.map((x) => x.orderId).filter(Boolean));
    const orderCount = uniqueOrders.size;
    const costPerOrder = orderCount > 0 ? round2(totalSpend / orderCount) : 0;

    const monthlySeries = sortedMonths.map((m) => {
      const mRows = normalized.filter((x) => x.month === m && x.amount > 0);
      const mSpend = round2(mRows.reduce((s, x) => s + x.amount, 0));
      const mOrders = new Set(mRows.map((x) => x.orderId).filter(Boolean)).size;
      const mFlagged = round2(
        flags.filter((f) => f.month === m).reduce((s, f) => s + f.overcharge, 0)
      );
      return {
        month: m,
        spend: mSpend,
        flagged: mFlagged,
        orders: mOrders,
        cpo: mOrders > 0 ? round2(mSpend / mOrders) : 0,
      };
    });

    const catTotals = new Map();
    for (const item of normalized) {
      if (item.amount <= 0) continue;
      catTotals.set(item.canonicalFee, round2((catTotals.get(item.canonicalFee) || 0) + item.amount));
    }
    const categoryBreakdown = Array.from(catTotals.entries())
      .map(([name, spend]) => ({
        name,
        spend,
        sharePct: totalSpend > 0 ? round1((spend / totalSpend) * 100) : 0,
      }))
      .sort((a, b) => b.spend - a.spend);

    const ruleBuckets = {};
    for (const f of flags) {
      if (!ruleBuckets[f.ruleCode]) {
        ruleBuckets[f.ruleCode] = { code: f.ruleCode, label: f.ruleLabel, count: 0, amount: 0 };
      }
      ruleBuckets[f.ruleCode].count += 1;
      ruleBuckets[f.ruleCode].amount = round2(ruleBuckets[f.ruleCode].amount + f.overcharge);
    }

    const vtrCompliance = auditCarrierVTR(normalized);

    // ---- Pass G: Excel Scientific-Notation (E+) ID Corruption Guard ----
    const SCI_NOTATION_RX = /^[+-]?\d+(?:\.\d+)?e[+-]\d+$/i;
    const sciTrackingSamples = [];
    const sciOrderSamples = [];
    let sciTrackingCount = 0;
    let sciOrderCount = 0;
    for (const item of normalized) {
      if (item.tracking && SCI_NOTATION_RX.test(item.tracking)) {
        sciTrackingCount++;
        if (sciTrackingSamples.length < 4 && !sciTrackingSamples.includes(item.tracking)) {
          sciTrackingSamples.push(item.tracking);
        }
      }
      if (item.orderId && SCI_NOTATION_RX.test(item.orderId)) {
        sciOrderCount++;
        if (sciOrderSamples.length < 4 && !sciOrderSamples.includes(item.orderId)) {
          sciOrderSamples.push(item.orderId);
        }
      }
    }
    const dataQuality = {
      hasExcelSciNotation: sciTrackingCount > 0 || sciOrderCount > 0,
      sciTrackingCount,
      sciTrackingSamples,
      sciOrderCount,
      sciOrderSamples,
    };

    return {
      summary: {
        totalRows: normalized.length,
        flaggedRows: flags.length,
        flaggedRowPct: normalized.length > 0 ? round1((flags.length / normalized.length) * 100) : 0,
        totalSpend,
        totalCredits,
        recoverableTotal,
        confirmedTotal,
        confirmedRows: confirmedFlags.length,
        needsProofTotal,
        needsProofRows: needsProofFlags.length,
        overchargePct: totalSpend > 0 ? round1((recoverableTotal / totalSpend) * 100) : 0,
        orderCount,
        costPerOrder,
        monthCount: sortedMonths.length,
        months: sortedMonths,
      },
      monthlySeries,
      categoryBreakdown,
      driftInsights,
      renamedAlerts,
      vtrCompliance,
      dataQuality,
      ruleSummary: Object.values(ruleBuckets).sort((a, b) => b.amount - a.amount),
      flags,
    };
  }

  // ---- 6b. Amazon / Walmart Approved Carrier VTR Compliance Audit (#46) ----
  const APPROVED_VTR_CARRIERS = [
    { name: 'UPS', textRx: /\bups\b|united\s*parcel/i, trackRx: /^1Z[0-9A-Z]{10,}$/i },
    { name: 'USPS', textRx: /\busps\b|postal\s*service|ground\s*advantage|priority\s*mail|first\s*class/i, trackRx: /^(9[2345]\d{18,22}|9400\d{7,}|[0-9]{20,22})$/ },
    { name: 'FedEx', textRx: /\bfed\s?ex\b/i, trackRx: /^(\d{12}|\d{15}|\d{20}|\d{22})$/ },
    { name: 'DHL', textRx: /\bdhl\b/i, trackRx: /^(JD\d{14,}|GM\d{14,}|\d{10})$/i },
    { name: 'Amazon Shipping', textRx: /amazon\s*shipping|\bamzl\b|\bswa\b/i, trackRx: /^TBA\d{9,}$/i },
    { name: 'OnTrac / LaserShip', textRx: /ontrac|lasership/i, trackRx: /^(1LS|C\d{14}|D\d{14})/i },
    { name: 'OSM Worldwide', textRx: /\bosm\b/i, trackRx: null },
    { name: 'GLS', textRx: /\bgls\b/i, trackRx: null },
    { name: 'Pitney Bowes', textRx: /pitney\s*bowes/i, trackRx: null },
    { name: 'Canada Post', textRx: /canada\s*post/i, trackRx: null },
    { name: 'Spee-Dee', textRx: /spee-?dee/i, trackRx: null },
  ];

  const UNAPPROVED_VTR_CARRIERS = [
    { name: 'UniUni', textRx: /\buniuni\b/i, trackRx: /^UUS[0-9A-Z]{8,}$/i },
    { name: 'GOFO Express', textRx: /\bgofo\b/i, trackRx: /^GFUS[0-9A-Z]{8,}$/i },
    { name: 'PiggyShip', textRx: /piggy\s*ship/i, trackRx: /^PG[0-9A-Z]{8,}$/i },
    { name: 'SpeedX', textRx: /\bspeedx\b/i, trackRx: /^SPX[0-9A-Z]{8,}$/i },
    { name: 'Veho', textRx: /\bveho\b/i, trackRx: null },
    { name: 'Better Trucks', textRx: /better\s*trucks/i, trackRx: null },
    { name: 'Hailify', textRx: /\bhailify\b/i, trackRx: null },
    { name: 'Cirro / YunExpress', textRx: /\bcirro\b|yun\s*express/i, trackRx: /^YT\d{12,}$/i },
    { name: 'Swyft', textRx: /\bswyft\b/i, trackRx: null },
    { name: 'Yanwen', textRx: /\byanwen\b/i, trackRx: /^YW[0-9A-Z]{8,}$/i },
    { name: '4PX / Cainiao', textRx: /\b4px\b|cainiao/i, trackRx: /^(4PX|LP\d{12,})/i },
    { name: 'J&T Express', textRx: /j\s*&\s*t/i, trackRx: null },
    { name: 'AxleHire', textRx: /axlehire/i, trackRx: null },
    { name: 'Pandion', textRx: /\bpandion\b/i, trackRx: null },
  ];

  function auditCarrierVTR(normalized) {
    const shipments = normalized.filter(
      (item) => item.canonicalFee === 'Shipping / Postage' && item.amount > 0 && item.orderId !== ''
    );
    const riskRows = [];
    const carrierMap = new Map();
    let approvedCount = 0;

    for (const item of shipments) {
      const trk = String(item.tracking || '').trim();
      const explicitCarrier = String(item.carrier || '').trim();
      const searchText = `${explicitCarrier} ${item.notes || ''}`.trim();

      const trackInvalid = !trk || /^(n\/a|none|null|tbd|-+|0+)$/i.test(trk) || trk.length < 7;
      if (trackInvalid) {
        const cLabel = explicitCarrier || 'Missing Tracking';
        bumpCarrier(carrierMap, cLabel, false);
        riskRows.push({
          rowNum: item.rowNum,
          invoiceId: item.invoiceId,
          date: item.rawDate,
          orderId: item.orderId,
          tracking: trk || '—',
          carrier: cLabel,
          issueCode: 'MISSING_TRACKING',
          issue: 'Missing or invalid tracking number — counts directly against Amazon FBM 95% VTR threshold.',
        });
        continue;
      }

      const unapprovedMatch = UNAPPROVED_VTR_CARRIERS.find(
        (c) => (searchText && c.textRx.test(searchText)) || (c.trackRx && c.trackRx.test(trk))
      );
      if (unapprovedMatch) {
        bumpCarrier(carrierMap, unapprovedMatch.name, false);
        riskRows.push({
          rowNum: item.rowNum,
          invoiceId: item.invoiceId,
          date: item.rawDate,
          orderId: item.orderId,
          tracking: trk,
          carrier: explicitCarrier || unapprovedMatch.name,
          issueCode: 'UNAPPROVED_CARRIER',
          issue: `Non-integrated carrier (${unapprovedMatch.name}) detected — silent 3PL carrier switches can push Amazon FBM VTR below 95% and trigger category suspension.`,
        });
        continue;
      }

      const approvedByText = searchText
        ? APPROVED_VTR_CARRIERS.find((c) => c.textRx.test(searchText))
        : null;
      const approvedByTrack = APPROVED_VTR_CARRIERS.find((c) => c.trackRx && c.trackRx.test(trk));
      const approvedMatch = approvedByText || approvedByTrack;

      if (approvedMatch) {
        approvedCount += 1;
        bumpCarrier(carrierMap, approvedMatch.name, true);
      } else if (explicitCarrier) {
        bumpCarrier(carrierMap, explicitCarrier, false);
        riskRows.push({
          rowNum: item.rowNum,
          invoiceId: item.invoiceId,
          date: item.rawDate,
          orderId: item.orderId,
          tracking: trk,
          carrier: explicitCarrier,
          issueCode: 'UNVERIFIED_CARRIER',
          issue: `Carrier "${explicitCarrier}" is not on the standard Amazon US integrated carrier whitelist — verify VTR eligibility before routing FBM orders.`,
        });
      } else {
        approvedCount += 1;
        bumpCarrier(carrierMap, 'Standard Parcel (Unspecified Carrier)', true);
      }
    }

    const checkedShipments = shipments.length;
    const riskCount = riskRows.length;
    const vtrPct = checkedShipments > 0 ? round1((approvedCount / checkedShipments) * 100) : 100;
    let status = 'safe';
    if (checkedShipments > 0 && vtrPct < 95) status = 'critical';
    else if (riskCount > 0) status = 'warning';

    return {
      checkedShipments,
      approvedCount,
      riskCount,
      vtrPct,
      status,
      carrierBreakdown: Array.from(carrierMap.values()).sort((a, b) => b.count - a.count),
      riskRows,
    };
  }

  function bumpCarrier(map, name, approved) {
    const key = `${name}||${approved ? '1' : '0'}`;
    if (!map.has(key)) map.set(key, { carrier: name, count: 0, approved });
    map.get(key).count += 1;
  }

  function generateVTRNotice(vtr, opts) {
    const o = Object.assign({ providerName: '3PL Account Team', brandName: '[Your Brand Name]', anonymize: false }, opts);
    if (!vtr || vtr.riskCount === 0) return '';
    const lines = [];
    lines.push(`Subject: URGENT — Unapproved Carrier / Tracking Compliance Audit (${vtr.riskCount} Shipments · ${vtr.vtrPct}% VTR)`);
    lines.push('');
    lines.push(`Hi ${o.providerName},`);
    lines.push('');
    lines.push(`During our shipment and billing reconciliation, we flagged ${vtr.riskCount} of ${vtr.checkedShipments} outbound orders (estimated Valid Tracking Rate: ${vtr.vtrPct}%, vs. Amazon/Walmart 95% minimum threshold) shipped with non-integrated carriers or missing tracking numbers.`);
    lines.push('');
    lines.push('Sample Flagged Shipments:');
    vtr.riskRows.slice(0, 8).forEach((r) => {
      const ord = o.anonymize ? maskId(r.orderId) : r.orderId;
      const trk = o.anonymize && r.tracking !== '—' ? maskId(r.tracking) : r.tracking;
      lines.push(`- [Row ${r.rowNum} | ${r.date} | Order ${ord}] Carrier: ${r.carrier} | Tracking: ${trk} — ${r.issueCode}`);
    });
    lines.push('');
    lines.push('Please confirm immediately that all marketplace/FBM orders are locked strictly to approved integrated carriers (UPS, USPS, FedEx, DHL, OnTrac) and provide corrected carrier confirmation or credit for any unauthorized service downgrades.');
    lines.push('');
    lines.push('Best regards,');
    lines.push(o.brandName);
    return lines.join('\n');
  }

  // ---- 6c. Shopify Orders Export Cleaner (Excludes Cancelled, Refunded/Voided, and Unfulfilled Orders) ----
  function extractValidShopifyOrderIds(parsed) {
    const headers = (parsed && parsed.headers) || [];
    const rows = (parsed && parsed.rows) || [];
    const orderCol = headers.find((h) => /^name$/i.test(h) || /order\s*(id|#|no|num|name)/i.test(h));
    if (!orderCol) {
      return {
        error: 'Could not find an Order Name / Order ID column in the Shopify export.',
        validIds: new Set(),
        totalRows: rows.length,
        excludedCancelled: 0,
        excludedRefunded: 0,
        excludedUnfulfilled: 0,
      };
    }

    const cancelledCol = headers.find((h) => /^cancelled[\s_]*at$/i.test(h) || /cancel(led|ed)?[\s_]*(at|date|status)/i.test(h));
    const financialCol = headers.find((h) => /^financial[\s_]*status$/i.test(h) || /payment[\s_]*status/i.test(h));
    const fulfillCol = headers.find((h) => /^fulfillment[\s_]*status$/i.test(h));

    // Shopify exports repeat the Order Name on multi-line-item orders where status columns are only on the first row.
    // Track per-order status so child line items inherit parent cancellation/fulfillment status safely.
    const orderMeta = new Map();
    for (const r of rows) {
      const raw = String(r[orderCol] || '').trim().replace(/^#/, '').toLowerCase();
      if (!raw) continue;
      if (!orderMeta.has(raw)) {
        orderMeta.set(raw, { cancelled: false, refunded: false, unfulfilled: false, sawFulfilled: false });
      }
      const meta = orderMeta.get(raw);
      const cancelVal = cancelledCol ? String(r[cancelledCol] || '').trim() : '';
      const finVal = financialCol ? String(r[financialCol] || '').trim().toLowerCase() : '';
      const fulVal = fulfillCol ? String(r[fulfillCol] || '').trim().toLowerCase() : '';

      if (cancelVal && !/^(false|no|0|null|n\/a|-)$/i.test(cancelVal)) {
        meta.cancelled = true;
      }
      if (/^(refunded|voided)$/.test(finVal)) {
        meta.refunded = true;
      }
      if (/^(fulfilled|partial|partially[\s_]*fulfilled)$/.test(fulVal)) {
        meta.sawFulfilled = true;
      } else if (/^(unfulfilled|restocked|cancelled|canceled)$/.test(fulVal)) {
        meta.unfulfilled = true;
      }
    }

    const validIds = new Set();
    let excludedCancelled = 0;
    let excludedRefunded = 0;
    let excludedUnfulfilled = 0;

    for (const [id, meta] of orderMeta.entries()) {
      if (meta.cancelled) {
        excludedCancelled += 1;
      } else if (meta.refunded) {
        excludedRefunded += 1;
      } else if (meta.unfulfilled && !meta.sawFulfilled) {
        excludedUnfulfilled += 1;
      } else {
        validIds.add(id);
      }
    }

    return {
      error: null,
      validIds,
      totalOrders: orderMeta.size,
      totalRows: rows.length,
      excludedCancelled,
      excludedRefunded,
      excludedUnfulfilled,
    };
  }

  // ---- 7. Dispute Email & CSV Export Generators ----
  function generateDisputeEmail(auditResult, opts) {
    const o = Object.assign({ providerName: '3PL Account Team', brandName: '[Your Brand Name]', anonymize: false }, opts);
    const s = auditResult.summary;
    const invoices = Array.from(new Set(auditResult.flags.map((f) => f.invoiceId))).slice(0, 8);
    const period = s.months.length > 1 ? `${s.months[0]} to ${s.months[s.months.length - 1]}` : (s.months[0] || 'recent billing period');

    const confirmedFlags = auditResult.flags.filter((f) => f.bucket === 'confirmed');
    const needsProofFlags = auditResult.flags.filter((f) => f.bucket !== 'confirmed');

    const lines = [];
    lines.push(`Subject: Billing Audit & Credit Request — $${s.confirmedTotal.toLocaleString('en-US', { minimumFractionDigits: 2 })} Confirmed Claims (${period})`);
    lines.push('');
    lines.push(`Hi ${o.providerName},`);
    lines.push('');
    lines.push(`During our routine invoice reconciliation covering ${period} (Invoices: ${invoices.join(', ')}), we identified ${s.flaggedRows} line-item variances totaling $${s.recoverableTotal.toFixed(2)} (${s.overchargePct}% of $${s.totalSpend.toLocaleString('en-US', { minimumFractionDigits: 2 })} audited spend). To keep review fast and fair, we separated confirmed billing claims from items that simply need supporting backup:`);
    lines.push('');
    lines.push(`1) CONFIRMED BILLING CLAIMS (Requesting Credit Memo: $${s.confirmedTotal.toFixed(2)} across ${s.confirmedRows} line(s)):`);
    if (confirmedFlags.length === 0) {
      lines.push('• None in this period.');
    } else {
      confirmedFlags.slice(0, 6).forEach((f) => {
        const ord = o.anonymize && f.orderId !== '—' ? maskId(f.orderId) : f.orderId;
        lines.push(`• [${f.invoiceId} | ${f.date} | Order ${ord}] ${f.rawFee}: Billed $${f.invoiced.toFixed(2)} vs. Expected $${f.expected.toFixed(2)} (Claim: +$${f.overcharge.toFixed(2)}) — ${f.ruleLabel}`);
      });
    }

    if (needsProofFlags.length > 0) {
      lines.push('');
      lines.push(`2) ITEMS REQUIRING 3PL BACKUP / RATE AMENDMENT ($${s.needsProofTotal.toFixed(2)} across ${s.needsProofRows} line(s)):`);
      needsProofFlags.slice(0, 4).forEach((f) => {
        const ord = o.anonymize && f.orderId !== '—' ? maskId(f.orderId) : f.orderId;
        lines.push(`• [${f.invoiceId} | ${f.date} | Order ${ord}] ${f.rawFee}: Billed $${f.invoiced.toFixed(2)} vs. Baseline $${f.expected.toFixed(2)} (Diff: +$${f.overcharge.toFixed(2)}) — ${f.ruleLabel}`);
      });
    }

    if (auditResult.renamedAlerts.length > 0) {
      lines.push('');
      lines.push('Unannounced Fee Renaming / Rate Drift Observed:');
      auditResult.renamedAlerts.forEach((r) => {
        lines.push(`• "${r.fromLabel}" (${r.fromMonth}, avg $${r.baselineUnit.toFixed(2)}) billed as "${r.toLabel}" (${r.toMonth}, avg $${r.latestUnit.toFixed(2)}, ${r.pctChange > 0 ? '+' : ''}${r.pctChange}%).`);
      });
    }

    lines.push('');
    lines.push(`Please review the attached itemized audit export and confirm credit issuance of $${s.confirmedTotal.toFixed(2)} for confirmed claims on our next statement, along with rate-card/ASN backup for the ${s.needsProofRows} proof-requested line(s).`);
    lines.push('');
    lines.push('Best regards,');
    lines.push(o.brandName);

    return lines.join('\n');
  }

  function generateAuditCSV(flags, anonymize) {
    const headers = [
      'Row', 'Invoice_ID', 'Date', 'Order_ID', 'Tracking', 'Warehouse',
      'Raw_Fee_Name', 'Normalized_Category', 'Qty', 'Invoiced_USD',
      'Expected_USD', 'Overcharge_USD', 'Claim_Bucket', 'Primary_Rule', 'Secondary_Flags', 'Severity', 'Evidence'
    ];
    const esc = (v) => {
      const str = String(v === null || v === undefined ? '' : v);
      return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
    };
    const rows = [headers.join(',')];
    for (const f of flags) {
      const ord = anonymize && f.orderId !== '—' ? maskId(f.orderId) : f.orderId;
      const trk = anonymize && f.tracking !== '—' ? maskId(f.tracking) : f.tracking;
      rows.push([
        f.rowNum, f.invoiceId, f.date, ord, trk, f.warehouse,
        f.rawFee, f.canonicalFee, f.qty, f.invoiced.toFixed(2),
        f.expected.toFixed(2), f.overcharge.toFixed(2), f.bucketLabel || 'Confirmed Billing Claim',
        f.ruleLabel, (f.secondaryTags || []).join('; '), f.severity, f.evidence
      ].map(esc).join(','));
    }
    return rows.join('\n');
  }

  function maskId(s) {
    if (!s || s.length <= 4) return '****';
    return s.slice(0, 2) + '****' + s.slice(-3);
  }

  function round2(n) {
    return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
  }

  function round1(n) {
    return Math.round((Number(n) + Number.EPSILON) * 10) / 10;
  }

  // ---- 8. Realistic 3-Month DTC Brand Sample Datasets (Deterministic, ~5.3% Realistic Overcharge + VTR Showcase) ----
  function buildShipBobSampleCSV() {
    const lines = [
      'Invoice ID,Transaction Date,Order ID,Tracking Number,Carrier,Fulfillment Center,Transaction Type,Quantity,Invoice Amount,Details'
    ];
    const rows = [];

    // Realistic 3-month DTC brand (2026-10 to 2026-12): ~65 orders/mo, ~6.2% realistic recoverable variance, plus 3 silent VTR carrier switches
    const months = [
      { inv: 'INV-2026-10', ym: '2026-10', pick: 2.50, extra: 0.45, fuelName: 'Fuel Adjustment', fuel: 0.95, shipBase: 8.95, storageRate: 15.00, orderCount: 64, spikeIndices: [], dupPickIdx: -1, dupShipIdx: -1, cardFee: 0, portalFee: 0, dupStorage: false, missingPldIdx: -1, vtrSwaps: {} },
      { inv: 'INV-2026-11', ym: '2026-11', pick: 2.50, extra: 0.45, fuelName: 'Fuel Adjustment', fuel: 0.98, shipBase: 8.95, storageRate: 15.00, orderCount: 66, spikeIndices: [14, 41], dupPickIdx: 22, dupShipIdx: -1, cardFee: 0, portalFee: 0, dupStorage: false, missingPldIdx: -1, vtrSwaps: { 36: { carrier: 'UniUni', trkPrefix: 'UUS55A' } } },
      { inv: 'INV-2026-12', ym: '2026-12', pick: 2.50, extra: 0.45, fuelName: 'Energy Recovery Fee', fuel: 1.45, shipBase: 9.00, storageRate: 15.00, orderCount: 68, spikeIndices: [9, 28, 49], dupPickIdx: -1, dupShipIdx: 31, cardFee: 36.40, portalFee: 65.00, dupStorage: true, missingPldIdx: 19, vtrSwaps: { 12: { carrier: 'SpeedX', trkPrefix: 'SPX99A' }, 44: { carrier: 'PiggyShip', trkPrefix: 'PG88AA' } } },
    ];

    let ordSeq = 10400;
    months.forEach((m, mi) => {
      for (let i = 0; i < m.orderCount; i++) {
        ordSeq++;
        const day = String(Math.min(28, 1 + Math.floor((i / m.orderCount) * 27))).padStart(2, '0');
        const date = `${m.ym}-${day}`;
        const oid = `SH-${ordSeq}`;
        const swap = m.vtrSwaps[i] || null;
        const carrier = swap ? swap.carrier : (i % 3 === 0 ? 'USPS Ground Advantage' : 'UPS Ground');
        const trk = swap
          ? `${swap.trkPrefix}${ordSeq}99`
          : (i % 3 === 0 ? `9400111899223344${ordSeq}` : `1Z999${String.fromCharCode(65 + mi)}A101${ordSeq}`);
        const fc = i % 3 === 0 ? 'Dallas TX' : 'Chicago IL';

        // Subtle mid-Dec silent pick creep only on last 8 orders of Dec (+12% over $2.50)
        const pickAmt = (mi === 2 && i >= m.orderCount - 8) ? 2.80 : m.pick;
        rows.push([m.inv, date, oid, trk, carrier, fc, 'Pick & Pack', 1, pickAmt.toFixed(2), 'DTC Base Pick']);
        if (i === m.dupPickIdx) {
          rows.push([m.inv, date, oid, trk, carrier, fc, 'Pick & Pack', 1, pickAmt.toFixed(2), 'Duplicate pick line']);
        }
        if (i % 4 === 0) {
          const extraQty = (i % 8 === 0) ? 3 : 2;
          rows.push([m.inv, date, oid, trk, carrier, fc, 'Additional Pick', extraQty, (extraQty * m.extra).toFixed(2), `${extraQty} extra SKUs`]);
        }

        const isSpike = m.spikeIndices.includes(i);
        const shipAmt = isSpike ? (15.80 + (i % 3) * 1.10) : (m.shipBase + (i % 4) * 0.35);
        rows.push([m.inv, date, oid, trk, carrier, fc, 'Shipping', 1, shipAmt.toFixed(2), isSpike ? 'Carrier DIM jump outlier' : carrier]);

        // Valid split shipment in Month 1 (different tracking #, should NOT be flagged as duplicate)
        if (mi === 0 && i === 10) {
          rows.push([m.inv, date, oid, `${trk}B`, 'UPS Ground', fc, 'Shipping', 1, '8.85', 'Split shipment parcel 2 of 2']);
        }
        // True duplicate shipping rebill (same order + same tracking + same amount)
        if (i === m.dupShipIdx) {
          rows.push([m.inv, date, oid, trk, carrier, fc, 'Shipping', 1, shipAmt.toFixed(2), 'Duplicate carrier rebill']);
        }
        // Dec 21 UPS WMS Missing PLD Penalty (100% 3PL fault)
        if (i === m.missingPldIdx) {
          rows.push([m.inv, date, oid, trk, 'UPS Ground', fc, 'Missing PLD Fee', 1, '5.10', 'UPS missing electronic PLD penalty']);
        }
        // Fuel / Renamed Energy Recovery Fee on every 3rd order
        if (i % 3 === 0) {
          rows.push([m.inv, date, oid, trk, carrier, fc, m.fuelName, 1, m.fuel.toFixed(2), 'Carrier fuel/energy pass-through']);
        }
      }

      // Monthly warehouse charges
      rows.push([m.inv, `${m.ym}-20`, '', '', '', 'Chicago IL', 'WRO Receiving', 4, '140.00', '4 pallets inbound receiving']);
      rows.push([m.inv, `${m.ym}-28`, '', '', '', 'Chicago IL', 'Bin Storage', 10, (10 * m.storageRate).toFixed(2), '10 active storage bins']);
      if (m.dupStorage) {
        rows.push([m.inv, `${m.ym}-28`, '', '', '', 'Chicago IL', 'Bin Storage', 10, (10 * m.storageRate).toFixed(2), 'Month-end cutoff duplicate storage']);
      }
      if (m.portalFee > 0) {
        rows.push([m.inv, `${m.ym}-30`, '', '', '', 'Chicago IL', 'Technology Portal Fee', 1, m.portalFee.toFixed(2), 'Uncontracted software platform fee']);
      }
      if (m.cardFee > 0) {
        rows.push([m.inv, `${m.ym}-30`, '', '', '', 'Chicago IL', 'Credit Card Surcharge', 1, m.cardFee.toFixed(2), 'Avoidable 3% card surcharge']);
      }
    });

    rows.forEach((r) => lines.push(r.join(',')));
    return lines.join('\n');
  }

  function buildRegional3PLSampleCSV() {
    const lines = [
      'Bill #,Billing Date,Order Ref,Tracking #,Warehouse,Charge Type,Units,Total Charge,Memo'
    ];
    const rows = [];
    const months = [
      { inv: 'B-2609', ym: '2026-09', pick: 2.45, fuelName: 'Fuel Surcharge', fuel: 0.85, shipBase: 9.10, palletRate: 15.00, orders: 32, adminFee: 0, specialFee: 0 },
      { inv: 'B-2610', ym: '2026-10', pick: 2.85, fuelName: 'Carrier Index Fee', fuel: 1.55, shipBase: 10.40, palletRate: 19.00, orders: 35, adminFee: 95.00, specialFee: 140.00 },
    ];
    let seq = 8800;
    months.forEach((m, mi) => {
      for (let i = 0; i < m.orders; i++) {
        seq++;
        const day = String(Math.min(28, 1 + Math.floor((i / m.orders) * 26))).padStart(2, '0');
        const date = `${m.ym}-${day}`;
        const oid = `ORD-${seq}`;
        const trk = `9400111${seq}`;
        rows.push([m.inv, date, oid, trk, 'NJ-East', 'Order Fulfillment', 1, m.pick.toFixed(2), 'DTC pick & pack']);
        const shipAmt = (mi === 1 && (i === 5 || i === 18 || i === 29)) ? 16.25 : (m.shipBase + (i % 4) * 0.45);
        rows.push([m.inv, date, oid, trk, 'NJ-East', 'Postage', 1, shipAmt.toFixed(2), 'Outbound parcel']);
        rows.push([m.inv, date, oid, trk, 'NJ-East', m.fuelName, 1, m.fuel.toFixed(2), 'Fuel component']);
        if (mi === 1 && i % 7 === 0) {
          rows.push([m.inv, date, oid, trk, 'NJ-East', 'Packaging Supplies', 1, '1.65', 'Poly mailer + dunnage']);
        }
      }
      rows.push([m.inv, `${m.ym}-28`, '', '', 'NJ-East', 'Pallet Storage', 10, (10 * m.palletRate).toFixed(2), '10 pallets monthly storage']);
      if (m.specialFee > 0) rows.push([m.inv, `${m.ym}-22`, '', '', 'NJ-East', 'Special Project Labor', 2, m.specialFee.toFixed(2), 'Unapproved relabeling hours']);
      if (m.adminFee > 0) rows.push([m.inv, `${m.ym}-30`, '', '', 'NJ-East', 'Warehouse Admin Fee', 1, m.adminFee.toFixed(2), 'Monthly account admin']);
    });
    rows.forEach((r) => lines.push(r.join(',')));
    return lines.join('\n');
  }

  return {
    FEE_ALIASES,
    FEE_FAMILIES,
    parseCSV,
    detectColumns,
    classifyFee,
    extractValidShopifyOrderIds,
    DEFAULT_RATE_CARD,
    runAudit,
    auditCarrierVTR,
    generateDisputeEmail,
    generateVTRNotice,
    generateAuditCSV,
    buildShipBobSampleCSV,
    buildRegional3PLSampleCSV,
  };
});
