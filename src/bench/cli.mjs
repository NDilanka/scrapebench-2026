#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CHECKPOINT_PATH,
  DEFAULT_PROVIDERS,
  DEFAULT_SUMMARY_OUT_PATH,
  DEFAULT_WEB_OUT_PATH,
  normalizeProvidersList,
  runBenchmark,
} from './runner.mjs';

export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    limit: null,
    maxCredits: null,
    resume: false,
    out: null,
    checkpoint: DEFAULT_CHECKPOINT_PATH,
    dryRun: false,
    providers: [...DEFAULT_PROVIDERS],
    categories: null,
    help: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--help' || token === '-h') {
      opts.help = true;
    } else if (token === '--dry-run') {
      opts.dryRun = true;
    } else if (token === '--resume') {
      opts.resume = true;
    } else if (token === '--limit' && args[i + 1] !== undefined) {
      const n = Number.parseInt(args[++i], 10);
      if (!Number.isInteger(n) || n <= 0) throw new Error('--limit must be a positive integer');
      opts.limit = n;
    } else if (token.startsWith('--limit=')) {
      const n = Number.parseInt(token.slice('--limit='.length), 10);
      if (!Number.isInteger(n) || n <= 0) throw new Error('--limit must be a positive integer');
      opts.limit = n;
    } else if (token === '--max-credits' && args[i + 1] !== undefined) {
      const n = Number.parseInt(args[++i], 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--max-credits must be a non-negative integer');
      opts.maxCredits = n;
    } else if (token.startsWith('--max-credits=')) {
      const n = Number.parseInt(token.slice('--max-credits='.length), 10);
      if (!Number.isInteger(n) || n < 0) throw new Error('--max-credits must be a non-negative integer');
      opts.maxCredits = n;
    } else if (token === '--out' && args[i + 1] !== undefined) {
      opts.out = args[++i];
    } else if (token.startsWith('--out=')) {
      opts.out = token.slice('--out='.length);
    } else if (token === '--checkpoint' && args[i + 1] !== undefined) {
      opts.checkpoint = args[++i];
    } else if (token.startsWith('--checkpoint=')) {
      opts.checkpoint = token.slice('--checkpoint='.length);
    } else if (token === '--providers' && args[i + 1] !== undefined) {
      opts.providers = normalizeProvidersList(args[++i]);
    } else if (token.startsWith('--providers=')) {
      opts.providers = normalizeProvidersList(token.slice('--providers='.length));
    } else if (token === '--categories' && args[i + 1] !== undefined) {
      opts.categories = args[++i]
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
    } else if (token.startsWith('--categories=')) {
      opts.categories = token
        .slice('--categories='.length)
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean);
    } else {
      throw new Error(`Unknown CLI argument: ${token}`);
    }
  }

  if (opts.dryRun && opts.limit === null) {
    opts.limit = 5;
  }

  return opts;
}

function printHelp() {
  console.log(`ScrapeBench 2026 CLI — Open-Source Hostile Web Benchmark powered by Context.dev

Usage:
  node src/bench/cli.mjs [options]

Options:
  --dry-run                Run stratified 5-URL dry run (1 URL per category)
  --limit <N>              Maximum number of URLs to benchmark (stratified across categories)
  --max-credits <N>        Stop cleanly once Context.dev credits consumed reaches N
  --resume                 Resume from existing checkpoint file
  --checkpoint <path>      Custom checkpoint file path (default: data/.bench-checkpoint.json)
  --out <path>             Output path for summary JSON (default: data/summary-stats.json)
  --providers <list>       Comma-separated providers (contextdev,raw_http,jina_reader,local_edge,firecrawl,exa,tavily,tinyfish)
  --categories <list>      Comma-separated categories (cloudflare_waf,react_spa,saas_pricing,interactive_docs,antibot_directories)
  --help, -h               Show this help text
`);
}

function pad(str, len, alignRight = false) {
  const s = String(str ?? '');
  if (s.length >= len) return s.slice(0, len);
  const gap = ' '.repeat(len - s.length);
  return alignRight ? gap + s : s + gap;
}

export function formatLeaderboardTable(summary) {
  const headers = [
    pad('Provider', 24),
    pad('Status', 14),
    pad('Pass Rate', 10, true),
    pad('p50 ms', 8, true),
    pad('p95 ms', 8, true),
    pad('Avg Tok', 9, true),
    pad('LLM $/1M', 10, true),
    pad('$/1K OK', 9, true),
  ];
  const sep = '-'.repeat(headers.join(' | ').length);
  const lines = [headers.join(' | '), sep];

  for (const row of summary.leaderboard || []) {
    const passPct = row.attempted > 0 ? `${(row.passRate * 100).toFixed(1)}%` : '—';
    const p50 = row.p50LatencyMs !== null ? `${Math.round(row.p50LatencyMs)}` : '—';
    const p95 = row.p95LatencyMs !== null ? `${Math.round(row.p95LatencyMs)}` : '—';
    const tok = row.avgTokenEstimate > 0 ? `${Math.round(row.avgTokenEstimate)}` : '—';
    const llm = row.avgTokenEstimate > 0 ? `$${row.downstreamCostPer1M.toFixed(0)}` : '—';
    const c1k =
      row.costPer1kSuccessfulPages !== null ? `$${row.costPer1kSuccessfulPages.toFixed(2)}` : '—';

    lines.push(
      [
        pad(row.label, 24),
        pad(row.status, 14),
        pad(passPct, 10, true),
        pad(p50, 8, true),
        pad(p95, 8, true),
        pad(tok, 9, true),
        pad(llm, 10, true),
        pad(c1k, 9, true),
      ].join(' | ')
    );
  }
  return lines.join('\n');
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  console.log(
    `ScrapeBench 2026 starting (mode=${opts.dryRun || (opts.limit !== null && opts.limit <= 5) ? 'dry_run' : 'full_batch'}, limit=${opts.limit ?? 'all'}, maxCredits=${opts.maxCredits ?? 'unlimited'}, resume=${opts.resume})`
  );
  console.log(`Providers: ${opts.providers.join(', ')}`);

  const summary = await runBenchmark({
    limit: opts.limit,
    dryRun: opts.dryRun,
    maxCredits: opts.maxCredits,
    resume: opts.resume,
    checkpointPath: opts.checkpoint,
    outPath: opts.out,
    summaryOutPath: DEFAULT_SUMMARY_OUT_PATH,
    webOutPath: DEFAULT_WEB_OUT_PATH,
    categories: opts.categories,
    providers: opts.providers,
    onProgress: ({ index, total, item, record, skipped }) => {
      const parts = opts.providers.map((pid) => {
        const p = record.providers[pid];
        if (!p) return `${pid}:?`;
        if (p.status === 'not_configured') return `${pid}:N/A`;
        return `${pid}:${p.passed ? 'PASS' : p.failureReason || p.status}(${p.latencyMs}ms)`;
      });
      const tag = skipped ? 'RESUME' : `${index}/${total}`;
      console.log(`[${tag}] ${item.category} ${item.domain} | ${parts.join(' | ')}`);
    },
  });

  console.log('\n=== ScrapeBench 2026 Leaderboard ===');
  console.log(formatLeaderboardTable(summary));
  console.log(
    `\nCompleted: ${summary.telemetry.completedUrls}/${summary.telemetry.selectedUrls} URLs | Credits consumed: ${summary.telemetry.creditsConsumed} | Credits remaining: ${summary.telemetry.creditsRemaining ?? 'n/a'}${summary.telemetry.stoppedReason ? ` | Stopped: ${summary.telemetry.stoppedReason}` : ''}`
  );
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    console.error(`ScrapeBench CLI failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
