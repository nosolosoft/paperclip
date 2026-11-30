export type RepoUrlIdentity = { host: string; owner: string; repo: string };

const OWNER_REPO_PATH = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;
const SCP_LIKE = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9.-]+):(?!\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/;

function identity(host: string, owner: string | undefined, repo: string | undefined): RepoUrlIdentity | null {
  if (!host || !owner || !repo) return null;
  return { host: host.toLowerCase(), owner, repo };
}

/**
 * Parses `https://host/owner/repo(.git)(/)`, `ssh://[user@]host[:port]/owner/repo(.git)`
 * and scp-like `[user@]host:owner/repo(.git)` into one identity. The host is
 * case-insensitive; owner and repository keep their case as Git stores them.
 */
export function parseRepoUrlIdentity(url: string): RepoUrlIdentity | null {
  const value = url.trim();
  if (!value) return null;
  const scp = SCP_LIKE.exec(value);
  if (scp) return identity(scp[1]!, scp[2], scp[3]);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.search || parsed.hash) return null;
  if (parsed.protocol === "https:" || parsed.protocol === "http:") {
    if (parsed.username || parsed.password) return null;
  } else if (parsed.protocol !== "ssh:") {
    return null;
  }
  const match = OWNER_REPO_PATH.exec(parsed.pathname);
  return match ? identity(parsed.hostname, match[1], match[2]) : null;
}

/** Same repository written in any supported form; unparseable values compare as trimmed text. */
export function sameRepoUrl(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = a?.trim();
  const right = b?.trim();
  if (!left || !right) return false;
  const leftIdentity = parseRepoUrlIdentity(left);
  const rightIdentity = parseRepoUrlIdentity(right);
  if (leftIdentity && rightIdentity) {
    return leftIdentity.host === rightIdentity.host
      && leftIdentity.owner === rightIdentity.owner
      && leftIdentity.repo === rightIdentity.repo;
  }
  return left === right;
}
