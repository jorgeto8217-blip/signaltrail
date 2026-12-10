import { z } from "zod";
import type { EvidencePack } from "./evidence.js";
import { FINDING_TYPES, type InvestigationReport } from "./mock.js";

/**
 * Citation validation: an investigator's report is untrusted output. Before a
 * report is stored, its shape is checked against fixed limits and every cited
 * evidence ID must be an event of the evidence pack the investigator was
 * given — so a report can never point at an event outside the incident, an
 * event of another workspace, or an ID it made up.
 */

export const REPORT_LIMITS = {
  summaryChars: 2000,
  statementChars: 1000,
  titleChars: 200,
  findings: 60,
  suggestedChecks: 20,
  caveats: 10,
  citationsPerEntry: 40,
} as const;

/** Most issues returned for one report; the rest are counted. */
export const MAX_REPORTED_ISSUES = 50;

export const CITATION_ISSUE_CODES = [
  "invalid_shape",
  "duplicate_entry_id",
  "missing_citation",
  "duplicate_citation",
  "unknown_evidence_id",
  "correlation_not_in_pack",
] as const;
export type CitationIssueCode = (typeof CITATION_ISSUE_CODES)[number];

export interface CitationIssue {
  code: CitationIssueCode;
  /** Where in the report, e.g. `findings.2.evidenceIds.0`. */
  path: string;
  message: string;
  /** The offending evidence ID, for citation issues. */
  evidenceId?: string;
}

export type ReportValidation =
  | { ok: true; report: InvestigationReport }
  | { ok: false; issues: CitationIssue[]; issuesOmitted: number };

const text = (max: number) =>
  z
    .string()
    .max(max)
    .refine((s) => s.trim().length > 0, "must not be blank");

const entryId = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/, "must be 1-32 letters, digits, _ or -");
// Shape only; emptiness, duplicates and membership in the pack are checked below
// so each problem gets its own issue code.
const citations = z.array(z.string().max(200)).max(REPORT_LIMITS.citationsPerEntry);

const ReportSchema = z
  .object({
    summary: text(REPORT_LIMITS.summaryChars),
    findings: z
      .array(
        z
          .object({
            id: entryId,
            type: z.enum(FINDING_TYPES),
            statement: text(REPORT_LIMITS.statementChars),
            evidenceIds: citations,
          })
          .strict(),
      )
      .max(REPORT_LIMITS.findings),
    suggestedChecks: z
      .array(
        z
          .object({
            id: entryId,
            title: text(REPORT_LIMITS.titleChars),
            rationale: text(REPORT_LIMITS.statementChars),
            evidenceIds: citations,
          })
          .strict(),
      )
      .max(REPORT_LIMITS.suggestedChecks),
    caveats: z.array(text(REPORT_LIMITS.statementChars)).min(1).max(REPORT_LIMITS.caveats),
  })
  .strict();

/**
 * Checks a report against the pack it was built from. Rules:
 * - the report has the expected shape and stays within `REPORT_LIMITS`;
 *   unknown fields are refused, not dropped, and at least one caveat is kept
 * - finding IDs and suggested-check IDs are unique within their list
 * - every finding and suggested check cites at least one evidence ID, each once
 * - every cited ID is an event in the pack (`unknown_evidence_id` otherwise)
 * - a `correlation` finding cites only events of one correlation in the pack
 *
 * Pure: the same report and pack always give the same answer, with issues in
 * report order.
 */
export function validateReport(raw: unknown, pack: EvidencePack): ReportValidation {
  const issues: CitationIssue[] = [];
  const parsed = ReportSchema.safeParse(raw);
  if (!parsed.success) {
    for (const i of parsed.error.issues) {
      issues.push({ code: "invalid_shape", path: i.path.join("."), message: i.message });
    }
    return finish(issues);
  }
  const report = parsed.data;
  const known = new Set(pack.items.map((i) => i.id));
  const correlations = pack.correlations.map((c) => new Set(c.evidenceIds));

  const checkEntries = (list: "findings" | "suggestedChecks", entries: { id: string; evidenceIds: string[] }[]) => {
    const seenIds = new Set<string>();
    entries.forEach((entry, index) => {
      const at = `${list}.${index}`;
      if (seenIds.has(entry.id)) {
        issues.push({ code: "duplicate_entry_id", path: `${at}.id`, message: `The ID "${entry.id}" is used twice.` });
      }
      seenIds.add(entry.id);
      if (entry.evidenceIds.length === 0) {
        issues.push({ code: "missing_citation", path: `${at}.evidenceIds`, message: "Cites no evidence." });
      }
      const cited = new Set<string>();
      entry.evidenceIds.forEach((id, n) => {
        const path = `${at}.evidenceIds.${n}`;
        if (cited.has(id)) {
          issues.push({ code: "duplicate_citation", path, message: "Cites the same evidence twice.", evidenceId: id });
        } else if (!known.has(id)) {
          issues.push({
            code: "unknown_evidence_id",
            path,
            message: "Cites an evidence ID that is not in this investigation's evidence pack.",
            evidenceId: id,
          });
        }
        cited.add(id);
      });
    });
  };

  checkEntries("findings", report.findings);
  checkEntries("suggestedChecks", report.suggestedChecks);

  report.findings.forEach((finding, index) => {
    if (finding.type !== "correlation" || finding.evidenceIds.length === 0) return;
    if (!finding.evidenceIds.every((id) => known.has(id))) return; // already reported
    if (!correlations.some((c) => finding.evidenceIds.every((id) => c.has(id)))) {
      issues.push({
        code: "correlation_not_in_pack",
        path: `findings.${index}.evidenceIds`,
        message: "A correlation finding must cite events of one correlation in the evidence pack.",
      });
    }
  });

  return issues.length === 0 ? { ok: true, report } : finish(issues);
}

function finish(issues: CitationIssue[]): ReportValidation {
  return {
    ok: false,
    issues: issues.slice(0, MAX_REPORTED_ISSUES),
    issuesOmitted: Math.max(0, issues.length - MAX_REPORTED_ISSUES),
  };
}
