import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computeTokenBloat } from './metrics.mjs';
import { SsrfError, validateUrl } from './ssrf.mjs';

export const CONTEXT_DEV_API_BASE = 'https://api.context.dev/v1';
export const CONTEXT_DEV_TIMEOUT_MS = 25_000;

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = resolve(MODULE_DIR, '..', '..');

function parseKeyFromEnvFile(filePath, keyName) {
  if (!filePath || !existsSync(filePath)) return '';
  const raw = readFileSync(filePath, 'utf8');
  const lineRe = new RegExp(`^\\s*(?:export\\s+)?${keyName}\\s*=\\s*(.+)\\s*$`);
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(lineRe);
    if (match) {
      return match[1].trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return '';
}

export function loadEnvVar(keyName, { env = process.env, envFile = null, searchDefaultFiles = true } = {}) {
  const fromProcess = env?.[keyName];
  if (typeof fromProcess === 'string' && fromProcess.trim()) {
    return fromProcess.trim();
  }
  if (envFile) {
    return parseKeyFromEnvFile(envFile, keyName);
  }
  if (!searchDefaultFiles) return '';

  const candidates = [
    resolve(APP_ROOT, '.env.local'),
    resolve(APP_ROOT, '.env'),
    resolve(APP_ROOT, '..', '..', '.env'),
  ];
  for (const candidate of candidates) {
    const val = parseKeyFromEnvFile(candidate, keyName);
    if (val) return val;
  }
  return '';
}

export function loadContextDevApiKey(options = {}) {
  return loadEnvVar('CONTEXT_DEV_API_KEY', options);
}

function asNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

export function extractContextDevPayload(json) {
  const data = json?.data ?? json ?? {};
  const markdown =
    typeof json?.markdown?.data === 'string'
      ? json.markdown.data
      : typeof data?.markdown?.data === 'string'
        ? data.markdown.data
        : typeof data?.markdown === 'string'
          ? data.markdown
          : typeof json?.markdown === 'string'
            ? json.markdown
            : '';

  const html =
    typeof json?.html?.data === 'string'
      ? json.html.data
      : typeof data?.html?.data === 'string'
        ? data.html.data
        : typeof data?.html === 'string'
          ? data.html
          : typeof json?.html === 'string'
            ? json.html
            : '';

  const keyMeta = json?.key_metadata ?? data?.key_metadata ?? {};
  return {
    markdown,
    html,
    creditsConsumed: asNumber(keyMeta.credits_consumed) ?? 0,
    creditsRemaining: asNumber(keyMeta.credits_remaining),
    requestId: typeof json?.request_id === 'string' ? json.request_id : null,
    cacheStatus: typeof json?.cache_metadata?.status === 'string' ? json.cache_metadata.status : null,
  };
}

export async function scrapeWithContextDev(
  targetUrl,
  {
    apiKey = undefined,
    env = process.env,
    envFile = null,
    searchDefaultFiles = true,
    keyless = false,
    formats = { markdown: true, html: false },
    timeoutMs = CONTEXT_DEV_TIMEOUT_MS,
    fetchImpl = fetch,
  } = {}
) {
  let normalizedUrl;
  try {
    normalizedUrl = validateUrl(targetUrl).url;
  } catch (err) {
    const message = err instanceof SsrfError ? err.message : 'Invalid URL';
    return {
      provider: 'context.dev',
      status: 'ssrf_blocked',
      ok: false,
      url: String(targetUrl || ''),
      httpStatus: null,
      latencyMs: 0,
      markdown: '',
      html: '',
      text: '',
      creditsConsumed: 0,
      creditsRemaining: null,
      requestId: null,
      cacheStatus: null,
      error: message,
      metrics: computeTokenBloat({ contentText: '' }),
    };
  }

  const resolvedKey =
    typeof apiKey === 'string'
      ? apiKey.trim()
      : loadContextDevApiKey({ env, envFile, searchDefaultFiles });

  if (!resolvedKey && !keyless) {
    return {
      provider: 'context.dev',
      status: 'not_configured',
      ok: false,
      url: normalizedUrl,
      httpStatus: null,
      latencyMs: 0,
      markdown: '',
      html: '',
      text: '',
      creditsConsumed: 0,
      creditsRemaining: null,
      requestId: null,
      cacheStatus: null,
      error: 'CONTEXT_DEV_API_KEY not configured',
      metrics: computeTokenBloat({ contentText: '' }),
    };
  }

  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (resolvedKey) {
    headers.Authorization = `Bearer ${resolvedKey}`;
  }

  const started = performance.now();
  let res;
  try {
    res = await fetchImpl(`${CONTEXT_DEV_API_BASE}/web/scrape`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: normalizedUrl, formats }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      provider: 'context.dev',
      status: timedOut ? 'timeout' : 'error',
      ok: false,
      url: normalizedUrl,
      httpStatus: null,
      latencyMs: Math.round(performance.now() - started),
      markdown: '',
      html: '',
      text: '',
      creditsConsumed: 0,
      creditsRemaining: null,
      requestId: null,
      cacheStatus: null,
      error: timedOut
        ? `Context.dev timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : 'Network error',
      metrics: computeTokenBloat({ contentText: '' }),
    };
  }

  const latencyMs = Math.round(performance.now() - started);
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }

  const extracted = extractContextDevPayload(json);
  if (!res.ok) {
    const rawMsg = json?.error?.message ?? json?.message ?? `HTTP ${res.status}`;
    return {
      provider: 'context.dev',
      status: 'error',
      ok: false,
      url: normalizedUrl,
      httpStatus: res.status,
      latencyMs,
      markdown: extracted.markdown,
      html: extracted.html,
      text: extracted.markdown,
      creditsConsumed: extracted.creditsConsumed,
      creditsRemaining: extracted.creditsRemaining,
      requestId: extracted.requestId,
      cacheStatus: extracted.cacheStatus,
      error: String(rawMsg).slice(0, 240),
      metrics: computeTokenBloat({
        contentText: extracted.markdown,
        rawHtmlText: extracted.html || null,
      }),
    };
  }

  return {
    provider: 'context.dev',
    status: 'ok',
    ok: true,
    url: normalizedUrl,
    httpStatus: res.status,
    latencyMs,
    markdown: extracted.markdown,
    html: extracted.html,
    text: extracted.markdown,
    creditsConsumed: extracted.creditsConsumed,
    creditsRemaining: extracted.creditsRemaining,
    requestId: extracted.requestId,
    cacheStatus: extracted.cacheStatus,
    error: null,
    metrics: computeTokenBloat({
      contentText: extracted.markdown,
      rawHtmlText: extracted.html || null,
    }),
  };
}
