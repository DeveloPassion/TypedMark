import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CollectionModel } from "./collection-model";
import { InputError, reasonOf } from "./errors";
import { parseMarkdown } from "./frontmatter";
import { digest } from "./journal";
import { namesOnDisk } from "./names-on-disk";
import { exclusionPatterns, isExcluded, isSubtreeExcluded } from "./paths";
import { isWork, retry } from "./work-folder";

/**
 * What a plan depends on, by normalized path: the digest of the configuration, of each Markdown
 * file in the metadata directory, and of each note. Of every other file only the path counts,
 * because no rule reads what is in it. Several files with one path have one entry.
 */
export type CollectionState = Map<string, string>;

const CONFIGURATION = "typedmark.md";
const NAMED = "a file";
const UNREADABLE = "unreadable";

/**
 * The state of a collection. A plan takes it before it reads anything else, so each later
 * change makes a difference. With `notes` off, a note has no digest yet: `withNotesOf` gives it.
 */
export function collectionState(root: string, { notes = true } = {}): CollectionState {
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
  let config: Record<string, unknown> = {};
  if (existsSync(join(root, CONFIGURATION)))
    attempt(CONFIGURATION, () => {
      const content = readFileSync(join(root, CONFIGURATION));
      add(CONFIGURATION, digest(content));
      try {
        config = parseMarkdown(content).data;
      } catch {
        // The model reports it, and nothing is written then.
      }
    });
  const excludes = exclusionPatterns(config.exclude_paths);
  const metadata = (typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark").normalize("NFC");
  const visit = (folder: string, governed: boolean, git: boolean) => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = folder + entry.name;
      const own = governed || (!folder && entry.name.normalize("NFC") === metadata);
      if (!folder && (entry.name === CONFIGURATION || isWork(entry.name))) continue;
      if (!own && (entry.isDirectory() ? isSubtreeExcluded(path, excludes) : isExcluded(path, excludes))) continue;
      attempt(path, () => {
        // The model reads no links and no nested collections (CM-545 to CM-547).
        if (entry.isSymbolicLink() || lstatSync(join(root, path)).isSymbolicLink()) return;
        const inGit = git || entry.name === ".git";
        if (entry.isDirectory()) {
          if (own || !existsSync(join(root, path, CONFIGURATION))) visit(`${path}/`, own, inGit);
        } else if (!entry.isFile()) return;
        else if (path.endsWith(".md")) {
          // A lock of a moment must not look like a file that nobody may read.
          const read = () => digest(readFileSync(join(root, path)));
          add(path, own ? retry(read) : notes ? read() : NAMED);
        }
        // Git writes its own files all the time. A note there is one for the model, when no pattern excludes it.
        else if (!inGit) add(path, NAMED);
      });
    }
  };
  attempt("", () => visit("", false, false));
  return state;
}

/** The state with each note as the model read it, so that no note is read twice, and none can differ from what the plan saw. */
export function withNotesOf(state: CollectionState, { documents }: CollectionModel): CollectionState {
  const digests = new Map<string, string>();
  for (const { path, digest: own = NAMED } of documents) digests.set(path, [...(digests.get(path)?.split(" ") ?? []), own].sort().join(" "));
  return new Map([...state, ...digests]);
}

/** The paths that are new, gone, or different, in order. */
export function differences(before: CollectionState, now: CollectionState): string[] {
  return [...new Set([...before.keys(), ...now.keys()])].filter((path) => before.get(path) !== now.get(path)).sort();
}

/**
 * What a copy of the collection has in another way than the state of the collection. The copy
 * has neither `.git` nor links, so a nested collection whose configuration is a link looks like
 * a part of it.
 */
export function copyDifferences(state: CollectionState, copy: string, root: string): string[] {
  const disk = namesOnDisk(root);
  const isNested = (folder: string) => disk.forms(folder, "folder").some((name) => lstatSync(join(root, name, CONFIGURATION), { throwIfNoEntry: false }));
  const nested = (path: string) => path.split("/").some((_, index, segments) => index > 0 && isNested(segments.slice(0, index).join("/")));
  return differences(state, collectionState(copy)).filter((path) => !path.split("/").includes(".git") && (state.has(path) || !nested(path)));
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
