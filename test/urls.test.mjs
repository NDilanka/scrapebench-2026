import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CATEGORIES,
  EXPECTED_PER_CATEGORY,
  EXPECTED_TOTAL,
  REQUIRED_FIELDS,
  loadDataset,
  normalizeDomain,
  siteKey,
  validateDataset,
} from '../scripts/validate-urls.mjs';
import { validateUrl } from '../src/bench/ssrf.mjs';

const dataset = loadDataset();

function clone() {
  return structuredClone(dataset);
}

test('dataset holds exactly 200 items with unique ids', () => {
  assert.equal(dataset.items.length, EXPECTED_TOTAL);
  assert.equal(new Set(dataset.items.map((item) => item.id)).size, EXPECTED_TOTAL);
});

test('200/200 URLs are unique after normalization, with zero duplicate domains or sites', () => {
  const urls = new Set(dataset.items.map((item) => validateUrl(item.url).url));
  const domains = new Set(dataset.items.map((item) => normalizeDomain(item.domain)));
  const sites = new Set(dataset.items.map((item) => siteKey(normalizeDomain(item.domain))));
  assert.equal(urls.size, EXPECTED_TOTAL);
  assert.equal(domains.size, EXPECTED_TOTAL);
  assert.equal(sites.size, EXPECTED_TOTAL);
});

test('exactly 40 items in each of the 5 categories', () => {
  const counts = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  for (const item of dataset.items) counts[item.category] += 1;
  assert.deepEqual(Object.keys(counts).sort(), [...CATEGORIES].sort());
  for (const category of CATEGORIES) {
    assert.equal(counts[category], EXPECTED_PER_CATEGORY, `category ${category}`);
  }
});

test('zero SSRF violations: every URL is a public http(s) target', () => {
  const violations = [];
  for (const item of dataset.items) {
    try {
      validateUrl(item.url);
    } catch (err) {
      violations.push(`${item.id}: ${err.message}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('every item has all required non-empty fields and a domain that matches its URL', () => {
  for (const item of dataset.items) {
    for (const field of REQUIRED_FIELDS) {
      assert.ok(typeof item[field] === 'string' && item[field].trim() !== '', `${item.id}.${field}`);
    }
    assert.equal(item.domain, normalizeDomain(validateUrl(item.url).hostname), item.id);
  }
});

test('validator reports ok, total 200, and ssrfSafe for the shipped dataset', () => {
  const report = validateDataset(dataset);
  assert.equal(report.ok, true, report.errors.join('\n'));
  assert.equal(report.total, 200);
  assert.equal(report.ssrfSafe, true);
  for (const category of CATEGORIES) {
    assert.equal(report.categories[category], 40, category);
  }
});

test('validator rejects duplicate URLs, SSRF targets, unknown categories, and missing items', () => {
  const duplicate = clone();
  duplicate.items[1].url = duplicate.items[0].url;
  duplicate.items[1].domain = duplicate.items[0].domain;
  const dupReport = validateDataset(duplicate);
  assert.equal(dupReport.ok, false);
  assert.ok(dupReport.errors.some((e) => /is duplicated/.test(e)), dupReport.errors.join('\n'));

  const ssrf = clone();
  ssrf.items[5].url = 'http://127.0.0.1/admin';
  ssrf.items[5].domain = '127.0.0.1';
  const ssrfReport = validateDataset(ssrf);
  assert.equal(ssrfReport.ssrfSafe, false);
  assert.equal(ssrfReport.ok, false);

  const badCategory = clone();
  badCategory.items[7].category = 'unknown_bucket';
  assert.equal(validateDataset(badCategory).ok, false);

  const short = clone();
  short.items.pop();
  const shortReport = validateDataset(short);
  assert.equal(shortReport.total, 199);
  assert.equal(shortReport.ok, false);

  const malformed = validateDataset({ items: 'not-an-array' });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.ssrfSafe, false);
});
