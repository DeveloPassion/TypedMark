import { lineStart, parseBodyRegions } from "./body-regions";
import { textOf } from "./bytes";
import { digest } from "./digest";
import { bodyStart, planInBody, type EditPlan } from "./edits";
import type { MaterializationRuntime } from "./materialization";
import { ofBody } from "./note-cache";
import type { Reading } from "./reading";
import { taskItems } from "./task-items";

export interface ItemStatusRequest {
  /** The note, the digest of its bytes, and the line of the item, as a view or a query gave them (ITM-21). */
  path: string;
  digest: string;
  line: number;
  /** The new character between the brackets, or whether the item is checked. Exactly one of them. */
  status?: string;
  checked?: boolean;
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}

/** The rule of a refusal because the note has another text than the one that was read, so the caller reads it again (ITM-22). */
export const CHANGED_ITEM = "ITM-22";

/**
 * Plan another status for one checklist item (ITM-20 to ITM-24). It is an edit of the note, so the time of the write and the
 * expansions follow. An item that has the status already gives a plan without files. When the note is not the text with that
 * digest, or has no item on the line, the only reason in `unresolved` has the rule `CHANGED_ITEM`: no other place is looked at.
 */
export function planItemStatus(reading: Reading, { path, digest: read, line, status, checked, runtime }: ItemStatusRequest): EditPlan {
  const refused = (rule: string, message: string) => ({ rule, message });
  return planInBody(reading, { path, runtime }, (bytes) => {
    if ((status === undefined) === (checked === undefined)) return refused("ITM-24", "Give a status or checked, and not both");
    if (status !== undefined && !isStatus(status))
      return refused("ITM-20", `A status is one character, and none of [ ] \\ \` or a line end. ${JSON.stringify(status)} is not one`);
    if (!bytes) return refused(CHANGED_ITEM, `${path} is not a note in the collection`);
    if (digest(bytes) !== read) return refused(CHANGED_ITEM, `${path} changed since it was read. Read it or make the view again`);
    const text = textOf(bytes);
    const body = text.slice(bodyStart(text));
    const above = linesIn(text.slice(0, text.length - body.length));
    const item = taskItems(body, above + 1).find((candidate) => candidate.line === line);
    if (!item) return refused(CHANGED_ITEM, `${path} has no checklist item on line ${line}`);
    const inside = line - above - 1;
    const copy = copyAt(copiesIn(body), inside);
    if (copy) return refused("RHT-160", `Line ${line} of ${path} is a copy in the expansion ${copy.id}. Change the item in its own note`);
    const next = status ?? (checked === item.checked ? item.status : checked ? "x" : " ");
    if (next === item.status) return undefined;
    // Only signs of lists and quotes are before the brackets.
    const start = body.indexOf("[", lineStart(body, inside)) + 1;
    return { start, end: start + item.status.length, text: next };
  });
}

interface Copies {
  id: unknown;
  line: number;
  endLine: number;
}
/** The regions of a body that a refresh writes again, so a change in them would be lost (RHT-160). Lines count from 0. */
const copiesIn = (body: string): Copies[] =>
  parseBodyRegions(body, "expansion").regions.flatMap(({ descriptor, line, endLine }) => {
    const { id, mode } = (descriptor ?? {}) as { id?: unknown; mode?: unknown };
    return mode === "auto" || mode === "manual" ? [{ id, line, endLine }] : [];
  });
const copyAt = (copies: readonly Copies[], inside: number) => copies.find(({ line, endLine }) => line < inside && inside < endLine);
const copiesOf = ofBody(copiesIn);
/** Whether `planItemStatus` refuses the item on a line of a note, because it is a copy in an expansion. */
export const isCopiedItem = (note: { stored: object; body: string; bodyLine?: number }, line: number): boolean =>
  copyAt(copiesOf(note), line - (note.bodyLine ?? 1)) !== undefined;

/** One Unicode code point that a writer sets: ITM-20 leaves out what could turn later text of the line into a link or code. */
const isStatus = (status: string): boolean => /^[^[\]\\`\r\n\p{Cs}]$/u.test(status);

const linesIn = (text: string): number => text.match(/\r\n|\r|\n/gu)?.length ?? 0;
