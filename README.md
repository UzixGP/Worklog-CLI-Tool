# WorkLog CLI

A standalone CLI that automates a Git-based workflow for codebases that live on a server you can only reach through **SFTP** — no `git pull`, no remote. It also generates daily work reports from your Git history, checks your uploads against the server, and turns your work into pull requests for the GitHub repositories your team keeps as the record.

Built with **TypeScript** and **Node.js**, designed to work with **any Git repository**.

## Table of Contents

- [The Problem](#the-problem)
- [The Workflow It Automates](#the-workflow-it-automates)
- [Requirements](#requirements)
- [Installation](#installation)
- [Command Reference](#command-reference)
  - [worklog sync](#worklog-sync-files)
  - [worklog commit](#worklog-commit-files--m-message)
  - [worklog discard](#worklog-discard-files)
  - [worklog report](#worklog-report)
  - [worklog today](#worklog-today)
  - [worklog status](#worklog-status)
  - [worklog verify](#worklog-verify-files)
  - [worklog pr](#worklog-pr--pull-requests-for-each-github-repo)
- [Configuration](#configuration)
- [A Typical Day](#a-typical-day)
- [How Sync Works Internally](#how-sync-works-internally)
- [Troubleshooting](#troubleshooting)
- [Architecture](#architecture)
- [Development](#development)
- [Roadmap](#roadmap)

## The Problem

You work on a codebase that lives on a server accessed only through SFTP. There is no Git remote, so `git pull` is impossible. When another developer changes a file on the server, you download it and overwrite your local copy — and without tooling you lose track of which files came from the server, which changes are yours, and what you actually did each day.

## The Workflow It Automates

The tool assumes two local branches:

| Branch | Purpose |
| --- | --- |
| `main` | A mirror of the server state. Every file downloaded from SFTP is committed here as a production snapshot (`SFTP sync: update account.cgi`). It is a *timeline of server versions*, not a deployment branch. Newer downloads overwrite older working copies; Git history preserves every previous version. |
| `work` | Your development branch. Every feature, fix, and enhancement lives here. It never loses your commits — server snapshots arrive via normal Git merges. |

When a teammate changes a file on the server, you download it via SFTP and overwrite your local copy.

- Use `worklog sync` for a normal server import. It records the snapshot on `main` and merges it into `work`, preserving your development changes.
- Use `worklog discard` when the file is already tracked, your committed changes are no longer wanted, and the newly downloaded server copy must replace the current version on `work`.

## Requirements

- Node.js **≥ 18**
- Git available on `PATH`
- A local Git repository with the two branches described above (default names `main` and `work`; both configurable)

## Installation

```bash
git clone <this-repo>
cd worklog
npm install
npm run build
npm link        # makes the `worklog` command available globally
```

To uninstall the global command: `npm unlink -g worklog`.

To run without linking:

```bash
node /path/to/worklog/dist/index.js <command>
```

For development without building:

```bash
npm run dev -- <command>
```

## Command Reference

Every command must be run from inside the target Git repository (any subdirectory works — the repo root is auto-detected). All commands exit with code `0` on success and `1` on failure, printing a human-readable error plus a recovery hint.

---

### `worklog sync <files...>`

Import newly downloaded SFTP file(s) into `main` and merge them into `work`.

**Usage:** copy the downloaded file over your local copy first, then:

```bash
worklog sync path/to/account.cgi
worklog sync file1.cgi file2.cgi          # multiple files → one commit each
```

**What it does, in order:**

1. Detects the repository and remembers your current branch.
2. Reads the downloaded file content into memory, then resets the file in the working tree (the content is safe in memory; this keeps the stash clean).
3. Stashes any other uncommitted changes (restored automatically at the end).
4. Switches to `main`, writes the file, stages it, and commits it as `SFTP sync: update <file>` — or `SFTP sync: add <file>` if the file is new to `main`. The commit body records the full repo-relative path.
5. Switches to `work` and merges `main` into it.
6. Restores the branch you started on, then pops the stash.

**Behaviors to know:**

- A file identical to what `main` already has is **skipped** with a warning (no empty commits).
- Each file gets its **own commit**, so `main` stays a clean per-file timeline.
- On a **merge conflict**, WorkLog stops on `work` with the conflict in place and prints exactly what to do (`git add <files> && git commit`, then `git stash pop` if it stashed). It never guesses at a resolution.
- Files outside the repository, or paths that can't be read, abort before anything is touched.

| Option | Effect |
| --- | --- |
| `--no-restore` | Stay on `work` after the merge instead of returning to the branch you started on. |

---

### `worklog commit [files...] -m "message"`

Stage files and create a development commit on `work`.

```bash
worklog commit lib/modules/catalog/brands.cgi -m "Fix brand URL generation"
worklog commit --all -m "Add crawlers for vendors 24, 489 and 106"
worklog commit -m "Commit whatever is already staged"
```

**Behaviors to know:**

- Refuses to run on any branch other than `work` (guard against polluting `main`).
- With file arguments: stages exactly those files.
- With `--all`: stages everything, including new and deleted files.
- With neither: commits whatever you already staged with `git add`.
- Fails with a clear message when nothing is staged or the message is empty.

| Option | Effect |
| --- | --- |
| `-m, --message <message>` | Commit message (**required**). |
| `-a, --all` | Stage all changes, including new and deleted files. |
| `--any-branch` | Allow committing on a branch other than `work`. |

---

### `worklog discard <files...>`

Accept newly downloaded SFTP file(s) as authoritative and replace their existing versions on `work`.

Use this when:

1. The file is already tracked by WorkLog.
2. You previously committed changes to it on `work`.
3. Those changes are no longer needed.
4. You downloaded a fresh server copy over the local file.
5. The downloaded copy must replace your previous development version exactly.

```bash
# First, download the current server copy over the local file.
worklog discard site/up/catalog.cgi

# Multiple already-tracked files are supported.
worklog discard up/catalog.cgi up/account.cgi
```

**What it does, in order:**

1. Requires the command to run from `work`.
2. Reads all downloaded file contents into memory and validates every path before changing anything.
3. Refuses files that are untracked or missing from `main`; new files must use `worklog sync`.
4. Removes the downloaded target files from the working tree while their bytes remain safe in memory.
5. Stashes any unrelated uncommitted work.
6. Switches to `main` and records each downloaded file as the latest `SFTP sync: update <file>` snapshot.
7. Switches to `work` and restores each target file from the new `main` snapshot.
8. Creates a replacement commit on `work` when its previous content differed.
9. Merges `main` into `work` and restores unrelated stashed changes.

The previous development commits remain in Git history. Their code is no longer present in the current file, but the history is not rewritten or deleted.

| Option | Effect |
| --- | --- |
| `-m, --message <message>` | Override the replacement commit message on `work`. The default is `Accept server version of <file>`. |

**Important:** download the server copy first. `discard` treats the file currently on disk as the authoritative server version.

Use `worklog sync` instead when importing a new file or when normal merging should preserve your development changes.

---

### `worklog report`

Generate a report of one day's work: development commits, files modified with line stats, production imports, and a summary.

```bash
worklog report                    # today, colored terminal output
worklog report --markdown         # Markdown to stdout
worklog report -o report.md       # write Markdown to a file
worklog report -d 2026-07-15      # a specific day
```

**How the numbers are computed:**

- **Development commits** — commits reachable from `work` but not `main` (`main..work`), authored on the report date, excluding merges and anything with the sync prefix. Merged-in snapshots never count as your work.
- **Files Modified** — the union of files touched by those commits, with summed `+added / -removed` line counts (binary files shown as `binary`).
- **Production Imports** — files named by that day's `SFTP sync:` commits on `main`.
- **Summary** — commit counts, files touched, total lines added/removed.

| Option | Effect |
| --- | --- |
| `-d, --date <date>` | Report date as `YYYY-MM-DD` (defaults to today). |
| `--markdown` | Print Markdown instead of colored terminal text. |
| `-o, --output <file>` | Write the Markdown report to a file. |

---

### `worklog today`

A quick dashboard for "where am I right now":

```text
Today — 2026-07-16
  Branch:        work
  Working tree:  1 modified
  Modified:      up/lib/modules/catalog/brands.cgi
  Stashes:       0
  Pending merge: work is up to date with main
  Last sync:     SFTP sync: add ufrm_file_edit.cgi (2 hours ago)
  Today so far:  3 dev commits, 2 imports
```

Shows: current branch, modified/staged/conflicted files, stash count, whether `main` has snapshots not yet merged into `work`, the most recent production sync, and today's commit counts.

---

### `worklog status`

A richer `git status` tailored to the snapshot workflow:

- Repository root and current branch
- Working tree breakdown (staged / new / modified / deleted / untracked / conflicted)
- Branch relationship in both directions — snapshots waiting to merge into `work`, and how many commits `work` is ahead of `main`
- Last production sync
- The five most recent commits on the current branch

---

### `worklog verify [files...]`

End-of-day upload check. Connects to the server over SFTP (read-only — it never uploads, deletes, or changes anything), asks for the password on the terminal, and compares each file from the day's development commits with the server copy. Line endings are ignored, since local copies are CRLF and FileZilla uploads text as LF.

```bash
worklog verify                      # today's commits
worklog verify -d 2026-10-23        # another day's commits, checked against the server now
worklog verify path/to/file.cgi     # only these files
worklog verify -s staging           # check another server from "servers"
```

Each file lands in one of these groups:

| Group | Meaning |
| --- | --- |
| Live | The server matches the latest commit on `work`. |
| Not uploaded | The server still matches the last SFTP snapshot on `main`. |
| Missing | Committed on `work`, absent from the server. |
| Different | Matches neither — someone else changed it, or a different file landed. Download and `worklog sync` before uploading over it. |

It also lists other files in the same server folders that were modified that day but are not in your commits (a wrong file picked in the upload dialog shows up here), and uncommitted local changes it could not check. Ends with the verified upload list, ready to paste. Exits `1` when anything needs attention.

Requires a `servers` (or single `sftp`) block in `worklog.config.json` (see [Configuration](#configuration)).

### `worklog pr` — pull requests for each GitHub repo

The server is the source of truth, but the team keeps a record on GitHub: one repository per site, reviewed through pull requests. `worklog pr` turns your committed work into those pull requests: **one branch, one commit and one pull request per repository**, built in clean clones of the GitHub repos so your local repository never needs a GitHub remote.

```bash
worklog pr compare                    # your files from the last 14 days vs GitHub
worklog pr prepare --newer            # branch + commit in each clone, then the checks (nothing pushed)
worklog pr push                       # re-check, confirm, push the branch, print prefilled PR links
worklog pr status                     # not pushed / pushed / merged / merged (squash)
```

**compare** classifies each file you committed (server imports are ignored) against the clone's base branch, with line endings ignored:

| Status | Meaning | Sent? |
| --- | --- | --- |
| `local-newer` | GitHub has an older version of your file | yes |
| `local-only` | Not on GitHub yet | yes, when it comes from your own commit |
| `github-newer` | Your copy is an older version of GitHub's | no: download the newer one first |
| `both-changed` | Each side changed since they last matched | no: merge by hand (or `--force`) |
| `same` | Identical apart from line endings | nothing to send |

Your repo and GitHub share no history, so "newer" is decided by content: if GitHub's current version appears anywhere in your history of that file, GitHub is behind you; if yours appears in GitHub's history, you are behind.

**prepare** `[files...]` (or `--newer` for everything compare marks ready):
- creates `<branchPrefix><date>` from `origin/<base>` in each clone (refuses if the branch is already on GitHub; `--replace` rebuilds an unpushed one);
- writes each file **from your last commit on `work`**, never from the working tree, with **GitHub's line endings for that file** (new files get `newFileEol`, binaries are copied byte for byte), so the diff shows only real changes;
- commits with the title (`--title`, default `<titlePrefix>changes <date> (N files)`) and an author from `pr.author`;
- writes a description: your `-m` / `--body-file` text plus one `## <commit subject>` section per fix, listing its files;
- runs the checks and prints the result. Nothing leaves your machine.

**Checks** (run by `prepare`, and again by `push`, which refuses on any error): only added or modified files (no deletes, no renames), exactly the planned files, at most `maxFiles`, nothing on the never-upload list (`.env`, `*.log`, keys, dumps, `.gitignore`, ... plus your own patterns), no secrets in added lines (private keys, cloud and GitHub tokens, hard-coded passwords, credentials in URLs). Diffs that are only line-ending noise are reported.

**push** asks for confirmation (or `--yes`), pushes only the prepared branch (never the base branch), and prints, for each repository, a link that opens GitHub's "new pull request" page with the title and description already filled in. Works with GitHub and GitHub Enterprise.

**status** reports each repository as `NOT PUSHED`, `PUSHED, not merged yet`, `MERGED`, or `MERGED (squash/rebase)` (recognised by the files themselves, since a squash merge creates a new commit).

Plans are kept in `.git/worklog/pr/` of your repository, so they are never committed or uploaded.

**Setup:** clone each GitHub repository once, with exact bytes:

```bash
git clone -c core.autocrlf=false https://github.com/you/site-a.git ../clones/site-a
```

then add a `pr` block to `worklog.config.json` (see [Configuration](#configuration)). `worklog pr` refuses a clone with `core.autocrlf` on, because its files would no longer be GitHub's bytes.

## Configuration

Defaults work out of the box. To override, drop a `worklog.config.json` in the **repository root** (of the repo you manage, not of WorkLog itself):

```json
{
  "mainBranch": "main",
  "workBranch": "work",
  "syncCommitPrefix": "SFTP sync:"
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `mainBranch` | `main` | Branch that mirrors the server (snapshot timeline). |
| `workBranch` | `work` | Your development branch. |
| `syncCommitPrefix` | `SFTP sync:` | Subject prefix that marks a commit as a production import. Reports use it to separate imports from development work. |
| `sftp` | _(none)_ | Server used by `worklog verify`: `host`, `port` (22), `username`, `remoteRoot` (server folder that matches the repo root), and optional `hostKey` (base64 key blob from FileZilla's `hostkeys.xml`; the connection is refused if the server presents a different key). Never put a password here — `verify` asks for it each run. |
| `servers` | _(none)_ | Several named servers in the same shape as `sftp`, e.g. `{"production": {...}, "staging": {...}}`. `worklog verify --server <name>` picks one; used instead of `sftp` when present. |
| `defaultServer` | first in `servers` | Server name that `worklog verify` checks when `--server` is not given. |
| `localOnly` | `.gitignore`, `.gitattributes`, `worklog.config.json`, `CLAUDE.md`, `.claude/` | Repo-relative files that are never uploaded. `worklog verify` leaves them out of the day's check (and says so in one dim line); files you name on the command line are still checked. An entry ending in `/` covers a whole folder. Setting this key replaces the default list. |

| `pr` | _(none)_ | Settings for `worklog pr`, below. |

`pr` block:

```json
{
  "pr": {
    "targets": [
      { "name": "site-a", "localDir": "site-a.com/", "clone": "../clones/site-a" },
      { "name": "site-b", "localDir": "site-b.com/", "clone": "../clones/site-b", "baseBranch": "master" }
    ],
    "branchPrefix": "yourname/",
    "titlePrefix": "Yourname: ",
    "maxFiles": 20,
    "neverUpload": ["*.ini", "config/local.*"],
    "author": { "name": "Your Name", "email": "you@example.com" }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `targets[].name` | — | Short name for output and `--target`. |
| `targets[].localDir` | — | Folder of your repository that maps to the GitHub repo's root (`""` = the whole repository). `site-a.com/app/x.php` is sent as `app/x.php`. |
| `targets[].clone` | — | Path to the clean clone (absolute, or relative to your repository root). |
| `targets[].baseBranch` | the clone's `origin/HEAD`, else `main` | Branch pull requests go into. |
| `branchPrefix` | `""` | Put before the date in branch names, so yours never collide with a teammate's. |
| `titlePrefix` | `""` | Put before the default title. |
| `maxFiles` | `20` | Most files per pull request; split bigger days with `--branch`. |
| `neverUpload` | built-in list | Extra `*` patterns (path or file name) that are never sent. |
| `author` | the clone's git config | Author of the pull request commits. |
| `newFileEol` | `lf` | Line ending for files that are new on GitHub. |

Any key may be omitted; missing keys fall back to defaults. A malformed file is reported as an error rather than silently ignored.

## A Typical Day

```bash
# Morning: a teammate changed account.cgi on the server.
# Download it via SFTP over your local copy, then:
worklog sync up/lib/modules/catalog/account.cgi

# Work on a fix:
vim up/lib/modules/catalog/brands.cgi
worklog commit up/lib/modules/catalog/brands.cgi -m "Fix brand URL generation"

# Later, your committed catalog.cgi changes are no longer needed.
# Download the newest server copy over the local file, then:
worklog discard up/catalog.cgi

# catalog.cgi on main and work now contains the downloaded server version.
# Begin the new work from that clean server copy:
vim up/catalog.cgi

# Check where things stand:
worklog today

# End of day, after uploading with FileZilla:
worklog verify
worklog report -o "reports/$(date +%F).md"

# Record the day on GitHub:
worklog pr compare
worklog pr prepare --newer -m "Fixes from support tickets"
worklog pr push                     # then open the printed links
worklog pr status                   # the next morning: merged?
```

## How Sync Works Internally

The order of operations is designed so nothing is ever lost:

1. **Content first.** The downloaded file bytes are read into memory before any Git operation.
2. **Clean tree.** The downloaded copy is removed from the working tree (tracked files are reset to HEAD, new files deleted) — it lives in memory now. This guarantees the auto-stash never contains the synced file, which would otherwise make `git stash pop` fail after the merge reintroduces it.
3. **Stash.** If anything else is uncommitted, it is stashed (including untracked files).
4. **Snapshot.** On `main`: write bytes, stage, commit with the standardized message. Identical content → skip.
5. **Merge.** On `work`: `git merge main`. Conflicts stop the process with instructions; your stash is preserved and you are told so.
6. **Restore.** Original branch checked out (unless `--no-restore`), stash popped.

If anything fails mid-flight while changes are stashed, WorkLog tells you the stash exists and how to recover it (`git stash pop`).

## Troubleshooting

| Symptom | Cause / Fix |
| --- | --- |
| `Not inside a Git repository.` | Run the command from within the repo you manage. |
| `Branch "main" does not exist…` | Create the two branches, or point `worklog.config.json` at the names you use. |
| `…is identical to the version already on main — skipped` | The downloaded file matches the latest snapshot; nothing to import. Not an error. |
| `Merge produced conflicts` | Resolve the listed files, `git add` them, `git commit`. If WorkLog stashed changes, `git stash pop` afterwards. |
| `You are on "X" but development commits belong on "work".` | `git checkout work` first, or pass `--any-branch` if you really mean it. |
| `Nothing staged to commit.` | Pass file paths, use `--all`, or `git add` something first. |
| `…is not already tracked on work.` | This command only replaces existing tracked files. Use `worklog sync <path>` for a new file. |
| `…does not exist on main.` | There is no existing server snapshot for that file. Import it first with `worklog sync <path>`. |
| `You are on "X" but discard must run from "work".` | Run `git checkout work`, then run `worklog discard` again. |
| Stash didn't pop automatically | Run `git stash list` then `git stash pop` and resolve any conflicts; nothing is lost — the stash stays until popped successfully. |

## Architecture

```text
src/
  index.ts        CLI entry point (commander)
  commands/       One module per command (sync, commit, discard, report, today, status, verify, pr)
  git/            GitService — all Git access isolated behind one class (simple-git)
  pr/             worklog pr: Repo (byte-exact git runner for clones), compare, line endings, checks, plans, links
  sftp/           Read-only SFTP mirror used by verify
  report/         Report data collection + terminal/Markdown renderers
  config/         Config file loading with defaults
  utils/          Logger, error type, date helpers, repo-relative path helper
  types/          Shared interfaces (CommitInfo, FileChange, ReportData)
```

Design rules:

- Commands never call Git directly — everything goes through `GitService`, so swapping the Git backend or adding commands stays cheap.
- Report **data** (`buildReport`) is built separately from report **rendering** (`renderTerminal`, `renderMarkdown`), so new output formats (HTML, PDF, AI summaries) plug in as renderers without touching collection logic.
- Expected failures raise `WorklogError` with a message and a recovery hint; the shared `runAction` wrapper renders them cleanly and sets the exit code.

## Development

```bash
npm install
npm run dev -- report        # run from source via tsx
npm run typecheck            # tsc --noEmit
npm run build                # compile to dist/
npm test                     # build, then end-to-end tests of worklog pr in throwaway repos
```

The tests create a bare "GitHub" repository, two clones and an SFTP-style local repository in a temp folder, and cover every compare status, line-ending preservation, push, squash-merge detection, and the blocking checks. No network is used.

An `AI_GUIDE.md` in this repository documents the tool for AI assistants that operate it on the user's behalf.

## Roadmap

- [ ] Exact diffs per commit in reports
- [ ] AI-generated summaries of the day's work
- [ ] HTML / PDF export
- [ ] Jira-friendly report format
- [ ] Automatic changelog generation
- [ ] Searchable history and file history explorer
- [ ] Web dashboard, commit analytics, productivity metrics

## License

MIT
