/**
 * UseLedgerDrift — Zero-Dependency Local XLSX Parser & CFO Executive PDF Generator
 * Runs 100% client-side with ZERO third-party CDN calls and ZERO network requests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.LedgerDriftLocalIO = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // =========================================================================
  // 1. Pure-JS OOXML (.xlsx) Parser using Native DecompressionStream (or Node zlib)
  // =========================================================================
  async function inflateRawBytes(bytes) {
    if (typeof DecompressionStream !== 'undefined') {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const out = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(out);
    }
    if (typeof require === 'function') {
      const zlib = require('zlib');
      return new Uint8Array(zlib.inflateRawSync(Buffer.from(bytes)));
    }
    throw new Error('This browser does not support native XLSX decompression. Please export as CSV.');
  }

  async function unzipXLSXEntries(arrayBuffer) {
    const u8 = new Uint8Array(arrayBuffer);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    // Locate End of Central Directory (EOCD) signature 0x06054b50
    let eocdOffset = -1;
    const minOff = Math.max(0, u8.length - 65557);
    for (let i = u8.length - 22; i >= minOff; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) throw new Error('Invalid .xlsx file (not a ZIP archive).');

    const totalEntries = dv.getUint16(eocdOffset + 10, true);
    const cdOffset = dv.getUint32(eocdOffset + 16, true);
    const decoder = new TextDecoder('utf-8');
    const entries = new Map();

    let ptr = cdOffset;
    for (let e = 0; e < totalEntries; e++) {
      if (dv.getUint32(ptr, true) !== 0x02014b50) break;
      const method = dv.getUint16(ptr + 10, true);
      const compSize = dv.getUint32(ptr + 20, true);
      const nameLen = dv.getUint16(ptr + 28, true);
      const extraLen = dv.getUint16(ptr + 30, true);
      const commentLen = dv.getUint16(ptr + 32, true);
      const localOff = dv.getUint32(ptr + 42, true);
      const name = decoder.decode(u8.subarray(ptr + 46, ptr + 46 + nameLen));
      ptr += 46 + nameLen + extraLen + commentLen;

      if (
        name === 'xl/sharedStrings.xml' ||
        name === 'xl/styles.xml' ||
        name === 'xl/workbook.xml' ||
        name === 'xl/_rels/workbook.xml.rels' ||
        /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
      ) {
        if (dv.getUint32(localOff, true) !== 0x04034b50) continue;
        const lNameLen = dv.getUint16(localOff + 26, true);
        const lExtraLen = dv.getUint16(localOff + 28, true);
        const dataStart = localOff + 30 + lNameLen + lExtraLen;
        const raw = u8.subarray(dataStart, dataStart + compSize);
        let plain;
        if (method === 0) plain = raw;
        else if (method === 8) plain = await inflateRawBytes(raw);
        else continue;
        entries.set(name, decoder.decode(plain));
      }
    }
    return entries;
  }

  function decodeXmlEntities(str) {
    if (!str) return '';
    return str
      .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }

  function colLettersToIndex(letters) {
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
      idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx - 1;
  }

  function excelSerialToISO(serial) {
    const n = Number(serial);
    if (!isFinite(n) || n < 20000 || n > 80000) return String(serial);
    const utcDays = Math.floor(n - 25569);
    const d = new Date(utcDays * 86400 * 1000);
    if (isNaN(d.getTime())) return String(serial);
    return d.toISOString().slice(0, 10);
  }

  function parseDateStyleIndices(stylesXml) {
    const dateStyles = new Set();
    if (!stylesXml) return dateStyles;
    const customDateFmtIds = new Set();
    const numFmtRe = /<numFmt\b[^>]*numFmtId="(\d+)"[^>]*formatCode="([^"]*)"/g;
    let m;
    while ((m = numFmtRe.exec(stylesXml))) {
      const code = m[2].replace(/"[^"]*"/g, '').toLowerCase();
      if (/[ymd]/.test(code) && !/^\[?\$/.test(code)) {
        customDateFmtIds.add(parseInt(m[1], 10));
      }
    }
    const cellXfsMatch = stylesXml.match(/<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/);
    if (!cellXfsMatch) return dateStyles;
    const xfRe = /<xf\b([^>]*)\/?>/g;
    let xfIdx = 0;
    while ((m = xfRe.exec(cellXfsMatch[1]))) {
      const attrs = m[1];
      const fmtMatch = attrs.match(/numFmtId="(\d+)"/);
      if (fmtMatch) {
        const fid = parseInt(fmtMatch[1], 10);
        if ((fid >= 14 && fid <= 22) || (fid >= 45 && fid <= 47) || customDateFmtIds.has(fid)) {
          dateStyles.add(xfIdx);
        }
      }
      xfIdx++;
    }
    return dateStyles;
  }

  function parseSharedStrings(xml) {
    const out = [];
    if (!xml) return out;
    const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
    let m;
    while ((m = siRe.exec(xml))) {
      const inner = m[1];
      const parts = [];
      const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
      let tm;
      while ((tm = tRe.exec(inner))) {
        parts.push(decodeXmlEntities(tm[1]));
      }
      out.push(parts.join(''));
    }
    return out;
  }

  function parseSheetXmlToGrid(sheetXml, sharedStrings, dateStyles) {
    const grid = [];
    const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
    let rm;
    while ((rm = rowRe.exec(sheetXml))) {
      const rowXml = rm[1];
      const rowArr = [];
      const cellRe = /<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let cm;
      let fallbackCol = 0;
      while ((cm = cellRe.exec(rowXml))) {
        const attrs = cm[1] || '';
        const body = cm[2] || '';
        const refMatch = attrs.match(/\br="([A-Z]+)\d+"/i);
        const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : fallbackCol;
        fallbackCol = colIdx + 1;

        const typeMatch = attrs.match(/\bt="([^"]+)"/);
        const cellType = typeMatch ? typeMatch[1] : '';
        const styleMatch = attrs.match(/\bs="(\d+)"/);
        const styleIdx = styleMatch ? parseInt(styleMatch[1], 10) : -1;

        let val = '';
        if (cellType === 'inlineStr') {
          const parts = [];
          const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
          let tm;
          while ((tm = tRe.exec(body))) parts.push(decodeXmlEntities(tm[1]));
          val = parts.join('');
        } else {
          const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]) : '';
          if (cellType === 's') {
            const sIdx = parseInt(rawV, 10);
            val = sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
          } else if (cellType === 'b') {
            val = rawV === '1' ? 'TRUE' : 'FALSE';
          } else if (cellType === 'str' || cellType === 'e') {
            val = rawV;
          } else if (rawV !== '' && styleIdx >= 0 && dateStyles.has(styleIdx)) {
            val = excelSerialToISO(rawV);
          } else {
            val = rawV;
          }
        }
        rowArr[colIdx] = String(val).trim();
      }
      if (rowArr.some((v) => v && v !== '')) {
        grid.push(rowArr);
      }
    }
    return grid;
  }

  async function parseXLSXArrayBuffer(arrayBuffer) {
    const entries = await unzipXLSXEntries(arrayBuffer);
    const sharedStrings = parseSharedStrings(entries.get('xl/sharedStrings.xml'));
    const dateStyles = parseDateStyleIndices(entries.get('xl/styles.xml'));

    // Pick first worksheet via workbook.xml / rels or fallback to sheet1.xml
    let sheetPath = 'xl/worksheets/sheet1.xml';
    let sheetName = 'Sheet1';
    const wbXml = entries.get('xl/workbook.xml');
    const relsXml = entries.get('xl/_rels/workbook.xml.rels');
    if (wbXml) {
      const shMatch = wbXml.match(/<sheet\b[^>]*name="([^"]+)"[^>]*r:id="([^"]+)"/);
      if (shMatch) {
        sheetName = decodeXmlEntities(shMatch[1]);
        if (relsXml) {
          const rid = shMatch[2].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const relMatch = relsXml.match(new RegExp(`<Relationship\\b[^>]*Id="${rid}"[^>]*Target="([^"]+)"`));
          if (relMatch) {
            const target = relMatch[1].replace(/^\/+/, '');
            sheetPath = target.startsWith('xl/') ? target : `xl/${target}`;
          }
        }
      }
    }

    const sheetXml = entries.get(sheetPath) || entries.get('xl/worksheets/sheet1.xml');
    if (!sheetXml) throw new Error('Could not find worksheet data inside .xlsx file.');

    const grid = parseSheetXmlToGrid(sheetXml, sharedStrings, dateStyles);
    if (grid.length < 2) return { headers: grid[0] || [], rows: [], sheetName };

    // Auto-skip title/summary banner rows above the actual header row (look for first row with >=3 non-empty cells)
    let headerIdx = 0;
    for (let i = 0; i < Math.min(8, grid.length - 1); i++) {
      const nonEmpty = grid[i].filter((c) => c && c.trim() !== '').length;
      if (nonEmpty >= 3) {
        headerIdx = i;
        break;
      }
    }

    const headers = grid[headerIdx].map((h, idx) => (h && h.trim() ? h.trim() : `Col_${idx + 1}`));
    const records = [];
    for (let r = headerIdx + 1; r < grid.length; r++) {
      const row = grid[r];
      const obj = { __rowNum: r + 1 };
      let hasVal = false;
      headers.forEach((h, c) => {
        const val = row[c] !== undefined ? String(row[c]).trim() : '';
        if (val !== '') hasVal = true;
        obj[h] = val;
      });
      if (hasVal) records.push(obj);
    }

    // Post-pass: convert plain numeric Excel serial dates in Date-like columns if styles omitted date formatting
    const dateHeaders = headers.filter((h) => /date/i.test(h));
    if (dateHeaders.length > 0) {
      for (const rec of records) {
        for (const dh of dateHeaders) {
          if (/^\d{5}(\.\d+)?$/.test(rec[dh])) {
            rec[dh] = excelSerialToISO(rec[dh]);
          }
        }
      }
    }

    return { headers, rows: records, sheetName };
  }

  // =========================================================================
  // 2. Pure-JS CFO Executive PDF 1.4 Generator (White-Label Ready, 0 CDN)
  // =========================================================================
  function pdfAscii(str) {
    return String(str == null ? '' : str)
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/\u2192/g, '->')
      .replace(/\u2022/g, '*')
      .replace(/[^\x20-\x7E]/g, ' ')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  }

  function truncate(s, maxLen) {
    const str = String(s == null ? '' : s);
    return str.length <= maxLen ? str : str.slice(0, maxLen - 2) + '..';
  }

  function fmtUSD(n) {
    return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function maskId(s) {
    if (!s || s === '-' || s === '—' || s.length <= 4) return s === '—' ? '-' : '****';
    return s.slice(0, 2) + '****' + s.slice(-3);
  }

  function generateCFOPDFBytes(audit, opts) {
    const o = Object.assign(
      {
        firmName: 'UseLedgerDrift — 3PL Invoice Audit',
        brandName: 'Client 3PL Billing Reconciliation',
        preset: '3PL Billing Export',
        anonymize: false,
      },
      opts || {}
    );

    const s = audit.summary;
    const vtr = audit.vtrCompliance || { checkedShipments: 0, vtrPct: 100, riskCount: 0, status: 'safe' };
    const period = s.months.length > 1 ? `${s.months[0]} to ${s.months[s.months.length - 1]}` : (s.months[0] || 'Current Period');
    const today = new Date().toISOString().slice(0, 10);

    const pages = [];
    let cmds = [];
    let y = 740;

    function newPage() {
      if (cmds.length > 0) pages.push(cmds.join('\n'));
      cmds = [];
      y = 745;
    }

    function drawRect(x, yPos, w, h, rgbFill, rgbStroke) {
      cmds.push('q');
      if (rgbFill) {
        cmds.push(`${rgbFill} rg`);
      }
      if (rgbStroke) {
        cmds.push(`${rgbStroke} RG 0.7 w`);
      }
      cmds.push(`${x.toFixed(1)} ${yPos.toFixed(1)} ${w.toFixed(1)} ${h.toFixed(1)} re ${rgbFill && rgbStroke ? 'B' : rgbFill ? 'f' : 'S'}`);
      cmds.push('Q');
    }

    function drawText(text, x, yPos, size, font, rgb) {
      cmds.push('q');
      if (rgb) cmds.push(`${rgb} rg`);
      cmds.push(`BT /${font || 'F1'} ${size} Tf ${x.toFixed(1)} ${yPos.toFixed(1)} Td (${pdfAscii(text)}) Tj ET`);
      cmds.push('Q');
    }

    function drawLine(x1, y1, x2, y2, rgb) {
      cmds.push(`q ${rgb || '0.86 0.85 0.82'} RG 0.6 w ${x1.toFixed(1)} ${y1.toFixed(1)} m ${x2.toFixed(1)} ${y2.toFixed(1)} l S Q`);
    }

    // ---- Page 1 Header Banner ----
    drawRect(0, 728, 612, 64, '0.08 0.14 0.11', null);
    drawText(truncate(o.firmName, 58), 36, 762, 16, 'F2', '1 1 1');
    drawText(`CFO Executive 3PL Audit Report  |  ${truncate(o.brandName, 40)}`, 36, 742, 9.5, 'F1', '0.80 0.88 0.84');
    drawText(`Generated: ${today}`, 488, 762, 9, 'F1', '0.80 0.88 0.84');
    drawText('100% Local Zero-Upload', 475, 742, 8.5, 'F2', '0.52 0.88 0.75');

    y = 706;
    drawText(`Billing Period: ${period}   |   Format: ${truncate(o.preset, 42)}   |   Lines Audited: ${s.totalRows}`, 36, y, 9, 'F1', '0.35 0.40 0.37');
    y -= 14;

    // ---- KPI Boxes (4 across) ----
    const kpiW = 128;
    const kpiGap = 9;
    const kpis = [
      { label: 'TOTAL AUDITED SPEND', val: fmtUSD(s.totalSpend), sub: `${s.orderCount} unique orders`, color: '0.08 0.14 0.11' },
      { label: 'CONFIRMED CLAIMS (B1)', val: fmtUSD(s.confirmedTotal), sub: `${s.confirmedRows} credit-ready lines`, color: '0.70 0.17 0.13' },
      { label: 'NEEDS 3PL PROOF (B2)', val: fmtUSD(s.needsProofTotal), sub: `${s.needsProofRows} backup-needed lines`, color: '0.60 0.34 0.03' },
      { label: 'EFFECTIVE COST / ORDER', val: s.orderCount > 0 ? fmtUSD(s.costPerOrder) : 'N/A', sub: `${s.overchargePct}% total variance`, color: '0.08 0.37 0.29' },
    ];
    kpis.forEach((k, idx) => {
      const bx = 36 + idx * (kpiW + kpiGap);
      drawRect(bx, y - 54, kpiW, 54, '0.97 0.96 0.95', '0.86 0.85 0.82');
      drawText(k.label, bx + 8, y - 15, 7, 'F2', '0.40 0.44 0.41');
      drawText(k.val, bx + 8, y - 34, 13.5, 'F2', k.color);
      drawText(k.sub, bx + 8, y - 47, 7.5, 'F1', '0.45 0.49 0.46');
    });
    y -= 74;

    // ---- Dual-Bucket Executive Summary + VTR Compliance ----
    drawText('1. Executive Summary & Dual-Bucket Claim Separation', 36, y, 11.5, 'F2', '0.08 0.14 0.11');
    y -= 15;
    drawText(`* Bucket 1 - Confirmed Billing Claims: ${fmtUSD(s.confirmedTotal)} (${s.confirmedRows} lines) — Duplicates, uncontracted fees, rate breaches, WMS penalties.`, 42, y, 8.5, 'F1', '0.15 0.20 0.17');
    y -= 13;
    drawText(`* Bucket 2 - Items Requiring 3PL Proof: ${fmtUSD(s.needsProofTotal)} (${s.needsProofRows} lines) — Postage outliers, MoM drift, compliance/storage exceptions.`, 42, y, 8.5, 'F1', '0.15 0.20 0.17');
    y -= 13;
    const vtrLine = vtr.checkedShipments > 0
      ? `* Amazon / Walmart FBM VTR Check: ${vtr.vtrPct}% approved (${vtr.approvedCount}/${vtr.checkedShipments} shipments, ${vtr.riskCount} non-integrated or missing tracking).`
      : '* Amazon / Walmart FBM VTR Check: No outbound shipping lines detected in this export.';
    drawText(vtrLine, 42, y, 8.5, 'F1', vtr.riskCount > 0 ? '0.70 0.17 0.13' : '0.08 0.37 0.29');
    y -= 18;

    // ---- Attribution by Rule ----
    drawText('2. Variance Attribution by Audit Rule (Zero Double-Counting)', 36, y, 11.5, 'F2', '0.08 0.14 0.11');
    y -= 14;
    drawRect(36, y - 14, 540, 15, '0.94 0.93 0.90', null);
    drawText('Audit Rule', 42, y - 10, 8, 'F2', '0.30 0.35 0.32');
    drawText('Lines', 370, y - 10, 8, 'F2', '0.30 0.35 0.32');
    drawText('Flagged Variance (USD)', 460, y - 10, 8, 'F2', '0.30 0.35 0.32');
    y -= 16;

    const rules = (audit.ruleSummary || []).slice(0, 8);
    if (rules.length === 0) {
      drawText('No billing variances detected under the active rate card.', 42, y - 10, 8.5, 'F1', '0.35 0.40 0.37');
      y -= 16;
    } else {
      rules.forEach((r) => {
        y -= 13;
        drawText(truncate(r.label, 52), 42, y, 8.5, 'F1', '0.12 0.16 0.14');
        drawText(String(r.count), 374, y, 8.5, 'F1', '0.12 0.16 0.14');
        drawText(fmtUSD(r.amount), 480, y, 8.5, 'F2', '0.70 0.17 0.13');
        drawLine(36, y - 3, 576, y - 3);
      });
    }

    y -= 18;

    // ---- Renamed Surcharge Alerts ----
    if (audit.renamedAlerts && audit.renamedAlerts.length > 0) {
      drawText('3. Unannounced Fee Renaming & Silent Drift Alerts', 36, y, 11.5, 'F2', '0.60 0.34 0.03');
      y -= 14;
      audit.renamedAlerts.slice(0, 4).forEach((al) => {
        drawText(
          truncate(`* ${al.canonicalFee}: "${al.fromLabel}" (${al.fromMonth}, ${fmtUSD(al.baselineUnit)}) -> "${al.toLabel}" (${al.toMonth}, ${fmtUSD(al.latestUnit)}, ${al.pctChange >= 0 ? '+' : ''}${al.pctChange}%)`, 102),
          42,
          y,
          8.2,
          'F1',
          '0.15 0.20 0.17'
        );
        y -= 13;
      });
      y -= 8;
    }

    // ---- Itemized Exception Table ----
    function drawExceptionTableHeader() {
      drawText('Itemized Exception Ledger (Top Discrepancies — See CSV for Complete Raw Export)', 36, y, 11, 'F2', '0.08 0.14 0.11');
      y -= 14;
      drawRect(36, y - 14, 540, 15, '0.94 0.93 0.90', null);
      drawText('Row / Inv', 40, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      drawText('Order ID', 115, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      drawText('Billed Fee Line', 185, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      drawText('Bucket', 325, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      drawText('Billed', 415, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      drawText('Exp.', 465, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      drawText('Claim', 520, y - 10, 7.5, 'F2', '0.30 0.35 0.32');
      y -= 17;
    }

    if (y < 140) newPage();
    drawExceptionTableHeader();

    const maxPdfRows = Math.min((audit.flags || []).length, 45);
    for (let i = 0; i < maxPdfRows; i++) {
      if (y < 64) {
        drawText(`Page ${pages.length + 1}  |  ${truncate(o.firmName, 45)}  |  Confidential Financial Audit`, 36, 28, 7.5, 'F1', '0.50 0.54 0.52');
        newPage();
        drawExceptionTableHeader();
      }
      const f = audit.flags[i];
      const ord = o.anonymize && f.orderId !== '—' ? maskId(f.orderId) : f.orderId;
      y -= 12;
      drawText(truncate(`#${f.rowNum} ${f.invoiceId}`, 15), 40, y, 7.5, 'F1', '0.15 0.20 0.17');
      drawText(truncate(ord === '—' ? '-' : ord, 13), 115, y, 7.5, 'F1', '0.15 0.20 0.17');
      drawText(truncate(f.rawFee, 28), 185, y, 7.5, 'F1', '0.10 0.14 0.12');
      drawText(f.bucket === 'confirmed' ? 'Confirmed' : 'Needs Proof', 325, y, 7.5, 'F2', f.bucket === 'confirmed' ? '0.70 0.17 0.13' : '0.60 0.34 0.03');
      drawText(fmtUSD(f.invoiced), 415, y, 7.5, 'F1', '0.15 0.20 0.17');
      drawText(fmtUSD(f.expected), 465, y, 7.5, 'F1', '0.35 0.40 0.37');
      drawText(`+${fmtUSD(f.overcharge)}`, 518, y, 7.5, 'F2', '0.70 0.17 0.13');
      drawLine(36, y - 3, 576, y - 3);
    }

    if ((audit.flags || []).length > maxPdfRows) {
      y -= 14;
      drawText(`+ ${audit.flags.length - maxPdfRows} additional flagged rows included in the accompanying 17-column Exceptions CSV.`, 36, y, 8, 'F1', '0.40 0.44 0.41');
    }

    drawText(`Page ${pages.length + 1}  |  ${truncate(o.firmName, 45)}  |  Generated locally with zero server upload (useledgerdrift.com)`, 36, 28, 7.5, 'F1', '0.50 0.54 0.52');
    pages.push(cmds.join('\n'));

    // ---- Assemble valid PDF 1.4 object stream ----
    const objects = [];
    // 1: Catalog, 2: Pages, 3: Helvetica, 4: Helvetica-Bold
    objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    const pageObjIds = [];
    const firstPageObjId = 5;
    for (let p = 0; p < pages.length; p++) {
      pageObjIds.push(firstPageObjId + p * 2);
    }
    objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>\nendobj\n`);
    objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n');
    objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n');

    pages.forEach((streamText, idx) => {
      const pageId = firstPageObjId + idx * 2;
      const contentId = pageId + 1;
      objects.push(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
      );
      objects.push(
        `${contentId} 0 obj\n<< /Length ${streamText.length} >>\nstream\n${streamText}\nendstream\nendobj\n`
      );
    });

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (const obj of objects) {
      offsets.push(pdf.length);
      pdf += obj;
    }
    const xrefStart = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      pdf += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;

    const bytes = new Uint8Array(pdf.length);
    for (let i = 0; i < pdf.length; i++) bytes[i] = pdf.charCodeAt(i) & 0xff;
    return bytes;
  }

  return {
    parseXLSXArrayBuffer,
    generateCFOPDFBytes,
  };
});
