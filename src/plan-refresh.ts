import { parseBodyRegions } from "./body-regions";
import type { CollectionModel } from "./collection-model";
import { planExpansions, type EditPlan } from "./edits";
import { InputError } from "./errors";
import { noteOf } from "./read";
import type { Reading } from "./reading";

export interface RefreshRequest {
  /** Only the expansions of this note: its path, id, name, or alias. */
  path?: string;
  /** Only the expansion of that note with this id. */
  expansion?: string;
}

/**
 * Plan the current text of the expansions that a person names: one, all of a note, or all of the collection (RHT-156).
 * They get it also when they were out of date before, so what a person wrote between their markers is lost, and
 * a caller shows `diffOf` first. `once` and `once_and_eject` stay (RHT-158). Each other `auto` expansion that such a text makes stale follows (ER-47).
 * No time changes, because a refresh is no change of the note (MN-303). One without a new text is in `notEvaluated`.
 */
export function planRefresh(reading: Reading, { path, expansion }: RefreshRequest = {}): EditPlan {
  if (expansion !== undefined && path === undefined) throw new InputError("Say which note has the expansion: an id is unique only in its note");
  return planExpansions(reading, (model) => {
    const note = path === undefined ? undefined : noteOf(model, path);
    // Such a note has no text in the model, and validate names it.
    if (note && note.frontmatterValid === false && !note.body)
      return { rule: "ER-14", message: `${note.path} cannot be read, so nothing in it can be refreshed` };
    if (note && expansion !== undefined) {
      const issue = notRefreshed(model, note, expansion);
      if (issue) return issue;
    }
    return (state) => (note === undefined || state.path === note.path) && (expansion === undefined || state.expansion === expansion);
  });
}

/** Why an expansion that a caller names cannot be refreshed. */
function notRefreshed(model: CollectionModel, { path, body }: { path: string; body: string }, expansion: string) {
  if (model.expansions?.some((state) => state.path === path && state.expansion === expansion)) return undefined;
  const found = parseBodyRegions(body, "expansion").regions.map(({ descriptor }) => descriptor as { id?: unknown; mode?: unknown } | null);
  const mode = found.find((descriptor) => descriptor?.id === expansion)?.mode;
  if (mode === undefined) throw new InputError(`${path} has no expansion ${JSON.stringify(expansion)}`);
  return { rule: "RHT-158", message: `The expansion ${expansion} of ${path} has the mode ${mode}, so it gets its text only once` };
}
