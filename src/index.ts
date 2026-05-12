#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { analyze } from "./analyzer.js";
import { decide } from "./decision.js";
import { fetchPR, getOctokit, parsePrUrl } from "./github.js";
import { executeAction } from "./writer.js";
import type { Action, Mode, PRContext } from "./types.js";

type CliOptions = { mode: Mode };

async function main() {
  const program = new Command();
  program
    .name("pr-review-agent")
    .description("LLM-powered GitHub PR review agent")
    .argument("<pr-url>", "Full GitHub PR URL, e.g. https://github.com/org/repo/pull/123")
    .requiredOption("--mode <mode>", "Review mode: conservative or aggressive", (value) => {
      if (value !== "conservative" && value !== "aggressive") {
        throw new Error(`--mode must be 'conservative' or 'aggressive', got '${value}'`);
      }
      return value as Mode;
    })
    .parse(process.argv);

  const prUrl = program.args[0]!;
  const opts = program.opts<CliOptions>();

  const parsed = parsePrUrl(prUrl);
  process.stderr.write(`[main] target=${parsed.owner}/${parsed.repo}#${parsed.number} mode=${opts.mode}\n`);

  if (!process.env.OPENAI_API_KEY) {
    throw new Error("OPENAI_API_KEY is not set. Add it to your .env file.");
  }

  const octokit = getOctokit();
  const ctx = await fetchPR(octokit, parsed);
  printPRSummary(ctx);

  if (ctx.state === "closed" || ctx.merged) {
    process.stderr.write(`[main] PR is ${ctx.merged ? "merged" : "closed"}; skipping analysis.\n`);
    return;
  }

  const verdict = await analyze(ctx);
  process.stdout.write("\nVerdict:\n");
  process.stdout.write(JSON.stringify(verdict, null, 2) + "\n");

  const action = decide(verdict, opts.mode);
  process.stderr.write(`\n[main] decision=${action.kind} (mode=${opts.mode})\n`);
  printActionPlan(action);

  await executeAction(octokit, ctx, action);
  process.stderr.write(`[main] done. PR: https://github.com/${ctx.owner}/${ctx.repo}/pull/${ctx.number}\n`);
}

function printActionPlan(action: Action): void {
  if (action.kind === "approve") {
    process.stdout.write("\nAction: APPROVE — will submit an approving review with the summary.\n");
    return;
  }
  const lines: string[] = ["\nAction: ESCALATE"];
  lines.push(`  Findings:  ${action.findings.length}`);
  lines.push(`  Reviewers: ${action.reviewers.length}${action.reviewers.length ? ` (${action.reviewers.map((r) => r.username).join(", ")})` : ""}`);
  process.stdout.write(lines.join("\n") + "\n");
}

function printPRSummary(ctx: PRContext): void {
  const lines: string[] = [];
  lines.push("");
  lines.push(`PR #${ctx.number}: ${ctx.title}`);
  lines.push(`  author:        ${ctx.author}`);
  lines.push(`  state:         ${ctx.state}${ctx.merged ? " (merged)" : ""}`);
  lines.push(`  branches:      ${ctx.headBranch} → ${ctx.baseBranch}`);
  lines.push(`  changes:       +${ctx.additions} / -${ctx.deletions} across ${ctx.changedFiles} file(s)`);
  lines.push(`  collaborators: ${ctx.collaborators.length} (${ctx.collaborators.slice(0, 5).join(", ")}${ctx.collaborators.length > 5 ? ", ..." : ""})`);
  lines.push("");
  lines.push("Files:");
  for (const f of ctx.files) {
    const head = `  - [${f.status}] ${f.filename} (+${f.additions}/-${f.deletions})`;
    lines.push(head);
    if (f.patch) {
      const snippet = f.patch.slice(0, 200).replace(/\n/g, "\n      ");
      lines.push(`      ${snippet}${f.patch.length > 200 ? " ..." : ""}`);
    }
  }
  lines.push("");
  process.stdout.write(lines.join("\n"));
}

main().catch((err) => {
  const status = (err as { status?: number }).status;
  const tag = status ? `error status=${status}` : "error";
  process.stderr.write(`\n[${tag}] ${(err as Error).message}\n`);
  process.exit(1);
});
