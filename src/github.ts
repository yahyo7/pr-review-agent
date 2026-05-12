import { Octokit } from "@octokit/rest";
import type { PRContext, PRFile } from "./types.js";

export class GitHubFetchError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "GitHubFetchError";
  }
}

function translateOctokitError(err: unknown, context: string): GitHubFetchError {
  const status = (err as { status?: number }).status;
  const msg = (err as Error).message;
  switch (status) {
    case 401:
      return new GitHubFetchError(
        `Unauthorized while ${context}. Check that GITHUB_TOKEN is valid and not expired.`,
        401,
      );
    case 403:
      return new GitHubFetchError(
        `Forbidden while ${context}. Token may lack scopes (need: Pull requests read/write, Contents read, Metadata read).`,
        403,
      );
    case 404:
      return new GitHubFetchError(
        `Not found while ${context}. Verify the PR URL and that the token has access to the repository.`,
        404,
      );
    default:
      return new GitHubFetchError(`GitHub API error while ${context} (status=${status ?? "unknown"}): ${msg}`, status);
  }
}

export function getOctokit(): Octokit {
  const token = process.env.GITHUB_TOKEN;
  if (!token) {
    throw new Error("GITHUB_TOKEN is not set. Add it to your .env file.");
  }
  return new Octokit({ auth: token, userAgent: "pr-review-agent/0.1" });
}

export type ParsedPrUrl = { owner: string; repo: string; number: number };

export function parsePrUrl(input: string): ParsedPrUrl {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error(`Invalid PR URL: ${input}`);
  }
  if (url.hostname !== "github.com") {
    throw new Error(`Only github.com URLs are supported. Got: ${url.hostname}`);
  }
  const match = url.pathname.match(/^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?$/);
  if (!match) {
    throw new Error(`URL does not look like a PR: ${input}`);
  }
  const [, owner, repo, num] = match;
  return { owner: owner!, repo: repo!, number: Number(num) };
}

export async function fetchPR(octokit: Octokit, parsed: ParsedPrUrl): Promise<PRContext> {
  const { owner, repo, number } = parsed;

  let pr;
  try {
    ({ data: pr } = await octokit.pulls.get({ owner, repo, pull_number: number }));
  } catch (err) {
    throw translateOctokitError(err, `fetching PR ${owner}/${repo}#${number}`);
  }

  let files;
  try {
    files = await octokit.paginate(octokit.pulls.listFiles, {
      owner,
      repo,
      pull_number: number,
      per_page: 100,
    });
  } catch (err) {
    throw translateOctokitError(err, `listing files for PR ${owner}/${repo}#${number}`);
  }

  const author = pr.user?.login ?? "";

  let collaborators: string[] = [];
  try {
    const collabs = await octokit.paginate(octokit.repos.listCollaborators, {
      owner,
      repo,
      affiliation: "all",
      per_page: 100,
    });
    collaborators = collabs.map((c) => c.login).filter((login) => login && login !== author);
  } catch (err) {
    // Public-repo, low-permission tokens often can't list collaborators.
    // Fall back to the repo owner as the only possible reviewer.
    process.stderr.write(
      `[github] could not list collaborators (${(err as Error).message}). Falling back to repo owner.\n`,
    );
    if (owner !== author) collaborators = [owner];
  }

  const prFiles: PRFile[] = files.map((f) => ({
    filename: f.filename,
    status: f.status as PRFile["status"],
    additions: f.additions,
    deletions: f.deletions,
    patch: f.patch ?? null,
  }));

  return {
    owner,
    repo,
    number,
    title: pr.title,
    body: pr.body,
    author,
    state: pr.state as "open" | "closed",
    merged: pr.merged ?? false,
    baseBranch: pr.base.ref,
    headBranch: pr.head.ref,
    additions: pr.additions ?? 0,
    deletions: pr.deletions ?? 0,
    changedFiles: pr.changed_files ?? prFiles.length,
    files: prFiles,
    collaborators,
  };
}
