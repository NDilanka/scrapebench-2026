# ScrapeBench 2026

ScrapeBench 2026 is an open-source benchmark for scraping hostile web pages. It runs 200 URLs across five categories of hard targets and compares four ways to get clean page content:

- **Context.dev**: the hosted scrape API.
- **Jina Reader**: the `r.jina.ai` reader endpoint.
- **Local Edge**: headless Microsoft Edge on the local machine, driven through Playwright.
- **Naive Raw HTTP**: a plain Node `fetch` with no proxy and no browser.

## Disclosure

Benchmark conducted using ambassador credits provided by Context.dev. All adapters, datasets, and benchmark code are open-source and reproducible.

## Results

Full 200-URL run, completed 2026-12-11 UTC. Each provider attempted all 200 URLs.

| Rank | Provider | Pass rate | Passed | p50 latency | p95 latency | Avg tokens per passed page | Input cost per 1M calls |
|---|---|---|---|---|---|---|---|
| 1 | Context.dev | 97.0% | 194 / 200 | 988 ms | 7,599 ms | 7,954 | $1,193 |
| 2 | Jina Reader | 94.5% | 189 / 200 | 3,305 ms | 15,590 ms | 10,679 | $1,602 |
| 3 | Local Edge | 65.5% | 131 / 200 | 7,427 ms | 14,807 ms | 1,779 | $267 |
| 4 | Naive Raw HTTP | 59.5% | 119 / 200 | 701 ms | 2,321 ms | 3,224 | $484 |

The input cost column uses the mini-model tier ($0.15 per 1M input tokens) and is explained in the token cost section below.

Latency is measured from the machine that ran the benchmark, so your numbers will differ with network location. Naive Raw HTTP has the lowest median latency but the lowest pass rate. Local Edge is the slowest at the median.

Firecrawl, Exa, and Tavily have adapters in the code. This run had no API keys for them, so they have no results.

## Results by category

Passes out of 40 URLs per category:

| Category | Context.dev | Jina Reader | Local Edge | Naive Raw HTTP |
|---|---|---|---|---|
| Cloudflare / WAF | 38 | 38 | 17 | 15 |
| React / JS SPAs | 39 | 40 | 36 | 30 |
| SaaS pricing tables | 40 | 36 | 36 | 37 |
| Interactive API docs | 40 | 40 | 40 | 36 |
| Anti-bot directories | 37 | 35 | 2 | 1 |
| Total | 194 | 189 | 131 | 119 |

Failure reasons on the URLs that did not pass:

| Provider | Bot blocked | Empty JS shell | Thin content | Timeout | Rate limited |
|---|---|---|---|---|---|
| Context.dev | 1 | 0 | 2 | 3 | 0 |
| Jina Reader | 3 | 0 | 8 | 0 | 0 |
| Local Edge | 63 | 1 | 0 | 2 | 3 |
| Naive Raw HTTP | 66 | 11 | 1 | 0 | 3 |

Local Edge and Naive Raw HTTP mostly fail on bot blocks. Most of Jina Reader's misses are thin content (8 of 11).

## Token cost of downstream LLM calls

Every time a model reads a scraped page, the page's tokens are billed as input. This section prices the average passed page at $0.15 per 1M input tokens (the mini-model tier) across 1M calls:

average tokens × 1,000,000 calls × $0.15 / 1,000,000

Context.dev passed pages average 7,954 tokens, or $1,193 per 1M calls. Jina Reader passed pages average 10,679 tokens, or $1,602 per 1M calls. Context.dev's pages are about a quarter smaller, which saves $409 per 1M calls against Jina Reader.

Local Edge ($267) and Naive Raw HTTP ($484) cost less per page. They also pass fewer URLs, so a cheap page that fails still needs another fetch.

Token counts come from a deterministic estimator in `src/bench/metrics.mjs`, calibrated to BPE tokenizers. They are estimates, not a model's exact count, so read them as relative sizes.

At Context.dev's list reference of $1 per 1,000 credits, the 194 passing pages cost about $1.01 per 1,000 passing pages. The run used ambassador credits, so this is a reference figure, not a bill.

## How a page passes

A page passes when all three hold:

- The provider returns an HTTP 2xx status.
- The content is not a bot challenge page or an empty JavaScript shell.
- The extracted text has at least 25 words and 120 characters.

A pass means the provider returned substantive content. The benchmark does not compare the text with a reference, so it does not measure accuracy.

Failed URLs are labeled as bot blocked (HTTP 401, 403, 406, or 503, or a known challenge page), empty JS shell, thin content, timeout, rate limited, HTTP error, SSRF blocked, or not configured.

## Dataset

The dataset has 200 URLs in `data/urls-200.json`, 40 per category:

- `cloudflare_waf`: Cloudflare and other WAF-protected sites.
- `react_spa`: JavaScript-rendered single-page apps.
- `saas_pricing`: SaaS pricing pages.
- `interactive_docs`: interactive API documentation.
- `antibot_directories`: directory sites with anti-bot defenses.

Each URL points to a distinct site. The category is a stratum label, not a per-URL check, and each title is a human-written label.

## Architecture

The benchmark runs on Node 24 or newer, as ES modules, with no npm dependencies.

- `src/bench/contextdev.mjs`: Context.dev adapter (`POST /v1/web/scrape`).
- `src/bench/providers.mjs`: Naive Raw HTTP, Jina Reader, Local Edge, and the optional Firecrawl, Exa, Tavily and TinyFish Fetch adapters. Optional providers without a key report `not_configured`.
- `src/bench/ssrf.mjs`: URL guard. It accepts only http and https URLs on ports 80 and 443, rejects bare IP addresses and internal names, and blocks any host that resolves to a private or reserved address.
- `src/bench/metrics.mjs`: token estimate, latency percentiles, and downstream cost.
- `src/bench/runner.mjs`: stratified selection, pass rules, checkpoints, and summary output.
- `src/bench/cli.mjs`: command-line entry point.
- `web/`: static explorer that reads `web/data/scrapebench-data.json`. `vercel.json` publishes it.
- `scripts/`: URL validator, compliance scanner, and an optional browser check for the explorer (`verify_web.py`).
- `test/`: Node test suite.

The runner writes a checkpoint after every URL, so an interrupted run can continue with `--resume`.

## Setup and usage

Requirements:

- Node 24 or newer. The project has no dependencies, so there is no install step.
- For Local Edge: Python 3 with the `playwright` package, and Microsoft Edge installed. The adapter drives the Edge you already have, so it downloads no browser. Set `EDGE_EXECUTABLE_PATH` if Edge is installed in a non-standard location.

Configuration: copy `.env.example` to `.env` and fill in the keys you have. `CONTEXT_DEV_API_KEY` is required for Context.dev runs. The other keys are optional. `.env` is git-ignored.

```bash
npm test                      # unit and runner tests
npm run validate:urls         # check the URL dataset
npm run check:compliance      # scan files for private terms, local paths, and secrets
npm run bench -- --dry-run    # 5 URLs, one per category
npm run bench -- --limit 50 --max-credits 100
npm run bench -- --resume
npm run bench -- --providers contextdev,raw_http --categories react_spa,saas_pricing
npm run bench -- --help
```

| Option | Effect |
|---|---|
| `--dry-run` | Five URLs, one per category |
| `--limit N` | N URLs, spread evenly across categories |
| `--max-credits N` | Stop once Context.dev credits used reach N |
| `--resume` | Continue from the checkpoint file |
| `--checkpoint PATH` | Use another checkpoint file |
| `--out PATH` | Write the summary JSON to another path |
| `--providers LIST` | Comma-separated: `contextdev`, `raw_http`, `jina_reader`, `local_edge`, `firecrawl`, `exa`, `tavily`, `tinyfish` |
| `--categories LIST` | Comma-separated category keys from the dataset |

Every run rewrites `data/summary-stats.json` and `web/data/scrapebench-data.json`. The CLI has no option for a separate web output path yet, so copy the published files before a test run.

The explorer is static. Serve the `web/` folder with any static file server, for example `python -m http.server --directory web 8000`.

## Notes and limits

- **Credits.** The published 200-URL run records 196 Context.dev credits in its per-call ledger. The account balance readings show 41 more credits used during the run than the ledger records. Most of that gap falls in one burst around 09:36 UTC, which suggests other calls on the same key. The published data does not itemize it.
- **One run.** Each provider ran once on 200 URLs. At this sample size, small gaps are within noise. Context.dev's lead over Jina Reader is 5 URLs (2.5 points).
- **Snapshot.** Sites change. Re-check the URL list before citing new numbers.
- **Pass rule.** A pass means usable content, not accurate content (see above).
- **Labels.** Categories and expected challenges are category-level, not checked per URL.

## License

Code and data are MIT licensed. See [LICENSE](LICENSE). Copyright (c) 2026 Naveen Dilanka.

The fonts in `web/fonts/` (Rethink Sans and Doto) are under the SIL Open Font License 1.1, with the license texts beside them. The Context.dev logos in `web/assets/` belong to Context.dev.
