import { describe, expect, it } from "vitest";
import { decide } from "./decision.js";
import type { Finding, Verdict } from "./types.js";

function makeFinding(severity: Finding["severity"]): Finding {
  return {
    file: "src/foo.ts",
    line: 10,
    severity,
    category: "bug",
    message: "test finding",
  };
}

function makeVerdict(overrides: Partial<Verdict> = {}): Verdict {
  return {
    summary: "test summary",
    confidence: 0.9,
    findings: [],
    suggestedReviewers: [],
    ...overrides,
  };
}

describe("decide", () => {
  describe("aggressive mode", () => {
    it("approves when confidence is at threshold (0.5) and no critical findings", () => {
      const action = decide(makeVerdict({ confidence: 0.5 }), "aggressive");
      expect(action.kind).toBe("approve");
    });

    it("approves with major findings as long as no critical and confidence >= 0.5", () => {
      const action = decide(
        makeVerdict({ confidence: 0.8, findings: [makeFinding("major"), makeFinding("minor")] }),
        "aggressive",
      );
      expect(action.kind).toBe("approve");
    });

    it("escalates when a critical finding is present, even at high confidence", () => {
      const action = decide(
        makeVerdict({ confidence: 0.99, findings: [makeFinding("critical")] }),
        "aggressive",
      );
      expect(action.kind).toBe("escalate");
    });

    it("escalates when confidence falls below threshold (0.49)", () => {
      const action = decide(makeVerdict({ confidence: 0.49 }), "aggressive");
      expect(action.kind).toBe("escalate");
    });
  });

  describe("conservative mode", () => {
    it("approves at exactly 0.85 confidence with no findings", () => {
      const action = decide(makeVerdict({ confidence: 0.85 }), "conservative");
      expect(action.kind).toBe("approve");
    });

    it("escalates just below threshold (0.84) even with zero findings", () => {
      const action = decide(makeVerdict({ confidence: 0.84 }), "conservative");
      expect(action.kind).toBe("escalate");
    });

    it("escalates on a single major finding regardless of confidence", () => {
      const action = decide(
        makeVerdict({ confidence: 0.99, findings: [makeFinding("major")] }),
        "conservative",
      );
      expect(action.kind).toBe("escalate");
    });

    it("approves with only minor findings at high confidence", () => {
      const action = decide(
        makeVerdict({ confidence: 0.9, findings: [makeFinding("minor"), makeFinding("minor")] }),
        "conservative",
      );
      expect(action.kind).toBe("approve");
    });
  });

  describe("mode divergence", () => {
    it("aggressive approves and conservative escalates on a major-only PR at mid confidence", () => {
      const verdict = makeVerdict({ confidence: 0.75, findings: [makeFinding("major")] });
      expect(decide(verdict, "aggressive").kind).toBe("approve");
      expect(decide(verdict, "conservative").kind).toBe("escalate");
    });
  });

  describe("escalate payload", () => {
    it("carries findings and reviewers through to the escalate action", () => {
      const findings = [makeFinding("critical")];
      const verdict = makeVerdict({
        confidence: 0.5,
        findings,
        suggestedReviewers: [{ username: "alice", reason: "owns the auth module" }],
      });
      const action = decide(verdict, "aggressive");
      expect(action.kind).toBe("escalate");
      if (action.kind !== "escalate") return;
      expect(action.findings).toEqual(findings);
      expect(action.reviewers).toHaveLength(1);
      expect(action.reviewers[0]!.username).toBe("alice");
    });
  });
});
