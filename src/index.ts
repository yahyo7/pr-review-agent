#!/usr/bin/env node
import "dotenv/config";
import { Command } from "commander";
import { fetchPR, getOctokit, parsePrUrl } from "./github.js";
import type { Mode, PRContext } from "./types.js";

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

  const octokit = getOctokit();
  const ctx = await fetchPR(octokit, parsed);

  printPRSummary(ctx);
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
  process.stderr.write(`\n[error] ${(err as Error).message}\n`);
  process.exit(1);
});
