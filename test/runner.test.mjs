import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatLeaderboardTable, parseCliArgs } from '../src/bench/cli.mjs';
import {
  CATEGORY_ORDER,
  buildSummaryStats,
  evaluateProviderResult,
  runBenchmark,
  selectUrls,
} from '../src/bench/runner.mjs';

function makeFixtureDataset() {
  const items = [];
  let idx = 0;
  for (const cat of CATEGORY_ORDER) {
    for (let j = 1; j <= 3; j += 1) {
      idx += 1;
      items.push({
        id: `url-${String(idx).padStart(3, '0')}`,
        url: `https://site${idx}.example.org/page`,
        domain: `site${idx}.example.org`,
        category: cat,
        title: `Test Site ${idx}`,
        expectedChallenge: `Challenge for ${cat}`,
      });
    }
  }
  return { dataset: 'test-fixture', version: '1.0.0', categories: CATEGORY_ORDER, items };
}

function richMarkdown(url) {
  return [
    `# Documentation for ${url}`,
    '',
    'This page contains structured product pricing, developer documentation, rate limits, authentication examples, and enterprise architecture details.',
    '',
    '## Key Plans',
    '- Starter: $29/month with 50,000 API requests and full SDK access.',
    '- Scale: $199/month with 500,000 API requests, dedicated webhooks, and SLA guarantees.',
    'Context.dev extracts clean Markdown without boilerplate cookie banners or empty script shells.',
  ].join('\n');
}

test('selectUrls performs stratified round-robin selection (1 per category for limit 5)', () => {
  const fixture = makeFixtureDataset();
  const drySet = selectUrls(fixture.items, { limit: 5 });
  assert.equal(drySet.length, 5);
  assert.deepEqual(
    drySet.map((x) => x.category),
    [...CATEGORY_ORDER]
  );

  const filtered = selectUrls(fixture.items, { categories: ['cloudflare_waf', 'saas_pricing'], limit: 4 });
  assert.equal(filtered.length, 4);
  assert.ok(filtered.every((x) => x.category === 'cloudflare_waf' || x.category === 'saas_pricing'));
});

test('evaluateProviderResult classifies pass, bot_blocked, empty_js_shell, thin_content, and not_configured', () => {
  const pass = evaluateProviderResult(
    { ok: true, status: 'ok', httpStatus: 200, latencyMs: 420, markdown: richMarkdown('https://a.org'), creditsConsumed: 1 },
    'contextdev'
  );
  assert.equal(pass.passed, true);
  assert.equal(pass.failureReason, null);
  assert.ok(pass.wordCount >= 25);
  assert.ok(pass.tokenEstimate > 30);

  const blocked = evaluateProviderResult(
    { ok: false, status: 'blocked', httpStatus: 403, latencyMs: 180, html: '<title>Just a moment...</title>' },
    'raw_http'
  );
  assert.equal(blocked.passed, false);
  assert.equal(blocked.failureReason, 'bot_blocked');

  const shell = evaluateProviderResult(
    {
      ok: true,
      status: 'ok',
      httpStatus: 200,
      latencyMs: 210,
      html: '<html><body><div id="root"></div><script src="/a.js"></script><script src="/b.js"></script></body></html>',
      text: 'Loading app',
    },
    'raw_http'
  );
  assert.equal(shell.passed, false);
  assert.equal(shell.failureReason, 'empty_js_shell');

  const unconfigured = evaluateProviderResult(
    { ok: false, status: 'not_configured', error: 'FIRECRAWL_API_KEY not configured' },
    'firecrawl'
  );
  assert.equal(unconfigured.passed, false);
  assert.equal(unconfigured.status, 'not_configured');
  assert.equal(unconfigured.failureReason, 'not_configured');
});

test('runBenchmark executes dry-run, writes summary and web JSON, and aggregates leaderboard + categories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scrapebench-runner-'));
  try {
    const ckpt = join(dir, 'checkpoint.json');
    const summaryOut = join(dir, 'summary-stats.json');
    const webOut = join(dir, 'scrapebench-data.json');
    const fixture = makeFixtureDataset();

    let remaining = 1000;
    const providerFns = {
      contextdev: async (url) => {
        remaining -= 1;
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          latencyMs: 650,
          markdown: richMarkdown(url),
          creditsConsumed: 1,
          creditsRemaining: remaining,
        };
      },
      raw_http: async (url) => {
        if (url.includes('site1.')) {
          return {
            ok: false,
            status: 'blocked',
            httpStatus: 403,
            latencyMs: 140,
            html: '<html><title>Just a moment...</title></html>',
            text: 'Just a moment...',
          };
        }
        return {
          ok: true,
          status: 'ok',
          httpStatus: 200,
          latencyMs: 220,
          text: richMarkdown(url) + '\n' + 'extra nav boilerplate '.repeat(60),
        };
      },
      jina_reader: async (url) => ({
        ok: true,
        status: 'ok',
        httpStatus: 200,
        latencyMs: 900,
        markdown: richMarkdown(url),
      }),
      firecrawl: async () => ({
        ok: false,
        status: 'not_configured',
        error: 'FIRECRAWL_API_KEY not configured',
      }),
    };

    const summary = await runBenchmark({
      dataset: fixture,
      dryRun: true,
      checkpointPath: ckpt,
      summaryOutPath: summaryOut,
      webOutPath: webOut,
      providers: ['contextdev', 'raw_http', 'jina_reader', 'firecrawl'],
      providerFns,
    });

    assert.equal(summary.mode, 'dry_run');
    assert.equal(summary.telemetry.completedUrls, 5);
    assert.equal(summary.telemetry.creditsConsumed, 5);
    assert.equal(summary.telemetry.creditsRemaining, 995);
    assert.equal(summary.records.length, 5);

    const ctxRow = summary.leaderboard.find((r) => r.provider === 'contextdev');
    const rawRow = summary.leaderboard.find((r) => r.provider === 'raw_http');
    const fcRow = summary.leaderboard.find((r) => r.provider === 'firecrawl');

    assert.equal(ctxRow.passRate, 1);
    assert.equal(ctxRow.p50LatencyMs, 650);
    assert.equal(ctxRow.costPer1kSuccessfulPages, 1);
    assert.equal(rawRow.passRate, 0.8);
    assert.equal(rawRow.failureBreakdown.bot_blocked, 1);
    assert.equal(fcRow.status, 'not_configured');
    assert.equal(fcRow.attempted, 0);

    assert.equal(summary.categoryBreakdown.cloudflare_waf.completedUrls, 1);
    assert.equal(summary.categoryBreakdown.cloudflare_waf.providers.contextdev.passRate, 1);
    assert.equal(summary.categoryBreakdown.cloudflare_waf.providers.raw_http.passRate, 0);

    assert.ok(existsSync(ckpt));
    assert.ok(existsSync(summaryOut));
    assert.ok(existsSync(webOut));

    const webJson = JSON.parse(readFileSync(webOut, 'utf8'));
    assert.equal(webJson.catalog.length, 15);
    assert.equal(webJson.catalog.filter((c) => c.audited).length, 5);

    const table = formatLeaderboardTable(summary);
    assert.ok(table.includes('Context.dev'));
    assert.ok(table.includes('Naive Raw HTTP'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runBenchmark enforces maxCredits guard and resumes cleanly from checkpoint', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scrapebench-resume-'));
  try {
    const ckpt = join(dir, 'checkpoint.json');
    const fixture = makeFixtureDataset();
    const calls = [];

    const mockContextDev = async (url) => {
      calls.push(url);
      return {
        ok: true,
        status: 'ok',
        httpStatus: 200,
        latencyMs: 500,
        markdown: richMarkdown(url),
        creditsConsumed: 2,
      };
    };

    // Pass 1: limit 6 (full_batch), maxCredits 4 -> stops after 2 URLs (4 credits)
    const first = await runBenchmark({
      dataset: fixture,
      limit: 6,
      maxCredits: 4,
      checkpointPath: ckpt,
      writeOutputs: false,
      providers: ['contextdev'],
      providerFns: { contextdev: mockContextDev },
    });

    assert.equal(first.mode, 'full_batch');
    assert.equal(first.telemetry.completedUrls, 2);
    assert.equal(first.telemetry.creditsConsumed, 4);
    assert.equal(first.telemetry.stoppedReason, 'max_credits_reached');
    assert.equal(calls.length, 2);

    // Pass 2: resume with maxCredits 12 -> skips first 2 URLs, runs remaining 4 URLs
    const second = await runBenchmark({
      dataset: fixture,
      limit: 6,
      maxCredits: 12,
      resume: true,
      checkpointPath: ckpt,
      writeOutputs: false,
      providers: ['contextdev'],
      providerFns: { contextdev: mockContextDev },
    });

    assert.equal(second.telemetry.resumedFromCheckpoint, true);
    assert.equal(second.telemetry.completedUrls, 6);
    assert.equal(second.telemetry.creditsConsumed, 12);
    assert.equal(second.telemetry.stoppedReason, null);
    assert.equal(calls.length, 6, 'Already checkpointed URLs must not be re-fetched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCliArgs parses flags and defaults cleanly', () => {
  const dry = parseCliArgs(['--dry-run']);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.limit, 5);

  const custom = parseCliArgs([
    '--limit',
    '25',
    '--max-credits=100',
    '--resume',
    '--out',
    'data/custom.json',
    '--providers',
    'context.dev,raw-http,jina',
    '--categories=cloudflare_waf,react_spa',
  ]);
  assert.equal(custom.limit, 25);
  assert.equal(custom.maxCredits, 100);
  assert.equal(custom.resume, true);
  assert.equal(custom.out, 'data/custom.json');
  assert.deepEqual(custom.providers, ['contextdev', 'raw_http', 'jina_reader']);
  assert.deepEqual(custom.categories, ['cloudflare_waf', 'react_spa']);
});

test('buildSummaryStats leaves cost empty when a provider has no unit cost', () => {
  const outcome = { status: 'pass', passed: true, latencyMs: 500, creditsConsumed: 1 };
  const summary = buildSummaryStats({
    providers: ['exa', 'tinyfish', 'raw_http'],
    records: [{ id: 'url-001', category: 'saas_pricing', providers: { exa: outcome, tinyfish: outcome, raw_http: outcome } }],
  });
  const cost = (id) => summary.leaderboard.find((r) => r.provider === id).costPer1kSuccessfulPages;
  assert.equal(cost('exa'), 1);
  assert.equal(cost('raw_http'), 0);
  assert.equal(cost('tinyfish'), null);
});
