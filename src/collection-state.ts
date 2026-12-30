import type { CollectionFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import { digest } from "./digest";
import { InputError, reasonOf } from "./errors";
import { isCollection } from "./names";
import { isWork } from "./paths";
import { scopeOf } from "./scope";

/**
 * What a plan depends on, by normalized path: the digest of the configuration, of each Markdown
 * file in the metadata directory, and of each note. Of every other file only the path counts,
 * because no rule reads what is in it. Several files with one path have one entry. The model reads the
 * types and the property sets through a link on their folder, so these files count too.
 */
export type CollectionState = Map<string, string>;

const CONFIGURATION = "typedmark.md";
const NAMED = "a file";
const UNREADABLE = "unreadable";
/** Whether the plan read the file of an entry. */
export const isDigest = (entry: string | undefined) => entry !== undefined && entry !== NAMED && entry !== UNREADABLE;
/** Folders of the metadata directory that the model reads through a link. */
const FOLLOWED = ["schemas", "property-sets"];

/**
 * The state of a collection. A plan takes it before it reads anything else, so each later
 * change makes a difference. With `notes` off, a note has no digest yet: `withNotesOf` gives it. `known` gives the
 * digest of a note that nobody has to read again.
 */
export function collectionState(
  files: CollectionFiles,
  { notes = true, known }: { notes?: boolean; known?: (path: string) => string | undefined } = {},
): CollectionState {
  const state: CollectionState = new Map();
  const add = (path: string, content: string) => {
    const key = path.normalize("NFC");
    const other = state.get(key);
    state.set(key, other === undefined ? content : [other, content].sort().join(" "));
  };
  /** A file that nobody may read, or that goes away at this moment, is a state too. Whether it stops a plan is for the model to say. */
  const attempt = (path: string, action: () => void) => {
    try {
      action();
    } catch (error) {
      if (!reasonOf(error)) throw error;
      add(path, UNREADABLE);
    }
  };
  let configuration: Uint8Array | undefined;
  if (files.exists(CONFIGURATION))
    attempt(CONFIGURATION, () => {
      configuration = files.read(CONFIGURATION);
      add(CONFIGURATION, digest(configuration));
    });
  const scope = scopeOf(configuration);
  const visit = (folder: string, git: boolean) => {
    for (const { name, kind: seen } of files.list(folder)) {
      const path = folder ? `${folder}/${name}` : name;
      if (!folder && (name === CONFIGURATION || isWork(name))) continue;
      if (scope.excludes(path, seen === "folder" ? "folder" : "file")) continue;
      attempt(path, () => {
        const kind = files.kind(path);
        const own = scope.governs(path);
        const inGit = git || name === ".git";
        if (!kind) add(path, UNREADABLE);
        // The model reads no links and no nested collections (CM-545 to CM-547).
        else if (kind === "folder") {
          if (own || !isCollection(files, path)) visit(path, inGit);
        } else if (kind === "link" && FOLLOWED.some((folder) => path.normalize("NFC") === `${scope.metadata}/${folder}`)) {
          for (const { name: file, kind: at } of files.list(path)) {
            const artifact = `${path}/${file}`;
            if (at === "file" && file.endsWith(".md")) attempt(artifact, () => add(artifact, digest(files.read(artifact, true))));
          }
        } else if (kind !== "file") return;
        // A lock of a moment must not look like a file that nobody may read.
        else if (path.endsWith(".md")) add(path, own || notes ? (known?.(path) ?? digest(files.read(path, own))) : NAMED);
        // Git writes its own files all the time. A note there is one for the model, when no pattern excludes it.
        else if (!inGit) add(path, NAMED);
      });
    }
  };
  attempt("", () => visit("", false));
  return state;
}

/** The state with each note as the model read it, so that no note is read twice, and none can differ from what the plan saw. */
export function withNotesOf(state: CollectionState, { documents }: Pick<CollectionModel, "documents">): CollectionState {
  const digests = new Map<string, string>();
  for (const { path, digest: own = NAMED } of documents) digests.set(path, [...(digests.get(path)?.split(" ") ?? []), own].sort().join(" "));
  return new Map([...state, ...digests]);
}

/** The paths that are new, gone, or different, in order. */
export function differences(before: CollectionState, now: CollectionState): string[] {
  return [...new Set([...before.keys(), ...now.keys()])].filter((path) => before.get(path) !== now.get(path)).sort();
}

/** Stop when the collection is not as the plan read it (ER-14). */
export function refuseChanged(before: CollectionState, now: CollectionState): void {
  refuse(differences(before, now));
}
export function refuse(paths: readonly string[]): void {
  if (!paths.length) return;
  const named = paths.slice(0, 5).join(", ");
  const rest = paths.length > 5 ? ` and ${paths.length - 5} more` : "";
  throw new InputError(`The collection changed after the plan: ${named}${rest}. Make the plan again; nothing was written`, { rule_id: "ER-14" });
}
