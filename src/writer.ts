import type { Octokit } from "@octokit/rest";
import type { Action, Finding, PRContext, ReviewerBrief } from "./types.js";

const AGENT_SIGNATURE = "\n\n---\n_Posted by **pr-review-agent** (LLM-assisted review)._";

export async function executeAction(
  octokit: Octokit,
  ctx: PRContext,
  action: Action,
): Promise<void> {
  if (action.kind === "approve") {
    await postApproveReview(octokit, ctx, action.summary);
    return;
  }
  await postEscalateReview(octokit, ctx, action);
  if (action.reviewers.length > 0) {
    await requestReviewers(octokit, ctx, action.reviewers);
    await postReviewerBriefs(octokit, ctx, action.reviewers);
  }
}

async function postApproveReview(octokit: Octokit, ctx: PRContext, summary: string): Promise<void> {
  const body = `### ✅ Auto-approved\n\n${summary}${AGENT_SIGNATURE}`;
  await octokit.pulls.createReview({
    owner: ctx.owner,
    repo: ctx.repo,
    pull_number: ctx.number,
    event: "APPROVE",
    body,
  });
  process.stderr.write(`[writer] posted APPROVE review on #${ctx.number}\n`);
}

async function postEscalateReview(
  octokit: Octokit,
  ctx: PRContext,
  action: Extract<Action, { kind: "escalate" }>,
): Promise<void> {
  const inlineFindings = action.findings.filter((f): f is Finding & { line: number } => f.line !== null);
  const fileLevelFindings = action.findings.filter((f) => f.line === null);

  const inlineComments = inlineFindings.map((f) => ({
    path: f.file,
    line: f.line,
    side: "RIGHT" as const,
    body: renderFindingBody(f),
  }));

  const body = renderEscalateBody(action.summary, fileLevelFindings, action.reviewers);

  try {
    await octokit.pulls.createReview({
      owner: ctx.owner,
      repo: ctx.repo,
      pull_number: ctx.number,
      event: "COMMENT",
      body,
      comments: inlineComments,
    });
    process.stderr.write(
      `[writer] posted COMMENT review on #${ctx.number} (${inlineComments.length} inline, ${fileLevelFindings.length} file-level)\n`,
    );
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status !== 422) throw err;
    process.stderr.write(
      `[writer] inline comments rejected by GitHub (likely line outside diff). Falling back to body-only review.\n`,
    );
    const fallbackBody = renderEscalateBody(action.summary, action.findings, action.reviewers);
    await octokit.pulls.createReview({
      owner: ctx.owner,
      repo: ctx.repo,
      pull_number: ctx.number,
      event: "COMMENT",
      body: fallbackBody,
    });
    process.stderr.write(`[writer] fallback review posted on #${ctx.number}\n`);
  }
}

async function requestReviewers(
  octokit: Octokit,
  ctx: PRContext,
  reviewers: ReviewerBrief[],
): Promise<void> {
  const usernames = reviewers.map((r) => r.username);
  try {
    await octokit.pulls.requestReviewers({
      owner: ctx.owner,
      repo: ctx.repo,
      pull_number: ctx.number,
      reviewers: usernames,
    });
    process.stderr.write(`[writer] requested reviewers: ${usernames.join(", ")}\n`);
  } catch (err) {
    const status = (err as { status?: number }).status;
    const msg = (err as Error).message;
    process.stderr.write(`[writer] failed to request reviewers (status=${status}): ${msg}\n`);
  }
}

async function postReviewerBriefs(
  octokit: Octokit,
  ctx: PRContext,
  reviewers: ReviewerBrief[],
): Promise<void> {
  for (const r of reviewers) {
    const body = `@${r.username} ${r.reason}${AGENT_SIGNATURE}`;
    await octokit.issues.createComment({
      owner: ctx.owner,
      repo: ctx.repo,
      issue_number: ctx.number,
      body,
    });
    process.stderr.write(`[writer] posted brief for @${r.username}\n`);
  }
}

function renderFindingBody(f: Finding): string {
  return `**[${f.severity}/${f.category}]** ${f.message}`;
}

function renderEscalateBody(
  summary: string,
  fileLevelFindings: Finding[],
  reviewers: ReviewerBrief[],
): string {
  const parts: string[] = [];
  parts.push(`### 🔍 Review escalated to humans`);
  parts.push(summary);

  if (fileLevelFindings.length > 0) {
    parts.push(`\n**File-level findings:**`);
    for (const f of fileLevelFindings) {
      parts.push(`- \`${f.file}\` — ${renderFindingBody(f)}`);
    }
  }

  if (reviewers.length > 0) {
    parts.push(`\n**Requested reviewers:** ${reviewers.map((r) => `@${r.username}`).join(", ")}`);
  }

  parts.push(AGENT_SIGNATURE);
  return parts.join("\n");
}
