(function () {
  'use strict';

  const E = window.ThreePLAuditEngine;
  const IO = window.LedgerDriftLocalIO;

  // Live Formspree endpoint for Anonymized 3PL Header Requests & fallback invoice requests (NEVER sends raw invoice rows)
  const FORMSPREE_ENDPOINT = 'https://formspree.io/f/moedbggo';

  // Waffo Pancake checkout is driven dynamically by Worker /api/checkout/config & /api/checkout/create.
  // While Waffo Merchant ID / Private Key / Product IDs are not yet set in Cloudflare, the modal gracefully falls back to invoice request mode.
  const PRO_CONFIG = {
    freeVisibleExceptionRows: 3,
    freeVisibleVtrRows: 2,
  };

  const LS_PRO_KEY = 'useledgerdrift_pro_token_v1';
  const LS_PROFILES_KEY = 'useledgerdrift_client_profiles_v1';
  const LS_LEDGER_KEY = 'useledgerdrift_credit_ledger_v1';
  const LS_INSTANCE_KEY = 'useledgerdrift_browser_instance_v1';

  const state = {
    headers: [],
    rows: [],
    fileLabel: '',
    preset: '',
    colMap: {},
    rateCard: Object.assign({}, E.DEFAULT_RATE_CARD),
    shopifyOrderIds: new Set(),
    shopifyFileLabel: '',
    audit: null,
    activeRule: 'ALL',
    activeBucket: 'ALL',
    searchQuery: '',
    anonymize: false,
    showAllRows: false,
    isSample: false,
    proToken: null,
    checkoutConfig: null,
  };

  const $ = (id) => document.getElementById(id);

  function fmtUSD(n) {
    return '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function maskId(s) {
    if (!s || s === '—' || s.length <= 4) return s === '—' ? '—' : '****';
    return s.slice(0, 2) + '****' + s.slice(-3);
  }

  // ---- Local Pro Token & Browser Instance Helpers ----
  function getBrowserInstanceId() {
    try {
      let id = localStorage.getItem(LS_INSTANCE_KEY);
      if (!id) {
        id = 'ld-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
        localStorage.setItem(LS_INSTANCE_KEY, id);
      }
      return id;
    } catch {
      return 'ld-ephemeral';
    }
  }

  function loadProToken() {
    try {
      const raw = localStorage.getItem(LS_PRO_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && parsed.expiresAt && Date.parse(parsed.expiresAt) > Date.now()) {
        return parsed;
      }
      localStorage.removeItem(LS_PRO_KEY);
    } catch {
      return null;
    }
    return null;
  }

  function saveProToken(tok) {
    state.proToken = tok;
    try {
      localStorage.setItem(LS_PRO_KEY, JSON.stringify(tok));
    } catch {
      // ignore storage quota error
    }
    syncProHeaderUI();
  }

  function isProUnlocked() {
    if (state.isSample) return true;
    return !!(state.proToken && state.proToken.expiresAt && Date.parse(state.proToken.expiresAt) > Date.now());
  }

  function syncProHeaderUI() {
    const active = !!(state.proToken && Date.parse(state.proToken.expiresAt) > Date.now());
    const pill = $('pro-status-pill');
    const keyBtn = $('btn-open-key-modal');
    if (pill) {
      pill.classList.toggle('hidden', !active);
      if (active) {
        const tierLabel = state.proToken.tier === 'agency' ? 'Agency Pro ✓' : 'Local Pro ✓';
        pill.textContent = `${tierLabel} (${String(state.proToken.expiresAt).slice(0, 10)})`;
      }
    }
    if (keyBtn) {
      keyBtn.classList.toggle('hidden', active);
    }
  }

  // ---- File Loading (Supports 1–6 CSV or Excel .xlsx files dropped together — 100% Local) ----
  async function parseUploadedFile(file) {
    if (/\.xlsx$/i.test(file.name)) {
      const buf = await file.arrayBuffer();
      const parsed = await IO.parseXLSXArrayBuffer(buf);
      return { name: file.name, parsed };
    }
    const text = await file.text();
    return { name: file.name, parsed: E.parseCSV(text) };
  }

  function loadParsedFiles(filesData, opts) {
    const o = Object.assign({ isSample: false }, opts);
    let mergedHeaders = [];
    let mergedRows = [];
    let rowOffset = 1;

    filesData.forEach((f, idx) => {
      const parsed = f.parsed || E.parseCSV(f.text || '');
      if (!parsed || parsed.headers.length === 0 || parsed.rows.length === 0) return;
      if (idx === 0) {
        mergedHeaders = parsed.headers;
      }
      parsed.rows.forEach((r) => {
        const clone = Object.assign({}, r);
        clone.__rowNum = ++rowOffset;
        mergedRows.push(clone);
      });
    });

    if (mergedRows.length === 0) {
      alert('No valid billing rows found. Please upload a .csv or .xlsx billing export with a header row and at least one charge line.');
      return;
    }

    const detected = E.detectColumns(mergedHeaders);
    state.headers = mergedHeaders;
    state.rows = mergedRows;
    state.fileLabel = filesData.map((f) => f.name).join(' + ');
    state.preset = detected.preset;
    state.colMap = detected.mapping;
    state.activeRule = 'ALL';
    state.activeBucket = 'ALL';
    state.searchQuery = '';
    state.showAllRows = false;
    state.isSample = !!o.isSample;

    renderColumnMapper();
    syncRateCardInputs();
    recomputeAndRender();

    const sendBtn = $('btn-send-schema');
    if (sendBtn) {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Send Anonymized Headers Only';
    }
    if ($('schema-msg')) $('schema-msg').textContent = '';

    $('config-section').classList.remove('hidden');
    $('results-section').classList.remove('hidden');
    $('results-section').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function handleFileInput(fileList) {
    const files = Array.from(fileList || []).filter(
      (f) => /\.(csv|xlsx)$/i.test(f.name) || f.type.includes('csv') || f.type === 'text/plain' || f.type.includes('spreadsheet')
    );
    if (files.length === 0) {
      alert('Please upload one or more .csv or .xlsx billing export files from your 3PL.');
      return;
    }
    try {
      const parsedFiles = await Promise.all(files.map(parseUploadedFile));
      loadParsedFiles(parsedFiles, { isSample: false });
    } catch (err) {
      alert('Could not parse file: ' + (err && err.message ? err.message : 'Please ensure it is a valid .csv or .xlsx export.'));
    }
  }

  async function handleShopifyFile(fileList) {
    const file = fileList && fileList[0];
    if (!file) return;
    try {
      const res = await parseUploadedFile(file);
      const extracted = E.extractValidShopifyOrderIds(res.parsed);
      if (extracted.error) {
        alert(extracted.error);
        return;
      }
      state.shopifyOrderIds = extracted.validIds;
      const excluded = extracted.excludedCancelled + extracted.excludedRefunded + extracted.excludedUnfulfilled;
      state.shopifyFileLabel = `${file.name} (${extracted.validIds.size} fulfilled orders${excluded > 0 ? `, excluded ${excluded} cancelled/refunded/unfulfilled` : ''})`;
      $('shopify-status').textContent = `Matched ${state.shopifyFileLabel}`;
      if (state.rows.length > 0) recomputeAndRender();
    } catch (err) {
      alert('Could not parse Shopify export: ' + (err && err.message ? err.message : 'Please upload a valid CSV or XLSX export.'));
    }
  }

  // ---- Config Panels & Local Multi-Client Profiles ----
  function syncRateCardInputs() {
    $('rc-basePick').value = state.rateCard.basePick;
    $('rc-extraPick').value = state.rateCard.extraPick;
    $('rc-storageRate').value = state.rateCard.storageRate;
    $('rc-receivingRate').value = state.rateCard.receivingRate;
    $('rc-returnRate').value = state.rateCard.returnRate;
    $('rc-packagingRate').value = state.rateCard.packagingRate;
    $('rc-shippingCap').value = state.rateCard.shippingCap;
    $('rc-fuelCap').value = state.rateCard.fuelCap;
    $('rc-driftPct').value = state.rateCard.driftTolerancePct;
    $('rc-allowCard').checked = state.rateCard.allowCardSurcharge;
    $('rc-allowAdmin').checked = state.rateCard.allowAdminFees;
  }

  function readRateCardInputs() {
    state.rateCard = {
      basePick: parseFloat($('rc-basePick').value) || 0,
      extraPick: parseFloat($('rc-extraPick').value) || 0,
      storageRate: parseFloat($('rc-storageRate').value) || 0,
      receivingRate: parseFloat($('rc-receivingRate').value) || 0,
      returnRate: parseFloat($('rc-returnRate').value) || 0,
      packagingRate: parseFloat($('rc-packagingRate').value) || 0,
      shippingCap: parseFloat($('rc-shippingCap').value) || 0,
      fuelCap: parseFloat($('rc-fuelCap').value) || 0,
      driftTolerancePct: parseFloat($('rc-driftPct').value) || 5,
      allowCardSurcharge: $('rc-allowCard').checked,
      allowAdminFees: $('rc-allowAdmin').checked,
    };
  }

  function loadSavedProfiles() {
    try {
      return JSON.parse(localStorage.getItem(LS_PROFILES_KEY) || '{}') || {};
    } catch {
      return {};
    }
  }

  function renderProfileSelect(selectedName) {
    const sel = $('profile-select');
    if (!sel) return;
    const profiles = loadSavedProfiles();
    const names = Object.keys(profiles).sort();
    sel.innerHTML = ['<option value="">— Default Rate Card —</option>']
      .concat(names.map((n) => `<option value="${escHtml(n)}" ${n === selectedName ? 'selected' : ''}>${escHtml(n)}</option>`))
      .join('');
  }

  const MAP_FIELDS = [
    { key: 'feeType', label: 'Fee / Charge Type *' },
    { key: 'amount', label: 'Amount (USD) *' },
    { key: 'date', label: 'Transaction Date' },
    { key: 'orderId', label: 'Order ID' },
    { key: 'tracking', label: 'Tracking #' },
    { key: 'carrier', label: 'Carrier / Method (VTR)' },
    { key: 'quantity', label: 'Quantity / Units' },
    { key: 'invoiceId', label: 'Invoice ID' },
    { key: 'warehouse', label: 'Warehouse / FC' },
  ];

  function renderColumnMapper() {
    const modeTag = state.isSample ? ' · Demo Mode (Full Exports Unlocked)' : '';
    $('detected-preset').textContent = `${state.preset} · ${state.fileLabel}${modeTag}`;
    const grid = $('col-map-grid');
    grid.innerHTML = MAP_FIELDS.map((f) => {
      const opts = ['<option value="">— Not mapped —</option>']
        .concat(
          state.headers.map(
            (h) => `<option value="${escHtml(h)}" ${state.colMap[f.key] === h ? 'selected' : ''}>${escHtml(h)}</option>`
          )
        )
        .join('');
      return `<div class="field"><label for="map-${f.key}">${f.label}</label><select id="map-${f.key}" data-mapkey="${f.key}">${opts}</select></div>`;
    }).join('');

    grid.querySelectorAll('select').forEach((sel) => {
      sel.addEventListener('change', () => {
        state.colMap[sel.dataset.mapkey] = sel.value;
        recomputeAndRender();
      });
    });
  }

  // ---- Main Audit & Render Pipeline ----
  function recomputeAndRender() {
    state.audit = E.runAudit(state.rows, state.colMap, state.rateCard, state.shopifyOrderIds);
    if (!state.colMap.feeType || !state.colMap.amount) {
      $('col-map-details').open = true;
    }
    renderKPIs();
    renderDualBucketCards();
    renderDataQualityBanner();
    renderRenamedBanner();
    renderMonthlyChart();
    renderRuleBars();
    renderDriftTable();
    renderVTRPanel();
    renderFilterPills();
    renderExceptionTable();
    renderDisputeEmail();
    prefillCreditLedgerForm();
    renderCreditLedgerTable();
    renderSchemaPreview();
  }

  function renderKPIs() {
    const s = state.audit.summary;
    $('kpi-spend').textContent = fmtUSD(s.totalSpend);
    $('kpi-spend-sub').textContent = `${s.totalRows.toLocaleString()} lines · ${s.orderCount.toLocaleString()} unique orders`;

    $('kpi-recoverable').textContent = fmtUSD(s.recoverableTotal);
    $('kpi-recoverable-sub').textContent = `${s.overchargePct}% of audited spend flagged`;

    const series = state.audit.monthlySeries;
    let cpoTrend = `${s.monthCount} billing month(s)`;
    if (series.length >= 2 && series[0].cpo > 0) {
      const delta = ((series[series.length - 1].cpo - series[0].cpo) / series[0].cpo) * 100;
      cpoTrend = `${series[0].month}: ${fmtUSD(series[0].cpo)} → ${series[series.length - 1].month}: ${fmtUSD(series[series.length - 1].cpo)} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%)`;
    }
    $('kpi-cpo').textContent = s.orderCount > 0 ? fmtUSD(s.costPerOrder) : 'N/A';
    $('kpi-cpo-sub').textContent = cpoTrend;

    $('kpi-flagged').textContent = s.flaggedRows.toLocaleString();
    $('kpi-flagged-sub').textContent = `${s.flaggedRowPct}% of billed lines need review`;
  }

  function renderDualBucketCards() {
    const s = state.audit.summary;
    $('bucket-confirmed-amt').textContent = fmtUSD(s.confirmedTotal);
    $('bucket-confirmed-sub').textContent = `${s.confirmedRows} credit-ready line(s) · Click to filter`;
    $('bucket-proof-amt').textContent = fmtUSD(s.needsProofTotal);
    $('bucket-proof-sub').textContent = `${s.needsProofRows} backup-needed line(s) · Click to filter`;
    $('bucket-card-confirmed').classList.toggle('active-bucket', state.activeBucket === 'confirmed');
    $('bucket-card-proof').classList.toggle('active-bucket', state.activeBucket === 'needs_proof');
  }

  function renderDataQualityBanner() {
    const dq = state.audit.dataQuality;
    const banner = $('data-quality-banner');
    if (!banner) return;
    if (!dq || !dq.hasExcelSciNotation) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    const items = [];
    if (dq.sciTrackingCount > 0) {
      const sampleHtml = dq.sciTrackingSamples.map((s) => `<code>${escHtml(s)}</code>`).join(', ');
      items.push(
        `<li><strong>${dq.sciTrackingCount.toLocaleString()} Tracking Number(s)</strong> were truncated to scientific notation by Excel (e.g. ${sampleHtml}). Corrupted tracking IDs can break split-shipment deduplication and VTR carrier verification.</li>`
      );
    }
    if (dq.sciOrderCount > 0) {
      const sampleHtml = dq.sciOrderSamples.map((s) => `<code>${escHtml(s)}</code>`).join(', ');
      items.push(
        `<li><strong>${dq.sciOrderCount.toLocaleString()} Order ID(s)</strong> were truncated to scientific notation by Excel (e.g. ${sampleHtml}), which can break Shopify order matching.</li>`
      );
    }
    items.push(
      `<li><strong>Fix:</strong> Re-download the raw CSV or <code>.xlsx</code> directly from your 3PL portal and drop it straight into UseLedgerDrift without opening and re-saving it in Excel.</li>`
    );
    $('data-quality-list').innerHTML = items.join('');
  }

  function renderRenamedBanner() {
    const alerts = state.audit.renamedAlerts;
    const banner = $('renamed-banner');
    if (!alerts || alerts.length === 0) {
      banner.classList.add('hidden');
      return;
    }
    banner.classList.remove('hidden');
    $('renamed-list').innerHTML = alerts
      .map(
        (r) =>
          `<li><strong>${escHtml(r.canonicalFee)}</strong>: renamed from <code>${escHtml(r.fromLabel)}</code> (${r.fromMonth}, avg ${fmtUSD(r.baselineUnit)}) to <code>${escHtml(r.toLabel)}</code> (${r.toMonth}, avg ${fmtUSD(r.latestUnit)}, <strong>${r.pctChange >= 0 ? '+' : ''}${r.pctChange}%</strong>).</li>`
      )
      .join('');
  }

  function renderMonthlyChart() {
    const series = state.audit.monthlySeries;
    const el = $('monthly-chart');
    if (!series || series.length === 0) {
      el.innerHTML = '<p class="panel-sub">No valid dates detected to plot monthly trend.</p>';
      return;
    }
    const maxSpend = Math.max(...series.map((d) => d.spend), 1);
    const W = 540;
    const H = 220;
    const padL = 54;
    const padR = 20;
    const padT = 20;
    const padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const colW = plotW / series.length;
    const barW = Math.min(56, colW * 0.44);

    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Monthly 3PL spend and flagged variance">`;
    for (let t = 0; t <= 4; t++) {
      const y = padT + plotH - (t / 4) * plotH;
      const val = (maxSpend * t) / 4;
      svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#e3dfd5" stroke-width="1"/>`;
      svg += `<text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#75827b" font-size="11" font-family="ui-monospace, monospace">$${Math.round(val).toLocaleString()}</text>`;
    }

    series.forEach((d, idx) => {
      const cx = padL + idx * colW + colW / 2;
      const totalH = (d.spend / maxSpend) * plotH;
      const flagH = (d.flagged / maxSpend) * plotH;
      const cleanH = Math.max(0, totalH - flagH);

      const yTotal = padT + plotH - totalH;
      const yFlag = padT + plotH - flagH;

      svg += `<rect x="${cx - barW / 2}" y="${yTotal}" width="${barW}" height="${cleanH}" rx="4" fill="#155e4b" opacity="0.82"/>`;
      if (flagH > 0) {
        svg += `<rect x="${cx - barW / 2}" y="${yFlag}" width="${barW}" height="${flagH}" rx="3" fill="#b42c22"/>`;
      }
      svg += `<text x="${cx}" y="${yTotal - 6}" text-anchor="middle" fill="#14231b" font-size="11" font-weight="600" font-family="ui-monospace, monospace">${fmtUSD(d.spend)}</text>`;
      svg += `<text x="${cx}" y="${H - 22}" text-anchor="middle" fill="#14231b" font-size="12" font-weight="600">${escHtml(d.month)}</text>`;
      if (d.cpo > 0) {
        svg += `<text x="${cx}" y="${H - 7}" text-anchor="middle" fill="#56635c" font-size="11" font-family="ui-monospace, monospace">CPO ${fmtUSD(d.cpo)}</text>`;
      }
    });

    svg += '</svg>';
    svg += `<div style="display:flex;gap:16px;font-size:12px;color:#56635c;margin-top:6px;">
      <span><span style="display:inline-block;width:10px;height:10px;background:#155e4b;opacity:0.82;border-radius:2px;margin-right:5px;"></span>Clean Spend</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#b42c22;border-radius:2px;margin-right:5px;"></span>Flagged Variance</span>
    </div>`;
    el.innerHTML = svg;
  }

  function renderRuleBars() {
    const buckets = state.audit.ruleSummary;
    const total = Math.max(state.audit.summary.recoverableTotal, 1);
    const el = $('rule-bars');
    if (buckets.length === 0) {
      el.innerHTML = '<p class="panel-sub">Zero variances flagged under your current rate card.</p>';
      return;
    }
    el.innerHTML = buckets
      .map((b) => {
        const pct = Math.min(100, (b.amount / total) * 100);
        return `<div class="rule-bar-row">
          <div class="rule-bar-meta">
            <span><strong>${escHtml(b.label)}</strong> <span class="panel-sub">(${b.count} rows)</span></span>
            <span class="mono" style="font-weight:700;color:var(--danger);">${fmtUSD(b.amount)}</span>
          </div>
          <div class="rule-bar-track"><div class="rule-bar-fill" style="width:${pct.toFixed(1)}%"></div></div>
        </div>`;
      })
      .join('');
  }

  function renderDriftTable() {
    const drifts = state.audit.driftInsights;
    const card = $('drift-card');
    if (!drifts || drifts.length === 0) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');
    $('drift-tbody').innerHTML = drifts
      .map(
        (d) => `<tr>
          <td><strong>${escHtml(d.canonicalFee)}</strong>${d.renamedTo ? ` <span class="badge badge-med">Renamed: ${escHtml(d.renamedFrom)} → ${escHtml(d.renamedTo)}</span>` : ''}</td>
          <td class="mono">${escHtml(d.fromMonth)} (${fmtUSD(d.baselineUnit)})</td>
          <td class="mono">${escHtml(d.toMonth)} (${fmtUSD(d.latestUnit)})</td>
          <td class="num mono" style="color:var(--danger);font-weight:700;">+${d.driftPct}%</td>
          <td class="num mono">${fmtUSD(d.latestTotalSpend)}</td>
        </tr>`
      )
      .join('');
  }

  function renderFilterPills() {
    const counts = { ALL: state.audit.flags.length };
    state.audit.ruleSummary.forEach((b) => (counts[b.code] = b.count));

    const pills = [{ code: 'ALL', label: `All Flagged (${counts.ALL})` }].concat(
      state.audit.ruleSummary.map((b) => ({ code: b.code, label: `${b.label} (${b.count})` }))
    );

    const wrap = $('filter-pills');
    wrap.innerHTML = pills
      .map(
        (p) =>
          `<button type="button" class="pill ${state.activeRule === p.code ? 'active' : ''}" data-rule="${p.code}">${escHtml(p.label)}</button>`
      )
      .join('');

    wrap.querySelectorAll('.pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activeRule = btn.dataset.rule;
        state.showAllRows = false;
        renderFilterPills();
        renderExceptionTable();
      });
    });
  }

  function getFilteredFlags() {
    const q = state.searchQuery.trim().toLowerCase();
    return state.audit.flags.filter((f) => {
      if (state.activeBucket !== 'ALL' && f.bucket !== state.activeBucket) return false;
      if (state.activeRule !== 'ALL' && f.ruleCode !== state.activeRule) return false;
      if (!q) return true;
      return (
        f.invoiceId.toLowerCase().includes(q) ||
        f.orderId.toLowerCase().includes(q) ||
        f.rawFee.toLowerCase().includes(q) ||
        f.canonicalFee.toLowerCase().includes(q) ||
        f.evidence.toLowerCase().includes(q)
      );
    });
  }

  function renderExceptionTable() {
    const filtered = getFilteredFlags();
    const unlocked = isProUnlocked();
    const gateBanner = $('pro-gate-banner');

    let limit;
    if (!unlocked) {
      limit = Math.min(filtered.length, PRO_CONFIG.freeVisibleExceptionRows);
    } else {
      limit = state.showAllRows ? filtered.length : Math.min(filtered.length, 60);
    }
    const slice = filtered.slice(0, limit);

    const tbody = $('exception-tbody');
    if (slice.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--ink-soft);padding:24px;">No matching exceptions found.</td></tr>';
      $('table-footer-note').innerHTML = '';
      if (gateBanner) gateBanner.classList.add('hidden');
      return;
    }

    tbody.innerHTML = slice
      .map((f) => {
        const ord = state.anonymize ? maskId(f.orderId) : f.orderId;
        const bucketBadge =
          f.bucket === 'confirmed'
            ? '<span class="badge badge-high">Confirmed Claim</span>'
            : '<span class="badge badge-med">Needs 3PL Proof</span>';
        const sec = (f.secondaryTags || []).map((t) => `<span class="badge badge-tag">${escHtml(t)}</span>`).join('');
        return `<tr>
          <td class="mono">${f.rowNum}</td>
          <td><div class="mono" style="font-weight:600;">${escHtml(f.invoiceId)}</div><div class="panel-sub">${escHtml(f.date)}</div></td>
          <td><div class="mono">${escHtml(ord)}</div><div class="panel-sub">${escHtml(f.warehouse)}</div></td>
          <td><div style="font-weight:600;">${escHtml(f.rawFee)}</div><div class="panel-sub">${escHtml(f.canonicalFee)} · qty ${f.qty}</div></td>
          <td class="num mono">${fmtUSD(f.invoiced)}</td>
          <td class="num mono">${fmtUSD(f.expected)}</td>
          <td class="num mono" style="color:var(--danger);font-weight:700;">+${fmtUSD(f.overcharge)}</td>
          <td>${bucketBadge} <span class="badge badge-tag">${escHtml(f.ruleLabel)}</span>${sec}<div class="evidence-text">${escHtml(f.evidence)}</div></td>
        </tr>`;
      })
      .join('');

    const foot = $('table-footer-note');
    if (!unlocked && filtered.length > limit) {
      const hiddenRows = filtered.length - limit;
      const hiddenAmt = filtered.slice(limit).reduce((sum, x) => sum + x.overcharge, 0);
      if (gateBanner) {
        gateBanner.classList.remove('hidden');
        $('pro-gate-title').textContent = `Showing Top ${limit} of ${filtered.length} Exceptions Free (+${fmtUSD(hiddenAmt)} in ${hiddenRows} Additional Flagged Rows)`;
      }
      foot.textContent = `Free Diagnostic shows top ${limit} rows. Unlock Local Pro ($39 one-time, 30-day unlimited) to export all ${filtered.length} rows, CFO PDF, and complete dispute letters.`;
    } else {
      if (gateBanner) gateBanner.classList.add('hidden');
      if (filtered.length > limit) {
        foot.innerHTML = `Showing ${limit} of ${filtered.length} flagged rows. <button type="button" class="btn btn-ghost btn-sm" id="btn-show-all">Show all ${filtered.length} rows</button>`;
        $('btn-show-all').addEventListener('click', () => {
          state.showAllRows = true;
          renderExceptionTable();
        });
      } else {
        foot.textContent = `Showing all ${filtered.length} flagged row(s)${state.isSample ? ' (Demo Mode — all exports unlocked)' : ''}.`;
      }
    }
  }

  function renderDisputeEmail() {
    const providerName = ($('email-provider').value || '').trim() || '3PL Account Team';
    const brandName = ($('email-brand').value || '').trim() || '[Your Brand Name]';
    const full = E.generateDisputeEmail(state.audit, {
      providerName,
      brandName,
      anonymize: state.anonymize,
    });
    if (isProUnlocked()) {
      $('dispute-email-text').value = full;
      $('btn-copy-email').textContent = 'Copy Full Email';
    } else {
      const previewLines = full.split('\n').slice(0, 11);
      previewLines.push('');
      previewLines.push('--- [Unlock Local Pro ($39 one-time, 30-day pass) to copy complete itemized dispute email & 17-col CSV attachment] ---');
      $('dispute-email-text').value = previewLines.join('\n');
      $('btn-copy-email').textContent = 'Unlock Full Email ($39)';
    }
  }

  function renderVTRPanel() {
    const card = $('vtr-card');
    if (!card || !state.audit || !state.audit.vtrCompliance) return;
    const vtr = state.audit.vtrCompliance;
    if (vtr.checkedShipments === 0) {
      card.classList.add('hidden');
      return;
    }
    card.classList.remove('hidden');

    const badge = $('vtr-badge');
    const summaryEl = $('vtr-summary');
    const pillsEl = $('vtr-carriers');
    const tableWrap = $('vtr-risk-wrap');
    const tbody = $('vtr-risk-tbody');
    const copyBtn = $('btn-copy-vtr');
    const unlocked = isProUnlocked();

    if (vtr.status === 'critical') {
      badge.textContent = `AT RISK · ${vtr.vtrPct}% VTR (< 95% Amazon FBM Limit)`;
      badge.className = 'vtr-badge vtr-critical';
    } else if (vtr.status === 'warning') {
      badge.textContent = `WARNING · ${vtr.vtrPct}% VTR (${vtr.riskCount} Flagged)`;
      badge.className = 'vtr-badge vtr-warn';
    } else {
      badge.textContent = `PASS · ${vtr.vtrPct}% Approved Carriers`;
      badge.className = 'vtr-badge vtr-safe';
    }

    summaryEl.textContent = `Checked ${vtr.checkedShipments.toLocaleString()} outbound shipments · ${vtr.approvedCount.toLocaleString()} Amazon/Walmart integrated · ${vtr.riskCount.toLocaleString()} unapproved or missing tracking.`;

    pillsEl.innerHTML = vtr.carrierBreakdown
      .map(
        (c) =>
          `<span class="vtr-chip ${c.approved ? 'ok' : 'bad'}">${c.approved ? '✓' : '⚠'} ${escHtml(c.carrier)} <strong>(${c.count})</strong></span>`
      )
      .join('');

    if (vtr.riskRows.length === 0) {
      tableWrap.classList.add('hidden');
      if (copyBtn) copyBtn.classList.add('hidden');
      tbody.innerHTML = '';
    } else {
      tableWrap.classList.remove('hidden');
      if (copyBtn) {
        copyBtn.classList.remove('hidden');
        copyBtn.textContent = unlocked ? 'Copy Carrier-Switch Notice' : 'Unlock VTR Notice ($39)';
      }
      const maxRows = unlocked ? 50 : PRO_CONFIG.freeVisibleVtrRows;
      tbody.innerHTML = vtr.riskRows
        .slice(0, maxRows)
        .map((r) => {
          const ord = state.anonymize ? maskId(r.orderId) : r.orderId;
          const trk = state.anonymize && r.tracking !== '—' ? maskId(r.tracking) : r.tracking;
          return `<tr>
            <td class="mono">#${r.rowNum}</td>
            <td class="mono">${escHtml(r.date || '—')}</td>
            <td class="mono">${escHtml(ord)}</td>
            <td class="mono">${escHtml(trk)}</td>
            <td><strong>${escHtml(r.carrier)}</strong></td>
            <td style="font-size:12.5px;color:var(--danger);">${escHtml(r.issue)}</td>
          </tr>`;
        })
        .join('');
    }
  }

  // ---- Local 30-Day Dispute Countdown & Promised Credit Ledger ----
  function loadCreditLedger() {
    try {
      return JSON.parse(localStorage.getItem(LS_LEDGER_KEY) || '[]') || [];
    } catch {
      return [];
    }
  }

  function saveCreditLedger(items) {
    try {
      localStorage.setItem(LS_LEDGER_KEY, JSON.stringify(items));
    } catch {
      // ignore storage errors
    }
  }

  function prefillCreditLedgerForm() {
    if (!state.audit || !state.audit.flags.length) return;
    const latestFlag = state.audit.flags[0];
    if ($('cl-invoice') && !$('cl-invoice').value) $('cl-invoice').value = latestFlag.invoiceId || '';
    if ($('cl-date') && !$('cl-date').value) {
      $('cl-date').value = /^\d{4}-\d{2}-\d{2}/.test(latestFlag.date) ? latestFlag.date.slice(0, 10) : new Date().toISOString().slice(0, 10);
    }
    if ($('cl-amount')) $('cl-amount').value = state.audit.summary.confirmedTotal.toFixed(2);
  }

  function renderCreditLedgerTable() {
    const tbody = $('credit-ledger-tbody');
    if (!tbody) return;
    const items = loadCreditLedger();
    if (items.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--ink-soft);padding:16px;">No claims logged yet. Log an invoice above to track your 30-day dispute deadline &amp; promised credits locally.</td></tr>';
      return;
    }
    const nowMs = Date.now();
    tbody.innerHTML = items
      .map((item, idx) => {
        const invMs = Date.parse(item.invoiceDate + 'T00:00:00Z');
        const daysLeft = isFinite(invMs) ? Math.ceil((invMs + 30 * 86400 * 1000 - nowMs) / 86400000) : null;
        let windowBadge = '—';
        if (daysLeft !== null) {
          if (item.status === 'Credited') {
            windowBadge = '<span class="badge days-pill-ok">Recovered ✓</span>';
          } else if (daysLeft < 0) {
            windowBadge = `<span class="badge days-pill-urgent">Expired (${Math.abs(daysLeft)}d ago)</span>`;
          } else if (daysLeft <= 10) {
            windowBadge = `<span class="badge days-pill-urgent">${daysLeft}d left</span>`;
          } else {
            windowBadge = `<span class="badge days-pill-ok">${daysLeft}d left</span>`;
          }
        }
        return `<tr>
          <td><strong class="mono">${escHtml(item.invoice)}</strong><div class="panel-sub">${escHtml(item.invoiceDate)}</div></td>
          <td>${windowBadge}</td>
          <td class="num mono" style="font-weight:700;">${fmtUSD(item.amount)}</td>
          <td>
            <select data-ledger-status="${idx}" style="font-size:12px;padding:3px 6px;border:1px solid var(--border-strong);border-radius:4px;">
              <option value="Open" ${item.status === 'Open' ? 'selected' : ''}>Open</option>
              <option value="Promised" ${item.status === 'Promised' ? 'selected' : ''}>Promised</option>
              <option value="Credited" ${item.status === 'Credited' ? 'selected' : ''}>Credited</option>
            </select>
          </td>
          <td><button type="button" class="btn btn-ghost btn-sm" data-ledger-del="${idx}" style="padding:2px 6px;">✕</button></td>
        </tr>`;
      })
      .join('');

    tbody.querySelectorAll('[data-ledger-status]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const list = loadCreditLedger();
        const i = parseInt(sel.dataset.ledgerStatus, 10);
        if (list[i]) {
          list[i].status = sel.value;
          saveCreditLedger(list);
          renderCreditLedgerTable();
        }
      });
    });
    tbody.querySelectorAll('[data-ledger-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const list = loadCreditLedger();
        list.splice(parseInt(btn.dataset.ledgerDel, 10), 1);
        saveCreditLedger(list);
        renderCreditLedgerTable();
      });
    });
  }

  // ---- Pro Unlock Modal & Waffo Pancake Checkout Logic ----
  async function loadCheckoutConfig() {
    if (state.checkoutConfig) return state.checkoutConfig;
    try {
      const res = await fetch('/api/checkout/config', { method: 'GET' });
      if (res.ok) {
        state.checkoutConfig = await res.json();
        return state.checkoutConfig;
      }
    } catch {
      // Offline or static-only preview — fall back gracefully
    }
    state.checkoutConfig = { provider: 'waffo', ready: false, plans: { pro30: false, pro365: false, agency: false } };
    return state.checkoutConfig;
  }

  function isWaffoPlanReady(planKey) {
    return Boolean(state.checkoutConfig && state.checkoutConfig.ready && state.checkoutConfig.plans && state.checkoutConfig.plans[planKey]);
  }

  function openProModal(tab, planKey) {
    const modal = $('pro-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    switchModalTab(tab || 'buy');
    if (planKey && $('pro-plan-select')) {
      $('pro-plan-select').value = planKey;
    }
    syncCheckoutButton();
    loadCheckoutConfig().then(syncCheckoutButton);
  }

  function closeProModal() {
    const modal = $('pro-modal');
    if (modal) modal.classList.add('hidden');
  }

  function switchModalTab(tab) {
    const isBuy = tab === 'buy';
    $('tab-get-pro').classList.toggle('active', isBuy);
    $('tab-activate-key').classList.toggle('active', !isBuy);
    $('modal-panel-buy').classList.toggle('hidden', !isBuy);
    $('modal-panel-activate').classList.toggle('hidden', isBuy);
  }

  function syncCheckoutButton() {
    const plan = ($('pro-plan-select') && $('pro-plan-select').value) || 'pro30';
    const btn = $('btn-pro-submit');
    if (!btn) return;
    if (isWaffoPlanReady(plan)) {
      const modeTag = state.checkoutConfig && state.checkoutConfig.mode === 'test' ? ' (Test Mode)' : '';
      const liveLabels = {
        pro30: `Pay $39 Securely via Waffo Checkout${modeTag} →`,
        pro365: `Pay $149/yr Securely via Waffo Checkout${modeTag} →`,
        agency: `Subscribe $99/mo via Waffo Checkout${modeTag} →`,
      };
      btn.textContent = liveLabels[plan] || `Continue to Secure Checkout${modeTag} →`;
    } else {
      const labels = {
        pro30: 'Request Instant $39 Invoice & License Key',
        pro365: 'Request Instant $149/yr Invoice & License Key',
        agency: 'Request Founding Agency Pack ($99/mo) Key',
      };
      btn.textContent = labels[plan] || 'Request Instant Invoice & License Key';
    }
  }

  async function pollWaffoClaim(ref) {
    openProModal('activate');
    const msg = $('license-msg');
    const input = $('license-key-input');
    if (msg) {
      msg.style.color = 'var(--brand)';
      msg.textContent = 'Payment received! Confirming Waffo order and generating your Local License Key...';
    }

    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        const res = await fetch(`/api/checkout/claim?ref=${encodeURIComponent(ref)}`);
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.status === 'ready' && data.licenseKey) {
          saveProToken({
            tier: data.tier || 'pro',
            expiresAt: data.expiresAt,
            licenseKey: data.licenseKey,
            activatedAt: new Date().toISOString(),
          });
          if (input) input.value = data.licenseKey;
          if (msg) {
            msg.style.color = 'var(--brand)';
            msg.innerHTML = `<strong>Unlocked!</strong> Your License Key is <code class="mono">${escHtml(data.licenseKey)}</code> (valid through ${escHtml(String(data.expiresAt).slice(0, 10))}). Save this key for future browsers — all audits run 100% offline.`;
          }
          if (state.audit) {
            renderVTRPanel();
            renderExceptionTable();
            renderDisputeEmail();
          }
          try {
            window.history.replaceState({}, document.title, window.location.pathname);
          } catch {
            // ignore history error
          }
          return;
        }
      } catch {
        // retry cleanly
      }
      await new Promise((r) => setTimeout(r, 1500));
    }

    if (msg) {
      msg.style.color = 'var(--warn)';
      msg.textContent = `Order ${ref} is still confirming. Refresh in a few seconds or email ethan@useledgerdrift.com with ref ${ref} for immediate key delivery.`;
    }
  }

  // ---- Wire Events ----
  function init() {
    state.proToken = loadProToken();
    syncProHeaderUI();
    renderProfileSelect('');
    renderCreditLedgerTable();

    const dropzone = $('dropzone');
    const fileInput = $('file-input');

    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        fileInput.click();
      }
    });
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('dragover');
    });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.classList.remove('dragover');
      handleFileInput(e.dataTransfer.files);
    });
    fileInput.addEventListener('change', (e) => {
      handleFileInput(e.target.files);
      fileInput.value = '';
    });

    $('shopify-input').addEventListener('change', (e) => {
      handleShopifyFile(e.target.files);
      e.target.value = '';
    });

    function runShipBobDemo() {
      loadParsedFiles([{ name: 'shipbob_3mo_sample.csv', parsed: E.parseCSV(E.buildShipBobSampleCSV()) }], { isSample: true });
    }
    function runRegionalDemo() {
      loadParsedFiles([{ name: 'regional_3pl_sample.csv', parsed: E.parseCSV(E.buildRegional3PLSampleCSV()) }], { isSample: true });
    }

    $('btn-sample-shipbob').addEventListener('click', runShipBobDemo);
    $('btn-sample-regional').addEventListener('click', runRegionalDemo);
    $('btn-top-demo').addEventListener('click', runShipBobDemo);
    if ($('btn-walkthrough-demo')) $('btn-walkthrough-demo').addEventListener('click', runShipBobDemo);

    // Dual-bucket click filters
    $('bucket-card-confirmed').addEventListener('click', () => {
      state.activeBucket = state.activeBucket === 'confirmed' ? 'ALL' : 'confirmed';
      renderDualBucketCards();
      renderExceptionTable();
    });
    $('bucket-card-proof').addEventListener('click', () => {
      state.activeBucket = state.activeBucket === 'needs_proof' ? 'ALL' : 'needs_proof';
      renderDualBucketCards();
      renderExceptionTable();
    });

    // VTR notice copy (gated on real uploads unless unlocked)
    const vtrCopyBtn = $('btn-copy-vtr');
    if (vtrCopyBtn) {
      vtrCopyBtn.addEventListener('click', () => {
        if (!state.audit || !state.audit.vtrCompliance) return;
        if (!isProUnlocked()) {
          openProModal('buy', 'pro30');
          return;
        }
        const txt = E.generateVTRNotice(state.audit.vtrCompliance, {
          providerName: $('email-provider').value.trim() || '3PL Account Team',
          brandName: $('email-brand').value.trim() || '[Your Brand Name]',
          anonymize: state.anonymize,
        });
        if (!txt) return;
        navigator.clipboard.writeText(txt).then(() => {
          const old = vtrCopyBtn.textContent;
          vtrCopyBtn.textContent = 'Copied VTR Notice ✓';
          setTimeout(() => (vtrCopyBtn.textContent = old), 1800);
        });
      });
    }

    // Deep-link support from SEO landing pages (?demo=shipbob or ?demo=regional) & Waffo post-checkout claim
    const params = new URLSearchParams(window.location.search);
    const demoParam = (params.get('demo') || '').toLowerCase();
    if (demoParam === 'shipbob') {
      runShipBobDemo();
    } else if (demoParam === 'regional' || demoParam === 'shipmonk') {
      runRegionalDemo();
    }
    if (params.get('waffo_paid') === '1' && params.get('ref')) {
      pollWaffoClaim(params.get('ref'));
    }

    // Collapsible config toggle
    $('btn-toggle-config').addEventListener('click', () => {
      const body = $('config-body');
      const hidden = body.classList.toggle('hidden');
      $('btn-toggle-config').textContent = hidden ? 'Edit Rate Card & Columns' : 'Hide Rate Card';
    });

    // Live rate-card recalculation (all 9 editable rates + 2 toggles)
    [
      'rc-basePick', 'rc-extraPick', 'rc-storageRate', 'rc-receivingRate',
      'rc-returnRate', 'rc-packagingRate', 'rc-shippingCap', 'rc-fuelCap',
      'rc-driftPct', 'rc-allowCard', 'rc-allowAdmin',
    ].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.addEventListener('input', () => {
        readRateCardInputs();
        if (state.rows.length > 0) recomputeAndRender();
      });
      el.addEventListener('change', () => {
        readRateCardInputs();
        if (state.rows.length > 0) recomputeAndRender();
      });
    });

    // Local Multi-Client Profiles
    $('btn-save-profile').addEventListener('click', () => {
      const name = ($('profile-name').value || '').trim();
      if (!name) {
        alert('Enter a Client / Brand name first.');
        return;
      }
      readRateCardInputs();
      const profiles = loadSavedProfiles();
      profiles[name] = Object.assign({}, state.rateCard);
      try {
        localStorage.setItem(LS_PROFILES_KEY, JSON.stringify(profiles));
      } catch {
        alert('Could not save profile to localStorage.');
        return;
      }
      renderProfileSelect(name);
      $('profile-name').value = '';
    });

    $('profile-select').addEventListener('change', (e) => {
      const name = e.target.value;
      const profiles = loadSavedProfiles();
      if (name && profiles[name]) {
        state.rateCard = Object.assign({}, E.DEFAULT_RATE_CARD, profiles[name]);
        $('email-brand').value = name;
      } else {
        state.rateCard = Object.assign({}, E.DEFAULT_RATE_CARD);
      }
      syncRateCardInputs();
      if (state.rows.length > 0) recomputeAndRender();
    });

    $('btn-delete-profile').addEventListener('click', () => {
      const name = $('profile-select').value;
      if (!name) return;
      const profiles = loadSavedProfiles();
      delete profiles[name];
      try {
        localStorage.setItem(LS_PROFILES_KEY, JSON.stringify(profiles));
      } catch {
        // ignore
      }
      renderProfileSelect('');
    });

    $('btn-export-profiles').addEventListener('click', () => {
      const profiles = loadSavedProfiles();
      const blob = new Blob([JSON.stringify(profiles, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `useledgerdrift_client_ratecards_${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });

    // Credit Ledger Form
    $('credit-ledger-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const invoice = $('cl-invoice').value.trim();
      const invoiceDate = $('cl-date').value;
      const amount = parseFloat($('cl-amount').value) || 0;
      if (!invoice || !invoiceDate) return;
      const list = loadCreditLedger();
      list.unshift({ invoice, invoiceDate, amount, status: 'Open' });
      saveCreditLedger(list);
      $('credit-ledger-form').reset();
      renderCreditLedgerTable();
    });

    $('search-input').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderExceptionTable();
    });

    $('chk-anonymize').addEventListener('change', (e) => {
      state.anonymize = e.target.checked;
      renderVTRPanel();
      renderExceptionTable();
      renderDisputeEmail();
    });

    $('email-provider').addEventListener('input', renderDisputeEmail);
    $('email-brand').addEventListener('input', renderDisputeEmail);

    $('btn-copy-email').addEventListener('click', () => {
      if (!isProUnlocked()) {
        openProModal('buy', 'pro30');
        return;
      }
      const txt = $('dispute-email-text').value;
      navigator.clipboard.writeText(txt).then(() => {
        const btn = $('btn-copy-email');
        const old = btn.textContent;
        btn.textContent = 'Copied to Clipboard ✓';
        setTimeout(() => (btn.textContent = old), 1800);
      });
    });

    $('btn-export-csv').addEventListener('click', () => {
      if (!state.audit) return;
      if (!isProUnlocked()) {
        openProModal('buy', 'pro30');
        return;
      }
      const csv = E.generateAuditCSV(state.audit.flags, state.anonymize);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `useledgerdrift_exceptions_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });

    $('btn-export-pdf').addEventListener('click', () => {
      if (!state.audit || !IO) return;
      if (!isProUnlocked()) {
        openProModal('buy', 'pro30');
        return;
      }
      const firmName = ($('whitelabel-firm') && $('whitelabel-firm').value.trim()) || 'UseLedgerDrift — 3PL Invoice Audit';
      const brandName = ($('email-brand') && $('email-brand').value.trim()) || state.fileLabel || 'Client Audit';
      const pdfBytes = IO.generateCFOPDFBytes(state.audit, {
        firmName,
        brandName,
        preset: state.preset,
        anonymize: state.anonymize,
      });
      const blob = new Blob([pdfBytes], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `useledgerdrift_cfo_report_${new Date().toISOString().slice(0, 10)}.pdf`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });

    // Pro Modal Triggers
    $('btn-open-key-modal').addEventListener('click', () => openProModal('activate'));
    $('btn-gate-unlock').addEventListener('click', () => openProModal('buy', 'pro30'));
    $('btn-gate-have-key').addEventListener('click', () => openProModal('activate'));
    $('btn-close-modal').addEventListener('click', closeProModal);
    $('pro-modal').addEventListener('click', (e) => {
      if (e.target === $('pro-modal')) closeProModal();
    });
    document.querySelectorAll('[data-open-pro]').forEach((btn) => {
      btn.addEventListener('click', () => openProModal('buy', btn.dataset.openPro));
    });
    $('tab-get-pro').addEventListener('click', () => switchModalTab('buy'));
    $('tab-activate-key').addEventListener('click', () => switchModalTab('activate'));
    $('pro-plan-select').addEventListener('change', syncCheckoutButton);

    // Pro Checkout (Waffo Pancake Hosted Checkout when ready, else Instant Invoice Request)
    $('pro-invoice-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const plan = $('pro-plan-select').value;
      const email = $('pro-req-email').value.trim();
      const provider = $('pro-req-3pl').value.trim();
      if (!email) return;

      const btn = $('btn-pro-submit');
      const msg = $('pro-req-msg');
      btn.disabled = true;
      msg.style.color = 'var(--brand)';
      msg.textContent = '';

      await loadCheckoutConfig();
      if (isWaffoPlanReady(plan)) {
        btn.textContent = 'Creating Secure Waffo Checkout...';
        try {
          const res = await fetch('/api/checkout/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ plan, buyerEmail: email }),
          });
          const data = await res.json().catch(() => ({}));
          if (res.ok && data.checkoutUrl) {
            // Same-tab redirect avoids Safari/mobile popup blockers per Waffo Pancake best practice
            window.location.href = data.checkoutUrl;
            return;
          }
          throw new Error(data.error || 'Could not start Waffo checkout.');
        } catch (err) {
          msg.style.color = 'var(--danger)';
          msg.textContent = (err && err.message) || 'Checkout temporarily unavailable. Please email ethan@useledgerdrift.com.';
          btn.disabled = false;
          syncCheckoutButton();
          return;
        }
      }

      btn.textContent = 'Submitting Request...';
      fetch(FORMSPREE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          submission_type: 'pro_license_invoice_request',
          _subject: `[UseLedgerDrift] License Request (${plan}) — ${provider || email}`,
          plan,
          email,
          provider_or_firm: provider || 'Not specified',
          detected_preset: state.preset || 'None loaded',
        }),
      })
        .then((res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          msg.textContent = 'Request received! Ethan will email your invoice link & License Key within 12 hours (30-Day Refund Guarantee applies).';
          btn.textContent = 'Request Sent ✓';
          $('pro-invoice-form').reset();
        })
        .catch(() => {
          msg.style.color = 'var(--danger)';
          msg.textContent = 'Network error — please email ethan@useledgerdrift.com directly with your selected plan.';
          btn.disabled = false;
          syncCheckoutButton();
        });
    });

    // License Key Activation (ONLY sends { key, instance } — zero invoice data)
    $('license-activate-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const key = $('license-key-input').value.trim().toUpperCase();
      const btn = $('btn-verify-key');
      const msg = $('license-msg');
      if (!key) return;

      btn.disabled = true;
      btn.textContent = 'Verifying Key...';
      msg.style.color = 'var(--ink-muted)';
      msg.textContent = '';

      try {
        const res = await fetch('/api/verify-license', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, instance: getBrowserInstanceId() }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.valid) {
          saveProToken({
            tier: data.tier || 'pro',
            expiresAt: data.expiresAt,
            activatedAt: new Date().toISOString(),
          });
          msg.style.color = 'var(--brand)';
          msg.textContent = `Unlocked! Valid until ${String(data.expiresAt).slice(0, 10)}. All audits remain 100% offline.`;
          if (state.audit) {
            renderVTRPanel();
            renderExceptionTable();
            renderDisputeEmail();
          }
          setTimeout(closeProModal, 1100);
        } else {
          msg.style.color = 'var(--danger)';
          msg.textContent = data.error || 'Could not verify license key.';
        }
      } catch {
        msg.style.color = 'var(--danger)';
        msg.textContent = 'Network error contacting /api/verify-license.';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Verify & Unlock Locally';
      }
    });

    // ---- Anonymized 3PL Header Schema Submission (ZERO financial/PII data) ----
    $('btn-toggle-schema').addEventListener('click', () => {
      const drawer = $('schema-drawer');
      const hidden = drawer.classList.toggle('hidden');
      $('btn-toggle-schema').textContent = hidden ? 'Inspect & Send Headers Only' : 'Close Preview';
      if (!hidden) renderSchemaPreview();
    });

    $('schema-provider').addEventListener('input', renderSchemaPreview);
    $('schema-email').addEventListener('input', renderSchemaPreview);

    $('btn-send-schema').addEventListener('click', () => {
      const btn = $('btn-send-schema');
      const msgEl = $('schema-msg');
      const payload = buildAnonymizedSchemaPayload();
      if (!payload.headers || payload.headers.length === 0) {
        msgEl.textContent = 'Load or drop a CSV/XLSX file first.';
        return;
      }

      btn.disabled = true;
      btn.textContent = 'Sending Headers...';
      msgEl.textContent = '';

      fetch(FORMSPREE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      })
        .then((res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          msgEl.textContent = 'Sent! Only headers & fee names were shared. We will add native support within 24h.';
          btn.textContent = 'Headers Sent ✓';
        })
        .catch(() => {
          msgEl.textContent = 'Network error submitting headers. Please try again in a moment.';
          btn.disabled = false;
          btn.textContent = 'Send Anonymized Headers Only';
        });
    });
  }

  function buildAnonymizedSchemaPayload() {
    const feeCol = state.colMap.feeType;
    const feeSet = new Set();
    if (feeCol) {
      for (const r of state.rows) {
        const v = String(r[feeCol] || '').trim();
        if (v && v.length <= 80 && !/^\d+(\.\d+)?$/.test(v)) {
          feeSet.add(v);
          if (feeSet.size >= 40) break;
        }
      }
    }
    const providerName = ($('schema-provider') && $('schema-provider').value.trim()) || state.preset || 'Unspecified 3PL';
    const replyEmail = ($('schema-email') && $('schema-email').value.trim()) || '';

    const payload = {
      submission_type: '3pl_header_schema',
      _subject: `[UseLedgerDrift] New 3PL Header Schema — ${providerName}`,
      provider_name: providerName,
      detected_preset: state.preset || 'Generic 3PL Export',
      headers: state.headers,
      unique_fee_names: Array.from(feeSet),
      row_count: state.rows.length,
    };
    if (replyEmail) payload.email = replyEmail;
    return payload;
  }

  function renderSchemaPreview() {
    const pre = $('schema-preview');
    if (!pre) return;
    pre.textContent = JSON.stringify(buildAnonymizedSchemaPayload(), null, 2);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
