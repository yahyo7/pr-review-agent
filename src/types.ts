import { z } from "zod";

export type Mode = "conservative" | "aggressive";

export type PRFile = {
  filename: string;
  status: "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";
  additions: number;
  deletions: number;
  patch: string | null;
};

export type PRContext = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  author: string;
  state: "open" | "closed";
  merged: boolean;
  baseBranch: string;
  headBranch: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  files: PRFile[];
  collaborators: string[];
};

export const FindingSchema = z.object({
  file: z.string().describe("Repo-relative path of the file the finding refers to."),
  line: z
    .number()
    .int()
    .nullable()
    .describe("Line number in the new file (right side of diff). Null for file-level findings."),
  severity: z.enum(["critical", "major", "minor"]),
  category: z.enum(["bug", "security", "perf", "style", "design", "test", "docs"]),
  message: z.string().min(1).describe("Concise, actionable description of the issue. No filler."),
});
export type Finding = z.infer<typeof FindingSchema>;

export const ReviewerBriefSchema = z.object({
  username: z.string().describe("GitHub login of the reviewer. Must be one of the supplied collaborators."),
  reason: z
    .string()
    .min(1)
    .describe(
      "Why this reviewer was picked — cite specific files, lines, or findings. Not generic 'please review'.",
    ),
});
export type ReviewerBrief = z.infer<typeof ReviewerBriefSchema>;

export const VerdictSchema = z.object({
  summary: z.string().min(1).describe("One-paragraph summary of what the PR does and the agent's overall read."),
  confidence: z
    .number()
    .min(0)
    .max(1)
    .describe("How confident the agent is that the PR is safe to merge as-is. 0 = no, 1 = yes."),
  findings: z.array(FindingSchema),
  suggestedReviewers: z.array(ReviewerBriefSchema),
});
export type Verdict = z.infer<typeof VerdictSchema>;

export type Action =
  | { kind: "approve"; summary: string }
  | { kind: "escalate"; summary: string; findings: Finding[]; reviewers: ReviewerBrief[] };
