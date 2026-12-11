#!/usr/bin/env node
// Validates data/urls-200.json: exact counts, unique URLs, domains and sites, field shape, and SSRF safety.
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateUrl } from '../src/bench/ssrf.mjs';

export const EXPECTED_TOTAL = 200;
export const EXPECTED_PER_CATEGORY = 40;
export const CATEGORIES = Object.freeze([
  'cloudflare_waf',
  'react_spa',
  'saas_pricing',
  'interactive_docs',
  'antibot_directories',
]);
export const REQUIRED_FIELDS = Object.freeze(['id', 'url', 'domain', 'category', 'title', 'expectedChallenge']);
export const DATASET_PATH = fileURLToPath(new URL('../data/urls-200.json', import.meta.url));

const ID_RE = /^url-\d{3}$/;
const SECOND_LEVEL_LABELS = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org']);

export function normalizeDomain(hostname) {
  return String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

// Registrable-site key, so "docs.example.com" and "example.com" count as one site.
export function siteKey(domain) {
  const labels = domain.split('.');
  const twoLevelSuffix = labels.length >= 3 && SECOND_LEVEL_LABELS.has(labels.at(-2)) && labels.at(-1).length === 2;
  return labels.slice(twoLevelSuffix ? -3 : -2).join('.');
}

export function validateDataset(dataset) {
  const errors = [];
  const categories = Object.fromEntries(CATEGORIES.map((c) => [c, 0]));
  const items = dataset?.items;
  if (!Array.isArray(items)) {
    return { ok: false, total: 0, categories, ssrfSafe: false, errors: ['dataset.items must be an array'] };
  }
  if (items.length !== EXPECTED_TOTAL) {
    errors.push(`expected ${EXPECTED_TOTAL} items, found ${items.length}`);
  }

  const seen = { ids: new Set(), urls: new Set(), domains: new Set(), sites: new Set() };
  let ssrfSafe = true;

  items.forEach((item, index) => {
    const label = `items[${index}]`;
    for (const field of REQUIRED_FIELDS) {
      if (typeof item?.[field] !== 'string' || item[field].trim() === '') {
        errors.push(`${label}.${field} must be a non-empty string`);
      }
    }
    if (typeof item?.id === 'string') {
      if (!ID_RE.test(item.id)) errors.push(`${label}.id has invalid format: ${item.id}`);
      if (seen.ids.has(item.id)) errors.push(`${label}.id is duplicated: ${item.id}`);
      seen.ids.add(item.id);
    }
    if (Object.hasOwn(categories, item?.category)) {
      categories[item.category] += 1;
    } else {
      errors.push(`${label}.category is not a known category: ${item?.category}`);
    }

    let verdict = null;
    try {
      verdict = validateUrl(item?.url);
    } catch (err) {
      ssrfSafe = false;
      errors.push(`${label}.url fails SSRF validation: ${err.message}`);
    }
    if (verdict) {
      if (seen.urls.has(verdict.url)) errors.push(`${label}.url is duplicated: ${verdict.url}`);
      seen.urls.add(verdict.url);

      const host = normalizeDomain(verdict.hostname);
      if (item.domain !== host) {
        errors.push(`${label}.domain "${item.domain}" does not match normalized host "${host}"`);
      }
      if (seen.domains.has(host)) errors.push(`${label}.domain is duplicated: ${host}`);
      seen.domains.add(host);

      const site = siteKey(host);
      if (seen.sites.has(site)) errors.push(`${label}.url repeats site ${site}`);
      seen.sites.add(site);
    }
  });

  for (const category of CATEGORIES) {
    if (categories[category] !== EXPECTED_PER_CATEGORY) {
      errors.push(`category ${category} expected ${EXPECTED_PER_CATEGORY} items, found ${categories[category]}`);
    }
  }

  return { ok: errors.length === 0, total: items.length, categories, ssrfSafe, errors };
}

export function loadDataset(path = DATASET_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const target = process.argv[2] ? resolve(process.argv[2]) : DATASET_PATH;
  let report;
  try {
    report = validateDataset(loadDataset(target));
  } catch (err) {
    report = {
      ok: false,
      total: 0,
      categories: {},
      ssrfSafe: false,
      errors: [`cannot load ${basename(target)}: ${err.message}`],
    };
  }
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
}
