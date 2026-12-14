// End-to-end test of `worklog pr` against throwaway repositories (no network).
// Run after `npm run build`: node --test test/
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_NOSYSTEM: '1', FORCE_COLOR: '0',
};
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: ENV, encoding: 'utf8' });
const write = (file, text) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
const worklog = (cwd, ...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, env: ENV, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, all: r.stdout + r.stderr };
};

/**
 * remote.git  the GitHub repo (bare), default branch main
 * clone       a clean clone of it, core.autocrlf=false
 * other       a second clone, playing a teammate / the merge button
 * local       the SFTP-style monorepo with main + work, the site under site/
 */
function scenario() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'worklog-pr-'));
  const remote = path.join(dir, 'remote.git');
  const seed = path.join(dir, 'seed');
  git(dir, 'init', '-q', '--bare', '-b', 'main', remote);
  git(dir, 'init', '-q', '-b', 'main', seed);
  git(seed, 'config', 'core.autocrlf', 'false');
  write(path.join(seed, 'app', 'a.txt'), 'one\r\ntwo\r\n');        // CRLF on GitHub
  write(path.join(seed, 'app', 'b.txt'), 'bee\n');
  write(path.join(seed, 'app', 'c.txt'), 'sea\n');
  git(seed, 'add', '-A'); git(seed, 'commit', '-q', '-m', 'initial');
  git(seed, 'remote', 'add', 'origin', remote); git(seed, 'push', '-q', 'origin', 'main');

  const clone = path.join(dir, 'clone');
  const other = path.join(dir, 'other');
  git(dir, 'clone', '-q', '-c', 'core.autocrlf=false', remote, clone);
  git(dir, 'clone', '-q', '-c', 'core.autocrlf=false', remote, other);

  const local = path.join(dir, 'local');
  git(dir, 'init', '-q', '-b', 'main', local);
  git(local, 'config', 'core.autocrlf', 'false');
  write(path.join(local, 'site', 'app', 'a.txt'), 'one\ntwo\n');    // server copy (same content, LF)
  write(path.join(local, 'site', 'app', 'b.txt'), 'bee\n');
  write(path.join(local, 'site', 'app', 'c.txt'), 'sea\n');
  git(local, 'add', '-A'); git(local, 'commit', '-q', '-m', 'SFTP sync: import site');
  git(local, 'checkout', '-q', '-b', 'work');

  // GitHub moves on: b.txt changed by a teammate, c.txt too.
  write(path.join(other, 'app', 'b.txt'), 'bee 2\n');
  write(path.join(other, 'app', 'c.txt'), 'sea (github)\n');
  git(other, 'commit', '-q', '-am', 'teammate'); git(other, 'push', '-q', 'origin', 'main');

  // Our own work: a.txt edited, d.txt new, c.txt edited differently.
  write(path.join(local, 'site', 'app', 'a.txt'), 'one\ntwo\nthree\n');
  write(path.join(local, 'site', 'app', 'd.txt'), 'new file\n');
  write(path.join(local, 'site', 'app', 'c.txt'), 'sea (local)\n');
  git(local, 'add', '-A'); git(local, 'commit', '-q', '-m', 'Add three to a, new d');

  write(path.join(local, 'worklog.config.json'), JSON.stringify({
    pr: { targets: [{ name: 'site', localDir: 'site/', clone: '../clone' }], branchPrefix: 'me/', titlePrefix: 'Me: ' },
  }));
  return { dir, remote, clone, other, local };
}

test('compare classifies every case, ignoring line endings', () => {
  const s = scenario();
  const r = worklog(s.local, 'pr', 'compare', '--json', '--all');
  assert.equal(r.code, 0, r.out);
  const byFile = Object.fromEntries(JSON.parse(r.out).map((x) => [x.repoPath, x.status]));
  assert.deepEqual(byFile, {
    'app/a.txt': 'local-newer',   // GitHub's CRLF a.txt == our older LF version
    'app/c.txt': 'both-changed',
    'app/d.txt': 'local-only',
  });
  const b = JSON.parse(worklog(s.local, 'pr', 'compare', '--json', 'site/app/b.txt').out)[0];
  assert.equal(b.status, 'github-newer');
});

test('prepare → push → status, keeping GitHub line endings, then a squash merge is recognised', () => {
  const s = scenario();
  const blocked = worklog(s.local, 'pr', 'prepare', 'site/app/a.txt', 'site/app/c.txt');
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.all, /both-changed/);

  const prep = worklog(s.local, 'pr', 'prepare', '--newer');
  assert.equal(prep.code, 0, prep.out);
  assert.match(prep.all, /checks passed/);
  assert.match(prep.all, /Nothing has been pushed/);
  const d = new Date();
  const branch = `me/${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  assert.equal(git(s.clone, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), branch);
  assert.equal(readFileSync(path.join(s.clone, 'app', 'a.txt'), 'utf8'), 'one\r\ntwo\r\nthree\r\n', 'GitHub file stays CRLF');
  assert.equal(readFileSync(path.join(s.clone, 'app', 'd.txt'), 'utf8'), 'new file\n', 'new file is LF');
  assert.equal(git(s.clone, 'log', '-1', '--format=%s').trim(), 'Me: changes ' + branch.slice(3) + ' (2 files)');
  assert.equal(git(s.remote, 'branch', '--list', branch).trim(), '', 'nothing pushed yet');

  assert.match(worklog(s.local, 'pr', 'status').out, /NOT PUSHED/);
  const push = worklog(s.local, 'pr', 'push', '--yes');
  assert.equal(push.code, 0, push.out);
  assert.notEqual(git(s.remote, 'branch', '--list', branch).trim(), '', 'branch is on the remote');
  assert.equal(git(s.remote, 'rev-parse', 'main').trim(), git(s.other, 'rev-parse', 'HEAD').trim(), 'main untouched');
  assert.match(worklog(s.local, 'pr', 'status').out, /PUSHED, not merged/);

  // Squash merge on "GitHub": a new commit on main with the branch's files.
  git(s.other, 'fetch', '-q', 'origin');
  git(s.other, 'checkout', '-q', `origin/${branch}`, '--', 'app/a.txt', 'app/d.txt');
  git(s.other, 'commit', '-q', '-m', 'squash (#1)'); git(s.other, 'push', '-q', 'origin', 'HEAD:main');
  assert.match(worklog(s.local, 'pr', 'status').out, /MERGED \(squash\/rebase\)/);
});

test('checks block secrets and never-upload files; push refuses', () => {
  const s = scenario();
  write(path.join(s.local, 'site', 'app', 'config.php'), '<?php $db_password = "hunter2-real";\n');
  write(path.join(s.local, 'site', 'app', 'debug.log'), 'log\n');
  git(s.local, 'add', '-A'); git(s.local, 'commit', '-q', '-m', 'Add config');
  const prep = worklog(s.local, 'pr', 'prepare', 'site/app/config.php', 'site/app/debug.log', '--branch', 'me/secret');
  assert.match(prep.all, /looks like a password assignment/);
  assert.match(prep.all, /never-upload list/);
  const push = worklog(s.local, 'pr', 'push', '--yes', '--branch', 'me/secret');
  assert.notEqual(push.code, 0);
  assert.match(push.all, /checks failed, nothing was pushed/);
  assert.equal(git(s.remote, 'branch', '--list', 'me/secret').trim(), '');
});

test('prepare refuses an existing branch unless --replace, and a dirty clone', () => {
  const s = scenario();
  assert.equal(worklog(s.local, 'pr', 'prepare', 'site/app/a.txt', '-b', 'me/x').code, 0);
  const again = worklog(s.local, 'pr', 'prepare', 'site/app/a.txt', '-b', 'me/x');
  assert.notEqual(again.code, 0);
  assert.match(again.all, /--replace/);
  assert.equal(worklog(s.local, 'pr', 'prepare', 'site/app/a.txt', '-b', 'me/x', '--replace').code, 0);
  write(path.join(s.clone, 'app', 'stray.txt'), 'x');
  const dirty = worklog(s.local, 'pr', 'prepare', 'site/app/a.txt', '-b', 'me/y');
  assert.notEqual(dirty.code, 0);
  assert.match(dirty.all, /uncommitted changes/);
});
