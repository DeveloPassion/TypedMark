import { statSync } from "node:fs";
import { join } from "node:path";
import { changeOf, type PlannedWrite } from "./change";
import { collectionState, refuseChanged } from "./collection-state";
import type { CreatePlan } from "./create";
import { digest } from "./digest";
import { diskFiles } from "./disk-files";
import { blockedTargets, EditError, type EditPlan } from "./edits";
import { InputError, messageOf } from "./errors";
import { writeFiles } from "./journal";
import { namesOf } from "./names";
import { occupied } from "./names-on-disk";
import type { RepairPlan } from "./repair";
import type { RetypePlan } from "./retype";
import type { AppliedSuggestions, SuggestionPlan } from "./suggest-types";
import { interruption } from "./work-folder";

/** Write a plan with nothing unresolved, all or nothing (ER-14). */
export function applyEdit(collectionRoot: string, plan: PlannedWrite & Pick<EditPlan, "unresolved">): void {
  if (plan.unresolved.length) throw new EditError("ER-14", "The edit plan has unresolved issues");
  try {
    write(collectionRoot, plan);
  } catch (error) {
    throw new EditError("ER-14", messageOf(error), { cause: error });
  }
}

/** Write a plan with nothing unresolved, all or nothing (ER-14). It fails when something is at the path by now. */
export function applyCreate(collectionRoot: string, plan: CreatePlan): void {
  if (plan.unresolved.length || !plan.edit) throw new EditError("ER-34", "The plan of the note has unresolved issues");
  applyEdit(collectionRoot, plan.edit);
}

/** Apply a plan with no unresolved requirements, all or nothing (RT-12). */
export function applyRetype(collectionRoot: string, plan: RetypePlan): void {
  if (plan.unresolved.length || !plan.edit) throw new InputError("The re-typing plan has unresolved requirements");
  applyEdit(collectionRoot, plan.edit);
}

/** Write a repair with nothing unresolved, all or nothing (ER-14). */
export function applyRepair(collectionRoot: string, { edit }: RepairPlan): void {
  applyEdit(collectionRoot, edit);
}

/** Write the types of a plan, all or nothing, and say which notes have one now. */
export function applySuggestions(collectionRoot: string, { applied, skipped, write: planned }: SuggestionPlan): AppliedSuggestions {
  if (planned.files.length) write(collectionRoot, planned);
  return { applied, skipped };
}

function write(collectionRoot: string, plan: PlannedWrite): void {
  const files = diskFiles(collectionRoot);
  const moves = [...plan.moves, ...plan.carried];
  const leaving = new Set(moves.map(({ from }) => from));
  const [blocked] = blockedTargets(files, namesOf(files), moves, (path) => leaving.has(path), plan.recased);
  if (blocked) throw new InputError(`${blocked}; nothing was written`);
  // Another writer has half of its change on the disk, so no file is looked at.
  const interrupted = interruption(collectionRoot);
  if (interrupted) throw new InputError(interrupted);
  const change = changeOf({ files }, plan);
  // A note that moves stays read-only when it was.
  const origin = new Map(change.moves.map(({ from, to }) => [to, from]));
  const modeOf = (path: string) => {
    const name = join(collectionRoot, path);
    return occupied(name) ? statSync(name).mode : undefined;
  };
  writeFiles(collectionRoot, {
    files: change.files.map(({ path, content, before }) => ({
      path,
      content,
      before: before && digest(before),
      ...(origin.has(path) ? { mode: modeOf(origin.get(path)!) } : {}),
    })),
    removed: change.removed.map(({ path, before }) => ({ path, before: digest(before) })),
    // Carried files move as they are, so binary files stay intact (ER-16).
    moved: change.carried,
    recased: change.recased,
    folders: change.folders,
    check: () => refuseChanged(plan.state, collectionState(diskFiles(collectionRoot))),
  });
}
