# Numeo PR Review Agent

## Project
TypeScript CLI agent that reviews GitHub PRs using OpenAI and writes real comments/reviewers back to GitHub. Submitted as a trial task for Numeo.

## Stack
- Node.js 20+, TypeScript (strict mode, NodeNext)
- `@octokit/rest` for GitHub API
- `openai` SDK for LLM calls (model: gpt-4o)
- `zod` for structured output validation
- `commander` for CLI args
- `dotenv` for config

## Commands
- `npm run build` — tsc compile to `dist/`
- `npm run dev` — `tsx src/index.ts <args>` for fast iteration
- `npm start` — run compiled output
- `npm test` — vitest
- `npm run review -- <pr-url> --mode conservative` — convenience wrapper

## CLI shape
```
node dist/index.js <github-pr-url> --mode conservative|aggressive
```

## Conventions
- All LLM calls go through `src/observability.ts` — never call `openai` directly elsewhere
- All GitHub writes go through `src/writer.ts` — never call Octokit write methods elsewhere
- Structured outputs validated with zod, no `any` types
- Errors thrown with context, not swallowed
- Logs written to `logs/observability.jsonl` (one JSON object per line)

## Module layout
```
src/
  index.ts          CLI entry, arg parsing, top-level orchestration
  github.ts         GitHub API reads (PR data, files, collaborators)
  analyzer.ts       LLM analysis + structured verdict
  decision.ts       Mode-aware approve/escalate policy
  writer.ts         GitHub writes (review, comments, reviewer assignment)
  observability.ts  LLM call wrapper + JSONL logger
  types.ts          Shared types and zod schemas
```

## Secrets
- `.env` is gitignored. Required vars: `GITHUB_TOKEN`, `OPENAI_API_KEY`
- Never commit `logs/` (may contain real PR data)

## Out of scope
- Multi-LLM support (OpenAI only)
- Web UI (CLI only)
- Persistent storage (stateless pipeline)
- Multi-agent loops (single-pass pipeline by design)
