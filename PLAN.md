# PR Review Agent — Architecture & Implementation Plan

> Living document. Read top-to-bottom for architecture, jump to [Task breakdown](#task-breakdown) to track work.

---

## 1. Problem Statement (one paragraph)

Build a CLI that takes one GitHub PR URL and a `--mode conservative|aggressive` flag. The agent reads the PR via the GitHub API, has an LLM analyze the diff, then **writes back to GitHub**: either submits an approving review with a summary comment, or escalates by requesting review from real collaborators and posting per-reviewer inline comments that cite specific files and lines. Every LLM call is logged with prompt, model, output, tokens, and latency.

---

## 2. Key Architectural Decisions

| # | Decision | Rationale |
|---|----------|-----------|
| 1 | **Single-pass pipeline**, not an agent loop | Task is read → reason → write. No iteration needed. Loops add failure modes (infinite reflection, drift) for zero benefit. |
| 2 | **TypeScript + Node.js** | Octokit's official SDK is JS-native and typed. OpenAI SDK has equally good Node support. Interviewers gave Node as one of the example invocations. |
| 3 | **OpenAI `gpt-4o`** with 128k context | Send the full diff in one call for the vast majority of PRs. Only fall back to chunking if input exceeds ~100k tokens. Simplicity beats premature optimization at 5k+5k scale. |
| 4 | **Structured outputs via `zod` schemas** | OpenAI's `response_format: { type: "json_schema" }` guarantees parseable output. No regex-extraction or retry loops on malformed JSON. |
| 5 | **Mode flag = policy threshold**, not prompt change | The LLM's job is analysis (findings + confidence). The mode is a deterministic post-LLM rule. Separating model from policy is a production-grade pattern. |
| 6 | **Observability via JSONL file + stderr** | One JSON object per line is appendable, tail-able during runs, and grep-able. No external service needed; meets the "we need to see what the model saw" requirement directly. |
| 7 | **GitHub writes isolated in `writer.ts`** | Single module owns the only side-effecting code. Easy to dry-run by stubbing one file. Easy to swap GitLab/Bitbucket in future. |

---

## 3. System Architecture

### 3.1 High-level data flow

```mermaid
flowchart TD
    A[CLI: pr-url + mode] --> B[Parse URL → owner/repo/number]
    B --> C[GitHub Reader]
    C -->|PR metadata, diff, files, collaborators| D[Analyzer]
    D -->|Structured Verdict JSON| E[Decision Engine]
    E -->|mode + verdict| F{Approve or Escalate?}
    F -->|approve| G[Writer: submit APPROVE review + summary]
    F -->|escalate| H[Writer: request reviewers + per-reviewer comments]
    G --> I[Exit 0]
    H --> I
    D -.->|every LLM call| L[Observability JSONL log]
```

### 3.2 Module dependency graph

```mermaid
flowchart LR
    index[index.ts<br/>CLI entry]
    github[github.ts<br/>reads]
    writer[writer.ts<br/>writes]
    analyzer[analyzer.ts<br/>LLM analysis]
    decision[decision.ts<br/>policy]
    obs[observability.ts<br/>LLM wrapper]
    types[types.ts<br/>schemas]

    index --> github
    index --> analyzer
    index --> decision
    index --> writer
    analyzer --> obs
    analyzer --> types
    decision --> types
    writer --> types
    github --> types
    obs --> types
```

**Read this graph as the dependency rules**: only `index.ts` orchestrates. Modules don't call each other across the layer (e.g., `analyzer` never calls `github`).

### 3.3 End-to-end sequence

```mermaid
sequenceDiagram
    participant CLI as User CLI
    participant Idx as index.ts
    participant GH as github.ts
    participant An as analyzer.ts
    participant Obs as observability.ts
    participant OAI as OpenAI API
    participant Dec as decision.ts
    participant W as writer.ts
    participant GHAPI as GitHub API

    CLI->>Idx: pr-url --mode conservative
    Idx->>GH: fetchPR(owner, repo, num)
    GH->>GHAPI: GET pulls/{n}, files, collaborators
    GHAPI-->>GH: PR data
    GH-->>Idx: PRContext

    Idx->>An: analyze(PRContext)
    An->>Obs: llmCall(prompt, schema)
    Obs->>OAI: chat.completions.create
    OAI-->>Obs: response + usage
    Obs->>Obs: append JSONL log
    Obs-->>An: parsed Verdict
    An-->>Idx: Verdict

    Idx->>Dec: decide(verdict, mode)
    Dec-->>Idx: Action

    alt Action = approve
        Idx->>W: approve(summary)
        W->>GHAPI: POST review (event=APPROVE)
    else Action = escalate
        Idx->>W: escalate(reviewers, comments)
        W->>GHAPI: POST request_reviewers
        W->>GHAPI: POST review (event=COMMENT) with line comments
    end
    GHAPI-->>W: ok
    W-->>Idx: done
    Idx-->>CLI: exit 0
```

---

## 4. Core Types (preview)

```ts
// src/types.ts (sketch)
type Mode = "conservative" | "aggressive";

type PRContext = {
  owner: string;
  repo: string;
  number: number;
  title: string;
  body: string | null;
  author: string;
  baseBranch: string;
  headBranch: string;
  additions: number;
  deletions: number;
  files: Array<{
    filename: string;
    status: "added" | "modified" | "removed" | "renamed";
    additions: number;
    deletions: number;
    patch: string | null; // unified diff for this file
  }>;
  collaborators: string[]; // candidate reviewers, author excluded
};

type Finding = {
  file: string;
  line?: number;
  severity: "critical" | "major" | "minor";
  category: "bug" | "security" | "perf" | "style" | "design" | "test";
  message: string;
};

type ReviewerBrief = {
  username: string;
  reason: string; // cites specific files/findings
};

type Verdict = {
  summary: string;
  confidence: number; // 0..1, LLM's self-estimate
  findings: Finding[];
  suggestedReviewers: ReviewerBrief[];
};

type Action =
  | { kind: "approve"; summary: string }
  | { kind: "escalate"; comments: Finding[]; reviewers: ReviewerBrief[]; summary: string };
```

---

## 5. The Mode Flag (policy in one place)

```mermaid
flowchart TD
    V[Verdict from LLM<br/>findings + confidence] --> M{mode?}
    M -->|aggressive| A1{confidence ≥ 0.5<br/>AND no critical?}
    M -->|conservative| C1{confidence ≥ 0.85<br/>AND zero critical<br/>AND zero major?}
    A1 -->|yes| AP[approve]
    A1 -->|no| ES[escalate]
    C1 -->|yes| AP
    C1 -->|no| ES
```

The thresholds live as named constants in `decision.ts`. **Changing policy is a one-line edit; no prompt engineering required.**

---

## 6. Handling Large PRs (5k+5k)

```mermaid
flowchart TD
    Diff[Full PR diff] --> Est[Estimate tokens<br/>~4 chars/token heuristic]
    Est --> Q{tokens > 100k?}
    Q -->|no| Single[Single LLM call<br/>full diff]
    Q -->|yes| Chunk[Group files into chunks ≤80k tokens]
    Chunk --> Per[Per-chunk LLM call<br/>extract findings]
    Per --> Syn[Synthesis LLM call<br/>merge findings → final Verdict]
    Single --> Out[Verdict]
    Syn --> Out
```

**Default path is the simple one.** Map-reduce only kicks in for genuinely huge diffs. This keeps the code small while still passing the 5k+5k requirement (which at ~40-60k tokens fits in a single call).

---

## 7. Observability Format

Each LLM call appends one line to `logs/observability.jsonl`:

```jsonl
{"ts":"2026-05-12T15:00:00.000Z","call_id":"a1b2","stage":"analyze","model":"gpt-4o","prompt_messages":[{"role":"system","content":"..."},{"role":"user","content":"..."}],"response":"{\"summary\":\"...\"}","usage":{"prompt_tokens":1420,"completion_tokens":380,"total_tokens":1800},"latency_ms":1840}
```

Plus a one-line stderr summary per call:
```
[llm] stage=analyze model=gpt-4o tokens=1420→380 latency=1840ms
```

**Why JSONL not JSON array**: appendable, streamable (`tail -f`), survives crashes mid-run.

---

## 8. Failure Modes & Handling

| Failure | Handling |
|---|---|
| Bad PR URL | Reject in `index.ts` before any API calls |
| GitHub 404 | Print clear error, exit 1 |
| GitHub 401/403 | Print "check GITHUB_TOKEN scopes", exit 1 |
| Rate limit (429) | Octokit auto-retries with backoff |
| OpenAI 429 / network | SDK auto-retries (default 2) |
| Malformed LLM JSON | Impossible — using `response_format: json_schema` |
| Zero collaborators on repo | Fall back to requesting review from repo owner |
| LLM picks non-collaborator as reviewer | Filter against collaborator list, drop unknowns |
| PR is already merged/closed | Detect, print warning, exit 0 without writes |

---

## 9. Out of Scope (deliberately)

- Multi-LLM provider abstraction
- Persistent storage / DB
- Web UI or REST API
- Multi-agent orchestration / tool-calling loops
- Repo-wide code understanding beyond the diff
- Linting / static analysis integration (would help quality but blows the 6h budget)

---

## 10. Task Breakdown

Ordered by dependency. Each task is small enough to commit independently.

### Phase 1 — Foundation (no LLM, no GitHub writes yet)
- [ ] **T1** `src/types.ts` — all types and zod schemas (Verdict, Finding, PRContext, etc.)
- [ ] **T2** `src/observability.ts` — `llmCall()` wrapper: prompt + schema in, parsed object out, JSONL log appended, stderr summary printed
- [ ] **T3** `src/github.ts` — read-only Octokit functions: `parsePrUrl()`, `fetchPR()` (returns `PRContext` including collaborators)
- [ ] **T4** `src/index.ts` v1 — wire CLI args (commander), call `fetchPR`, pretty-print `PRContext` to stdout (sanity check before any LLM)

**Checkpoint**: `npm run dev https://github.com/foo/bar/pull/1 --mode aggressive` prints PR data and exits.

### Phase 2 — Analysis
- [ ] **T5** `src/analyzer.ts` — `analyze(PRContext): Promise<Verdict>`. One LLM call with full diff. Token estimate guard: if > 100k, log warning (chunking comes later if needed).
- [ ] **T6** Prompt engineering — system prompt + user template. Instruct LLM to: produce findings with file/line/severity, suggest reviewers from the supplied collaborator list only, output a confidence score. Iterate on a real PR.
- [ ] **T7** Hook analyzer into `index.ts`; print verdict JSON (still no writes).

**Checkpoint**: agent produces a structured verdict for a real PR. Observability log shows the call.

### Phase 3 — Decision + Writes
- [ ] **T8** `src/decision.ts` — `decide(verdict, mode): Action`. Pure function, no I/O. Easy to unit test.
- [ ] **T9** `src/writer.ts` — `approve(ctx, summary)`, `escalate(ctx, action)`. Use Octokit `pulls.createReview` for line comments + APPROVE event, `pulls.requestReviewers` for assignments.
- [ ] **T10** Wire `index.ts` end-to-end: read → analyze → decide → write.

**Checkpoint**: agent runs end-to-end against a real PR. Comments and reviewers appear on GitHub.

### Phase 4 — Robustness
- [ ] **T11** Mode-difference smoke test: run same PR in both modes, confirm visibly different outcomes.
- [ ] **T12** Large-PR chunking fallback (only if time remains and test PRs hit the cap).
- [ ] **T13** Error handling pass: bad URL, missing token, closed PR, no collaborators.
- [ ] **T14** A few `vitest` tests for `decision.ts` (pure logic, highest ROI).

### Phase 5 — Submission
- [ ] **T15** `README.md` — install, configure, run, example output. Link to demo PR.
- [ ] **T16** Run agent on one real PR; verify output looks good; capture the PR URL.
- [ ] **T17** Push to GitHub, double-check `.env` not committed.

---

## 11. Time Budget (6h cap)

| Phase | Budget |
|---|---|
| Phase 1 (foundation) | 1.0h |
| Phase 2 (analyzer + prompt) | 1.5h |
| Phase 3 (decision + writer) | 1.5h |
| Phase 4 (robustness) | 1.0h |
| Phase 5 (README, demo PR) | 1.0h |
| **Total** | **6.0h** |

If we slip: skip T12 (chunking), then T14 (tests). Never skip T15-T17.

---

## 12. Open Questions / Assumptions

- **Reviewer pool**: assuming repo collaborators returned by Octokit's `repos.listCollaborators`. If the repo is huge, we trust the LLM to filter from the list we pass in (we don't pass the whole list if > 50 names; we summarize).
- **Line comment positions**: GitHub's review comment API takes `path` + `line` (right side of diff). We pass exactly what the LLM emits; if invalid, GitHub rejects with 422 — we catch and downgrade to a top-level PR comment.
- **The mode flag must produce "visibly different" results**: with the threshold design, on a clean PR both modes approve; on a PR with mixed signals only conservative escalates. We'll pick our demo PR accordingly.

---

## 13. Interview Defense — Quick Reference

| Likely question | Answer |
|---|---|
| Why TS + OpenAI? | Octokit is first-class in JS; gpt-4o has reliable structured outputs and 128k context. |
| Why no agent framework? | This is a pipeline, not a cyclical workflow. LangGraph is overkill and would obscure the LLM call I need to observe. |
| Why one LLM call, not many? | Cheaper, lower latency, fewer failure modes. Full diff fits in 128k for the stated PR sizes. Chunking exists as a fallback. |
| How does `--mode` work? | Threshold on confidence and finding severity, applied in `decision.ts` after the LLM. Decoupling model from policy. |
| What if the LLM hallucinates a reviewer? | Reviewers are filtered against the collaborator list fetched from GitHub. Unknown usernames are dropped. |
| What if the LLM returns bad JSON? | Can't — `response_format: json_schema` enforces structure server-side at OpenAI. |
| How do you verify it actually worked? | The demo PR URL in the README. GitHub is the source of truth, not stdout. |
