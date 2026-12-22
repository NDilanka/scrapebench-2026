import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { loadEnvVar, scrapeWithContextDev } from './contextdev.mjs';
import { computeTokenBloat, countWords } from './metrics.mjs';
import { resolveAndValidateUrl, SsrfError, validateUrl } from './ssrf.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_TIMEOUT_MS = 15_000;
export const RAW_MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const BLOCKED_STATUSES = new Set([401, 403, 406, 429, 503]);

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '-',
  ndash: '-',
  copy: '(c)',
};

export function decodeHtmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ' ';
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : ' ';
    }
    return NAMED_ENTITIES[lower] ?? ' ';
  });
}

export function extractTextFromHtml(html) {
  const cleaned = String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|article|main|header|footer|aside|li|tr|h[1-6]|blockquote|pre)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  return decodeHtmlEntities(cleaned)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function detectHostileSignals({ httpStatus = 0, headers = {}, html = '', text = '' } = {}) {
  const lowerHtml = String(html || '').toLowerCase();
  const lowerText = String(text || '').toLowerCase();
  const flatHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    flatHeaders[k.toLowerCase()] = String(v || '');
  }

  const cfMitigated = (flatHeaders['cf-mitigated'] || '').toLowerCase().includes('challenge');
  const challengeMarkers =
    lowerHtml.includes('just a moment...') ||
    lowerHtml.includes('attention required! | cloudflare') ||
    lowerHtml.includes('enable javascript and cookies to continue') ||
    lowerHtml.includes('/cdn-cgi/challenge-platform') ||
    lowerHtml.includes('px-captcha') ||
    lowerHtml.includes('datadome') ||
    lowerHtml.includes('verify you are human') ||
    lowerText.includes('checking if the site connection is secure');

  const isBotBlocked = BLOCKED_STATUSES.has(httpStatus) || cfMitigated || challengeMarkers;

  const words = countWords(text);
  const scriptTags = (String(html || '').match(/<script\b/gi) || []).length;
  const spaRoots =
    /<div\s+id=["'](?:root|app|__next|__nuxt)["'][^>]*>\s*<\/div>/i.test(String(html || '')) ||
    (lowerHtml.includes('__next_f.push') && words < 60) ||
    (lowerHtml.includes('window.__nuxt__') && words < 60);

  const isEmptyJsShell =
    !isBotBlocked &&
    httpStatus >= 200 &&
    httpStatus < 300 &&
    ((words < 55 && scriptTags >= 2) || (spaRoots && words < 90));

  return {
    isBotBlocked,
    challengeDetected: cfMitigated || challengeMarkers,
    isEmptyJsShell,
    scriptTags,
    visibleWords: words,
  };
}

function makeBaseResult(provider, url, overrides = {}) {
  return {
    provider,
    status: 'error',
    ok: false,
    url: String(url || ''),
    httpStatus: null,
    latencyMs: 0,
    markdown: '',
    html: '',
    text: '',
    creditsConsumed: 0,
    creditsRemaining: null,
    error: null,
    hostile: {
      isBotBlocked: false,
      challengeDetected: false,
      isEmptyJsShell: false,
      scriptTags: 0,
      visibleWords: 0,
    },
    metrics: computeTokenBloat({ contentText: '' }),
    ...overrides,
  };
}

function guardSsrfSync(provider, targetUrl) {
  try {
    return { ok: true, normalizedUrl: validateUrl(targetUrl).url };
  } catch (err) {
    return {
      ok: false,
      result: makeBaseResult(provider, targetUrl, {
        status: 'ssrf_blocked',
        error: err instanceof SsrfError ? err.message : 'Invalid URL',
      }),
    };
  }
}

async function readResponseTextCapped(res, maxBytes = RAW_MAX_BYTES) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const full = await res.text();
    if (Buffer.byteLength(full, 'utf8') <= maxBytes) return { text: full, truncated: false };
    return { text: Buffer.from(full, 'utf8').subarray(0, maxBytes).toString('utf8'), truncated: true };
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const buf = Buffer.from(value);
    if (total + buf.length > maxBytes) {
      chunks.push(buf.subarray(0, maxBytes - total));
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  return { text: Buffer.concat(chunks).toString('utf8'), truncated };
}

export async function scrapeWithRawHttp(
  targetUrl,
  {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = RAW_MAX_BYTES,
    userAgent = DEFAULT_USER_AGENT,
    fetchImpl = fetch,
    lookupFn = undefined,
    skipDnsCheck = false,
  } = {}
) {
  const provider = 'raw-http';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const started = performance.now();
  let currentUrl = checked.normalizedUrl;

  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!skipDnsCheck) {
        await resolveAndValidateUrl(currentUrl, lookupFn ? { lookupFn } : {});
      } else {
        validateUrl(currentUrl);
      }

      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      const loc = res.headers?.get?.('location');
      if (REDIRECT_STATUSES.has(res.status) && loc) {
        if (hop >= MAX_REDIRECTS) {
          return makeBaseResult(provider, checked.normalizedUrl, {
            status: 'error',
            httpStatus: res.status,
            latencyMs: Math.round(performance.now() - started),
            error: `Exceeded ${MAX_REDIRECTS} redirects`,
          });
        }
        currentUrl = new URL(loc, currentUrl).toString();
        continue;
      }

      const { text: html, truncated } = await readResponseTextCapped(res, maxBytes);
      const latencyMs = Math.round(performance.now() - started);
      const flatHeaders = {};
      if (res.headers && typeof res.headers.forEach === 'function') {
        res.headers.forEach((v, k) => {
          flatHeaders[k.toLowerCase()] = v;
        });
      }

      const text = extractTextFromHtml(html);
      const hostile = detectHostileSignals({ httpStatus: res.status, headers: flatHeaders, html, text });
      const ok = res.status >= 200 && res.status < 300 && !hostile.isBotBlocked;

      return makeBaseResult(provider, checked.normalizedUrl, {
        status: ok ? 'ok' : hostile.isBotBlocked ? 'blocked' : 'error',
        ok,
        finalUrl: currentUrl,
        redirects: hop,
        truncated,
        httpStatus: res.status,
        latencyMs,
        html,
        text,
        markdown: text,
        hostile,
        error: ok ? null : hostile.isBotBlocked ? `Blocked (HTTP ${res.status})` : `HTTP ${res.status}`,
        metrics: computeTokenBloat({ contentText: text, rawHtmlText: html }),
      });
    }
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    if (err instanceof SsrfError) {
      return makeBaseResult(provider, checked.normalizedUrl, {
        status: 'ssrf_blocked',
        latencyMs,
        error: err.message,
      });
    }
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs,
      error: timedOut
        ? `Raw HTTP timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : 'Network error',
    });
  }

  return makeBaseResult(provider, checked.normalizedUrl, {
    status: 'error',
    latencyMs: Math.round(performance.now() - started),
    error: 'Unexpected redirect termination',
  });
}

export async function scrapeWithJinaReader(
  targetUrl,
  {
    apiKey = undefined,
    env = process.env,
    envFile = null,
    searchDefaultFiles = false,
    timeoutMs = 25_000,
    fetchImpl = fetch,
  } = {}
) {
  const provider = 'jina-reader';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const resolvedKey =
    typeof apiKey === 'string'
      ? apiKey.trim()
      : loadEnvVar('JINA_API_KEY', { env, envFile, searchDefaultFiles });

  const headers = {
    Accept: 'text/markdown',
    'X-Return-Format': 'markdown',
  };
  if (resolvedKey) {
    headers.Authorization = `Bearer ${resolvedKey}`;
  }

  const started = performance.now();
  try {
    const res = await fetchImpl(`https://r.jina.ai/${checked.normalizedUrl}`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    const { text: body } = await readResponseTextCapped(res, RAW_MAX_BYTES);
    const hostile = detectHostileSignals({ httpStatus: res.status, text: body, html: '' });

    if (!res.ok) {
      return makeBaseResult(provider, checked.normalizedUrl, {
        status: res.status === 429 ? 'rate_limited' : 'error',
        httpStatus: res.status,
        latencyMs,
        hostile,
        error: `Jina Reader HTTP ${res.status}`,
      });
    }

    return makeBaseResult(provider, checked.normalizedUrl, {
      status: 'ok',
      ok: true,
      httpStatus: res.status,
      latencyMs,
      markdown: body,
      text: body,
      hostile,
      metrics: computeTokenBloat({ contentText: body }),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs: Math.round(performance.now() - started),
      error: timedOut
        ? `Jina Reader timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : 'Network error',
    });
  }
}

export async function scrapeWithFirecrawl(
  targetUrl,
  {
    apiKey = undefined,
    env = process.env,
    envFile = null,
    searchDefaultFiles = false,
    timeoutMs = 25_000,
    fetchImpl = fetch,
  } = {}
) {
  const provider = 'firecrawl';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const resolvedKey =
    typeof apiKey === 'string'
      ? apiKey.trim()
      : loadEnvVar('FIRECRAWL_API_KEY', { env, envFile, searchDefaultFiles });

  if (!resolvedKey) {
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: 'not_configured',
      error: 'FIRECRAWL_API_KEY not configured',
    });
  }

  const started = performance.now();
  try {
    const res = await fetchImpl('https://api.firecrawl.dev/v1/scrape', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resolvedKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ url: checked.normalizedUrl, formats: ['markdown'] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }

    const markdown = typeof json?.data?.markdown === 'string' ? json.data.markdown : '';
    const ok = res.ok && json?.success !== false && markdown.length > 0;
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: ok ? 'ok' : 'error',
      ok,
      httpStatus: res.status,
      latencyMs,
      markdown,
      text: markdown,
      creditsConsumed: ok ? 1 : 0,
      error: ok ? null : String(json?.error || `Firecrawl HTTP ${res.status}`).slice(0, 240),
      metrics: computeTokenBloat({ contentText: markdown }),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs: Math.round(performance.now() - started),
      error: timedOut ? `Firecrawl timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : 'Network error',
    });
  }
}

export async function scrapeWithExa(
  targetUrl,
  {
    apiKey = undefined,
    env = process.env,
    envFile = null,
    searchDefaultFiles = false,
    timeoutMs = 25_000,
    fetchImpl = fetch,
  } = {}
) {
  const provider = 'exa';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const resolvedKey =
    typeof apiKey === 'string'
      ? apiKey.trim()
      : loadEnvVar('EXA_API_KEY', { env, envFile, searchDefaultFiles });

  if (!resolvedKey) {
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: 'not_configured',
      error: 'EXA_API_KEY not configured',
    });
  }

  const started = performance.now();
  try {
    const res = await fetchImpl('https://api.exa.ai/contents', {
      method: 'POST',
      headers: {
        'x-api-key': resolvedKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ urls: [checked.normalizedUrl], text: true }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }

    const first = Array.isArray(json?.results) ? json.results[0] : null;
    const text = typeof first?.text === 'string' ? first.text : '';
    const ok = res.ok && text.length > 0;
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: ok ? 'ok' : 'error',
      ok,
      httpStatus: res.status,
      latencyMs,
      markdown: text,
      text,
      creditsConsumed: ok ? 1 : 0,
      error: ok ? null : String(json?.error || `Exa HTTP ${res.status}`).slice(0, 240),
      metrics: computeTokenBloat({ contentText: text }),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs: Math.round(performance.now() - started),
      error: timedOut ? `Exa timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : 'Network error',
    });
  }
}

export async function scrapeWithTavily(
  targetUrl,
  {
    apiKey = undefined,
    env = process.env,
    envFile = null,
    searchDefaultFiles = false,
    timeoutMs = 25_000,
    fetchImpl = fetch,
  } = {}
) {
  const provider = 'tavily';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const resolvedKey =
    typeof apiKey === 'string'
      ? apiKey.trim()
      : loadEnvVar('TAVILY_API_KEY', { env, envFile, searchDefaultFiles });

  if (!resolvedKey) {
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: 'not_configured',
      error: 'TAVILY_API_KEY not configured',
    });
  }

  const started = performance.now();
  try {
    const res = await fetchImpl('https://api.tavily.com/extract', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ api_key: resolvedKey, urls: [checked.normalizedUrl] }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }

    const first = Array.isArray(json?.results) ? json.results[0] : null;
    const content = typeof first?.raw_content === 'string' ? first.raw_content : '';
    const ok = res.ok && content.length > 0;
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: ok ? 'ok' : 'error',
      ok,
      httpStatus: res.status,
      latencyMs,
      markdown: content,
      text: content,
      creditsConsumed: ok ? 1 : 0,
      error: ok ? null : String(json?.error || `Tavily HTTP ${res.status}`).slice(0, 240),
      metrics: computeTokenBloat({ contentText: content }),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs: Math.round(performance.now() - started),
      error: timedOut ? `Tavily timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : 'Network error',
    });
  }
}

export async function scrapeWithTinyFish(
  targetUrl,
  {
    apiKey = undefined,
    env = process.env,
    envFile = null,
    searchDefaultFiles = false,
    timeoutMs = 25_000,
    fetchImpl = fetch,
  } = {}
) {
  const provider = 'tinyfish';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const resolvedKey =
    typeof apiKey === 'string'
      ? apiKey.trim()
      : loadEnvVar('TINYFISH_API_KEY', { env, envFile, searchDefaultFiles });

  if (!resolvedKey) {
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: 'not_configured',
      error: 'TINYFISH_API_KEY not configured',
    });
  }

  const started = performance.now();
  try {
    // ttl 0 asks TinyFish Fetch for a live fetch instead of a cached copy.
    const res = await fetchImpl('https://api.fetch.tinyfish.ai', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-Key': resolvedKey,
        'X-TF-Client-Name': 'scrapebench-2026',
      },
      body: JSON.stringify({ urls: [checked.normalizedUrl], format: 'markdown', ttl: 0 }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.round(performance.now() - started);
    let json = null;
    try {
      json = await res.json();
    } catch {
      json = null;
    }

    const first = Array.isArray(json?.results) ? json.results[0] : null;
    const failure = Array.isArray(json?.errors) ? json.errors[0] : null;
    const content = typeof first?.text === 'string' ? first.text : '';
    const ok = res.ok && content.length > 0;
    // Per-URL failures arrive in errors[] with HTTP 200, so map their code to a status.
    const failureStatus = { bot_blocked: 'blocked', timeout: 'timeout' }[failure?.error] ?? 'error';
    const apiError = json?.error?.message || json?.error?.code || json?.error;
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: ok ? 'ok' : failureStatus,
      ok,
      httpStatus: res.status,
      latencyMs,
      markdown: content,
      text: content,
      creditsConsumed: ok ? 1 : 0,
      error: ok ? null : String(failure?.error || apiError || `TinyFish HTTP ${res.status}`).slice(0, 240),
      metrics: computeTokenBloat({ contentText: content }),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs: Math.round(performance.now() - started),
      error: timedOut ? `TinyFish timed out after ${timeoutMs}ms` : err instanceof Error ? err.message : 'Network error',
    });
  }
}

export function resolveEdgeExecutable({ env = process.env, existsFn = existsSync } = {}) {
  const explicit = env?.EDGE_EXECUTABLE_PATH?.trim();
  if (explicit && existsFn(explicit)) return explicit;

  const candidates = [];
  if (process.platform === 'win32') {
    if (env?.['ProgramFiles(x86)']) {
      candidates.push(join(env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (env?.ProgramFiles) {
      candidates.push(join(env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else {
    candidates.push('/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable');
  }

  for (const path of candidates) {
    if (existsFn(path)) return path;
  }
  return null;
}

const EDGE_PLAYWRIGHT_SNIPPET = [
  'import json, sys',
  'from playwright.sync_api import sync_playwright',
  'url, exe, timeout_ms = sys.argv[1], sys.argv[2], int(sys.argv[3])',
  'with sync_playwright() as p:',
  '  browser = p.chromium.launch(executable_path=exe, headless=True, args=["--disable-gpu", "--no-sandbox"])',
  '  ctx = browser.new_context(viewport={"width": 1280, "height": 800})',
  '  page = ctx.new_page()',
  '  resp = page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)',
  '  try:',
  '    page.wait_for_load_state("networkidle", timeout=min(4000, timeout_ms))',
  '  except Exception:',
  '    pass',
  '  text = page.evaluate("() => (document.body && document.body.innerText) ? document.body.innerText : \'\'")',
  '  html = page.content()[:500000]',
  '  status = resp.status if resp else 0',
  '  browser.close()',
  '  print(json.dumps({"httpStatus": status, "text": text, "html": html}))',
].join('\n');

export async function scrapeWithLocalEdge(
  targetUrl,
  {
    edgeExecutable = undefined,
    pythonBin = 'python',
    timeoutMs = 20_000,
    env = process.env,
    existsFn = existsSync,
    execFileImpl = execFileAsync,
    lookupFn = undefined,
    skipDnsCheck = false,
  } = {}
) {
  const provider = 'local-edge';
  const checked = guardSsrfSync(provider, targetUrl);
  if (!checked.ok) return checked.result;

  const exe = edgeExecutable ?? resolveEdgeExecutable({ env, existsFn });
  if (!exe) {
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: 'not_configured',
      error: 'Local Microsoft Edge executable not found (set EDGE_EXECUTABLE_PATH)',
    });
  }

  const started = performance.now();
  try {
    if (!skipDnsCheck) {
      await resolveAndValidateUrl(checked.normalizedUrl, lookupFn ? { lookupFn } : {});
    }

    const { stdout } = await execFileImpl(
      pythonBin,
      ['-c', EDGE_PLAYWRIGHT_SNIPPET, checked.normalizedUrl, exe, String(timeoutMs)],
      { timeout: timeoutMs + 5_000, maxBuffer: 8 * 1024 * 1024 }
    );
    const latencyMs = Math.round(performance.now() - started);
    const payload = JSON.parse(String(stdout || '{}').trim() || '{}');
    const html = typeof payload.html === 'string' ? payload.html : '';
    const text = typeof payload.text === 'string' ? payload.text.trim() : extractTextFromHtml(html);
    const httpStatus = typeof payload.httpStatus === 'number' ? payload.httpStatus : 0;
    const hostile = detectHostileSignals({ httpStatus, html, text });
    const ok = httpStatus >= 200 && httpStatus < 300 && !hostile.isBotBlocked;

    return makeBaseResult(provider, checked.normalizedUrl, {
      status: ok ? 'ok' : hostile.isBotBlocked ? 'blocked' : 'error',
      ok,
      httpStatus,
      latencyMs,
      html,
      text,
      markdown: text,
      hostile,
      error: ok ? null : hostile.isBotBlocked ? `Blocked (HTTP ${httpStatus})` : `HTTP ${httpStatus}`,
      metrics: computeTokenBloat({ contentText: text, rawHtmlText: html }),
    });
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    if (err instanceof SsrfError) {
      return makeBaseResult(provider, checked.normalizedUrl, {
        status: 'ssrf_blocked',
        latencyMs,
        error: err.message,
      });
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (/No module named ['"]playwright['"]/i.test(msg)) {
      return makeBaseResult(provider, checked.normalizedUrl, {
        status: 'not_configured',
        latencyMs,
        error: 'Python playwright package is not installed',
      });
    }
    const timedOut = Boolean(err?.killed) || /timed out|timeout/i.test(msg);
    return makeBaseResult(provider, checked.normalizedUrl, {
      status: timedOut ? 'timeout' : 'error',
      latencyMs,
      error: msg.slice(0, 240),
    });
  }
}

export const PROVIDERS = Object.freeze({
  'context.dev': {
    id: 'context.dev',
    label: 'Context.dev',
    scrape: scrapeWithContextDev,
  },
  'raw-http': {
    id: 'raw-http',
    label: 'Naive Raw HTTP',
    scrape: scrapeWithRawHttp,
  },
  'jina-reader': {
    id: 'jina-reader',
    label: 'Jina Reader',
    scrape: scrapeWithJinaReader,
  },
  firecrawl: {
    id: 'firecrawl',
    label: 'Firecrawl',
    scrape: scrapeWithFirecrawl,
  },
  exa: {
    id: 'exa',
    label: 'Exa',
    scrape: scrapeWithExa,
  },
  tavily: {
    id: 'tavily',
    label: 'Tavily',
    scrape: scrapeWithTavily,
  },
  tinyfish: {
    id: 'tinyfish',
    label: 'TinyFish Fetch',
    scrape: scrapeWithTinyFish,
  },
  'local-edge': {
    id: 'local-edge',
    label: 'Local Edge (Playwright)',
    scrape: scrapeWithLocalEdge,
  },
});

export function listProviders() {
  return Object.keys(PROVIDERS);
}

export async function runProvider(providerId, targetUrl, options = {}) {
  const entry = PROVIDERS[providerId];
  if (!entry) {
    throw new Error(`Unknown provider: ${providerId}. Available: ${listProviders().join(', ')}`);
  }
  return entry.scrape(targetUrl, options);
}
