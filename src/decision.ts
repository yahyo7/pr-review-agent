import type { Action, Mode, Verdict } from "./types.js";

const CONSERVATIVE_MIN_CONFIDENCE = 0.85;
const AGGRESSIVE_MIN_CONFIDENCE = 0.5;

export function decide(verdict: Verdict, mode: Mode): Action {
  const hasCritical = verdict.findings.some((f) => f.severity === "critical");
  const hasMajor = verdict.findings.some((f) => f.severity === "major");

  let shouldApprove: boolean;
  if (mode === "conservative") {
    shouldApprove =
      verdict.confidence >= CONSERVATIVE_MIN_CONFIDENCE && !hasCritical && !hasMajor;
  } else {
    shouldApprove = verdict.confidence >= AGGRESSIVE_MIN_CONFIDENCE && !hasCritical;
  }

  if (shouldApprove) {
    return { kind: "approve", summary: verdict.summary };
  }
  return {
    kind: "escalate",
    summary: verdict.summary,
    findings: verdict.findings,
    reviewers: verdict.suggestedReviewers,
  };
}
