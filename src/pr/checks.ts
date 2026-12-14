import type { ResolvedTarget } from './repo.js';

export const DEFAULT_NEVER_UPLOAD = [
  '.gitignore', '.gitattributes', '.env', '.env.*', '*.log', '*.bak', '*.bak*', '*.tmp', '*.swp',
  '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', '*.sql', '*.dump', 'worklog.config.json', 'node_modules/*', '.claude/*',
];

/** Common secret shapes, checked against the lines a pull request adds. */
const SECRET_PATTERNS: Array<[string, RegExp]> = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
  ['Stripe live key', /\b[rs]k_live_[A-Za-z0-9]{16,}\b/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['password assignment', /[\w$-]*(pass(word|wd)?|pwd|secret|api_?key|token)[\w-]*["']?\s*(=>|:|=)\s*["'][^"'\s$%{}<>]{6,}["']/i],
  ['credentials in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s:@]{4,}@/i],
];

/** "*" wildcard pattern, matched against the whole path and against the file name. */
export function matchesPattern(relPath: string, pattern: string): boolean {
  const re = new RegExp(`^${pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');
  const name = relPath.split('/').pop() ?? relPath;
  return re.test(relPath) || re.test(name);
}

export interface CheckResult {
  /** Problems that block a push. */
  errors: string[];
  /** Things worth a look that do not block. */
  notes: string[];
  insertions: number;
  deletions: number;
}

/** Everything a pull request branch must satisfy before it is pushed. */
export async function checkBranch(
  t: ResolvedTarget,
  base: string,
  branch: string,
  planFiles: string[],
  opts: { maxFiles: number; neverUpload: string[] },
): Promise<CheckResult> {
  const errors: string[] = [];
  const notes: string[] = [];
  const range = `origin/${base}..${branch}`;

  if (['main', 'master', base].includes(branch)) errors.push(`branch "${branch}" is a base branch; pull requests need their own branch`);

  const status = await t.repo.git(['diff', '--name-status', '--no-renames', `origin/${base}`, branch]);
  const changed = new Map<string, string>();
  for (const line of status.split('\n').filter(Boolean)) {
    const [code = '', file = ''] = line.split('\t');
    changed.set(file, code);
  }
  for (const [file, code] of changed) {
    if (code !== 'A' && code !== 'M') errors.push(`${file}: status ${code} (only added or modified files are allowed; no deletes)`);
    if (!planFiles.includes(file)) errors.push(`${file}: changed on the branch but not in the plan`);
  }
  const unchanged = planFiles.filter((f) => !changed.has(f));
  if (unchanged.length) notes.push(`already identical on ${base}, nothing to send: ${unchanged.join(', ')}`);
  if (changed.size > opts.maxFiles) errors.push(`${changed.size} files; the limit is ${opts.maxFiles} per pull request (split it with --branch)`);
  if (changed.size === 0) errors.push('the branch changes nothing');

  for (const file of changed.keys()) {
    const hit = opts.neverUpload.find((p) => matchesPattern(file, p));
    if (hit) errors.push(`${file}: on the never-upload list (${hit})`);
  }

  const diff = await t.repo.git(['diff', '-U0', '--no-color', range]);
  let current = '';
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) current = line.slice(6);
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      for (const [label, re] of SECRET_PATTERNS) if (re.test(line)) errors.push(`${current}: added line looks like a ${label}`);
    }
  }

  // Line-ending noise: a diff that shrinks a lot when CR is ignored rewrote line endings.
  const stats = await numstat(t, range, false);
  const statsNoCr = await numstat(t, range, true);
  let insertions = 0;
  let deletions = 0;
  for (const [file, s] of stats) {
    insertions += s.ins;
    deletions += s.del;
    const n = statsNoCr.get(file);
    const noise = n ? s.ins + s.del - (n.ins + n.del) : 0;
    if (noise > 2) notes.push(`${file}: ${noise} changed lines differ only in line endings`);
  }
  return { errors: [...new Set(errors)], notes, insertions, deletions };
}

async function numstat(t: ResolvedTarget, range: string, ignoreCr: boolean): Promise<Map<string, { ins: number; del: number }>> {
  const args = ['diff', '--numstat', '--no-renames', range];
  if (ignoreCr) args.splice(1, 0, '--ignore-cr-at-eol');
  const out = await t.repo.git(args);
  const map = new Map<string, { ins: number; del: number }>();
  for (const line of out.split('\n').filter(Boolean)) {
    const [ins = '0', del = '0', file = ''] = line.split('\t');
    map.set(file, { ins: ins === '-' ? 0 : Number(ins), del: del === '-' ? 0 : Number(del) });
  }
  return map;
}
