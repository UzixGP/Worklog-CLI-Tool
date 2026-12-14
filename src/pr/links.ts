import type { Repo } from './repo.js';

/** https://host/owner/repo for a clone's origin (https or ssh remote), or null if it can't be worked out. */
export async function webUrl(repo: Repo): Promise<string | null> {
  const url = await repo.config('remote.origin.url');
  if (!url) return null;
  let m = url.match(/^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  m = url.match(/^(?:ssh:\/\/)?[^@]+@([^:/]+)[:/](.+?)(?:\.git)?\/?$/);
  if (m) return `https://${m[1]}/${m[2]}`;
  return null;
}

/**
 * "Open a pull request" link with the title and description already filled in
 * (GitHub and GitHub Enterprise compare page). The body is shortened to keep the URL usable.
 */
export function prefilledPrUrl(web: string, base: string, branch: string, title: string, body: string): string {
  const max = 6000;
  let text = body;
  const build = () =>
    `${web}/compare/${encodeURIComponent(base)}...${encodeURIComponent(branch)}?expand=1` +
    `&title=${encodeURIComponent(title)}&body=${encodeURIComponent(text)}`;
  let keep = body.length;
  while (build().length > max && keep > 0) {
    keep = Math.floor(keep * 0.8);
    text = `${body.slice(0, keep).trimEnd()}\n\n(description shortened; see the commit for the full list)`;
  }
  return build();
}
