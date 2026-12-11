export const LLM_PRICE_PER_1M_INPUT_TOKENS = Object.freeze({
  mini: 0.15, // GPT-4o-mini / Claude Haiku class ($0.15 / 1M input tokens)
  standard: 1.0, // Mid-tier production model baseline ($1.00 / 1M input tokens)
  frontier: 3.0, // Frontier reasoning / Sonnet class ($3.00 / 1M input tokens)
});

function round(value, digits = 4) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function countWords(text) {
  const clean = String(text || '').trim();
  if (!clean) return 0;
  return clean.split(/\s+/).length;
}

/**
 * Fast, deterministic zero-dependency token estimator calibrated to BPE (cl100k_base / o200k_base).
 * Splits ASCII words (chunking long words by ~4 chars), 1-3 digit runs, punctuation, and non-ASCII chars.
 */
export function estimateTokens(text) {
  const src = String(text || '');
  if (!src.trim()) return 0;

  let tokens = 0;
  const matches = src.match(/[A-Za-z]+|\d{1,3}|[^\sA-Za-z0-9]/g);
  if (!matches) return Math.ceil(src.length / 4);

  for (const chunk of matches) {
    if (/^[A-Za-z]+$/.test(chunk)) {
      tokens += chunk.length <= 6 ? 1 : Math.ceil(chunk.length / 4);
    } else {
      tokens += 1;
    }
  }
  return tokens;
}

export function estimateTokensCharDiv4(text) {
  const src = String(text || '');
  if (!src.trim()) return 0;
  return Math.ceil(src.length / 4);
}

export function computeBoilerplateLineRatio(text) {
  const lines = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return 0;

  let boilerplate = 0;
  for (const line of lines) {
    const isShortNav = line.length <= 28 && !/[.!?]$/.test(line) && !/^#{1,6}\s/.test(line);
    const isLinkOnly = /^[-*]?\s*\[[^\]]+\]\([^)]+\)\s*$/.test(line);
    const isCookieNoise = /\b(accept all cookies|cookie preferences|privacy policy|terms of service|sign in|log in|skip to content)\b/i.test(line);
    if (isLinkOnly || isCookieNoise || isShortNav) {
      boilerplate += 1;
    }
  }
  return round(boilerplate / lines.length, 4);
}

export function computeTokenBloat({ contentText = '', baselineCleanText = null, rawHtmlText = null } = {}) {
  const content = String(contentText || '');
  const chars = content.length;
  const bytes = Buffer.byteLength(content, 'utf8');
  const words = countWords(content);
  const tokens = estimateTokens(content);
  const charDiv4Tokens = estimateTokensCharDiv4(content);

  const rawHtmlChars = typeof rawHtmlText === 'string' ? rawHtmlText.length : null;
  const compressionRatio =
    rawHtmlChars && rawHtmlChars > 0 ? round(chars / rawHtmlChars, 4) : null;

  const baselineTokens =
    typeof baselineCleanText === 'string' && baselineCleanText.trim().length > 0
      ? estimateTokens(baselineCleanText)
      : null;

  const bloatMultiplier =
    baselineTokens && baselineTokens > 0 ? round(tokens / baselineTokens, 4) : null;

  const tokensPer100Words = words > 0 ? round((tokens / words) * 100, 2) : null;

  return {
    chars,
    bytes,
    words,
    tokens,
    charDiv4Tokens,
    tokensPer100Words,
    compressionRatio,
    bloatMultiplier,
    boilerplateLineRatio: computeBoilerplateLineRatio(content),
  };
}

export function computeDownstreamLlmCost(
  tokensPerPage,
  { calls = 1_000_000, pricePer1M = LLM_PRICE_PER_1M_INPUT_TOKENS.mini } = {}
) {
  if (typeof tokensPerPage !== 'number' || !Number.isFinite(tokensPerPage) || tokensPerPage < 0) {
    return null;
  }
  if (typeof calls !== 'number' || !Number.isFinite(calls) || calls < 0) {
    return null;
  }
  const totalTokens = tokensPerPage * calls;
  return round((totalTokens / 1_000_000) * pricePer1M, 2);
}

export function computeDownstreamLlmCostBreakdown(tokensPerPage, { calls = 1_000_000 } = {}) {
  return {
    tokensPerPage,
    calls,
    mini015Usd: computeDownstreamLlmCost(tokensPerPage, {
      calls,
      pricePer1M: LLM_PRICE_PER_1M_INPUT_TOKENS.mini,
    }),
    standard100Usd: computeDownstreamLlmCost(tokensPerPage, {
      calls,
      pricePer1M: LLM_PRICE_PER_1M_INPUT_TOKENS.standard,
    }),
    frontier300Usd: computeDownstreamLlmCost(tokensPerPage, {
      calls,
      pricePer1M: LLM_PRICE_PER_1M_INPUT_TOKENS.frontier,
    }),
  };
}

/**
 * R-7 linear interpolation percentile (matches NumPy / Excel PERCENTILE.INC).
 */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  if (p <= 0) return clean[0];
  if (p >= 100) return clean[clean.length - 1];

  const rank = (p / 100) * (clean.length - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  if (lower === upper) return round(clean[lower], 2);
  const weight = rank - lower;
  return round(clean[lower] + (clean[upper] - clean[lower]) * weight, 2);
}

export function computeLatencyStats(latenciesMs) {
  const clean = Array.isArray(latenciesMs)
    ? latenciesMs.filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    : [];
  if (clean.length === 0) {
    return {
      count: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      meanMs: null,
    };
  }
  const sum = clean.reduce((acc, v) => acc + v, 0);
  return {
    count: clean.length,
    minMs: round(Math.min(...clean), 2),
    p50Ms: percentile(clean, 50),
    p95Ms: percentile(clean, 95),
    p99Ms: percentile(clean, 99),
    maxMs: round(Math.max(...clean), 2),
    meanMs: round(sum / clean.length, 2),
  };
}

export function computeCostPer1kSuccess({
  successCount = 0,
  totalAttempts = 0,
  totalApiCostUsd = null,
  totalCreditsConsumed = 0,
  creditPriceUsd = 0,
} = {}) {
  const passRate = totalAttempts > 0 ? round(successCount / totalAttempts, 4) : 0;
  const resolvedCostUsd =
    typeof totalApiCostUsd === 'number' && Number.isFinite(totalApiCostUsd)
      ? totalApiCostUsd
      : totalCreditsConsumed * creditPriceUsd;

  if (successCount <= 0) {
    return {
      successCount,
      totalAttempts,
      passRate,
      totalApiCostUsd: round(resolvedCostUsd, 6),
      costPer1kSuccessUsd: null,
      creditsPer1kSuccess: null,
    };
  }

  return {
    successCount,
    totalAttempts,
    passRate,
    totalApiCostUsd: round(resolvedCostUsd, 6),
    costPer1kSuccessUsd: round((resolvedCostUsd / successCount) * 1000, 4),
    creditsPer1kSuccess: round((totalCreditsConsumed / successCount) * 1000, 2),
  };
}

export function aggregateProviderMetrics(runs, { creditPriceUsd = 0, fixedCostPerAttemptUsd = 0 } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const configured = list.filter((r) => r && r.status !== 'not_configured');
  const totalAttempts = configured.length;
  const successes = configured.filter((r) => r.passed === true || (r.passed === undefined && r.ok === true));
  const successCount = successes.length;

  const latencies = configured
    .map((r) => r.latencyMs)
    .filter((v) => typeof v === 'number' && Number.isFinite(v) && v >= 0);

  const successTokens = successes
    .map((r) => r.metrics?.tokens ?? estimateTokens(r.markdown || r.text || ''))
    .filter((v) => typeof v === 'number' && Number.isFinite(v));

  const medianTokens = percentile(successTokens, 50) ?? 0;
  const meanTokens =
    successTokens.length > 0
      ? round(successTokens.reduce((a, b) => a + b, 0) / successTokens.length, 2)
      : 0;

  const totalCreditsConsumed = configured.reduce(
    (sum, r) => sum + (typeof r.creditsConsumed === 'number' && Number.isFinite(r.creditsConsumed) ? r.creditsConsumed : 0),
    0
  );
  const totalApiCostUsd =
    totalCreditsConsumed * creditPriceUsd + totalAttempts * fixedCostPerAttemptUsd;

  return {
    totalAttempts,
    notConfiguredCount: list.length - totalAttempts,
    successCount,
    passRate: totalAttempts > 0 ? round(successCount / totalAttempts, 4) : 0,
    blockedCount: configured.filter((r) => r.hostile?.isBotBlocked === true).length,
    emptyShellCount: configured.filter((r) => r.hostile?.isEmptyJsShell === true).length,
    timeoutCount: configured.filter((r) => r.status === 'timeout').length,
    latency: computeLatencyStats(latencies),
    tokens: {
      median: medianTokens,
      mean: meanTokens,
      p95: percentile(successTokens, 95) ?? 0,
    },
    downstreamLlmCost1MCalls: computeDownstreamLlmCostBreakdown(meanTokens, { calls: 1_000_000 }),
    costEconomics: computeCostPer1kSuccess({
      successCount,
      totalAttempts,
      totalApiCostUsd,
      totalCreditsConsumed,
      creditPriceUsd,
    }),
  };
}
