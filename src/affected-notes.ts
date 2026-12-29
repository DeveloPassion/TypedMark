import { addedFindings } from "./added-findings";
import type { Severity, ValidationResult } from "./types";

/** What a new type changes for the worse on another note: a new finding, or a link that its field no longer admits. */
export interface AffectedNote {
  /** The path before the change. */
  path: string;
  severity: Severity;
  /** Whether the plan stops until this is accepted: an error, or a lost link. */
  stops: boolean;
  rule: string;
  field?: string;
  message: string;
}
type Move = { from: string; to: string };

/** An expansion that is out of date is text to generate again, not a note that breaks. */
const affected = ({ path, severity, rule_id, field, code, message }: ValidationResult): AffectedNote => ({
  path,
  severity,
  stops: severity === "error" && code !== "expansion_drift",
  rule: rule_id,
  ...(field === undefined ? {} : { field }),
  message: `${code}: ${message}`,
});

/** What gets worse on the other notes. `before` is only read when there is something to compare. */
export function affectedNotes(before: () => ValidationResult[], after: ValidationResult[], targetPath: string, moves: readonly Move[]): AffectedNote[] {
  const others = after.filter(({ path, severity }) => path !== targetPath && severity !== "info");
  return others.length ? addedFindings(before(), others, moves).map(affected) : [];
}

/** Why the plan stops: each point on another note that the caller did not accept. */
export function notAccepted(notes: readonly AffectedNote[], accept: readonly string[] = []): Array<{ rule: string; message: string }> {
  const accepted = new Set(accept.map((path) => path.normalize("NFC")));
  return notes
    .filter(({ path, stops }) => stops && !accepted.has(path.normalize("NFC")))
    .map(({ path, rule, field, message }) => ({
      rule,
      message: `${path}${field ? `, ${field}` : ""}: ${message}. Correct this first, or accept it for ${path}`,
    }));
}
