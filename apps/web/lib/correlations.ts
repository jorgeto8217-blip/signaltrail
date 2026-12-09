import type { Correlation, ExactCommitCorrelation, TimeOnlyCorrelation } from "./api";

/**
 * How the evidence page presents correlations. Exact-commit matches and
 * time-only associations are shown in separate, differently worded groups so
 * a reader never mistakes "happened close together" for "shipped this change".
 */

export const STRENGTH_LABELS: Record<Correlation["strength"], { title: string; badge: string; note: string }> = {
  exact_commit: {
    title: "Exact commit matches",
    badge: "Same commit",
    note: "The deployment ran exactly the same commit SHA as the cited events.",
  },
  time_only: {
    title: "Time-only associations",
    badge: "Time only",
    note: "The cited events happened close together. Nothing else links them; treat these as leads, not findings.",
  },
};

export function splitByStrength(correlations: readonly Correlation[]): {
  exact: ExactCommitCorrelation[];
  timeOnly: TimeOnlyCorrelation[];
} {
  return {
    exact: correlations.filter((c): c is ExactCommitCorrelation => c.strength === "exact_commit"),
    timeOnly: correlations.filter((c): c is TimeOnlyCorrelation => c.strength === "time_only"),
  };
}

/** `exact_sha v1` — the rule and version that produced a correlation. */
export const ruleLabel = (c: Pick<Correlation, "rule" | "ruleVersion">): string => `${c.rule} v${c.ruleVersion}`;

/** Every cited event once, in the order the API lists them. */
export function citedEventIds(c: Pick<Correlation, "evidenceIds">): string[] {
  return [...new Set(c.evidenceIds)];
}
