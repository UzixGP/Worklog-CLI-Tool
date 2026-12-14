import { realpathSync } from 'node:fs';
import path from 'node:path';
import { WorklogError } from './errors.js';

/**
 * Canonical form of a path: symlinks resolved and, on Windows, 8.3 short names
 * (C:\Users\ABCDEF~1) expanded, so two spellings of one folder compare equal.
 * A path that does not exist yet is resolved through its nearest existing parent.
 */
function canonical(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(canonical(parent), path.basename(p));
  }
}

/** Convert an absolute or relative input path into a repo-relative Git path. */
export function toRepoRelative(file: string, root: string): string {
  const abs = canonical(path.resolve(process.cwd(), file));
  const rel = path.relative(canonical(root), abs).split(path.sep).join('/');

  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new WorklogError(`${file} is outside the repository (${root}).`);
  }

  return rel;
}
