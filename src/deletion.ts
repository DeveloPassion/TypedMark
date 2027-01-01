import { digest } from "./digest";
import { type EditPlan, planAsked } from "./edits";
import type { MaterializationRuntime } from "./materialization";
import { logicalPath } from "./names";
import type { Reading } from "./reading";

export interface DeletionRequest {
  path: string;
  /** The digest of the bytes of the note that the caller saw. Another text is refused. */
  digest?: string;
  /** The name of the list of links and files that stay, as `left.accept` of an earlier plan gave it (ER-38). */
  accept?: string;
  /** The clock of the write. */
  runtime?: MaterializationRuntime;
}
/** A plan that takes a note away. `left` is absent when the reason against it comes before any look at the links. */
export type DeletionPlan = EditPlan;

/**
 * Plan the hard deletion of one note (ER-35 to ER-39). The links to it leave the fields with `inverse`. Every other link to it stays and is in
 * `left`, the other files of its folder stay and are in `leftBehind`, and a canvas, a base, a template, or a view that names it is in `notRewritten`.
 * While one of these lists is not empty, the plan has the reason `ER-38` until `accept` names exactly these lists and the text of the note, so a list or a text that
 * changed since the caller saw it is refused too. When nothing stays behind, `digest` of the plan says which text goes, and a caller can give it back.
 */
export function planDeletion(reading: Reading, { path, digest: seen, accept, runtime }: DeletionRequest): DeletionPlan {
  let found: string | undefined;
  const plan = planAsked(reading, (model, disk) => {
    const own = logicalPath(path, reading);
    if (!model.documents.some((document) => document.path === own)) return { rule: "ER-14", message: `${path} is not a note in the collection` };
    const now = digest(reading.files.read(disk.of(own)));
    if (seen !== undefined && now !== seen) return { rule: "ER-14", message: `${path} changed since it was read. Read it again` };
    found = now;
    return { path, runtime, deletes: { ...(accept === undefined ? {} : { accept }) } };
  });
  return found === undefined ? plan : { ...plan, digest: found };
}
