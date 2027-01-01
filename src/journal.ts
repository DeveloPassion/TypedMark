import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isName, isPlace, WORK } from "./paths";
import { digest } from "./digest";
import { InputError, reasonOf } from "./errors";
import { diskFiles } from "./disk-files";
import { beforeRecasing, folderObstacle, isSameName, listedName, obstacles, type Recased } from "./names";
import { occupied } from "./names-on-disk";
import { removeFile } from "./removal";
import { interruption, lock, release, retry, takeOver } from "./work-folder";

export { interruption, WORK };
/** In the work folder from the moment that every moved file waits there: a file that is not there has its new place. */
const PLACING = "placing";

/** The files of one change, by their names on the disk. */
export interface FileChange {
  /** Every file to write; `before` is the digest it must still have, absent for a new file. `mode` is for a file that keeps the one of another path. */
  files: Array<{ path: string; content: Uint8Array; before?: string; mode?: number }>;
  removed: Array<{ path: string; before: string }>;
  /** Files that move as they are. They are never read, so their size and their content do not matter. */
  moved?: Array<{ from: string; to: string }>;
  /** Folders that change only their case, on a disk that ignores it. The outer one comes first. */
  recased?: Recased[];
  /** Folders of the root that get another name with everything in them. */
  folders?: Recased[];
  /** Runs when no other writer can start any more, and before anything changes. It throws when the plan is out of date. */
  check?: () => void;
}
/**
 * The work folder shows how far each entry is. `<index>.new` waits there until
 * the file has its place, `<index>.old` until a recovery puts it back, and
 * `<index>.gone` is a removed file. So a recovery can stop and start again.
 */
interface Journal {
  /** Every path the change touches, with its content digests before and after. */
  entries: Array<{ path: string; before?: string; after?: string; mode?: number }>;
  /** Moved files wait as `<index>.moved`, so that two of them can swap places. */
  moved?: Array<{ from: string; to: string }>;
  /** Folders that get another name, also the ones that change more than their case: the way back is the same. */
  recased?: Recased[];
  folders: string[];
}
export interface Recovery {
  /** Files that somebody edited before the change reached them. They stay as they are. */
  kept: string[];
  /** Files that nobody can put back, because they were removed after the interruption. */
  missing: string[];
  /** Files that keep the new text, or stay away, because the copy of the old one is not complete. */
  lost: string[];
}

export { digest };

const CONFIGURATION = "typedmark.md";

/**
 * Write a change, all or nothing. The new and old contents and a journal go to a
 * work folder first; a failure restores from it, and so does `recoverFiles`
 * after an interrupted process.
 */
export function writeFiles(collectionRoot: string, change: FileChange): void {
  const at = (path: string) => join(collectionRoot, path);
  const work = at(WORK);
  const inWork = (index: number, kind: string) => join(work, `${index}.${kind}`);
  const { removed, moved = [], recased = [], folders: renamed = [] } = change;
  // A disk that ignores case finds `TypedMark.md` under the name of the format, and a rename onto it would change its name.
  const files = change.files.map((file) =>
    file.path === CONFIGURATION ? { ...file, path: listedName(diskFiles(collectionRoot), CONFIGURATION) ?? CONFIGURATION } : file,
  );
  const content = contentOf(at);
  // The folder keeps every other writer out, so it comes before the first look at a file.
  lock(collectionRoot);
  try {
    const journal = prepare();
    // Nothing in the collection changes before the journal is complete.
    writeFileSync(join(work, "journal.tmp"), JSON.stringify(journal));
    flush(join(work, "journal.tmp"));
    renameSync(join(work, "journal.tmp"), join(work, "journal.json"));

    const written = new Set([...files.map(({ path }) => path), ...moved.map(({ to }) => to)].map((path) => path.toLowerCase()));
    /** A removed file moves aside, so that a text that was saved at the last moment is still there to put back. */
    const removeOnes = (first: boolean) =>
      removed.forEach(({ path, before }, index) => {
        if (written.has(path.toLowerCase()) !== first) return;
        const gone = inWork(files.length + index, "gone");
        retry(() => renameSync(at(path), gone));
        if (digest(readFileSync(gone)) !== before) throw new InputError(`${path} changed during the write`);
      });
    // Every place was free. A file that is there now came later, or has this name in another case.
    const place = (source: string, path: string) => {
      mkdirSync(dirname(at(path)), { recursive: true });
      retry(() => {
        if (occupied(at(path))) throw new InputError(`${path} is taken`);
        renameSync(source, at(path));
      });
    };
    for (const { from, to } of renamed)
      retry(() => {
        // Some systems put a folder in the place of an empty one without a word.
        if (!isSameName(from, to) && occupied(at(to))) throw new InputError(`${to} is taken`);
        renameSync(at(from), at(to));
      });
    // Such a disk finds each file under both names of the folder, so the rest of the change does not notice.
    for (const { from, to } of recased) retry(() => renameSync(at(from), at(to)));
    removeOnes(true);
    moved.forEach(({ from }, index) => retry(() => renameSync(at(from), inWork(index, "moved"))));
    if (moved.length) writeFileSync(join(work, PLACING), "");
    files.forEach(({ path, before, mode }, index) => {
      const old = journal.entries[index]!.mode;
      if (before === undefined) place(inWork(index, "new"), path);
      else
        retry(() => {
          if (content(path) !== before) throw new InputError(`${path} changed during the write`);
          // A rename replaces the old file in one step, so the path is never missing. Windows refuses a read-only target.
          chmodSync(at(path), old! | 0o200);
          renameSync(inWork(index, "new"), at(path));
        });
      const next = mode ?? old;
      if (next !== undefined) chmodSync(at(path), next);
    });
    moved.forEach(({ to }, index) => place(inWork(index, "moved"), to));
    removeOnes(false);
    commit(work);
  } catch (error) {
    try {
      restore(collectionRoot);
    } catch (failure) {
      const both = `${message(error)}; ${message(failure)}`;
      // The files that are not back matter also when a defect of this tool stopped the write or the recovery.
      throw reasonOf(error) && reasonOf(failure) ? new InputError(both, {}, { cause: error }) : new Error(both, { cause: error });
    }
    throw error;
  }
  release(collectionRoot);
  removeEmptied(collectionRoot, [...removed.map(({ path }) => path), ...moved.map(({ from }) => from)]);

  /** Look at every file and every place once, and fill the work folder. */
  function prepare(): Journal {
    for (const { path, before } of [...files, ...removed])
      if (before !== undefined && content(path) !== before) throw new InputError(`${path} changed after the plan; nothing was written`);
    for (const { from } of moved) if (!occupied(at(from))) throw new InputError(`${from} is gone since the plan; nothing was written`);
    for (const folder of renamed) {
      const reason = folderObstacle(diskFiles(collectionRoot), folder);
      if (reason) throw new InputError(`${reason}; nothing was written`);
    }
    // On a case-insensitive disk, a file that only changes case finds itself at its target.
    const freed = new Set([...removed.map(({ path }) => path), ...moved.map(({ from }) => from)].map((path) => path.toLowerCase()));
    const created = [...files.filter(({ before }) => before === undefined).map(({ path }) => path), ...moved.map(({ to }) => to)];
    const obstacle = obstacles(diskFiles(collectionRoot), beforeRecasing(recased));
    for (const path of created) {
      const reason = obstacle(path);
      if (reason) throw new InputError(`${path} cannot be written: ${reason}; nothing was written`);
      if (occupied(at(path)) && !freed.has(path.toLowerCase())) throw new InputError(`${path} is taken; nothing was written`);
    }
    change.check?.();
    const folders = new Set<string>();
    for (const path of created) for (let folder = dirname(path); folder !== "." && !existsSync(at(folder)); folder = dirname(folder)) folders.add(folder);
    files.forEach((file, index) => {
      writeFileSync(inWork(index, "new"), file.content);
      if (file.before !== undefined) writeFileSync(inWork(index, "old"), readFileSync(at(file.path)));
    });
    return {
      entries: [...files.map((file) => ({ path: file.path, before: file.before, after: digest(file.content) })), ...removed].map((entry) => ({
        ...entry,
        ...(entry.before === undefined ? {} : { mode: statSync(at(entry.path)).mode }),
      })),
      moved,
      recased: [...renamed, ...recased],
      folders: [...folders].sort((left, right) => right.length - left.length),
    };
  }
}

/**
 * Put the old files of an interrupted change back. A file that somebody edited
 * is never overwritten: when the change had not reached it, it stays, and
 * otherwise the recovery stops before it changes anything.
 */
export function recoverFiles(collectionRoot: string): Recovery {
  return restore(collectionRoot, true);
}

/** `foreign` says that the journal comes from the disk, where a sync tool can have put it, and not from this write. */
function restore(collectionRoot: string, foreign = false): Recovery {
  const at = (path: string) => join(collectionRoot, path);
  const work = at(WORK);
  const content = contentOf(at);
  takeOver(collectionRoot);
  const result: Recovery = { kept: [], missing: [], lost: [] };
  const { kept, missing, lost } = result;
  if (existsSync(join(work, "journal.json"))) {
    const journal = readJournal(work);
    if (foreign) refuseOutside(collectionRoot, journal);
    const problems: string[] = [];
    let defect: { cause: unknown } | undefined;
    const attempt = (path: string, action: () => void) => {
      try {
        retry(action);
      } catch (error) {
        problems.push(`${path}: ${message(error)}`);
        // The other files still go back. Then a defect of this tool goes on as one.
        if (!reasonOf(error)) defect ??= { cause: error };
      }
    };
    const entries = journal.entries.map((entry, index) => {
      const file = (kind: string) => join(work, `${index}.${kind}`);
      const [waiting, old, gone] = [file("new"), file("old"), file("gone")];
      const kind = entry.before === undefined ? "new" : entry.after === undefined ? "removed" : "changed";
      return { ...entry, kind, waiting, source: existsSync(gone) ? gone : existsSync(old) ? old : undefined, placed: !existsSync(waiting) };
    });
    // Where the disk ignores case, a removed file can find the new one that has its name.
    const replaced = (path: string, now: string) =>
      entries.some((other) => other.kind === "new" && other.placed && other.after === now && other.path.toLowerCase() === path.toLowerCase());
    const conflicts: string[] = [];
    for (const { path, before, after, kind, placed, source } of entries) {
      const now = content(path);
      const late = kind === "removed" && source?.endsWith(".gone") && digest(readFileSync(source)) !== before;
      // A text that was saved at the last moment waits in the work folder, and the old one came back from elsewhere.
      if (late && now === before) conflicts.push(path);
      if (now === undefined || now === before) continue;
      if (kind === "new") {
        // A new file that still waits never got its place, so a file that is there belongs to somebody else.
        if (placed && now !== after) conflicts.push(path);
      } else if (kind === "changed" && now === after) continue;
      else if (kind === "removed" && replaced(path, now)) continue;
      // Saved during the write, and saved again since: both texts are the same one.
      else if (kind === "removed" && source && now === digest(readFileSync(source))) kept.push(path);
      else if (source && (kind === "removed" || placed)) conflicts.push(path);
      else kept.push(path);
    }
    const isListed = (path: string) => listedName(diskFiles(collectionRoot), path) === basename(path);
    const renamed = [...(journal.recased ?? [])].reverse();
    // The folders come first, so with another file in its place each one has its new name, and a folder with the old name belongs to somebody else.
    if (entries.some(({ kind, placed }) => kind === "changed" && placed))
      conflicts.push(...renamed.flatMap(({ from, to }) => (isListed(from) && isListed(to) ? [from] : [])));
    if (conflicts.length)
      throw new InputError(
        `These files changed after the interrupted write: ${conflicts.join(", ")}. Move each one out of the collection, recover again, and then bring your changes back; nothing was restored`,
      );
    // The inner folder first, because the outer one is in its path. A folder that has its old name already stays.
    for (const { from, to } of renamed) if (isListed(to) && !isListed(from)) attempt(to, () => renameSync(at(to), join(dirname(at(to)), basename(from))));
    // Moved files go back the way they came: first all into the work folder, then each to its old place.
    const moved = (journal.moved ?? []).map((move, index) => ({ ...move, waiting: join(work, `${index}.moved`) }));
    if (existsSync(join(work, PLACING))) {
      for (const { to, waiting } of moved) if (!occupied(waiting) && occupied(at(to))) attempt(to, () => renameSync(at(to), waiting));
      if (!problems.length) attempt(WORK, () => removeFile(join(work, PLACING)));
    }
    // A new file goes first: when only its case differs from an old name, the old name is free then.
    for (const { path, after, kind, placed, waiting } of entries)
      if (kind === "new" && placed && content(path) === after) attempt(path, () => renameSync(at(path), waiting));
    for (const { path, before, after, kind, mode, source } of entries) {
      if (kind === "new" || kept.includes(path)) continue;
      attempt(path, () => {
        const now = content(path);
        if (now === before) return chmodSync(at(path), mode ?? statSync(at(path)).mode);
        if (now !== undefined && now !== after) throw new InputError("it changed during the recovery");
        if (!source) return void (now === undefined ? missing : lost).push(path);
        // Only a power loss leaves such a copy. The other files can still go back.
        if (digest(readFileSync(source)) !== before && !source.endsWith(".gone")) return void lost.push(path);
        mkdirSync(dirname(at(path)), { recursive: true });
        if (now !== undefined) chmodSync(at(path), statSync(at(path)).mode | 0o200);
        if (mode !== undefined) chmodSync(source, mode);
        // In one step, so that a recovery that stops here finds the old file in one of the two places.
        renameSync(source, at(path));
      });
    }
    // While a file still has its new place, no other one goes back: the next recovery could not tell them apart.
    if (!existsSync(join(work, PLACING)))
      for (const { from, waiting } of moved) {
        if (!occupied(waiting)) {
          if (!occupied(at(from))) missing.push(from);
          continue;
        }
        attempt(from, () => {
          if (occupied(at(from))) throw new InputError("another file has this place now");
          mkdirSync(dirname(at(from)), { recursive: true });
          renameSync(waiting, at(from));
        });
      }
    if (problems.length) {
      const text = `Some files are not restored; ${WORK} keeps them, and update --recover tries again: ${problems.join("; ")}`;
      throw defect ? new Error(text, defect) : new InputError(text);
    }
    for (const folder of journal.folders) removeFolder(at(folder));
    commit(work);
  }
  release(collectionRoot);
  return result;
}

/** The digest of the file at a path, or undefined when nothing is there. */
const contentOf = (at: (path: string) => string) => (path: string) => {
  if (!existsSync(at(path))) return undefined;
  return statSync(at(path)).isFile() ? digest(readFileSync(at(path))) : "not a file";
};

function readJournal(work: string): Journal {
  try {
    const journal = JSON.parse(readFileSync(join(work, "journal.json"), "utf8")) as Journal;
    const { entries, moved = [], recased = [], folders } = journal;
    const texts = [...entries.map(({ path }) => path), ...[...moved, ...recased].flatMap(({ from, to }) => [from, to]), ...folders];
    if (texts.some((path) => typeof path !== "string")) throw new Error("a path is no text");
    return journal;
  } catch (error) {
    throw new InputError(
      `${WORK}/journal.json cannot be read, so nothing was restored. The old files are in that folder, as <number>.old and <number>.gone`,
      {},
      {
        cause: error,
      },
    );
  }
}

/** Folders of the metadata directory that the model reads through a link, so a write can go there too. */
const FOLLOWED = /^[^/]+\/(?:schemas|property-sets)$/u;

/** Stop before anything changes when the journal has a path that is no place in the collection. */
function refuseOutside(root: string, { entries, moved = [], recased = [], folders }: Journal): void {
  const windows = process.platform === "win32";
  const files = diskFiles(root);
  const had = new Set([...entries.flatMap(({ path, before }) => (before === undefined ? [] : [path])), ...[...moved, ...recased].map(({ from }) => from)]);
  const isInside = (path: string) => {
    if (!isPlace(path)) return false;
    for (let above = path; above !== "."; above = dirname(above)) {
      if (above !== path && files.kind(above) === "link" && !FOLLOWED.test(above)) return false;
      if (windows && !isName(basename(above), had.has(path)) && listedName(files, above) !== basename(above)) return false;
    }
    return true;
  };
  const paths = [...entries.map(({ path }) => path), ...[...moved, ...recased].flatMap(({ from, to }) => [from, to]), ...folders];
  const outside = paths.find((path) => !isInside(path));
  if (outside === undefined) return;
  throw new InputError(
    `${WORK}/journal.json has the path ${outside}, which is no place in this collection on this system, so nothing was restored. The old files are in that folder, as <number>.old and <number>.gone`,
  );
}

function flush(path: string): void {
  const file = openSync(path, "r+");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}

/** Without its journal the work folder restores nothing, so removing the journal commits the result. */
const commit = (work: string) => retry(() => removeFile(join(work, "journal.json")));

export const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Folders that the change emptied go too, up to the collection root. */
function removeEmptied(root: string, paths: string[]): void {
  for (const path of paths) for (let folder = dirname(path); folder !== "." && removeFolder(join(root, folder)); folder = dirname(folder));
}

/** Whether the folder is gone. One that has files stays, and so does one that another program holds: no file depends on it. */
function removeFolder(path: string): boolean {
  if (!existsSync(path)) return true;
  try {
    if (readdirSync(path).length) return false;
    rmdirSync(path);
    return true;
  } catch {
    return false;
  }
}
