import type { CollectionFiles } from "./collection-files";
import { bytesOf } from "./bytes";
import { digest } from "./digest";
import type { EditPlan } from "./edits";
import { InputError, reasonOf } from "./errors";
import { namesOf, type Recased } from "./names";

/** The part of a plan that says what to write. */
export type PlannedWrite = Pick<EditPlan, "moves" | "files" | "removed" | "carried" | "recased" | "read" | "state"> &
  Partial<Pick<EditPlan, "unresolved">> & {
    /** Folders of the root that get another name with everything in them, also what the model does not read. By the names that the root lists. */
    folders?: Recased[];
  };

/** What a plan does to the files, by their names as the folders list them. A writer needs nothing else of the plan but its state. */
export interface Change {
  /** Each file to write. `before` is what is at this path now, and is absent for a new file. */
  files: Array<{ path: string; content: Uint8Array; before?: Uint8Array }>;
  /** Each file that is gone after the change. A note that moves is here with its old path, and in `files` with the new one. */
  removed: Array<{ path: string; before: Uint8Array }>;
  /** Where each note that moves goes. */
  moves: Array<{ from: string; to: string }>;
  /** Other files that go along, byte for byte. */
  carried: Array<{ from: string; to: string }>;
  /** Folders that only change their case, on a disk that ignores it. The outer one comes first. */
  recased: Recased[];
  /** Folders of the root that get another name with everything in them. No other part of the change is about a file in one. */
  folders?: Recased[];
}

/** The change of a plan. It stops when something is unresolved, when a file is not as the plan read it, or when a path stands for several files. */
export function changeOf({ files }: { files: CollectionFiles }, plan: PlannedWrite): Change {
  // What is left of such a plan is no smaller change: it could take a note away and write it nowhere.
  if (plan.unresolved?.length) throw new InputError("The plan has unresolved issues; nothing was written");
  const names = namesOf(files);
  const pathsOf = ({ from, to }: { from: string; to: string }) => ({ from: names.of(from), to: names.of(to) });
  const old = (path: string) => {
    const bytes = readable(files, names.of(path));
    if (!bytes || digest(bytes) !== plan.read.get(path)) throw new InputError(`${path} changed after the plan; nothing was written`);
    return bytes;
  };
  const written = new Set(plan.files.map(({ path }) => path));
  return {
    files: plan.files.map(({ path, content }) => ({
      path: names.of(path),
      content: bytesOf(content),
      ...(plan.read.has(path) ? { before: old(path) } : {}),
    })),
    removed: plan.removed.filter((path) => !written.has(path)).map((path) => ({ path: names.of(path), before: old(path) })),
    moves: plan.moves.map(pathsOf),
    carried: plan.carried.map(pathsOf),
    recased: (plan.recased ?? []).map(({ from, to }) => ({ from: names.forms(from, "folder")[0]!, to: names.forms(to, "folder")[0]! })),
    ...(plan.folders ? { folders: plan.folders } : {}),
  };
}

function readable(files: CollectionFiles, path: string): Uint8Array | undefined {
  try {
    return files.read(path, true);
  } catch (error) {
    // Nobody can say that it is still the file of the plan.
    if (!reasonOf(error)) throw error;
    return undefined;
  }
}
