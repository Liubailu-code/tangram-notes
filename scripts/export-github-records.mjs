// Read-only GitHub export. Requires gh auth login; never creates reviews/comments/runs.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { repo: { type: 'string' }, out: { type: 'string' }, logs: { type: 'boolean', default: false } } });
const gh = process.env.GH_BIN || 'gh';
function command(args) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return execFileSync(gh, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) {
      if (attempt === 2) throw new Error('GitHub CLI request failed: ' + args.slice(0, 2).join(' ') + '. Check authentication and repository access.', { cause: error });
      console.error('Retrying read-only GitHub request: ' + args.slice(0, 2).join(' '));
    }
  }
}

const repo = values.repo || command(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']).trim();
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error('Expected --repo owner/name');
const output = resolve(values.out || join('repository-records', new Date().toISOString().replaceAll(':', '-')));
mkdirSync(output, { recursive: true });
const manifest = {
  schemaVersion: 1, repository: repo, generatedAt: new Date().toISOString(), completed: false,
  source: 'GitHub REST API through authenticated gh; read-only export',
  interpretation: 'provenance:import labels identify retrospective source imports. Git/CI timestamps are actual. Empty review arrays mean no review, not approval. This is not a complete multi-author collaboration dataset.',
  resources: [],
};
function save(file, data) {
  const target = join(output, file); mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, JSON.stringify(data, null, 2) + '\n');
  if (file !== 'manifest.json') { manifest.resources.push({ file, count: Array.isArray(data) ? data.length : 1 }); writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n'); }
  return data;
}
function saveLog(file, text) {
  const target = join(output, file); mkdirSync(resolve(target, '..'), { recursive: true });
  writeFileSync(target, text);
  manifest.resources.push({ file, kind: 'workflow-log', bytes: Buffer.byteLength(text) });
  writeFileSync(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
}
function one(endpoint) { return JSON.parse(command(['api', endpoint])); }
function pages(endpoint, field) {
  const list = JSON.parse(command(['api', endpoint, '--paginate', '--slurp']));
  return list.flatMap(page => field ? page[field] || [] : page);
}
const api = 'repos/' + repo;
save('manifest.json', manifest);
const metadata = save('repository.json', one(api));
save('labels.json', pages(api + '/labels?per_page=100'));
save('milestones.json', pages(api + '/milestones?state=all&per_page=100'));
const allIssues = pages(api + '/issues?state=all&per_page=100');
const issues = save('issues.json', allIssues.filter(issue => !issue.pull_request));
for (const issue of issues) {
  save('issues/' + issue.number + '/timeline.json', pages(api + '/issues/' + issue.number + '/timeline?per_page=100'));
  save('issues/' + issue.number + '/comments.json', pages(api + '/issues/' + issue.number + '/comments?per_page=100'));
}
const pulls = save('pull-requests.json', pages(api + '/pulls?state=all&per_page=100'));
const heads = new Set();
for (const pull of pulls) {
  const prefix = 'pull-requests/' + pull.number + '/';
  const detail = save(prefix + 'pull.json', one(api + '/pulls/' + pull.number)); heads.add(detail.head.sha);
  save(prefix + 'commits.json', pages(api + '/pulls/' + pull.number + '/commits?per_page=100'));
  save(prefix + 'files.json', pages(api + '/pulls/' + pull.number + '/files?per_page=100'));
  save(prefix + 'reviews.json', pages(api + '/pulls/' + pull.number + '/reviews?per_page=100'));
  save(prefix + 'review-comments.json', pages(api + '/pulls/' + pull.number + '/comments?per_page=100'));
  save(prefix + 'comments.json', pages(api + '/issues/' + pull.number + '/comments?per_page=100'));
  save(prefix + 'timeline.json', pages(api + '/issues/' + pull.number + '/timeline?per_page=100'));
}
const commits = save('commits.json', pages(api + '/commits?sha=' + encodeURIComponent(metadata.default_branch) + '&per_page=100'));
if (commits[0]) heads.add(commits[0].sha);
for (const sha of heads) {
  save('checks/' + sha + '/runs.json', pages(api + '/commits/' + sha + '/check-runs?per_page=100', 'check_runs'));
  save('checks/' + sha + '/statuses.json', pages(api + '/commits/' + sha + '/statuses?per_page=100'));
}
const runs = save('workflow-runs.json', pages(api + '/actions/runs?per_page=100', 'workflow_runs'));
for (const run of runs) {
  save('workflow-runs/' + run.id + '/jobs.json', pages(api + '/actions/runs/' + run.id + '/jobs?filter=all&per_page=100', 'jobs'));
  if (values.logs && run.status === 'completed') saveLog('workflow-runs/' + run.id + '/logs.txt', command(['run', 'view', String(run.id), '--repo', repo, '--log']));
}
manifest.logsRequested = values.logs;
manifest.pendingLogRuns = values.logs ? runs.filter(run => run.status !== 'completed').map(run => run.id) : [];
manifest.completed = true; manifest.finishedAt = new Date().toISOString();
manifest.summary = { issues: issues.length, pullRequests: pulls.length, defaultBranchCommits: commits.length, workflowRuns: runs.length, resources: manifest.resources.length };
save('manifest.json', manifest);
console.log(JSON.stringify({ output, ...manifest.summary, completed: true }));
