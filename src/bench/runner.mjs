import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrapeWithContextDev } from './contextdev.mjs';
import {
  computeCostPer1kSuccess,
  computeDownstreamLlmCostBreakdown,
  computeLatencyStats,
  computeTokenBloat,
  countWords,
  estimateTokens,
} from './metrics.mjs';
import {
  detectHostileSignals,
  scrapeWithExa,
  scrapeWithFirecrawl,
  scrapeWithJinaReader,
  scrapeWithLocalEdge,
  scrapeWithRawHttp,
  scrapeWithTavily,
  scrapeWithTinyFish,
} from './providers.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = resolve(MODULE_DIR, '..', '..');
export const DEFAULT_URLS_PATH = resolve(APP_ROOT, 'data', 'urls-200.json');
export const DEFAULT_CHECKPOINT_PATH = resolve(APP_ROOT, 'data', '.bench-checkpoint.json');
export const DEFAULT_SUMMARY_OUT_PATH = resolve(APP_ROOT, 'data', 'summary-stats.json');
export const DEFAULT_DRY_RUN_OUT_PATH = resolve(APP_ROOT, 'data', 'dry-run-sample.json');
export const DEFAULT_WEB_OUT_PATH = resolve(APP_ROOT, 'web', 'data', 'scrapebench-data.json');

export const CATEGORY_LABELS = Object.freeze({
  cloudflare_waf: 'Cloudflare / WAF',
  react_spa: 'React / JS SPAs',
  saas_pricing: 'SaaS Pricing Tables',
  interactive_docs: 'Interactive API Docs',
  antibot_directories: 'Anti-Bot Directories',
});

export const CATEGORY_ORDER = Object.freeze(Object.keys(CATEGORY_LABELS));

export const PROVIDER_CATALOG = Object.freeze({
  contextdev: {
    id: 'contextdev',
    label: 'Context.dev',
    unitCostUsd: 0.001, // List-rate reference ($1 / 1,000 scrape credits; ambassador credits provided by Context.dev)
    pricingNote: '1 credit/page ($1.00 per 1K credits list baseline)',
    defaultFn: scrapeWithContextDev,
  },
  raw_http: {
    id: 'raw_http',
    label: 'Naive Raw HTTP',
    unitCostUsd: 0,
    pricingNote: 'Free direct Node fetch (no proxy/browser)',
    defaultFn: scrapeWithRawHttp,
  },
  jina_reader: {
    id: 'jina_reader',
    label: 'Jina Reader',
    unitCostUsd: 0,
    pricingNote: 'Free tier / token-metered reader',
    defaultFn: scrapeWithJinaReader,
  },
  local_edge: {
    id: 'local_edge',
    label: 'Local Edge (Playwright)',
    unitCostUsd: 0,
    pricingNote: 'Local headless browser (excludes hosting/proxy infra)',
    defaultFn: scrapeWithLocalEdge,
  },
  firecrawl: {
    id: 'firecrawl',
    label: 'Firecrawl',
    unitCostUsd: 0.0016,
    pricingNote: 'Optional (~$1.60 per 1K credits standard tier)',
    defaultFn: scrapeWithFirecrawl,
  },
  exa: {
    id: 'exa',
    label: 'Exa',
    unitCostUsd: 0.001,
    pricingNote: 'Optional (~$1.00 per 1K content retrievals)',
    defaultFn: scrapeWithExa,
  },
  tavily: {
    id: 'tavily',
    label: 'Tavily',
    unitCostUsd: 0.001,
    pricingNote: 'Optional (~$1.00 per 1K extract calls)',
    defaultFn: scrapeWithTavily,
  },
  tinyfish: {
    id: 'tinyfish',
    label: 'TinyFish Fetch',
    unitCostUsd: null,
    pricingNote: 'Not set: fill from the vendor pricing page before publishing costs',
    defaultFn: scrapeWithTinyFish,
  },
});

export const DEFAULT_PROVIDERS = Object.freeze([
  'contextdev',
  'raw_http',
  'jina_reader',
  'local_edge',
  'firecrawl',
  'exa',
  'tavily',
  'tinyfish',
]);

const PROVIDER_ALIASES = Object.freeze({
  contextdev: 'contextdev',
  'context.dev': 'contextdev',
  'context-dev': 'contextdev',
  raw_http: 'raw_http',
  'raw-http': 'raw_http',
  rawhttp: 'raw_http',
  jina_reader: 'jina_reader',
  'jina-reader': 'jina_reader',
  jina: 'jina_reader',
  local_edge: 'local_edge',
  'local-edge': 'local_edge',
  edge: 'local_edge',
  playwright: 'local_edge',
  firecrawl: 'firecrawl',
  exa: 'exa',
  tavily: 'tavily',
  tinyfish: 'tinyfish',
});

const FAILURE_KEYS = Object.freeze([
  'bot_blocked',
  'empty_js_shell',
  'thin_content',
  'timeout',
  'rate_limited',
  'http_error',
  'ssrf_blocked',
  'not_configured',
]);

const SAMPLE_MAX_CHARS = 1800;
const MIN_PASS_WORDS = 25;
const MIN_PASS_CHARS = 120;

function round(value, digits = 4) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function normalizeProviderId(rawId) {
  const key = String(rawId || '').trim().toLowerCase();
  const mapped = PROVIDER_ALIASES[key];
  if (!mapped) {
    throw new Error(
      `Unknown provider "${rawId}". Valid providers: ${Object.keys(PROVIDER_CATALOG).join(', ')}`
    );
  }
  return mapped;
}

export function normalizeProvidersList(providers) {
  if (!providers || providers.length === 0) return [...DEFAULT_PROVIDERS];
  const rawList = Array.isArray(providers)
    ? providers
    : String(providers)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const out = [];
  for (const item of rawList) {
    const id = normalizeProviderId(item);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function loadUrlDataset(urlsPath = DEFAULT_URLS_PATH) {
  const parsed = JSON.parse(readFileSync(urlsPath, 'utf8'));
  const items = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(items)) {
    throw new Error(`Invalid dataset format in ${urlsPath}: missing items array`);
  }
  return {
    dataset: parsed?.dataset ?? 'scrapebench-2026-hostile-urls',
    version: parsed?.version ?? '1.0.0',
    categories: Array.isArray(parsed?.categories) ? parsed.categories : [...CATEGORY_ORDER],
    items,
  };
}

/**
 * Selects up to `limit` URLs using balanced round-robin stratification across categories.
 * For example, `--dry-run` (limit = 5) picks 1 URL from each of the 5 categories.
 */
export function selectUrls(items, { categories = null, limit = null } = {}) {
  const allowedCategories =
    Array.isArray(categories) && categories.length > 0
      ? categories.map((c) => String(c).trim().toLowerCase()).filter(Boolean)
      : null;

  const filtered = allowedCategories
    ? items.filter((item) => allowedCategories.includes(String(item.category).toLowerCase()))
    : [...items];

  if (limit === null || limit === undefined || limit >= filtered.length) {
    return filtered;
  }
  if (limit <= 0) return [];

  const buckets = new Map();
  for (const item of filtered) {
    if (!buckets.has(item.category)) buckets.set(item.category, []);
    buckets.get(item.category).push(item);
  }

  const orderedCats = [...buckets.keys()];
  const selected = [];
  let cursor = 0;
  while (selected.length < limit) {
    let addedInRound = false;
    for (const cat of orderedCats) {
      const bucket = buckets.get(cat);
      if (cursor < bucket.length) {
        selected.push(bucket[cursor]);
        addedInRound = true;
        if (selected.length >= limit) break;
      }
    }
    if (!addedInRound) break;
    cursor += 1;
  }
  return selected;
}

function emptyFailureBreakdown() {
  return Object.fromEntries(FAILURE_KEYS.map((k) => [k, 0]));
}

export function evaluateProviderResult(rawResult, providerId) {
  const res = rawResult && typeof rawResult === 'object' ? rawResult : {};
  const status = String(res.status || (res.ok ? 'ok' : 'error'));
  const httpStatus = typeof res.httpStatus === 'number' ? res.httpStatus : null;
  const latencyMs =
    typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs) && res.latencyMs >= 0
      ? Math.round(res.latencyMs)
      : 0;
  const creditsConsumed =
    typeof res.creditsConsumed === 'number' && Number.isFinite(res.creditsConsumed)
      ? res.creditsConsumed
      : 0;
  const creditsRemaining =
    typeof res.creditsRemaining === 'number' && Number.isFinite(res.creditsRemaining)
      ? res.creditsRemaining
      : null;

  const content = String(res.markdown || res.text || '').trim();
  const html = String(res.html || '');
  const bloat =
    res.metrics && typeof res.metrics.tokens === 'number'
      ? {
          chars: res.metrics.chars ?? content.length,
          words: res.metrics.words ?? countWords(content),
          tokens: res.metrics.tokens,
          boilerplateLineRatio: res.metrics.boilerplateLineRatio ?? 0,
          compressionRatio: res.metrics.compressionRatio ?? null,
        }
      : computeTokenBloat({ contentText: content, rawHtmlText: html || null });

  const hostile =
    res.hostile && typeof res.hostile === 'object'
      ? res.hostile
      : detectHostileSignals({
          httpStatus: httpStatus ?? 0,
          html,
          text: content,
        });

  let passed = false;
  let failureReason = null;

  if (status === 'not_configured') {
    failureReason = 'not_configured';
  } else if (status === 'ssrf_blocked') {
    failureReason = 'ssrf_blocked';
  } else if (status === 'timeout') {
    failureReason = 'timeout';
  } else if (status === 'rate_limited' || httpStatus === 429) {
    failureReason = 'rate_limited';
  } else if (
    status === 'blocked' ||
    hostile.isBotBlocked ||
    (httpStatus !== null && [401, 403, 406, 503].includes(httpStatus))
  ) {
    failureReason = 'bot_blocked';
  } else if (hostile.isEmptyJsShell) {
    failureReason = 'empty_js_shell';
  } else if (!res.ok) {
    failureReason = 'http_error';
  } else if (bloat.words < MIN_PASS_WORDS || bloat.chars < MIN_PASS_CHARS) {
    failureReason = 'thin_content';
  } else {
    passed = true;
  }

  return {
    provider: providerId,
    status: passed ? 'pass' : status === 'not_configured' ? 'not_configured' : failureReason || status,
    rawStatus: status,
    ok: Boolean(res.ok),
    passed,
    failureReason,
    httpStatus,
    latencyMs,
    wordCount: bloat.words,
    tokenEstimate: bloat.tokens,
    charCount: bloat.chars,
    boilerplateLineRatio: bloat.boilerplateLineRatio ?? 0,
    compressionRatio: bloat.compressionRatio ?? null,
    creditsConsumed,
    creditsRemaining,
    error: res.error ? String(res.error).slice(0, 240) : null,
    sample: content.slice(0, SAMPLE_MAX_CHARS),
    sampleTruncated: content.length > SAMPLE_MAX_CHARS,
  };
}

export function buildSummaryStats({
  mode = 'full_batch',
  providers = DEFAULT_PROVIDERS,
  records = [],
  catalog = [],
  telemetry = {},
} = {}) {
  const providerIds = normalizeProvidersList(providers);
  const completedRecords = Array.isArray(records) ? records : [];
  const allCatalog = Array.isArray(catalog) && catalog.length > 0 ? catalog : completedRecords;

  const leaderboard = providerIds.map((pid) => {
    const meta = PROVIDER_CATALOG[pid];
    const failureBreakdown = emptyFailureBreakdown();
    let attempted = 0;
    let passed = 0;
    let notConfiguredCount = 0;
    let totalCredits = 0;
    const latencies = [];
    const passWords = [];
    const passTokens = [];

    for (const rec of completedRecords) {
      const outcome = rec?.providers?.[pid];
      if (!outcome) continue;
      if (outcome.status === 'not_configured' || outcome.failureReason === 'not_configured') {
        notConfiguredCount += 1;
        failureBreakdown.not_configured += 1;
        continue;
      }
      attempted += 1;
      totalCredits += outcome.creditsConsumed ?? 0;
      if (typeof outcome.latencyMs === 'number' && Number.isFinite(outcome.latencyMs)) {
        latencies.push(outcome.latencyMs);
      }
      if (outcome.passed) {
        passed += 1;
        passWords.push(outcome.wordCount ?? 0);
        passTokens.push(outcome.tokenEstimate ?? 0);
      } else {
        const key = FAILURE_KEYS.includes(outcome.failureReason) ? outcome.failureReason : 'http_error';
        failureBreakdown[key] += 1;
      }
    }

    const configured = attempted > 0 || (completedRecords.length === 0 && ['contextdev', 'raw_http', 'jina_reader', 'local_edge'].includes(pid));
    const latStats = computeLatencyStats(latencies);
    const avgWordCount =
      passWords.length > 0
        ? round(passWords.reduce((a, b) => a + b, 0) / passWords.length, 1)
        : 0;
    const avgTokenEstimate =
      passTokens.length > 0
        ? round(passTokens.reduce((a, b) => a + b, 0) / passTokens.length, 1)
        : 0;

    const llmBreakdown = computeDownstreamLlmCostBreakdown(avgTokenEstimate, { calls: 1_000_000 });
    const billableUnits = pid === 'contextdev' && totalCredits > 0 ? totalCredits : attempted;
    const costEcon = computeCostPer1kSuccess({
      successCount: passed,
      totalAttempts: attempted,
      totalApiCostUsd: billableUnits * meta.unitCostUsd,
      totalCreditsConsumed: totalCredits,
      creditPriceUsd: meta.unitCostUsd,
    });

    const providerStatus =
      completedRecords.length === 0
        ? configured
          ? 'pending'
          : 'not_configured'
        : attempted === 0 && notConfiguredCount > 0
          ? 'not_configured'
          : 'active';

    return {
      provider: pid,
      label: meta.label,
      configured,
      status: providerStatus,
      pricingNote: meta.pricingNote,
      attempted,
      passed,
      passRate: attempted > 0 ? round(passed / attempted, 4) : 0,
      p50LatencyMs: latStats.p50Ms,
      p95LatencyMs: latStats.p95Ms,
      avgWordCount,
      avgTokenEstimate,
      downstreamCostPer1M: llmBreakdown.mini015Usd ?? 0,
      downstreamCostBreakdown: llmBreakdown,
      // A null unit cost means unknown, not free.
      costPer1kSuccessfulPages: meta.unitCostUsd === null ? null : costEcon.costPer1kSuccessUsd,
      creditsConsumed: totalCredits,
      failureBreakdown,
    };
  });

  // Sort leaderboard: active/configured first, then passRate desc, then p50LatencyMs asc
  leaderboard.sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1;
    if (b.passRate !== a.passRate) return b.passRate - a.passRate;
    const la = a.p50LatencyMs ?? Number.MAX_SAFE_INTEGER;
    const lb = b.p50LatencyMs ?? Number.MAX_SAFE_INTEGER;
    return la - lb;
  });

  const categoryBreakdown = {};
  for (const cat of CATEGORY_ORDER) {
    const catCatalogCount = allCatalog.filter((u) => u.category === cat).length;
    const catRecords = completedRecords.filter((r) => r.category === cat);
    const perProvider = {};

    for (const pid of providerIds) {
      const fb = emptyFailureBreakdown();
      let attempted = 0;
      let passed = 0;
      const lats = [];
      const tokens = [];
      for (const rec of catRecords) {
        const outcome = rec?.providers?.[pid];
        if (!outcome) continue;
        if (outcome.status === 'not_configured' || outcome.failureReason === 'not_configured') {
          fb.not_configured += 1;
          continue;
        }
        attempted += 1;
        lats.push(outcome.latencyMs ?? 0);
        if (outcome.passed) {
          passed += 1;
          tokens.push(outcome.tokenEstimate ?? 0);
        } else {
          const key = FAILURE_KEYS.includes(outcome.failureReason) ? outcome.failureReason : 'http_error';
          fb[key] += 1;
        }
      }
      const latStats = computeLatencyStats(lats);
      perProvider[pid] = {
        attempted,
        passed,
        passRate: attempted > 0 ? round(passed / attempted, 4) : 0,
        p50LatencyMs: latStats.p50Ms,
        avgTokenEstimate:
          tokens.length > 0 ? round(tokens.reduce((a, b) => a + b, 0) / tokens.length, 1) : 0,
        failureBreakdown: fb,
      };
    }

    categoryBreakdown[cat] = {
      category: cat,
      label: CATEGORY_LABELS[cat],
      totalUrls: catCatalogCount,
      completedUrls: catRecords.length,
      providers: perProvider,
    };
  }

  return {
    benchmark: 'ScrapeBench 2026',
    version: '1.0.0',
    disclosure: 'Context.dev provides API credits for this open-source benchmark.',
    mode,
    leaderboard,
    categoryBreakdown,
    records: completedRecords,
    telemetry: {
      totalUrls: allCatalog.length,
      selectedUrls: telemetry.selectedUrls ?? completedRecords.length,
      completedUrls: completedRecords.length,
      creditsConsumed: telemetry.creditsConsumed ?? 0,
      creditsRemaining: telemetry.creditsRemaining ?? null,
      maxCredits: telemetry.maxCredits ?? null,
      stoppedReason: telemetry.stoppedReason ?? null,
      resumedFromCheckpoint: Boolean(telemetry.resumedFromCheckpoint),
      providers: providerIds,
      timestamp: telemetry.timestamp ?? new Date().toISOString(),
    },
  };
}

export function buildWebPayload(summary, catalogItems = []) {
  const completedById = new Map((summary.records || []).map((rec) => [rec.id, rec]));
  const mergedCatalog = catalogItems.map((item) => {
    const existing = completedById.get(item.id);
    if (existing) {
      return { ...existing, audited: true };
    }
    return {
      id: item.id,
      url: item.url,
      domain: item.domain,
      category: item.category,
      title: item.title,
      expectedChallenge: item.expectedChallenge,
      audited: false,
      completedAt: null,
      providers: {},
    };
  });

  return {
    ...summary,
    catalog: mergedCatalog,
  };
}

export function buildBaselineWebData({ urlsPath = DEFAULT_URLS_PATH, providers = DEFAULT_PROVIDERS } = {}) {
  const dataset = loadUrlDataset(urlsPath);
  const summary = buildSummaryStats({
    mode: 'baseline',
    providers,
    records: [],
    catalog: dataset.items,
    telemetry: {
      totalUrls: dataset.items.length,
      selectedUrls: 0,
      completedUrls: 0,
      creditsConsumed: 0,
      creditsRemaining: null,
      maxCredits: null,
      stoppedReason: null,
      resumedFromCheckpoint: false,
      providers,
      timestamp: new Date().toISOString(),
    },
  });
  return buildWebPayload(summary, dataset.items);
}

function writeJsonAtomicSafe(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function loadCheckpoint(checkpointPath) {
  if (!checkpointPath || !existsSync(checkpointPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(checkpointPath, 'utf8'));
    if (parsed && Array.isArray(parsed.records)) return parsed;
  } catch {
    // Ignore corrupted checkpoint and start fresh
  }
  return null;
}

export async function runBenchmark(options = {}) {
  const {
    urlsPath = DEFAULT_URLS_PATH,
    dataset: providedDataset = null,
    limit = null,
    dryRun = false,
    maxCredits = null,
    resume = false,
    checkpointPath = DEFAULT_CHECKPOINT_PATH,
    outPath = null,
    summaryOutPath = DEFAULT_SUMMARY_OUT_PATH,
    webOutPath = DEFAULT_WEB_OUT_PATH,
    categories = null,
    providers = DEFAULT_PROVIDERS,
    providerFns = {},
    providerOptions = {},
    writeOutputs = true,
    onProgress = null,
  } = options;

  const providerIds = normalizeProvidersList(providers);
  const loadedDataset = providedDataset
    ? {
        items: Array.isArray(providedDataset) ? providedDataset : providedDataset.items,
      }
    : loadUrlDataset(urlsPath);

  const effectiveLimit =
    typeof limit === 'number' && Number.isFinite(limit) ? limit : dryRun ? 5 : null;
  const mode = dryRun || (effectiveLimit !== null && effectiveLimit <= 5) ? 'dry_run' : 'full_batch';

  const selectedUrls = selectUrls(loadedDataset.items, {
    categories,
    limit: effectiveLimit,
  });

  const recordsById = new Map();
  let creditsConsumed = 0;
  let creditsRemaining = null;
  let resumedFromCheckpoint = false;

  if (resume && checkpointPath) {
    const ckpt = loadCheckpoint(checkpointPath);
    if (ckpt) {
      resumedFromCheckpoint = true;
      creditsConsumed = typeof ckpt.creditsConsumed === 'number' ? ckpt.creditsConsumed : 0;
      creditsRemaining = typeof ckpt.creditsRemaining === 'number' ? ckpt.creditsRemaining : null;
      for (const rec of ckpt.records) {
        if (rec?.id) recordsById.set(rec.id, rec);
      }
    }
  }

  let stoppedReason = null;

  for (let i = 0; i < selectedUrls.length; i += 1) {
    const item = selectedUrls[i];

    // Skip already-completed URL when resuming if it has all requested providers
    const existing = recordsById.get(item.id);
    if (
      resume &&
      existing &&
      providerIds.every((pid) => Object.prototype.hasOwnProperty.call(existing.providers || {}, pid))
    ) {
      if (typeof onProgress === 'function') {
        onProgress({ index: i + 1, total: selectedUrls.length, item, record: existing, skipped: true });
      }
      continue;
    }

    if (
      typeof maxCredits === 'number' &&
      Number.isFinite(maxCredits) &&
      maxCredits >= 0 &&
      creditsConsumed >= maxCredits
    ) {
      stoppedReason = 'max_credits_reached';
      break;
    }

    const providerResults = { ...(existing?.providers || {}) };

    // Run independent providers for this URL in parallel (except skip contextdev if budget already exhausted)
    const tasks = providerIds.map(async (pid) => {
      if (existing?.providers?.[pid] && resume) {
        return [pid, existing.providers[pid]];
      }
      const fn = providerFns[pid] ?? PROVIDER_CATALOG[pid].defaultFn;
      const perProviderOpts = {
        ...(providerOptions.common || {}),
        ...(providerOptions[pid] || {}),
      };
      let raw;
      try {
        raw = await fn(item.url, perProviderOpts);
      } catch (err) {
        raw = {
          provider: pid,
          status: 'error',
          ok: false,
          url: item.url,
          latencyMs: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      return [pid, evaluateProviderResult(raw, pid)];
    });

    const settled = await Promise.all(tasks);
    for (const [pid, evaluated] of settled) {
      providerResults[pid] = evaluated;
      if (pid === 'contextdev') {
        creditsConsumed += evaluated.creditsConsumed ?? 0;
        if (typeof evaluated.creditsRemaining === 'number') {
          creditsRemaining = evaluated.creditsRemaining;
        }
      }
    }

    const record = {
      id: item.id,
      url: item.url,
      domain: item.domain,
      category: item.category,
      title: item.title,
      expectedChallenge: item.expectedChallenge,
      audited: true,
      completedAt: new Date().toISOString(),
      providers: providerResults,
    };

    recordsById.set(item.id, record);

    // Save checkpoint after every URL
    if (checkpointPath) {
      const orderedRecords = selectedUrls
        .map((u) => recordsById.get(u.id))
        .filter(Boolean);
      writeJsonAtomicSafe(checkpointPath, {
        version: 1,
        mode,
        providers: providerIds,
        creditsConsumed,
        creditsRemaining,
        updatedAt: new Date().toISOString(),
        completedCount: orderedRecords.length,
        records: orderedRecords,
      });
    }

    if (typeof onProgress === 'function') {
      onProgress({ index: i + 1, total: selectedUrls.length, item, record, skipped: false });
    }

    if (
      typeof maxCredits === 'number' &&
      Number.isFinite(maxCredits) &&
      maxCredits >= 0 &&
      creditsConsumed >= maxCredits &&
      i + 1 < selectedUrls.length
    ) {
      stoppedReason = 'max_credits_reached';
      break;
    }
  }

  const orderedRecords = selectedUrls.map((u) => recordsById.get(u.id)).filter(Boolean);

  const summary = buildSummaryStats({
    mode,
    providers: providerIds,
    records: orderedRecords,
    catalog: loadedDataset.items,
    telemetry: {
      totalUrls: loadedDataset.items.length,
      selectedUrls: selectedUrls.length,
      completedUrls: orderedRecords.length,
      creditsConsumed,
      creditsRemaining,
      maxCredits,
      stoppedReason,
      resumedFromCheckpoint,
      providers: providerIds,
      timestamp: new Date().toISOString(),
    },
  });

  if (writeOutputs) {
    const resolvedSummaryPath = outPath ? resolve(outPath) : summaryOutPath;
    if (resolvedSummaryPath) {
      writeJsonAtomicSafe(resolvedSummaryPath, summary);
    }
    if (mode === 'dry_run') {
      writeJsonAtomicSafe(DEFAULT_DRY_RUN_OUT_PATH, summary);
    }
    if (webOutPath) {
      const webPayload = buildWebPayload(summary, loadedDataset.items);
      writeJsonAtomicSafe(webOutPath, webPayload);
    }
  }

  return summary;
}
