import assert from 'node:assert/strict';
import test from 'node:test';
import { scrapeWithContextDev } from '../src/bench/contextdev.mjs';
import {
  extractTextFromHtml,
  listProviders,
  runProvider,
  scrapeWithExa,
  scrapeWithFirecrawl,
  scrapeWithJinaReader,
  scrapeWithLocalEdge,
  scrapeWithRawHttp,
  scrapeWithTavily,
  scrapeWithTinyFish,
} from '../src/bench/providers.mjs';

function mockResponse({ status = 200, body = '', headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => headerMap.get(String(k).toLowerCase()) ?? null,
      forEach: (cb) => headerMap.forEach((v, k) => cb(v, k)),
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  };
}

test('listProviders includes all expected ScrapeBench adapters', () => {
  const ids = listProviders();
  for (const expected of ['context.dev', 'raw-http', 'jina-reader', 'firecrawl', 'exa', 'tavily', 'tinyfish', 'local-edge']) {
    assert.ok(ids.includes(expected), `Missing provider ${expected}`);
  }
});

test('scrapeWithContextDev handles authenticated scrape, credits, and SSRF blocking', async () => {
  let called = false;
  const blocked = await scrapeWithContextDev('http://127.0.0.1/secret', {
    apiKey: 'fake-key-for-unit-test',
    fetchImpl: async () => {
      called = true;
      return mockResponse();
    },
  });
  assert.equal(blocked.status, 'ssrf_blocked');
  assert.equal(called, false);

  const ok = await scrapeWithContextDev('https://docs.context.dev/quickstart', {
    apiKey: 'fake-key-for-unit-test',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.context.dev/v1/web/scrape');
      assert.equal(init.method, 'POST');
      assert.equal(init.headers.Authorization, 'Bearer fake-key-for-unit-test');
      return mockResponse({
        status: 200,
        body: {
          request_id: 'req_123',
          markdown: { data: '# Quickstart\n\nUse Context.dev web scrape.' },
          key_metadata: { credits_consumed: 1, credits_remaining: 99999 },
          cache_metadata: { status: 'MISS' },
        },
      });
    },
  });

  assert.equal(ok.ok, true);
  assert.equal(ok.status, 'ok');
  assert.equal(ok.creditsConsumed, 1);
  assert.equal(ok.creditsRemaining, 99999);
  assert.equal(ok.requestId, 'req_123');
  assert.ok(ok.metrics.tokens > 0);
});

test('scrapeWithRawHttp extracts clean text, flags Cloudflare blocks, and blocks private redirects', async () => {
  const html = '<html><head><style>body{color:red}</style><script>alert(1)</script></head><body><h1>Hello &amp; Welcome</h1><p>Real content here.</p></body></html>';
  assert.equal(extractTextFromHtml(html), 'Hello & Welcome\nReal content here.');

  const cfRes = await scrapeWithRawHttp('https://protected.example.org/', {
    skipDnsCheck: true,
    fetchImpl: async () =>
      mockResponse({
        status: 403,
        headers: { 'cf-mitigated': 'challenge' },
        body: '<html><title>Just a moment...</title></html>',
      }),
  });
  assert.equal(cfRes.ok, false);
  assert.equal(cfRes.status, 'blocked');
  assert.equal(cfRes.hostile.isBotBlocked, true);

  const ssrfRedirect = await scrapeWithRawHttp('https://docs.context.dev/', {
    lookupFn: async () => [{ address: '104.18.10.20', family: 4 }],
    fetchImpl: async () =>
      mockResponse({
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data/' },
      }),
  });
  assert.equal(ssrfRedirect.status, 'ssrf_blocked');
  assert.equal(ssrfRedirect.ok, false);
});

test('scrapeWithJinaReader fetches markdown cleanly', async () => {
  const res = await scrapeWithJinaReader('https://docs.context.dev/quickstart', {
    env: {},
    fetchImpl: async (url) => {
      assert.equal(url, 'https://r.jina.ai/https://docs.context.dev/quickstart');
      return mockResponse({ status: 200, body: '# Quickstart\n\nMarkdown body from Jina.' });
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'jina-reader');
  assert.ok(res.markdown.includes('Quickstart'));
});

test('optional adapters return not_configured cleanly when API keys are absent', async () => {
  const emptyEnv = {};
  const [fc, exa, tav, tf] = await Promise.all([
    scrapeWithFirecrawl('https://docs.context.dev/', { env: emptyEnv }),
    scrapeWithExa('https://docs.context.dev/', { env: emptyEnv }),
    scrapeWithTavily('https://docs.context.dev/', { env: emptyEnv }),
    scrapeWithTinyFish('https://docs.context.dev/', { env: emptyEnv }),
  ]);
  assert.equal(tf.status, 'not_configured');
  assert.equal(tf.ok, false);

  assert.equal(fc.status, 'not_configured');
  assert.equal(exa.status, 'not_configured');
  assert.equal(tav.status, 'not_configured');
  assert.equal(fc.ok, false);
  assert.equal(exa.ok, false);
  assert.equal(tav.ok, false);
});

test('scrapeWithLocalEdge handles missing executable and mocked Playwright output', async () => {
  const missing = await scrapeWithLocalEdge('https://docs.context.dev/', {
    env: {},
    existsFn: () => false,
  });
  assert.equal(missing.status, 'not_configured');

  const ok = await runProvider('local-edge', 'https://docs.context.dev/', {
    edgeExecutable: '/mock/msedge',
    skipDnsCheck: true,
    execFileImpl: async () => ({
      stdout: JSON.stringify({
        httpStatus: 200,
        text: 'Context.dev Documentation\nQuickstart guide with full hydrated content.',
        html: '<html><body><h1>Context.dev Documentation</h1><p>Quickstart guide with full hydrated content.</p></body></html>',
      }),
    }),
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.provider, 'local-edge');
  assert.ok(ok.text.includes('Context.dev Documentation'));
});

test('scrapeWithTinyFish returns markdown from results[0].text and surfaces errors[]', async () => {
  let sent = null;
  const ok = await scrapeWithTinyFish('https://docs.context.dev/', {
    apiKey: 'fake-key-for-unit-test',
    fetchImpl: async (url, init) => {
      sent = { url, init };
      return { ok: true, status: 200, json: async () => ({ results: [{ url: 'https://docs.context.dev/', text: '# Docs' }], errors: [] }) };
    },
  });
  assert.equal(sent.url, 'https://api.fetch.tinyfish.ai');
  assert.equal(sent.init.headers['X-API-Key'], 'fake-key-for-unit-test');
  assert.deepEqual(JSON.parse(sent.init.body).urls, ['https://docs.context.dev/']);
  assert.equal(ok.ok, true);
  assert.equal(ok.markdown, '# Docs');

  const failed = await scrapeWithTinyFish('https://docs.context.dev/', {
    apiKey: 'fake-key-for-unit-test',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ results: [], errors: [{ url: 'https://docs.context.dev/', error: 'timeout' }] }) }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'timeout');
  assert.equal(failed.error, 'timeout');
});

test('scrapeWithTinyFish maps bot blocks and reads the API error message', async () => {
  const run = (response) =>
    scrapeWithTinyFish('https://docs.context.dev/', { apiKey: 'fake-key-for-unit-test', fetchImpl: async () => response });

  const blocked = await run({ ok: true, status: 200, json: async () => ({ results: [], errors: [{ error: 'bot_blocked' }] }) });
  assert.equal(blocked.status, 'blocked');

  const missing = await run({ ok: true, status: 200, json: async () => ({ results: [], errors: [{ error: 'page_not_found', status: 404 }] }) });
  assert.equal(missing.status, 'error');

  const denied = await run({
    ok: false,
    status: 401,
    json: async () => ({ error: { code: 'INVALID_API_KEY', message: 'Invalid or expired API key' } }),
  });
  assert.equal(denied.error, 'Invalid or expired API key');
});
