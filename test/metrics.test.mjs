import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aggregateProviderMetrics,
  computeCostPer1kSuccess,
  computeDownstreamLlmCost,
  computeDownstreamLlmCostBreakdown,
  computeLatencyStats,
  computeTokenBloat,
  estimateTokens,
  percentile,
} from '../src/bench/metrics.mjs';

test('estimateTokens and computeTokenBloat produce consistent metrics', () => {
  assert.equal(estimateTokens(''), 0);
  const md = '# Pricing\n\nStarter plan is $29/month with 100,000 API credits.';
  const html = `<html><body><h1>Pricing</h1><p>Starter plan is $29/month with 100,000 API credits.</p>${'<div></div>'.repeat(20)}</body></html>`;
  const bloat = computeTokenBloat({ contentText: md, baselineCleanText: md, rawHtmlText: html });

  assert.ok(bloat.tokens > 10 && bloat.tokens < 40);
  assert.equal(bloat.bloatMultiplier, 1);
  assert.ok(bloat.compressionRatio > 0 && bloat.compressionRatio < 0.5);
});

test('downstream LLM cost math calculates $/1M calls accurately', () => {
  // 2,000 tokens/page * 1,000,000 calls = 2,000M tokens * $0.15/1M = $300
  assert.equal(computeDownstreamLlmCost(2000, { calls: 1_000_000, pricePer1M: 0.15 }), 300);
  const breakdown = computeDownstreamLlmCostBreakdown(2000, { calls: 1_000_000 });
  assert.equal(breakdown.mini015Usd, 300);
  assert.equal(breakdown.standard100Usd, 2000);
  assert.equal(breakdown.frontier300Usd, 6000);
});

test('percentile and latency stats compute p50 and p95 accurately', () => {
  const sample = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
  assert.equal(percentile(sample, 50), 550);
  assert.equal(percentile(sample, 95), 955);

  const stats = computeLatencyStats(sample);
  assert.equal(stats.count, 10);
  assert.equal(stats.minMs, 100);
  assert.equal(stats.maxMs, 1000);
  assert.equal(stats.p50Ms, 550);
  assert.equal(stats.p95Ms, 955);
  assert.equal(stats.meanMs, 550);
});

test('cost per 1K successful pages handles credits, pass rates, and zero successes', () => {
  // 100 attempts, 80 successes, 100 credits @ $0.001/credit = $0.10 -> $1.25 per 1K successes
  const econ = computeCostPer1kSuccess({
    successCount: 80,
    totalAttempts: 100,
    totalCreditsConsumed: 100,
    creditPriceUsd: 0.001,
  });
  assert.equal(econ.passRate, 0.8);
  assert.equal(econ.costPer1kSuccessUsd, 1.25);
  assert.equal(econ.creditsPer1kSuccess, 1250);

  const zero = computeCostPer1kSuccess({ successCount: 0, totalAttempts: 10, totalApiCostUsd: 0.05 });
  assert.equal(zero.costPer1kSuccessUsd, null);
});

test('aggregateProviderMetrics summarizes a full benchmark run', () => {
  const runs = [
    { status: 'ok', ok: true, passed: true, latencyMs: 300, creditsConsumed: 1, metrics: { tokens: 1000 } },
    { status: 'ok', ok: true, passed: true, latencyMs: 500, creditsConsumed: 1, metrics: { tokens: 1400 } },
    { status: 'blocked', ok: false, passed: false, latencyMs: 120, creditsConsumed: 1, hostile: { isBotBlocked: true } },
    { status: 'timeout', ok: false, passed: false, latencyMs: 15000, creditsConsumed: 0 },
  ];
  const agg = aggregateProviderMetrics(runs, { creditPriceUsd: 0.001 });
  assert.equal(agg.totalAttempts, 4);
  assert.equal(agg.successCount, 2);
  assert.equal(agg.passRate, 0.5);
  assert.equal(agg.blockedCount, 1);
  assert.equal(agg.timeoutCount, 1);
  assert.equal(agg.tokens.mean, 1200);
  assert.equal(agg.costEconomics.costPer1kSuccessUsd, 1.5);
});
