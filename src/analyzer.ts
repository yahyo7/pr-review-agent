import { llmCall } from "./observability.js";
import { VerdictSchema, type PRContext, type Verdict } from "./types.js";

const SYSTEM_PROMPT = `You are an experienced senior software engineer doing a code review on a GitHub pull request.

Your job:
1. Read the PR title, description, and unified diff.
2. Produce a structured verdict with findings, confidence, and reviewer suggestions.

Rules:
- BE SPECIFIC. Every finding must cite a real file and ideally a line number from the diff.
- BE HONEST. If the PR looks fine, return an empty findings array and a high confidence. Do NOT invent issues.
- Severity:
  - critical: bug, data loss, security flaw, broken build, crash
  - major: meaningful design problem, missing error handling, perf regression, test gap on risky code
  - minor: nits, style, naming, comments, low-risk improvements
- Category: bug, security, perf, style, design, test, docs.
- Confidence is YOUR estimate that this PR is safe to merge as-is, from 0.0 to 1.0.
  - 0.95+ means "approve without hesitation"
  - 0.70-0.94 means "probably fine but worth a human look"
  - <0.70 means "should not auto-approve"
- For suggestedReviewers: ONLY pick usernames from the supplied collaborator list. NEVER invent a username.
  - If findings are empty or PR is trivial, suggestedReviewers should also be empty.
  - For each reviewer, write a specific brief that cites files or findings — never generic "please review".
- Line numbers refer to the NEW file (right side of diff). If a finding is file-level, set line to null.`;

function buildUserPrompt(ctx: PRContext): string {
  const collaboratorList =
    ctx.collaborators.length > 0
      ? ctx.collaborators.map((u) => `- ${u}`).join("\n")
      : "(none — leave suggestedReviewers empty)";

  const fileBlocks = ctx.files
    .map((f) => {
      const header = `### File: ${f.filename}\nStatus: ${f.status} | +${f.additions} / -${f.deletions}`;
      const patch = f.patch ? f.patch : "(no patch — file is binary, too large, or unchanged)";
      const truncated = patch.length > 20000 ? patch.slice(0, 20000) + "\n... [truncated, file too large]" : patch;
      return `${header}\n\`\`\`diff\n${truncated}\n\`\`\``;
    })
    .join("\n\n");

  return `## PR metadata
Repository: ${ctx.owner}/${ctx.repo}
PR number: #${ctx.number}
Title: ${ctx.title}
Author: ${ctx.author}
Branches: ${ctx.headBranch} → ${ctx.baseBranch}
Size: +${ctx.additions} / -${ctx.deletions} across ${ctx.changedFiles} file(s)

## PR description
${ctx.body?.trim() || "(no description provided)"}

## Available reviewers (you may suggest these usernames only)
${collaboratorList}

## Diff
${fileBlocks}`;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const SOFT_TOKEN_LIMIT = 100_000;

export async function analyze(ctx: PRContext): Promise<Verdict> {
  const userPrompt = buildUserPrompt(ctx);
  const estTokens = estimateTokens(SYSTEM_PROMPT) + estimateTokens(userPrompt);

  if (estTokens > SOFT_TOKEN_LIMIT) {
    process.stderr.write(
      `[analyzer] WARNING: estimated ${estTokens} input tokens exceeds soft limit ${SOFT_TOKEN_LIMIT}. ` +
        `Sending anyway; consider chunking for very large PRs.\n`,
    );
  } else {
    process.stderr.write(`[analyzer] estimated input tokens: ~${estTokens}\n`);
  }

  const result = await llmCall<Verdict>({
    stage: "analyze",
    system: SYSTEM_PROMPT,
    user: userPrompt,
    schema: VerdictSchema,
    schemaName: "PRReviewVerdict",
  });

  const verdict = filterUnknownReviewers(result.data, ctx.collaborators);
  return verdict;
}

function filterUnknownReviewers(verdict: Verdict, allowed: string[]): Verdict {
  const allowedSet = new Set(allowed);
  const kept: typeof verdict.suggestedReviewers = [];
  const dropped: string[] = [];
  for (const r of verdict.suggestedReviewers) {
    if (allowedSet.has(r.username)) {
      kept.push(r);
    } else {
      dropped.push(r.username);
    }
  }
  if (dropped.length > 0) {
    process.stderr.write(
      `[analyzer] dropped ${dropped.length} hallucinated reviewer(s): ${dropped.join(", ")}\n`,
    );
  }
  return { ...verdict, suggestedReviewers: kept };
}
