import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
  const prNum = /^refs\/pull\/(\d+)\//.exec(process.env.GITHUB_REF || '')?.[1];
  if (prNum) console.log(`CI Context: PR #${prNum} branch=${process.env.GITHUB_HEAD_REF || ''}`);
}
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
assert.ok(files.length, 'No tracked files');
const forbidden = /(^|\/)(data|backups|node_modules|dist|\.tmp|\.cache|repository-records)(\/|$)|(^|\/)(feishu|gateway|processing)\.json$|\.(db(?:-[^/]*)?|sqlite3?(?:-[^/]*)?|pem|key|p12|pfx|log|zip|tar\.gz)$|(^|\/)\.env(?:\.(?!example$).*)?$/;
const rules = [
  ['private-key', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
  ['provider-token', /\bsk-(?:ant-)?[A-Za-z0-9_-]{30,}\b/],
  ['credential-url', /https?:\/\/[^\s/@:]+:[^\s/@]+@/],
];
const problems = [];
for (const file of files) {
  if (forbidden.test(file)) problems.push(file + ': runtime or credential file is tracked');
  const bytes = readFileSync(resolve(root, file));
  if (bytes.subarray(0, 16).toString().startsWith('SQLite format 3')) problems.push(file + ': SQLite content');
  if (bytes.includes(0)) continue;
  const text = bytes.toString('utf8');
  for (const [name, rule] of rules) if (rule.test(text)) problems.push(file + ': possible ' + name);
}
for (const file of ['README.md', 'CONTRIBUTING.md', 'docs/github-maintenance.md']) {
  const text = readFileSync(resolve(root, file), 'utf8');
  for (const match of text.matchAll(/\]\(([^)]+)\)/g)) {
    const target = match[1].split('#')[0];
    if (!target || /^[a-z]+:/i.test(target)) continue;
    if (!existsSync(resolve(root, dirname(file), target))) problems.push(file + ': missing link ' + target);
  }
}
if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
console.log(JSON.stringify({ trackedFiles: files.length, runtimeFilesExcluded: true, tokenPatternsChecked: rules.length, documentationLinks: 'ok' }));
