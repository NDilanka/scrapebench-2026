import assert from 'node:assert/strict';
import test from 'node:test';
import { scanText } from '../scripts/check-compliance.mjs';

const w = (...parts) => parts.join('');

test('compliance checker passes clean Context.dev content', () => {
  const sample = [
    '# ScrapeBench 2026',
    'Powered by Context.dev (/v1/web/scrape).',
    'All API keys are loaded from environment variables.',
  ].join('\n');
  assert.deepEqual(scanText(sample, 'README.md'), []);
});

test('compliance checker flags every forbidden category', () => {
  const cases = [
    { rule: 'lane-b', text: `Testing ${w('ca', 'py')} integration` },
    { rule: 'lane-b', text: `See https://${w('ca', 'py')}.ai/docs` },
    { rule: 'context-ai', text: `Wrong casing: ${w('Context', '.ai')}` },
    { rule: 'bg-terms', text: `Project ${w('ac', 'an')} and ${w('xy', 'napse')}` },
    { rule: 'bg-terms', text: `Compare ${w('space', 'bench')} with ${w('ac', 'quit')}` },
    { rule: 'priv-terms', text: `Run ${w('interface', '-compiler')} with ${w('program', '-synthesis')}` },
    { rule: 'priv-terms', text: `Tag ${w('ic-', 'blind')} and ${w('exp', '42')}` },
    { rule: 'local-paths', text: `Path ${w('C:', '\\Users')}\\demo\\file.txt` },
    { rule: 'local-paths', text: `Path ${w('D:', '\\Ambassador')}\\folder` },
    { rule: 'secrets', text: `TOKEN=${w('sk-', 'abcdefghijklmnop1234')}` },
    { rule: 'secrets', text: `KEY=${w('ctx_', 'live_1234567890abcdef')}` },
  ];

  for (const tc of cases) {
    const hits = scanText(tc.text, 'synthetic.txt');
    assert.ok(
      hits.some((h) => h.rule === tc.rule),
      `Expected rule "${tc.rule}" to match synthetic sample`
    );
  }
});
