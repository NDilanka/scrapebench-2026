const CATEGORY_META = {
  cloudflare_waf: { label: 'Cloudflare / WAF', short: 'Cloudflare / WAF' },
  react_spa: { label: 'React / JS SPAs', short: 'React / JS SPA' },
  saas_pricing: { label: 'SaaS Pricing Tables', short: 'SaaS Pricing' },
  interactive_docs: { label: 'Interactive API Docs', short: 'Interactive Docs' },
  antibot_directories: { label: 'Anti-Bot Directories', short: 'Anti-Bot Dir' },
};

const PROVIDER_LABELS = {
  contextdev: 'Context.dev',
  raw_http: 'Naive Raw HTTP',
  jina_reader: 'Jina Reader',
  local_edge: 'Local Edge (Playwright)',
  firecrawl: 'Firecrawl',
  exa: 'Exa',
  tavily: 'Tavily',
};

const FAILURE_LABELS = {
  bot_blocked: 'Blocked',
  empty_js_shell: 'JS Shell',
  thin_content: 'Thin',
  timeout: 'Timeout',
  rate_limited: '429',
  http_error: 'HTTP Err',
  ssrf_blocked: 'SSRF',
  not_configured: 'N/A',
};

const state = {
  data: null,
  selectedTier: 'mini015Usd',
  selectedRateLabel: '$0.15/1M',
  search: '',
  category: 'all',
  status: 'all',
  activeRecord: null,
  compareProvider: 'contextdev',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatNumber(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return Math.round(n).toLocaleString('en-US');
}

function formatUsd(n, decimals = 0) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function renderProviderOutcomeBadge(outcome) {
  if (!outcome) {
    return '<span class="badge badge-neutral">Pending</span>';
  }
  if (outcome.passed) {
    return `<span class="badge badge-pass">PASS · ${outcome.latencyMs}ms</span>`;
  }
  if (outcome.status === 'not_configured' || outcome.failureReason === 'not_configured') {
    return '<span class="badge badge-neutral">Not Configured</span>';
  }
  const label = FAILURE_LABELS[outcome.failureReason] || outcome.status || 'Failed';
  const cls = outcome.failureReason === 'thin_content' || outcome.failureReason === 'rate_limited'
    ? 'badge-warn'
    : 'badge-fail';
  const code = outcome.httpStatus ? ` (${outcome.httpStatus})` : '';
  return `<span class="badge ${cls}">${escapeHtml(label)}${escapeHtml(code)}</span>`;
}

function renderHeroAndKpis(data) {
  const telemetry = data.telemetry || {};
  const modeBadge = document.getElementById('modeBadge');
  const baselineNotice = document.getElementById('baselineNotice');

  if (data.mode === 'baseline' || telemetry.completedUrls === 0) {
    modeBadge.textContent = 'Baseline Catalog · 200 URLs';
    modeBadge.className = 'status-pill pill-blue';
    baselineNotice.classList.remove('hidden');
  } else if (data.mode === 'full_batch' && telemetry.completedUrls >= 200) {
    modeBadge.textContent = 'Full 200-URL Verified · 200 URLs';
    modeBadge.className = 'status-pill pill-pass';
    baselineNotice.classList.add('hidden');
  } else if (data.mode === 'dry_run') {
    modeBadge.textContent = `Dry-Run Verified · ${telemetry.completedUrls} URLs`;
    modeBadge.className = 'status-pill pill-pass';
    baselineNotice.classList.add('hidden');
  } else {
    modeBadge.textContent = `Full Batch · ${telemetry.completedUrls}/${telemetry.totalUrls} URLs`;
    modeBadge.className = 'status-pill pill-pass';
    baselineNotice.classList.add('hidden');
  }

  document.getElementById('kpiTotalUrls').textContent = String(telemetry.totalUrls ?? 200);
  document.getElementById('kpiCompletedUrls').textContent = String(telemetry.completedUrls ?? 0);
  document.getElementById('kpiCompletedMeta').textContent =
    telemetry.completedUrls > 0
      ? `Updated ${new Date(telemetry.timestamp).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`
      : 'Ready for CLI benchmark run';

  const activeRows = (data.leaderboard || []).filter((r) => r.attempted > 0);
  if (activeRows.length > 0) {
    const top = activeRows[0];
    document.getElementById('kpiTopPassRate').textContent = `${(top.passRate * 100).toFixed(1)}%`;
    document.getElementById('kpiTopProvider').textContent = `${top.label} (${top.passed}/${top.attempted} passed)`;
  } else {
    document.getElementById('kpiTopPassRate').textContent = '—';
    document.getElementById('kpiTopProvider').textContent = 'Pending first benchmark run';
  }

  document.getElementById('kpiCredits').textContent = formatNumber(telemetry.creditsConsumed ?? 0);
  document.getElementById('kpiCreditsMeta').textContent =
    typeof telemetry.creditsRemaining === 'number'
      ? `${formatNumber(telemetry.creditsRemaining)} credits remaining`
      : 'Context.dev ambassador allocation';
}

function renderLeaderboard(data) {
  const tbody = document.getElementById('leaderboardBody');
  const header = document.getElementById('llmCostHeader');
  header.textContent = `LLM Cost / 1M (${state.selectedRateLabel})`;

  const rows = data.leaderboard || [];
  if (rows.length === 0) {
    tbody.innerHTML = '<tr><td colspan="9" class="empty-cell">No provider metrics available.</td></tr>';
    return;
  }

  tbody.innerHTML = rows
    .map((row) => {
      const statusBadge =
        row.status === 'active'
          ? '<span class="badge badge-pass">Active</span>'
          : row.status === 'pending'
            ? '<span class="badge badge-blue">Ready</span>'
            : '<span class="badge badge-neutral">Not Configured</span>';

      const passPct = row.attempted > 0 ? Math.round(row.passRate * 1000) / 10 : null;
      const passCell =
        passPct !== null
          ? `<div class="pass-bar-wrap">
               <div class="pass-bar-track"><div class="pass-bar-fill" style="width:${passPct}%"></div></div>
               <span class="pass-bar-val">${passPct.toFixed(1)}%</span>
             </div>`
          : '<span class="badge badge-neutral">—</span>';

      const latencyText =
        row.p50LatencyMs !== null
          ? `${formatNumber(row.p50LatencyMs)} / ${formatNumber(row.p95LatencyMs)}`
          : '—';

      const llmCostVal =
        row.avgTokenEstimate > 0
          ? formatUsd(row.downstreamCostBreakdown?.[state.selectedTier] ?? row.downstreamCostPer1M, 0)
          : '—';

      const apiCostVal =
        row.costPer1kSuccessfulPages !== null
          ? formatUsd(row.costPer1kSuccessfulPages, 2)
          : '—';

      const failures = Object.entries(row.failureBreakdown || {})
        .filter(([k, count]) => count > 0 && k !== 'not_configured')
        .map(([k, count]) => `<span class="badge badge-fail">${escapeHtml(FAILURE_LABELS[k] || k)}: ${count}</span>`)
        .join('');

      const failureCell =
        row.status === 'not_configured'
          ? '<span class="badge badge-neutral">API key not set</span>'
          : failures || (row.attempted > 0 ? '<span class="badge badge-pass">0 failures</span>' : '<span class="badge badge-neutral">Pending run</span>');

      return `<tr>
        <td class="provider-cell">
          <strong>${escapeHtml(row.label)}</strong>
          <span class="provider-note">${escapeHtml(row.pricingNote || '')}</span>
        </td>
        <td>${statusBadge}</td>
        <td>${passCell}</td>
        <td class="num">${latencyText}</td>
        <td class="num">${row.avgWordCount > 0 ? formatNumber(row.avgWordCount) : '—'}</td>
        <td class="num">${row.avgTokenEstimate > 0 ? formatNumber(row.avgTokenEstimate) : '—'}</td>
        <td class="num"><strong>${llmCostVal}</strong></td>
        <td class="num">${apiCostVal}</td>
        <td><div class="failure-pills">${failureCell}</div></td>
      </tr>`;
    })
    .join('');
}

function renderCategoryMatrix(data) {
  const host = document.getElementById('categoryMatrix');
  const breakdown = data.categoryBreakdown || {};
  const coreProviders = ['contextdev', 'raw_http', 'jina_reader', 'local_edge'];

  host.innerHTML = Object.keys(CATEGORY_META)
    .map((cat) => {
      const info = breakdown[cat] || {
        label: CATEGORY_META[cat].label,
        totalUrls: 40,
        completedUrls: 0,
        providers: {},
      };
      const rowsHtml = coreProviders
        .map((pid) => {
          const stats = info.providers?.[pid];
          let badgeHtml = '<span class="badge badge-neutral">Pending</span>';
          if (stats && stats.attempted > 0) {
            const pct = (stats.passRate * 100).toFixed(0);
            const cls = stats.passRate >= 0.8 ? 'badge-pass' : stats.passRate >= 0.4 ? 'badge-warn' : 'badge-fail';
            badgeHtml = `<span class="badge ${cls}">${pct}% (${stats.passed}/${stats.attempted})</span>`;
          }
          return `<div class="matrix-row">
            <span class="matrix-provider-name">${escapeHtml(PROVIDER_LABELS[pid])}</span>
            ${badgeHtml}
          </div>`;
        })
        .join('');

      return `<article class="matrix-card">
        <div class="matrix-card-head">
          <h3>${escapeHtml(info.label)}</h3>
          <span class="matrix-count">${info.completedUrls}/${info.totalUrls}</span>
        </div>
        <div class="matrix-rows">${rowsHtml}</div>
      </article>`;
    })
    .join('');
}

function getAllScorecardRows(data) {
  if (Array.isArray(data.catalog) && data.catalog.length > 0) {
    return data.catalog;
  }
  return Array.isArray(data.records) ? data.records : [];
}

function getFilteredRows() {
  const all = getAllScorecardRows(state.data || {});
  const q = state.search.trim().toLowerCase();

  return all.filter((item) => {
    if (state.category !== 'all' && item.category !== state.category) return false;
    if (state.status === 'audited' && !item.audited) return false;
    if (state.status === 'pending' && item.audited) return false;
    if (state.status === 'contextdev_pass' && !item.providers?.contextdev?.passed) return false;
    if (state.status === 'raw_failed' && (!item.audited || item.providers?.raw_http?.passed !== false)) return false;

    if (q) {
      const haystack = `${item.id} ${item.domain} ${item.url} ${item.title} ${item.category} ${item.expectedChallenge}`.toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

function renderScorecard() {
  const tbody = document.getElementById('scorecardBody');
  const all = getAllScorecardRows(state.data || {});
  const filtered = getFilteredRows();

  document.getElementById('resultsCount').textContent = `Showing ${filtered.length} of ${all.length} URLs`;

  if (filtered.length === 0) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No URLs match the current filter criteria.</td></tr>';
    return;
  }

  tbody.innerHTML = filtered
    .map((item) => {
      const catLabel = CATEGORY_META[item.category]?.short || item.category;
      return `<tr data-id="${escapeHtml(item.id)}" data-domain="${escapeHtml(item.domain)}" tabindex="0">
        <td>
          <div><span class="target-id">${escapeHtml(item.id)}</span><span class="target-domain">${escapeHtml(item.domain)}</span></div>
          <div class="target-title">${escapeHtml(item.title)}</div>
        </td>
        <td><span class="badge badge-blue">${escapeHtml(catLabel)}</span></td>
        <td>${renderProviderOutcomeBadge(item.providers?.contextdev)}</td>
        <td>${renderProviderOutcomeBadge(item.providers?.raw_http)}</td>
        <td>${renderProviderOutcomeBadge(item.providers?.jina_reader)}</td>
        <td>${renderProviderOutcomeBadge(item.providers?.local_edge)}</td>
        <td class="num"><span class="inspect-link">Inspect &rarr;</span></td>
      </tr>`;
    })
    .join('');
}

function renderDrawerDiffPanes(record) {
  const left = record.providers?.raw_http || null;
  const rightPid = state.compareProvider;
  const right = record.providers?.[rightPid] || null;

  document.getElementById('rightPaneTitle').textContent = PROVIDER_LABELS[rightPid] || rightPid;

  const leftBadge = document.getElementById('leftPaneBadge');
  const rightBadge = document.getElementById('rightPaneBadge');

  function applyPane(outcome, badgeEl, statsEl, sampleEl, providerLabel) {
    if (!outcome) {
      badgeEl.className = 'badge badge-neutral';
      badgeEl.textContent = 'Pending';
      statsEl.textContent = 'Run CLI benchmark to capture live extraction output.';
      sampleEl.textContent = `Pending live scrape for ${providerLabel}.\n\nRun:\n  npm run bench -- --dry-run`;
      return;
    }

    if (outcome.passed) {
      badgeEl.className = 'badge badge-pass';
      badgeEl.textContent = `PASS (${outcome.httpStatus ?? 200})`;
    } else if (outcome.status === 'not_configured') {
      badgeEl.className = 'badge badge-neutral';
      badgeEl.textContent = 'Not Configured';
    } else {
      badgeEl.className = 'badge badge-fail';
      badgeEl.textContent = FAILURE_LABELS[outcome.failureReason] || outcome.status || 'Failed';
    }

    statsEl.textContent = `${formatNumber(outcome.latencyMs)} ms · ${formatNumber(outcome.wordCount)} words · ${formatNumber(outcome.tokenEstimate)} est. tokens`;
    if (outcome.sample && outcome.sample.trim()) {
      sampleEl.textContent = outcome.sample + (outcome.sampleTruncated ? '\n\n… [sample truncated to 1,800 chars]' : '');
    } else if (outcome.error) {
      sampleEl.textContent = `Error: ${outcome.error}`;
    } else {
      sampleEl.textContent = '(Empty response body)';
    }
  }

  applyPane(
    left,
    leftBadge,
    document.getElementById('leftPaneStats'),
    document.getElementById('leftPaneSample'),
    'Naive Raw HTTP'
  );
  applyPane(
    right,
    rightBadge,
    document.getElementById('rightPaneStats'),
    document.getElementById('rightPaneSample'),
    PROVIDER_LABELS[rightPid] || rightPid
  );
}

function openDrawer(recordId) {
  const all = getAllScorecardRows(state.data || {});
  const record = all.find((r) => r.id === recordId);
  if (!record) return;

  state.activeRecord = record;

  const catLabel = CATEGORY_META[record.category]?.label || record.category;
  document.getElementById('drawerMeta').textContent = `${record.id.toUpperCase()} · ${catLabel}`;
  document.getElementById('drawerTitle').textContent = record.domain;
  const link = document.getElementById('drawerUrlLink');
  link.href = record.url;
  link.textContent = record.url;
  document.getElementById('drawerChallenge').textContent = record.expectedChallenge;

  const providers = (state.data.telemetry?.providers || Object.keys(PROVIDER_LABELS));
  const metricsGrid = document.getElementById('drawerMetricsGrid');
  metricsGrid.innerHTML = providers
    .map((pid) => {
      const outcome = record.providers?.[pid];
      const meta = outcome
        ? `${formatNumber(outcome.wordCount)} words · ${formatNumber(outcome.tokenEstimate)} tok`
        : 'Not yet audited';
      return `<div class="drawer-metric-card">
        <div class="dm-name">${escapeHtml(PROVIDER_LABELS[pid] || pid)}</div>
        <div>${renderProviderOutcomeBadge(outcome)}</div>
        <div class="dm-meta">${escapeHtml(meta)}</div>
      </div>`;
    })
    .join('');

  const select = document.getElementById('compareProviderSelect');
  const rightChoices = providers.filter((p) => p !== 'raw_http');
  if (!rightChoices.includes(state.compareProvider)) {
    state.compareProvider = rightChoices[0] || 'contextdev';
  }
  select.innerHTML = rightChoices
    .map((pid) => `<option value="${escapeHtml(pid)}"${pid === state.compareProvider ? ' selected' : ''}>${escapeHtml(PROVIDER_LABELS[pid] || pid)}</option>`)
    .join('');

  renderDrawerDiffPanes(record);

  document.getElementById('drawerBackdrop').classList.remove('hidden');
  document.getElementById('detailDrawer').classList.remove('hidden');
  document.body.style.overflow = 'hidden';
}

function closeDrawer() {
  state.activeRecord = null;
  document.getElementById('drawerBackdrop').classList.add('hidden');
  document.getElementById('detailDrawer').classList.add('hidden');
  document.body.style.overflow = '';
}

function wireEvents() {
  document.querySelectorAll('.tier-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tier-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      state.selectedTier = btn.dataset.tier;
      state.selectedRateLabel = btn.dataset.rate;
      if (state.data) renderLeaderboard(state.data);
    });
  });

  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.search = e.target.value;
    renderScorecard();
  });

  document.getElementById('categoryFilter').addEventListener('change', (e) => {
    state.category = e.target.value;
    renderScorecard();
  });

  document.getElementById('statusFilter').addEventListener('change', (e) => {
    state.status = e.target.value;
    renderScorecard();
  });

  document.getElementById('resetFiltersBtn').addEventListener('click', () => {
    state.search = '';
    state.category = 'all';
    state.status = 'all';
    document.getElementById('searchInput').value = '';
    document.getElementById('categoryFilter').value = 'all';
    document.getElementById('statusFilter').value = 'all';
    renderScorecard();
  });

  const tbody = document.getElementById('scorecardBody');
  tbody.addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-id]');
    if (row) openDrawer(row.dataset.id);
  });
  tbody.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const row = e.target.closest('tr[data-id]');
      if (row) {
        e.preventDefault();
        openDrawer(row.dataset.id);
      }
    }
  });

  document.getElementById('compareProviderSelect').addEventListener('change', (e) => {
    state.compareProvider = e.target.value;
    if (state.activeRecord) renderDrawerDiffPanes(state.activeRecord);
  });

  document.getElementById('closeDrawerBtn').addEventListener('click', closeDrawer);
  document.getElementById('drawerBackdrop').addEventListener('click', closeDrawer);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.activeRecord) closeDrawer();
  });
}

async function init() {
  wireEvents();
  try {
    const res = await fetch('data/scrapebench-data.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    state.data = await res.json();
    renderHeroAndKpis(state.data);
    renderLeaderboard(state.data);
    renderCategoryMatrix(state.data);
    renderScorecard();
  } catch (err) {
    document.getElementById('leaderboardBody').innerHTML =
      `<tr><td colspan="9" class="empty-cell">Failed to load benchmark data: ${escapeHtml(err.message)}</td></tr>`;
    document.getElementById('scorecardBody').innerHTML =
      `<tr><td colspan="7" class="empty-cell">Failed to load benchmark data.</td></tr>`;
  }
}

init();
