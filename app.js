(function () {
  'use strict';

  const E = window.ThreePLAuditEngine;

  // Live Formspree endpoint for Founding Waitlist & Anonymized 3PL Header Submissions
  const FORMSPREE_ENDPOINT = 'https://formspree.io/f/moedbggo';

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
    searchQuery: '',
    anonymize: false,
    showAllRows: false,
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

  // ---- File Loading (supports 1 or multiple monthly CSVs dropped together) ----
  function loadCSVTexts(filesData) {
    let mergedHeaders = [];
    let mergedRows = [];
    let rowOffset = 1;

    filesData.forEach((f, idx) => {
      const parsed = E.parseCSV(f.text);
      if (parsed.headers.length === 0 || parsed.rows.length === 0) return;
      if (idx === 0) {
        mergedHeaders = parsed.headers;
      }
      parsed.rows.forEach((r) => {
        r.__rowNum = ++rowOffset;
        mergedRows.push(r);
      });
    });

    if (mergedRows.length === 0) {
      alert('No valid data rows found. Please upload a CSV file with a header row and at least one billing line.');
      return;
    }

    const detected = E.detectColumns(mergedHeaders);
    state.headers = mergedHeaders;
    state.rows = mergedRows;
    state.fileLabel = filesData.map((f) => f.name).join(' + ');
    state.preset = detected.preset;
    state.colMap = detected.mapping;
    state.activeRule = 'ALL';
    state.searchQuery = '';
    state.showAllRows = false;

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

  function handleFileInput(fileList) {
    const files = Array.from(fileList || []).filter((f) => /\.csv$/i.test(f.name) || f.type.includes('csv') || f.type === 'text/plain');
    if (files.length === 0) {
      alert('Please upload one or more .csv billing export files (export as CSV from Excel, ShipBob, or ShipMonk).');
      return;
    }
    Promise.all(
      files.map(
        (file) =>
          new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve({ name: file.name, text: String(reader.result || '') });
            reader.readAsText(file);
          })
      )
    ).then(loadCSVTexts);
  }

  function handleShopifyFile(fileList) {
    const file = fileList && fileList[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const parsed = E.parseCSV(String(reader.result || ''));
      const orderCol = parsed.headers.find((h) => /^name$/i.test(h) || /order\s*(id|#|no|num|name)/i.test(h));
      if (!orderCol) {
        alert('Could not find an Order Name / Order ID column in the Shopify CSV.');
        return;
      }
      const set = new Set();
      parsed.rows.forEach((r) => {
        const raw = String(r[orderCol] || '').trim().replace(/^#/, '').toLowerCase();
        if (raw) set.add(raw);
      });
      state.shopifyOrderIds = set;
      state.shopifyFileLabel = `${file.name} (${set.size} orders)`;
      $('shopify-status').textContent = `Matched against ${state.shopifyFileLabel}`;
      if (state.rows.length > 0) recomputeAndRender();
    };
    reader.readAsText(file);
  }

  // ---- Config Panels ----
  function syncRateCardInputs() {
    $('rc-basePick').value = state.rateCard.basePick;
    $('rc-extraPick').value = state.rateCard.extraPick;
    $('rc-storageRate').value = state.rateCard.storageRate;
    $('rc-receivingRate').value = state.rateCard.receivingRate;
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
      returnRate: E.DEFAULT_RATE_CARD.returnRate,
      packagingRate: E.DEFAULT_RATE_CARD.packagingRate,
      shippingCap: parseFloat($('rc-shippingCap').value) || 0,
      fuelCap: parseFloat($('rc-fuelCap').value) || 0,
      driftTolerancePct: parseFloat($('rc-driftPct').value) || 5,
      allowCardSurcharge: $('rc-allowCard').checked,
      allowAdminFees: $('rc-allowAdmin').checked,
    };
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
    $('detected-preset').textContent = `${state.preset} · ${state.fileLabel}`;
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
    renderRenamedBanner();
    renderMonthlyChart();
    renderRuleBars();
    renderDriftTable();
    renderVTRPanel();
    renderFilterPills();
    renderExceptionTable();
    renderDisputeEmail();
    renderWaitlistHeadline();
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

    let svg = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Monthly 3PL spend and flagged overcharges">`;
    // Horizontal gridlines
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

      // Clean spend bar (bottom)
      svg += `<rect x="${cx - barW / 2}" y="${yTotal}" width="${barW}" height="${cleanH}" rx="4" fill="#155e4b" opacity="0.82"/>`;
      // Flagged overcharge stacked on top (or bottom highlighted crimson)
      if (flagH > 0) {
        svg += `<rect x="${cx - barW / 2}" y="${yFlag}" width="${barW}" height="${flagH}" rx="3" fill="#b42c22"/>`;
      }
      // Value label on top
      svg += `<text x="${cx}" y="${yTotal - 6}" text-anchor="middle" fill="#14231b" font-size="11" font-weight="600" font-family="ui-monospace, monospace">${fmtUSD(d.spend)}</text>`;
      // Month + CPO label below
      svg += `<text x="${cx}" y="${H - 22}" text-anchor="middle" fill="#14231b" font-size="12" font-weight="600">${escHtml(d.month)}</text>`;
      if (d.cpo > 0) {
        svg += `<text x="${cx}" y="${H - 7}" text-anchor="middle" fill="#56635c" font-size="11" font-family="ui-monospace, monospace">CPO ${fmtUSD(d.cpo)}</text>`;
      }
    });

    svg += '</svg>';
    svg += `<div style="display:flex;gap:16px;font-size:12px;color:#56635c;margin-top:6px;">
      <span><span style="display:inline-block;width:10px;height:10px;background:#155e4b;opacity:0.82;border-radius:2px;margin-right:5px;"></span>Expected / Clean Spend</span>
      <span><span style="display:inline-block;width:10px;height:10px;background:#b42c22;border-radius:2px;margin-right:5px;"></span>Flagged Overcharges</span>
    </div>`;
    el.innerHTML = svg;
  }

  function renderRuleBars() {
    const buckets = state.audit.ruleSummary;
    const total = Math.max(state.audit.summary.recoverableTotal, 1);
    const el = $('rule-bars');
    if (buckets.length === 0) {
      el.innerHTML = '<p class="panel-sub">Zero overcharges flagged under your current rate card.</p>';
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
    const limit = state.showAllRows ? filtered.length : Math.min(filtered.length, 60);
    const slice = filtered.slice(0, limit);

    const tbody = $('exception-tbody');
    if (slice.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--ink-soft);padding:24px;">No matching exceptions found.</td></tr>';
      $('table-footer-note').innerHTML = '';
      return;
    }

    tbody.innerHTML = slice
      .map((f) => {
        const ord = state.anonymize ? maskId(f.orderId) : f.orderId;
        const sevCls = f.severity === 'high' ? 'badge-high' : 'badge-med';
        const sec = (f.secondaryTags || []).map((t) => `<span class="badge badge-tag">${escHtml(t)}</span>`).join('');
        return `<tr>
          <td class="mono">${f.rowNum}</td>
          <td><div class="mono" style="font-weight:600;">${escHtml(f.invoiceId)}</div><div class="panel-sub">${escHtml(f.date)}</div></td>
          <td><div class="mono">${escHtml(ord)}</div><div class="panel-sub">${escHtml(f.warehouse)}</div></td>
          <td><div style="font-weight:600;">${escHtml(f.rawFee)}</div><div class="panel-sub">${escHtml(f.canonicalFee)} · qty ${f.qty}</div></td>
          <td class="num mono">${fmtUSD(f.invoiced)}</td>
          <td class="num mono">${fmtUSD(f.expected)}</td>
          <td class="num mono" style="color:var(--danger);font-weight:700;">+${fmtUSD(f.overcharge)}</td>
          <td><span class="badge ${sevCls}">${escHtml(f.ruleLabel)}</span>${sec}<div class="evidence-text">${escHtml(f.evidence)}</div></td>
        </tr>`;
      })
      .join('');

    const foot = $('table-footer-note');
    if (filtered.length > limit) {
      foot.innerHTML = `Showing ${limit} of ${filtered.length} flagged rows. <button type="button" class="btn btn-ghost btn-sm" id="btn-show-all">Show all ${filtered.length} rows</button>`;
      $('btn-show-all').addEventListener('click', () => {
        state.showAllRows = true;
        renderExceptionTable();
      });
    } else {
      foot.textContent = `Showing all ${filtered.length} flagged row(s).`;
    }
  }

  function renderDisputeEmail() {
    const providerName = ($('email-provider').value || '').trim() || '3PL Account Team';
    const brandName = ($('email-brand').value || '').trim() || '[Your Brand Name]';
    $('dispute-email-text').value = E.generateDisputeEmail(state.audit, {
      providerName,
      brandName,
      anonymize: state.anonymize,
    });
  }

  function renderWaitlistHeadline() {
    const rec = state.audit.summary.recoverableTotal;
    $('waitlist-headline').textContent =
      rec > 0
        ? `Found ${fmtUSD(rec)} in potential 3PL leaks — automate this every month?`
        : 'Want automated monthly 3PL + PDF contract audits?';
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
      if (copyBtn) copyBtn.classList.remove('hidden');
      tbody.innerHTML = vtr.riskRows
        .slice(0, 50)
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

  // ---- Wire Events ----
  function init() {
    const dropzone = $('dropzone');
    const fileInput = $('file-input');

    dropzone.addEventListener('click', () => fileInput.click());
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

    $('btn-sample-shipbob').addEventListener('click', () => {
      loadCSVTexts([{ name: 'shipbob_3mo_sample.csv', text: E.buildShipBobSampleCSV() }]);
    });
    $('btn-sample-regional').addEventListener('click', () => {
      loadCSVTexts([{ name: 'regional_3pl_sample.csv', text: E.buildRegional3PLSampleCSV() }]);
    });
    $('btn-top-demo').addEventListener('click', () => {
      loadCSVTexts([{ name: 'shipbob_3mo_sample.csv', text: E.buildShipBobSampleCSV() }]);
    });

    const vtrCopyBtn = $('btn-copy-vtr');
    if (vtrCopyBtn) {
      vtrCopyBtn.addEventListener('click', () => {
        if (!state.audit || !state.audit.vtrCompliance) return;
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

    // Deep-link support from SEO landing pages (?demo=shipbob or ?demo=regional)
    const params = new URLSearchParams(window.location.search);
    const demoParam = (params.get('demo') || '').toLowerCase();
    if (demoParam === 'shipbob') {
      loadCSVTexts([{ name: 'shipbob_3mo_sample.csv', text: E.buildShipBobSampleCSV() }]);
    } else if (demoParam === 'regional' || demoParam === 'shipmonk') {
      loadCSVTexts([{ name: 'regional_3pl_sample.csv', text: E.buildRegional3PLSampleCSV() }]);
    }

    // Collapsible config toggle
    $('btn-toggle-config').addEventListener('click', () => {
      const body = $('config-body');
      const hidden = body.classList.toggle('hidden');
      $('btn-toggle-config').textContent = hidden ? 'Edit Rate Card & Columns' : 'Hide Rate Card';
    });

    // Live rate-card recalculation
    ['rc-basePick', 'rc-extraPick', 'rc-storageRate', 'rc-receivingRate', 'rc-shippingCap', 'rc-fuelCap', 'rc-driftPct', 'rc-allowCard', 'rc-allowAdmin'].forEach(
      (id) => {
        $(id).addEventListener('input', () => {
          readRateCardInputs();
          if (state.rows.length > 0) recomputeAndRender();
        });
        $(id).addEventListener('change', () => {
          readRateCardInputs();
          if (state.rows.length > 0) recomputeAndRender();
        });
      }
    );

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
      const txt = $('dispute-email-text').value;
      navigator.clipboard.writeText(txt).then(() => {
        const btn = $('btn-copy-email');
        const old = btn.textContent;
        btn.textContent = 'Copied to Clipboard';
        setTimeout(() => (btn.textContent = old), 1800);
      });
    });

    $('btn-export-csv').addEventListener('click', () => {
      if (!state.audit) return;
      const csv = E.generateAuditCSV(state.audit.flags, state.anonymize);
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `3pl_audit_exceptions_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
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
        msgEl.textContent = 'Load or drop a CSV file first.';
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
          btn.textContent = 'Headers Sent';
        })
        .catch(() => {
          msgEl.textContent = 'Network error submitting headers. Please try again in a moment.';
          btn.disabled = false;
          btn.textContent = 'Send Anonymized Headers Only';
        });
    });

    // ---- Lead Capture Form (Step 0 Founding Waitlist) ----
    $('waitlist-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const email = $('wl-email').value.trim();
      const spend = $('wl-spend').value.trim();
      const provider = $('wl-provider').value.trim();
      if (!email) return;

      const submitBtn = $('waitlist-form').querySelector('button[type="submit"]');
      const msgEl = $('wl-msg');
      submitBtn.disabled = true;
      submitBtn.textContent = 'Submitting...';
      msgEl.textContent = '';

      fetch(FORMSPREE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          submission_type: 'founding_waitlist',
          _subject: `[LedgerDrift] Founding Access Request — ${provider || '3PL Brand'} (${spend || 'Spend TBD'})`,
          email,
          monthly_3pl_spend: spend || 'Not specified',
          provider: provider || 'Not specified',
          flagged_preview_usd: state.audit ? state.audit.summary.recoverableTotal : 0,
          detected_preset: state.preset || 'Not loaded',
        }),
      })
        .then((res) => {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          msgEl.textContent = 'You are on the Founding Early Access list! We will reach out within 24 hours.';
          $('waitlist-form').reset();
          submitBtn.textContent = 'Request Received ✓';
        })
        .catch(() => {
          msgEl.textContent = 'Submission failed due to a network error — please try again.';
          submitBtn.disabled = false;
          submitBtn.textContent = 'Request Founding Access ($79/mo Lock-In)';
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
      _subject: `[LedgerDrift] New 3PL Header Schema — ${providerName}`,
      provider_name: providerName,
      detected_preset: state.preset || 'Generic 3PL CSV',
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
