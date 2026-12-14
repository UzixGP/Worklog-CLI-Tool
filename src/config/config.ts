import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { WorklogError } from '../utils/errors.js';

export interface WorklogConfig {
  /** Branch that mirrors the server state (SFTP snapshots). */
  mainBranch: string;
  /** Branch that holds your own development commits. */
  workBranch: string;
  /** Subject prefix used for production import commits. */
  syncCommitPrefix: string;
  /** Server that mirrors the repo, used by `worklog verify`. Optional (single-server form). */
  sftp?: SftpConfig;
  /**
   * Named servers for `worklog verify --server <name>` (e.g. "production", "staging").
   * Used instead of `sftp` when present.
   */
  servers?: Record<string, SftpConfig>;
  /** Server name from `servers` used when `--server` is not given. Defaults to the first one. */
  defaultServer?: string;
  /**
   * Repo-relative files that only exist for the local repository and are never
   * uploaded (e.g. .gitignore). `worklog verify` leaves them out of the day's
   * check. An entry ending in "/" matches everything under that folder.
   */
  localOnly: string[];
  /** Settings for `worklog pr`: which local folders go to which GitHub clone. Optional. */
  pr?: PrConfig;
}

/** One local folder that is published as its own GitHub repository. */
export interface PrTarget {
  /** Short name used in output and with --target. */
  name: string;
  /** Repo-relative folder whose files map to the clone's root ("" or "." = the whole repository). */
  localDir: string;
  /** Path to a clean clone of the GitHub repo (absolute, or relative to the repo root). */
  clone: string;
  /** Branch pull requests go into. Defaults to the clone's origin HEAD, else "main". */
  baseBranch?: string;
}

export interface PrConfig {
  targets: PrTarget[];
  /** Prefix for branch names, e.g. "yourname/". The date is appended. */
  branchPrefix?: string;
  /** Prefix for pull request titles, e.g. "Yourname: ". */
  titlePrefix?: string;
  /** Most files allowed in one pull request (default 20). */
  maxFiles?: number;
  /** Patterns of files that must never be published ("*" wildcard; matched against the path and the file name). */
  neverUpload?: string[];
  /** Author for the pull request commits; defaults to the clone's own git config. */
  author?: { name: string; email: string };
  /** Line ending for files that are new on GitHub (default "lf"). */
  newFileEol?: 'lf' | 'crlf';
}

export interface SftpConfig {
  host: string;
  /** Defaults to 22. */
  port?: number;
  username: string;
  /** Server folder that corresponds to the repository root. */
  remoteRoot: string;
  /**
   * Base64 public key blob of the server, as FileZilla stores it in
   * hostkeys.xml. When set, the connection is refused if the server differs.
   */
  hostKey?: string;
}

export const DEFAULT_CONFIG: WorklogConfig = {
  mainBranch: 'main',
  workBranch: 'work',
  syncCommitPrefix: 'SFTP sync:',
  localOnly: ['.gitignore', '.gitattributes', 'worklog.config.json', 'CLAUDE.md', '.claude/'],
};

const CONFIG_FILENAME = 'worklog.config.json';

/**
 * Load worklog.config.json from the repository root, falling back to
 * defaults for any missing key. A missing file is fine; a broken one is not.
 */
export async function loadConfig(repoRoot: string): Promise<WorklogConfig> {
  const configPath = join(repoRoot, CONFIG_FILENAME);
  let raw: string;
  try {
    raw = await readFile(configPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ...DEFAULT_CONFIG };
    }
    throw err;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<WorklogConfig>;
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch (err) {
    throw new WorklogError(
      `Could not parse ${CONFIG_FILENAME}: ${(err as Error).message}`,
      `Fix or delete ${configPath}`,
    );
  }
}

/**
 * Pick the SFTP server for `worklog verify`: the named one from `servers`, else
 * `defaultServer`, else the first in `servers`, else the legacy single `sftp` block.
 */
export function resolveServer(
  config: WorklogConfig,
  name?: string,
): { name: string; sftp: SftpConfig } {
  const servers = config.servers ?? {};
  const names = Object.keys(servers);
  if (name) {
    const sftp = servers[name] ?? (name === 'sftp' ? config.sftp : undefined);
    if (!sftp) {
      throw new WorklogError(
        `No server named "${name}" in ${CONFIG_FILENAME}.`,
        names.length > 0 ? `Known servers: ${names.join(', ')}` : 'Add a "servers" block to the config.',
      );
    }
    return { name, sftp };
  }
  if (names.length > 0) {
    const def = config.defaultServer;
    const pick = def !== undefined && servers[def] ? def : (names[0] as string);
    return { name: pick, sftp: servers[pick] as SftpConfig };
  }
  if (config.sftp) return { name: 'sftp', sftp: config.sftp };
  throw new WorklogError(
    `No "servers" or "sftp" settings in ${CONFIG_FILENAME}.`,
    'Add {"servers": {"name": {"host": "...", "username": "...", "remoteRoot": "/server/folder/for/repo/root"}}} to the config in the repo root.',
  );
}
