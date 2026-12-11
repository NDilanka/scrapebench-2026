import { execSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', '.vercel', '__pycache__', 'renders']);
const EXT_RE = /\.(mjs|js|ts|json|jsonl|html|css|py|md|txt|svg|yml|yaml|example)$/;

const w = (...parts) => parts.join('');

export const COMPLIANCE_RULES = [
  {
    name: 'lane-b',
    re: new RegExp('\\b' + w('ca', 'py') + '\\b|\\b' + w('ca', 'py') + '\\.ai\\b', 'i'),
  },
  {
    name: 'context-ai',
    re: new RegExp(w('context', '\\.ai'), 'i'),
  },
  {
    name: 'bg-terms',
    re: new RegExp(
      '\\b' + w('ac', 'an') + '\\b|\\b' + w('ac', 'quit') + '\\b|' + w('space', 'bench') + '|\\b' + w('xy', 'napse') + '\\b',
      'i'
    ),
  },
  {
    name: 'priv-terms',
    re: new RegExp(
      w('interface', '-compiler') + '|' + w('program', '-synthesis') + '|\\bic-(?:blind|judge|sealed|win|exp)\\w*|\\bexp\\d+',
      'i'
    ),
  },
  {
    name: 'local-paths',
    re: new RegExp(
      w('C:', '\\\\Users') + '|' + w('D:', '\\\\Ambassador') + '|' + w('D:', '\\\\dev'),
      'i'
    ),
  },
  {
    name: 'secrets',
    re: /(?:^|[^A-Za-z0-9])(?:sk-|ctx_|ghp_|gho_|xoxb-)[A-Za-z0-9_-]{12,}/,
  },
];

export function scanText(content, filePath = '<memory>') {
  const hits = [];
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of COMPLIANCE_RULES) {
      if (rule.re.test(line)) {
        hits.push({
          file: filePath,
          line: i + 1,
          rule: rule.name,
          snippet: line.trim().slice(0, 120),
        });
      }
    }
  }
  return hits;
}

function shouldCheckFile(name) {
  if (name === '.env' || (name.startsWith('.env.') && name !== '.env.example')) return false;
  if (name.startsWith('.tmp-')) return false;
  return EXT_RE.test(name);
}

export function scanWorkspace(rootDir = process.cwd()) {
  const hits = [];
  let filesChecked = 0;

  function walk(dir) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) walk(full);
      } else if (shouldCheckFile(ent.name)) {
        filesChecked += 1;
        const rel = relative(rootDir, full).replace(/\\/g, '/');
        const text = readFileSync(full, 'utf8');
        hits.push(...scanText(text, rel));
      }
    }
  }

  walk(rootDir);
  return { ok: hits.length === 0, mode: 'workspace', filesChecked, violations: hits.length, hits };
}

export function scanGitTracked(rootDir = process.cwd()) {
  const raw = execSync('git ls-files', { cwd: rootDir, encoding: 'utf8' }).trim();
  const files = raw ? raw.split(/\r?\n/).filter(Boolean) : [];
  const hits = [];
  let filesChecked = 0;

  for (const file of files) {
    if (/\.(png|jpg|jpeg|gif|webp|ico|woff2?|ttf|otf|pdf|zip)$/i.test(file)) continue;
    filesChecked += 1;
    const text = readFileSync(join(rootDir, file), 'utf8');
    hits.push(...scanText(text, file));
  }

  return { ok: hits.length === 0, mode: 'git-ls-files', filesChecked, violations: hits.length, hits };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const stagedMode = process.argv.includes('--staged') || process.argv.includes('--git');
  const report = stagedMode ? scanGitTracked(process.cwd()) : scanWorkspace(process.cwd());
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}
