import { bytesOf, sameBytes, textOf } from "./bytes";
import type { Change } from "./change";
import { type Entry, MemoryFiles } from "./collection-files";
import { type CollectionState, collectionState, isDigest, refuseChanged } from "./collection-state";
import { digest } from "./digest";
import { blockedTargets } from "./edits";
import { type ErrorReason, InputError, reasonOf } from "./errors";
import { beforeRecasing, CONFIGURATION, folderObstacle, isConfiguration, isSameName, namesOf, NO_BREAK, vaultName } from "./names";
import { DONE, elsewhere, INTERRUPTED, isName, isPlace, isWork, MOVED_ON, OVERTAKEN, STEP_FILE, WORK, WRITER } from "./paths";
import { basename, dirname } from "./posix-path";
import { scopeOf } from "./scope";

/** What a folder says of a file without reading it. */
export interface Seen {
  mtime: number;
  size: number;
}

/**
 * The files of a collection in a program that has no disk to give, such as Obsidian. Each path goes from the root of the
 * collection, with forward slashes. Everything is data, so the answers can come from another thread. Nobody may change
 * the bytes that a call gets.
 *
 * A call that ends with an error can have done all, nothing, or a part, and the app can stop in the middle of it. The writer
 * finds out. A call may try again for a moment while another program holds a file. Nothing here has to be on the
 * disk when a call ends, but a later call must see it.
 *
 * Several calls can run at the same time: `read` and `stat`, and `create` in the work folder, each with a path of its own. A call that changes a
 * file of the collection is always alone.
 */
export interface VaultFiles {
  /** What is in a folder, by the same names that the files of the plan had. Undefined when there is no folder, and an error when nobody can say. */
  list(folder: string): Promise<Entry[] | undefined>;
  /** The bytes of a file as they are, also of wrong UTF-8. Undefined only when there is nothing. */
  read(path: string): Promise<Uint8Array | undefined>;
  /** The time and the size as the disk has them now, and not an index. Undefined when there is nothing. A disk that ignores case also finds another case. */
  stat(path: string): Promise<Seen | undefined>;
  /** Write a new file in a folder that is there. False when something has the place, and then nothing changed. A stop can leave the start of the content. */
  create(path: string, content: Uint8Array): Promise<boolean>;
  /**
   * Compare the complete content of a file with `old`, and write `next` over it, with no other write of this program between the two.
   * False when it has another content or is gone, and then nothing changed. A stop can leave the start of `next`.
   */
  replace(path: string, old: Uint8Array, next: Uint8Array): Promise<boolean>;
  /**
   * Give a file, or a folder with everything in it, another place in a folder that is there. False when something has the place, and then nothing changed:
   * a disk that ignores case can say so for the file itself. A stop leaves the file in one of the two places. No link in another note may change.
   */
  move(from: string, to: string): Promise<boolean>;
  /** Remove a file. */
  remove(path: string): Promise<void>;
  /** Remove a folder. The writer asks only for one that it saw empty, because this can take everything in it. It can also always fail. */
  removeFolder(path: string): Promise<void>;
  /** Make a folder and the ones above it. One that is there stays as it is, and is no error. */
  makeFolder(path: string): Promise<void>;
}

/** Who writes. */
export interface Device {
  /** The same text at each start of the app, and another one for each vault and each device. It has only letters, digits, and "-", because it becomes a part of the name of a folder. */
  id: string;
  /** What a person calls the device. */
  name: string;
  /** The process of the app, where there is one. Then a command on the same machine can see that it does not run any more. */
  process?: { pid: number; host: string; platform: string };
}

export interface WriterOptions {
  /**
   * How far a write or a recovery is: the steps that are done, and all of them. It starts with none done, when the comparison and the copies are ready.
   * Nothing waits for it, and an error in it changes nothing.
   */
  progress?: (done: number, total: number) => unknown;
}

/** What an interrupted write left, before anything changes. All of it is empty when each file simply goes back. */
export interface Recovery {
  /** Notes in which the write stopped in the middle of the text, or that a person shortened to exactly such a text. They get the old text. */
  half: Array<{ path: string; digest: string }>;
  /** Notes with another text than the one of the write. The old text replaces it only after a copy of it. */
  edited: Array<{ path: string; digest: string }>;
  /** Places that a file must go back to, and that another file has now. Nothing goes back until they are free. */
  taken: string[];
  /** Files that are gone, and of which no copy is there. */
  missing: string[];
  /** Notes that keep the text that they have, because the copy of the old one is not complete. By the place where they come back. */
  lost: string[];
}

/** A file that the way back changes: one that gets its old text or its old place, one that comes back, or a new one that goes away. */
export interface InterruptedFile {
  /** Its place before the write. A file that the write created has the place that it got. */
  path: string;
  /** Its place now, when that is another one. Absent for a file that is not in the collection now, because the write or a person removed it. */
  now?: string;
  /** The write created it, so it goes away. Another file with this `path` can be in the list too, one that made room for it. */
  created?: true;
  /** It is a folder that got another name. It goes back with everything in it, and only its files with another change have an entry of their own. */
  folder?: true;
}

/** A write or a recovery that keeps each new one from starting. `recovery` is there when this device can put the files back. */
export interface Interruption {
  reason: ErrorReason;
  recovery?: Recovery;
  /**
   * What the way back changes, by path, together with `recovery`. A file is not here when the write did not come to it, when it is back already, or when it
   * keeps what it has, as one that is `missing` or `lost` in the same place. With `taken`, nothing goes back yet, and the list has what goes back when these places are free. A
   * file is left out when both of its places are in `taken`, because then nobody can tell whether it moved. So look again when they are free.
   */
  files?: InterruptedFile[];
  /** All of the write is done, and it waits for an answer, as after `changed`: `keep` completes it, and `recover` goes back. */
  waits?: true;
  /** Nobody can read who writes. `recover` needs the word of the person that no other device does. */
  unnamed?: true;
}

export type WriteResult =
  | { kind: "written" }
  /** Nothing is written, or all of it is back. `recovery` says what could not go back. */
  | { kind: "refused"; reason: ErrorReason; recovery?: Recovery }
  /** All is written, and these files are not as planned any more. `keep` completes the write, and `recover` goes back. No other write starts before that. */
  | { kind: "changed"; paths: string[]; reason?: ErrorReason }
  /** The write stopped, and not all files are back. `look` and `recover` do the rest. */
  | { kind: "interrupted"; reason: ErrorReason; recovery?: Recovery };

export type RecoveryResult =
  /** The old files are back, except the ones that `recovery` names. `copies` says where the edited texts are. */
  | { kind: "recovered"; recovery: Recovery; copies: Array<{ path: string; copy: string }> }
  /** The write was complete, and only its folder was left. The new files stay. */
  | { kind: "written" }
  /** It is not what the person saw, or a place is taken. Nothing changed. */
  | { kind: "look"; recovery: Recovery }
  /**
   * It did not start, or it stopped. It can start again. With `recovery`, all files are back, and only the lock is still there. With `complete` too, the
   * write was complete, and the new files stay. `copies` names each copy that is there already.
   */
  | { kind: "refused"; reason: ErrorReason; recovery?: Recovery; complete?: true; copies?: Array<{ path: string; copy: string }> };

/** One file and one change. A removed file moves into the work folder. */
type Step =
  | { kind: "move"; from: string; path: string }
  | { kind: "text"; path: string; before: string; after: string }
  | { kind: "create"; path: string; after: string };

/**
 * In the work folder, each step has files with its number and the token of the write: `old` and `new` are its two texts, `start` says that it began, and
 * `back` that it is as if it never began. `undo` says that a recovery writes its old text. `gone` is a removed file, and `away` a new one that a recovery took back.
 * A sync tool can bring a part of the folder, or files of another write. The token tells them apart, and the name of the journal says how far the write is.
 */
interface VaultJournal {
  form: number;
  token: string;
  /** The device that wrote. A sync tool can bring its journal beside the name of another one. */
  id: string;
  steps: Step[];
}
const FORM = 2;
/** Nothing has changed yet. It is the first file, so texts without a journal are never the ones of a write that did not begin. */
const PLANNED = `${WORK}/journal.tmp`;
const JOURNAL = `${WORK}/journal.json`;
/** All is written. */
const COMPLETE = `${WORK}/complete`;
/** An empty file: the files go back, so a journal that gets the name `complete` late does not count. */
const UNDOING = `${WORK}/undoing`;
/** All is back. */
const UNDONE = `${WORK}/undone`;
/** An empty file beside the journal: all steps are done, and the person has to say whether the new files stay. */
const WAITS = `${WORK}/waits`;
const JOURNALS = [PLANNED, JOURNAL, COMPLETE, UNDONE];
const LOCK = `${WORK}/${WRITER}`;
/** The kinds of files in the work folder that are only copies or marks. */
const TEXTS = ["old", "new", "start", "back", "undo"];
const EMPTY = new Uint8Array();
const pathOf = (step: Step) => (step.kind === "move" ? step.from : step.path);
const inWork = (write: string, step: number, kind: string) => `${WORK}/${step}.${write}.${kind}`;
const stay = "nothing was written";
const BY_HAND = `To end this without a recovery, put the old texts back yourself: they are in ${WORK}, as <number>.<letters>.old and <number>.<letters>.gone. Then remove that folder`;
const REST = `When a sync tool brings this folder, wait for the rest of it, and recover again. ${BY_HAND}`;
const moving = () => new InputError(`${WORK} changes at this moment, because another write or recovery runs; try again`);
const incomplete = (file: string) => new InputError(`${file} is not there, so nothing was restored. ${REST}`);
/** A file that the writer of a command puts into the work folder. It has no token. */
const OF_COMMAND = /^(?:\d+\.\w+|placing)$/u;

export { vaultName };
/** Two names that some disk takes for one have one form here, so to compare it is only a guess that is careful. */
const caseless = (path: string) => vaultName(path).toLowerCase().toUpperCase();

const token = () => [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const startOf = (part: Uint8Array, whole: Uint8Array | undefined) =>
  whole !== undefined && part.length < whole.length && sameBytes(part, whole.subarray(0, part.length));

/** How many calls run at the same time where their order says nothing. */
const TOGETHER = 8;
/** Do the same work for each item, some of them at the same time. After an error nothing starts any more, and it comes out when no call runs. */
async function each<Item>(items: readonly Item[], work: (item: Item) => Promise<unknown>): Promise<void> {
  const left = [...items].reverse();
  const errors: unknown[] = [];
  const worker = async () => {
    while (left.length && !errors.length) await work(left.pop()!).catch((error: unknown) => errors.push(error));
  };
  await Promise.all(Array.from({ length: TOGETHER }, worker));
  if (errors.length) throw errors[0];
}

const nameOf = (file: string) => file.slice(file.lastIndexOf("/") + 1);

/** An error of a call is a reason of the disk. Every other one is a defect of this tool, and stays one. */
const asked =
  <Given extends unknown[], Answer>(action: (...given: Given) => Promise<Answer>, files?: VaultFiles) =>
  async (...given: Given): Promise<Answer> => {
    try {
      return await action.apply(files, given);
    } catch (error) {
      throw reasonOf(error) ? error : new InputError(error instanceof Error ? error.message : String(error), {}, { cause: error });
    }
  };
/**
 * The path by the names that the folders list, and for a new name the one that Obsidian gives. A plan can have decomposed letters for a file that has composed
 * ones since its last move, and not each disk takes them for one name.
 */
async function real(files: VaultFiles, path: string): Promise<string> {
  if (/^[ -~]*$/u.test(path)) return path;
  const parent = dirname(path) === "." ? "" : await real(files, dirname(path));
  const names = (await files.list(parent).catch(() => undefined))?.map(({ name }) => name) ?? [];
  const name = basename(path);
  const found = names.includes(name) ? name : names.find((other) => vaultName(other) === vaultName(name));
  return `${parent && `${parent}/`}${found ?? vaultName(name)}`;
}
function answered(files: VaultFiles): VaultFiles {
  const own: VaultFiles = {
    list: asked(files.list, files),
    read: asked(files.read, files),
    stat: asked(files.stat, files),
    create: asked(files.create, files),
    replace: asked(files.replace, files),
    move: asked(files.move, files),
    remove: asked(files.remove, files),
    removeFolder: asked(files.removeFolder, files),
    makeFolder: asked(files.makeFolder, files),
  };
  const at = (path: string) => real(own, path);
  /** Almost each path has its real name already, so only one that finds nothing costs a second look. */
  const found = async <Answer>(path: string, look: (path: string) => Promise<Answer | undefined>) => {
    const answer = await look(path);
    if (answer !== undefined) return answer;
    const other = await at(path);
    return other === path ? undefined : look(other);
  };
  return {
    ...own,
    list: (folder) => found(folder, own.list),
    read: (path) => found(path, own.read),
    stat: (path) => found(path, own.stat),
    create: async (path, content) => own.create(await at(path), content),
    replace: async (path, old, next) => own.replace(await at(path), old, next),
    move: async (from, to) => own.move(await at(from), await at(to)),
    makeFolder: async (path) => own.makeFolder(await at(path)),
  };
}

/** The reason for a caller. A defect of this tool goes on. */
function told(error: unknown): ErrorReason {
  const reason = reasonOf(error);
  if (!reason) throw error;
  return { rule_id: "ER-14", ...reason };
}

/**
 * Writes changes into one collection, all or nothing, and puts back what a stop left. Each collection has one writer,
 * because the queue that keeps two operations apart is here.
 */
export class VaultWriter {
  readonly #files: VaultFiles;
  readonly #device: Device;
  readonly #windows: boolean;
  readonly #options: WriterOptions;
  #queue: Promise<unknown> = Promise.resolve();
  /** What this writer put into the lock. With another text there, somebody else took it. */
  #name: Uint8Array = EMPTY;
  /** What the last look at a complete write found, until the person decides, and the token of that write. */
  #changed: { paths: string[]; write: string } | undefined;

  constructor(files: VaultFiles, device: Device, options: WriterOptions = {}) {
    if (!/^[\w-]+$/.test(device.id)) throw new Error(`${device.id} cannot be a part of the name of a folder`);
    this.#files = answered(files);
    this.#device = device;
    this.#options = options;
    this.#windows = device.process?.platform === "win32";
  }

  /**
   * Write a change with the state of its plan. Every note is read again and compared, or with `seen` only the ones of the
   * plan and those whose time or size is another one. `seen` has the answers of `stat` that were the same before and after the reading of the plan.
   */
  write(change: Change, state: CollectionState, seen?: ReadonlyMap<string, Seen>): Promise<WriteResult> {
    return this.#next(async () => {
      const files = this.#files;
      try {
        await this.#lock();
      } catch (error) {
        return { kind: "refused", reason: told(error) };
      }
      const write = token();
      const known: Known = { form: FORM, token: write, id: this.#device.id, steps: [], begun: -1 };
      try {
        const { steps, contents, removed, folders } = await prepared(files, change, state, write, seen);
        known.steps = steps;
        const { begun: _, ...journal } = known;
        await this.#work(PLANNED, bytesOf(JSON.stringify(journal satisfies VaultJournal)));
        // Nothing has changed yet, so a stop between any of them leaves only copies.
        await each([...contents], ([name, content]) => this.#work(name, content));
        await this.#still();
        // Without this name, nothing has changed yet.
        if (!(await files.move(PLANNED, JOURNAL))) throw new InputError(`${JOURNAL} is taken`);
        this.#progress(0, steps.length);
        for (const [index, step] of steps.entries()) {
          known.begun = index;
          await this.#do(step, (kind) => inWork(write, index, kind), contents, folders);
          // A text that was saved at the last moment went along, and goes back with the file.
          const before = removed.get(step);
          if (before && !sameBytes((await files.read(step.path)) ?? EMPTY, before)) throw new InputError(`${pathOf(step)} changed during the write`);
          this.#progress(index + 1, steps.length);
        }
        const changed = await lastLook(files, change);
        if (changed.length) {
          this.#changed = { paths: changed, write };
          // A new start of the program can ask again. Without this mark, it can only go back.
          await files.create(WAITS, EMPTY).catch(() => false);
          return { kind: "changed", paths: changed };
        }
        await this.#complete();
      } catch (error) {
        return await this.#goBack(error, known);
      }
      await this.#release(write);
      return { kind: "written" };
    });
  }

  /** Complete a write whose files are not as planned any more. */
  keep(): Promise<WriteResult> {
    return this.#next(async () => {
      try {
        this.#changed ??= await this.#waiting();
      } catch (error) {
        return { kind: "refused", reason: told(error) };
      }
      if (!this.#changed) throw new Error("No write waits for an answer");
      const { paths, write } = this.#changed;
      try {
        const found = await this.#interruption();
        const names = new Set((await this.#files.list(WORK))?.map(({ name }) => name));
        if (found?.whose !== "own" || names.has(nameOf(UNDOING)) || names.has(nameOf(UNDONE))) {
          this.#changed = undefined;
          const reason = found && found.whose !== "own" ? found.reason : { rule_id: "ER-14", message: "A recovery came first, so there is nothing to keep" };
          return { kind: found ? "interrupted" : "refused", reason };
        }
        // A recovery that stopped at the lock changed nothing else.
        if (!found.text || !sameBytes(found.text, this.#name)) await this.#takeOver();
        await this.#complete();
      } catch (error) {
        return { kind: "changed", paths, reason: told(error) };
      }
      this.#changed = undefined;
      await this.#release(write);
      return { kind: "written" };
    });
  }

  /**
   * What keeps a write from starting, and what a recovery would do. It changes no file of the collection, and removes only the folder of an own write that has
   * nothing to put back. Undefined when a write can start.
   */
  look(): Promise<Interruption | undefined> {
    return this.#next(() => this.#question());
  }

  /**
   * Put the old files back. `shown` is the recovery that the person saw and accepted: with another half-written or edited note, nothing changes.
   * `copy` keeps an edited text outside the collection, and gives the name of the copy when that is complete. For an `unnamed` write, `agreed` says that
   * the person knows of no other device that writes.
   */
  recover(shown: Recovery, copy: (path: string, content: Uint8Array) => Promise<string>, agreed = false): Promise<RecoveryResult> {
    return this.#next(async () => {
      let whose: string;
      try {
        whose = await this.#takeOver(agreed);
      } catch (error) {
        return { kind: "refused", reason: told(error) };
      }
      const copies: Array<{ path: string; copy: string }> = [];
      const said = () => (copies.length ? { copies } : {});
      try {
        const found = await examine(this.#files, this.#windows, whose === "own" ? this.#device.id : undefined);
        const { state, recovery, undo } = found;
        const known = new Set([...shown.half, ...shown.edited].map(({ path, digest }) => `${digest} ${path}`));
        if (recovery.taken.length || [...recovery.half, ...recovery.edited].some(({ path, digest }) => !known.has(`${digest} ${path}`))) {
          await this.#giveUp();
          return { kind: "look", recovery };
        }
        // Each copy is complete before anything changes.
        for (const { copy: edited } of undo) if (edited) copies.push({ path: edited.path, copy: await asked(copy)(edited.path, edited.content) });
        const stuck = await this.#end(found, (done, total) => this.#progress(done, total));
        const complete = state === "complete";
        if (stuck) return { kind: "refused", reason: told(notGone(stuck)), recovery, ...(complete ? { complete } : {}), ...said() };
        return complete ? { kind: "written" } : { kind: "recovered", recovery, copies };
      } catch (error) {
        await this.#giveUp();
        return { kind: "refused", reason: told(error), ...said() };
      }
    });
  }

  /** The write of an earlier start of this program that waits for an answer, and what is not as planned now. */
  async #waiting(): Promise<{ paths: string[]; write: string } | undefined> {
    const names = new Set((await this.#files.list(WORK))?.map(({ name }) => name));
    if (!names.has(nameOf(WAITS)) || names.has(nameOf(UNDOING)) || (await this.#interruption())?.whose !== "own") return undefined;
    const { state, write, recovery } = await examine(this.#files, this.#windows, this.#device.id);
    const { half, edited, taken, missing } = recovery;
    return state === "begun" && write !== undefined
      ? { paths: [...half.map(({ path }) => path), ...edited.map(({ path }) => path), ...taken, ...missing], write }
      : undefined;
  }

  /** Put the files back, and give the lock back. The answer says why the lock is still there. */
  async #end(found: Found, progress?: WriterOptions["progress"]): Promise<string | undefined> {
    // From here the way goes back, so the write cannot be kept any more.
    this.#changed = undefined;
    await putBack(this.#files, found, () => this.#still(), progress);
    return this.#release(found.write);
  }

  /** What only a person can answer. A lock of this device that has nothing to put back ends here. */
  async #question(): Promise<Interruption | undefined> {
    const look = (whose: string) => examine(this.#files, this.#windows, whose === "own" ? this.#device.id : undefined);
    try {
      await this.#bringBack();
      let found = await this.#interruption();
      const waits = this.#changed ?? (await this.#waiting());
      if (found?.whose === "own" && !waits && !hasQuestion(await look("own"))) {
        try {
          await this.#takeOver();
          // It can be another one since then.
          const now = await look("own");
          if (hasQuestion(now) || (await this.#end(now))) await this.#giveUp();
        } catch {
          await this.#giveUp();
        }
        found = await this.#interruption();
      }
      if (!found || found.whose === "nobody") return undefined;
      if (found.whose === "other") return { reason: found.reason };
      const { state, recovery, undo, files, isLate } = await look(found.whose);
      const late = isLate ? undo.flatMap(({ move }) => move?.to ?? []) : [];
      const reason =
        state === "complete"
          ? "An earlier write is complete, and only its folder is left. A recovery removes that folder, and the new files stay"
          : state !== "begun"
            ? "All files are as they were before an earlier write, and only its folder is left. A recovery removes that folder"
            : late.length
              ? `${late.join(", ")} went into ${WORK} after the other files were back. A recovery puts it back`
              : waits
                ? "All of an earlier write is done, but some files changed after it. Keep the new files, or put the old ones back"
                : found.reason.message;
      return {
        reason: { ...found.reason, message: reason },
        recovery,
        files,
        ...(waits && state === "begun" ? { waits: true } : {}),
        ...(found.whose === "unnamed" ? { unnamed: true } : {}),
      };
    } catch (error) {
      return { reason: told(error) };
    }
  }

  /** The folders of this device beside the lock. */
  async #beside(): Promise<string[]> {
    const base = `${WORK}-${this.#device.id}`;
    const isOwn = (name: string) => name === base || (name.startsWith(`${base}-`) && TOKEN.test(name.slice(base.length + 1)));
    return ((await this.#files.list("")) ?? []).map(({ name }) => name).filter(isOwn);
  }

  /** A removed note can come into the folder after the way back, and a stop can leave it beside the lock. Then that folder is the lock again. */
  async #bringBack(): Promise<void> {
    const files = this.#files;
    if (await files.list(WORK)) return;
    for (const folder of await this.#beside()) {
      const names = new Set((await files.list(folder))?.map(({ name }) => name));
      if (!names.has(nameOf(UNDONE))) continue;
      const { token: write = "", steps } = (parsed(await files.read(`${folder}/${nameOf(UNDONE)}`)) ?? {}) as Partial<VaultJournal>;
      const isLate = (step: Step, index: number) => step.path === inWork(write, index, "gone") && names.has(nameOf(step.path));
      if (Array.isArray(steps) && steps.some(isLate)) return void (await files.move(folder, WORK));
    }
  }

  /** Tell the caller how far it is. What the caller does with it is no part of the write. */
  #progress(done: number, total: number): void {
    // Also when the answer is a promise that ends with an error.
    void (async () => this.#options.progress?.(done, total))().catch(() => undefined);
  }

  /** One operation after the other. So a lock of this device that an operation finds is never the one of a write that runs. */
  #next<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(operation);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #work(name: string, content: Uint8Array): Promise<void> {
    if (!(await this.#files.create(name, content))) throw new InputError(`${name} is taken`);
  }

  /** Stop when the lock has another name now: another writer with this id, or a command, puts the files back. */
  async #still(message = OVERTAKEN): Promise<void> {
    // Another program can hold the file for a moment, and to stop for that would leave the change half done.
    const read = async (waits: readonly number[]): Promise<Uint8Array | undefined> => {
      try {
        return await this.#files.read(LOCK);
      } catch (error) {
        const [wait, ...rest] = waits;
        if (wait === undefined) throw error;
        await new Promise<void>((done) => setTimeout(done, wait));
        return read(rest);
      }
    };
    if (!sameBytes((await read([50, 100, 150, 300, 400])) ?? EMPTY, this.#name)) throw new InputError(message);
  }

  async #do(step: Step, own: (kind: string) => string, contents: ReadonlyMap<string, Uint8Array>, folders: Set<string>): Promise<void> {
    const files = this.#files;
    const folder = dirname(step.path);
    if (folders.delete(folder)) await files.makeFolder(folder);
    await this.#work(own("start"), EMPTY);
    // Directly before the step, so that only this one call can meet a recovery that starts now.
    await this.#still();
    const after = contents.get(own("new"));
    const done =
      step.kind === "move"
        ? await files.move(step.from, step.path)
        : step.kind === "text"
          ? await files.replace(step.path, contents.get(own("old"))!, after!)
          : await files.create(step.path, after!);
    // A call that tried twice can find its own work, and then it says no.
    if (!done && !(await isDone(files, step, looker(files)))) {
      // The file there is of somebody else, or has the text of somebody else, so the way back leaves it alone.
      await this.#work(own("back"), EMPTY);
      throw new InputError(step.kind === "text" ? `${step.path} changed during the write` : `${step.path} is taken`);
    }
  }

  /** All is written: from this name on, nothing goes back. */
  async #complete(): Promise<void> {
    await this.#still();
    await named(this.#files, COMPLETE, JOURNAL);
    await this.#still();
  }

  /** Put all files back after an error, without a question, because this write knows what it did. */
  async #goBack(error: unknown, known: Known): Promise<WriteResult> {
    let recovery: Recovery | undefined;
    const stopped = (failure: unknown): WriteResult => {
      // The files that are not back matter also when a defect of this tool stopped the write.
      if (!reasonOf(error) || !reasonOf(failure)) throw new Error(`${String(error)}; ${String(failure)}`, { cause: error });
      const messages = new Set([told(error).message, told(failure).message]);
      return { kind: "interrupted", reason: { ...told(error), message: [...messages].join("; ") }, ...(recovery ? { recovery } : {}) };
    };
    try {
      await this.#still();
    } catch (other) {
      // Somebody else has the files now, and two ways back at one time would mix them.
      return stopped(other);
    }
    try {
      const found = await examine(this.#files, this.#windows, this.#device.id, known);
      if (found.state !== "complete") {
        recovery = found.recovery;
        if (recovery.taken.length || recovery.edited.length) throw new InputError(`Not all files are back: ${message(recovery)}`);
        await putBack(this.#files, found, () => this.#still());
      }
      await this.#release(known.token);
    } catch (other) {
      await this.#giveUp();
      return stopped(other);
    }
    // The error came after the last step was done.
    if (!recovery) return { kind: "written" };
    return { kind: "refused", reason: told(error), ...(recovery.missing.length || recovery.lost.length ? { recovery } : {}) };
  }

  /** Take the lock, or stop. The folder gets its name in one step and with its owner in it. */
  async #lock(): Promise<void> {
    const files = this.#files;
    const question = await this.#question();
    if (question) throw new InputError(question.reason.message);
    const base = `${WORK}-${this.#device.id}`;
    // A rename that came late can leave an empty folder. No lock is ever empty.
    if (await files.list(WORK)) await files.move(WORK, `${base}-${token()}`);
    for (const name of await this.#beside()) await clear(files, name);
    // A file in there that nobody may delete keeps its folder.
    const own = (await files.list(base))?.length ? `${base}-${token()}` : base;
    try {
      await files.makeFolder(own);
      this.#name = this.#identity();
      if (!(await files.create(`${own}/${WRITER}`, this.#name))) throw new InputError(`${own} still has files; ${stay}`);
      await files.move(own, WORK);
      await this.#still(MOVED_ON);
    } catch (error) {
      await clear(files, own);
      throw error;
    }
  }
  #identity(): Uint8Array {
    const { id, name, process } = this.#device;
    // The last one makes each text another one, so that a recovery sees whose name it takes away.
    return bytesOf(JSON.stringify({ ...process, device: name, id, token: token() }));
  }

  /** Why no write can start: another one has the lock, or one of this device did not end. */
  async #interruption(isAgain = false): Promise<{ whose: "own" | "other" | "unnamed" | "nobody"; reason: ErrorReason; text?: Uint8Array } | undefined> {
    const entries = await this.#files.list(WORK);
    if (!entries) return undefined;
    const reason = (text: string): ErrorReason => ({ rule_id: "ER-14", message: text });
    if (!entries.length) return { whose: "nobody", reason: reason(INTERRUPTED) };
    // Where a recovery stopped while it took the lock, the old name is beside the new one, which can be incomplete.
    const names = entries.map(({ name }) => name).filter((name) => name === WRITER || name.startsWith(`${WRITER}-`));
    const text = names.includes(WRITER) ? await this.#files.read(LOCK) : undefined;
    for (const name of names.sort()) {
      const own = name === WRITER ? text : await this.#files.read(`${WORK}/${name}`);
      // The write ended, or a recovery took the lock, after the list.
      if (!own && isAgain) throw moving();
      if (!own) return this.#interruption(true);
      const owner = ownerIn(own);
      if (!owner) continue;
      if (owner.id === this.#device.id) return { whose: "own", reason: reason("An earlier write was interrupted; put the old files back first"), text };
      if (owner.device !== undefined) return { whose: "other", reason: reason(elsewhere(owner.device, name)) };
      if (owner.pid === undefined) break;
      return { whose: "other", reason: reason(`Process ${owner.pid} of ${owner.host} writes; wait for it. If it stopped: ${INTERRUPTED}`) };
    }
    if (entries.some(({ name }) => OF_COMMAND.test(name))) return { whose: "other", reason: reason(INTERRUPTED) };
    return { whose: "unnamed", reason: reason(`Nobody can read in ${WORK} which device writes. When no other one does, recover on this device`), text };
  }

  /** Take the lock of an earlier write of this device. Of several recoveries, only one can move the name away. */
  async #takeOver(agreed = false): Promise<string> {
    const files = this.#files;
    const found = await this.#interruption();
    if (!found || found.whose === "nobody") throw new InputError("There is no interrupted write to recover");
    if (found.whose === "other" || (found.whose === "unnamed" && !agreed)) throw new InputError(found.reason.message);
    const taken = `${LOCK}-${token()}`;
    if (found.text) {
      if (!(await files.move(LOCK, taken))) throw new InputError(MOVED_ON);
      if (!sameBytes((await files.read(taken)) ?? EMPTY, found.text)) {
        await files.move(taken, LOCK);
        throw new InputError(MOVED_ON);
      }
    }
    if (await files.stat(`${WORK}/${DONE}`)) await files.remove(`${WORK}/${DONE}`);
    this.#name = this.#identity();
    await files.create(LOCK, this.#name);
    await this.#still(MOVED_ON);
    if (found.text) await files.remove(taken);
    return found.whose;
  }

  /** Give the lock back. The files are as they should be, so an error is no failure of the write. The answer says why the lock is still there. */
  async #release(write: string | undefined): Promise<string | undefined> {
    let late: string | undefined;
    try {
      await this.#still();
      late = await setAside(this.#files, `${WORK}-${this.#device.id}`, write);
    } catch (error) {
      await this.#giveUp();
      return told(error).message;
    }
    if (late) throw notBack(late);
    return undefined;
  }

  /** Say that nobody writes any more, although the lock is there, so that another program can recover while this one still runs. */
  async #giveUp(): Promise<void> {
    try {
      await this.#still();
      await this.#files.create(`${WORK}/${DONE}`, EMPTY);
    } catch {
      // Then the other program waits for the end of this one.
    }
  }
}

/** Give the journal another name. It can have it already, because a call with an error can have done its work. */
async function named(files: VaultFiles, name: string, ...from: string[]): Promise<void> {
  let failure: unknown = new InputError(`${JOURNAL} cannot become ${name}`);
  for (const old of from)
    try {
      if ((await files.stat(old)) && (await files.move(old, name))) return;
    } catch (error) {
      failure = error;
    }
  // The file with this name can also be the journal of another write.
  for (const old of from) if (await files.stat(old)) throw failure;
  if (!(await files.stat(name))) throw failure;
}

/**
 * Give the lock back in one step, and remove what nobody needs. A file that is the only copy of something never goes. A rename that came after the way back
 * can leave a removed note in the folder. Then the lock stays, and the answer is its name: the next recovery puts it back.
 */
export async function setAside(files: VaultFiles, aside: string, write: string | undefined): Promise<string | undefined> {
  const names = ((await files.list(WORK)) ?? []).map(({ name }) => name);
  const complete = names.includes(nameOf(COMPLETE)) && !names.includes(nameOf(UNDOING));
  const isOwn = (name: string, kinds: readonly string[]) => {
    const [, , own, kind] = STEP_FILE.exec(name) ?? [];
    return own !== undefined && own === write && kinds.includes(kind!);
  };
  const done = [...TEXTS, "away", ...(complete ? ["gone"] : [])];
  const isNeedless = (name: string) => isOwn(name, done) || [DONE, nameOf(UNDOING), nameOf(WAITS)].includes(name) || name.startsWith(`${WRITER}-`);
  // Obsidian knows a note that moved here by this path. And on Windows a folder gets no other name while a window that was loaded again in the middle of a
  // write keeps a file in it open. Only the name of the owner and the one that says how far the write is have to stay until then.
  // One after the other: while many go at once, a look of another window finds no moment at which the folder stays the same.
  for (const name of [...names.filter(isNeedless), nameOf(PLANNED)]) if (names.includes(name)) await files.remove(`${WORK}/${name}`).catch(() => undefined);
  let folder = aside;
  const isMoved = async () => {
    try {
      return await files.move(WORK, folder);
    } catch (error) {
      // Such a window can also have the journal open. When only the name of the owner is beside it, nobody needs it any more.
      const left = ((await files.list(WORK)) ?? []).map(({ name }) => name);
      const journals = left.filter((name) => JOURNALS.map(nameOf).includes(name));
      if (!journals.length || left.length > journals.length + Number(left.includes(WRITER))) throw error;
      const texts = await Promise.all(journals.map(async (name) => ({ path: `${WORK}/${name}`, text: (await files.read(`${WORK}/${name}`)) ?? EMPTY })));
      for (const { path } of texts) await files.remove(path);
      return files.move(WORK, folder).catch(async (other) => {
        // Something else is open, and the next look has to know how far the write is.
        for (const { path, text } of texts) await files.create(path, text);
        throw other;
      });
    }
  };
  if (!(await isMoved())) {
    folder = `${aside}-${token()}`;
    if (!(await isMoved())) throw new InputError(`${folder} is taken`);
  }
  // From here on, no late rename finds the folder.
  const late = complete ? undefined : (await files.list(folder))?.find(({ name }) => isOwn(name, ["gone"]));
  if (late) await files.move(folder, WORK);
  else await clear(files, folder, write);
  return late?.name;
}
export const notGone = (reason: string) =>
  new InputError(`All files are as they should be, but ${WORK} cannot go away now: ${reason}. Recover again to end this`);
export const notBack = (name: string) => new InputError(`${WORK}/${name} came there during the recovery, and is not back; start it again`);

/**
 * Remove a folder beside the lock. The files of a write go when `write` is its token, or when the journal there has it. A removed note, a file of another
 * write, and a file that nobody knows stay, and the folder with them. The name goes last, because it says whose folder this is.
 */
async function clear(files: VaultFiles, folder: string, write?: string): Promise<void> {
  try {
    const names = ((await files.list(folder)) ?? []).map(({ name }) => name);
    const journal = JOURNALS.map(nameOf).find((name) => names.includes(name));
    const token = write ?? (journal && tokenOf(await files.read(`${folder}/${journal}`)));
    const isText = (name: string) => {
      const [, , other, kind] = STEP_FILE.exec(name) ?? [];
      return other !== undefined && other === token && TEXTS.includes(kind!);
    };
    const isMark = (name: string) => [...JOURNALS, UNDOING, WAITS].map(nameOf).includes(name) || name === DONE || name.startsWith(WRITER);
    for (const name of names.filter(isText)) await files.remove(`${folder}/${name}`);
    if (names.some((name) => !isText(name) && !isMark(name))) return;
    for (const name of names.filter(isMark).sort((left, right) => Number(left === WRITER) - Number(right === WRITER))) await files.remove(`${folder}/${name}`);
    if ((await files.list(folder))?.length === 0) await files.removeFolder(folder);
  } catch {
    // It only takes some space, and the next write tries again.
  }
}

const message = ({ taken, edited }: Recovery) =>
  [...taken.map((path) => `${path} is taken`), ...edited.map(({ path }) => `${path} has another text`)].join(", ");

/** Compare the collection with the plan, look at each place, and make the steps. Nothing changes. */
async function prepared(files: VaultFiles, change: Change, state: CollectionState, write: string, seen: ReadonlyMap<string, Seen> = new Map()) {
  const moves = [...change.moves, ...change.carried];
  const [olds, sources, targets] = [
    [...change.files, ...change.removed].flatMap(({ path, before }) => (before ? [{ path, before }] : [])),
    [...change.removed.map(({ path }) => path), ...moves.map(({ from }) => from)],
    [...change.files.filter(({ before }) => !before).map(({ path }) => path), ...moves.map(({ to }) => to)],
  ];
  const planned = new Set([...olds.map(({ path }) => path), ...sources]);
  const renamed = change.folders ?? [];
  const odd = [...planned, ...targets, ...renamed.flatMap(({ from, to }) => [from, to])].find((path) => path.search(NO_BREAK) >= 0);
  if (odd !== undefined) throw new InputError(`Obsidian writes a normal space for the no-break space in ${odd}; ${stay}`);

  const ignoresCase = (await files.stat(`${WORK}/${WRITER.toUpperCase()}`)) !== undefined;
  const { now, known, unread } = await walked(files, ignoresCase, async (path) => {
    const [before, digest] = [seen.get(path), state.get(path.normalize("NFC"))];
    // Two files with one path have one entry, which says nothing about each of them.
    if (!before || !digest || digest.includes(" ") || planned.has(path)) return undefined;
    const after = await files.stat(path);
    return after?.mtime === before.mtime && after.size === before.size ? digest : undefined;
  });
  const [held] = [...unread].filter(([path]) => isDigest(state.get(path.normalize("NFC"))));
  if (held) throw new InputError(`${held[0]} cannot be read now: ${held[1]}. Another program can have it open, so try again; ${stay}`);
  refuseChanged(state, collectionState(now, { known }));
  for (const { path, before } of olds) if (!now.holds(path, before)) throw new InputError(`${path} changed after the plan; ${stay}`);
  for (const path of sources) if (!now.has(path)) throw new InputError(`${path} is gone since the plan; ${stay}`);
  const leaving = new Set(sources.map((path) => path.normalize("NFC")));
  const places = [...moves, ...targets.map((path) => ({ from: path, to: path }))].map(({ from, to }) => ({ from: from.normalize("NFC"), to }));
  const [blocked] = blockedTargets(now, namesOf(now), places, (path) => leaving.has(path.normalize("NFC")), change.recased);
  if (blocked) throw new InputError(`${blocked}; ${stay}`);
  for (const folder of renamed) {
    const reason = folderObstacle(now, folder);
    if (reason) throw new InputError(`${reason}; ${stay}`);
  }
  return stepsOf(change, now, write);
}

/** The files as they are now, for a comparison with the plan, and why some cannot be read. `known` gives the digest of a note that needs no reading. */
async function walked(files: VaultFiles, ignoresCase: boolean, known: (path: string) => Promise<string | undefined>) {
  const [now, digests, unread] = [new MemoryFiles([], { ignoresCase }), new Map<string, string>(), new Map<string, string>()];
  const scope = scopeOf(await files.read("typedmark.md"));
  /** What the folders have, in their order. A file without an answer is one to read. */
  const found: Array<{ path: string; kind?: "folder" | "unlisted" | "link" | "unread"; always?: boolean }> = [];
  const walk = async (folder: string): Promise<void> => {
    const entries = (await files.list(folder)) ?? [];
    const own = folder === "" || scope.governs(folder);
    const exact = entries.some(({ name }) => name === "typedmark.md");
    // The rule of `isCollection`: a name in another case counts only when the file is a configuration.
    const other = own || exact || !ignoresCase ? undefined : entries.find(({ name }) => CONFIGURATION.test(name));
    const nested = !own && (exact || (!!other && isConfiguration(await files.read(`${folder}/${other.name}`).catch(() => undefined))));
    for (const { name, kind } of entries) {
      const path = folder ? `${folder}/${name}` : name;
      if (!folder && isWork(name)) continue;
      if (kind === "folder") {
        const isListed = !nested && !scope.excludes(path, "folder");
        found.push({ path, kind: isListed ? "folder" : "unlisted" });
        if (isListed) await walk(path);
      } else if (kind === "link") found.push({ path, kind: "link" });
      else if (nested || (name !== other?.name && (!path.endsWith(".md") || scope.excludes(path, "file")))) found.push({ path, kind: "unread" });
      // The text of `other` says that its folder is no collection, so it is always read.
      else found.push({ path, always: scope.governs(path) || name === other?.name });
    }
  };
  await walk("");
  const contents = new Map<string, Uint8Array>();
  const texts = found.filter(({ kind }) => !kind);
  await each(texts, async ({ path, always }) => {
    const digest = always ? undefined : await known(path);
    if (digest) return void digests.set(path, digest);
    const failed = (error: unknown) => void unread.set(path, told(error).message);
    const content = await files.read(path).catch(failed);
    if (content) contents.set(path, content);
  });
  for (const { path, kind } of found) {
    if (!kind || kind === "unread") now.set(path, contents.get(path));
    else now.mark(path, kind);
  }
  return { now, unread, known: (path: string) => digests.get(path) };
}

/** The steps of a change, the texts for the work folder, and the folders that a step needs and that are not there. */
function stepsOf(change: Change, now: MemoryFiles, write: string) {
  const steps: Step[] = [];
  const contents = new Map<string, Uint8Array>();
  const removed = new Map<Step, Uint8Array>();
  const recased = beforeRecasing(change.recased);
  const afterRecasing = beforeRecasing(change.recased.map(({ from, to }) => ({ from: to, to: from })));
  const old = new Map([...change.files, ...change.removed].flatMap(({ path, before }) => (before ? [[path, before]] : [])));
  const moves = [...change.moves, ...change.carried];
  const wanted = new Set([...moves.map(({ to }) => to), ...change.files.map(({ path }) => path)].map(caseless));
  const keep = (kind: string, content: Uint8Array) => {
    contents.set(inWork(write, steps.length, kind), content);
    return digest(content);
  };
  /** A place that nothing has and that nothing gets, in the folder of the target. */
  const free = (target: string) => {
    const [folder, name] = [dirname(target), basename(target)];
    const end = name.includes(".") ? name.slice(name.lastIndexOf(".")) : "";
    for (let index = steps.length; ; index++) {
      const path = `${folder === "." ? "" : `${folder}/`}typedmark-move-${index}${end}`;
      if (!wanted.has(caseless(path)) && !now.exists(recased(path))) return path;
    }
  };
  const move = (from: string, path: string) => void steps.push({ kind: "move", from, path });
  for (const { from, to } of change.folders ?? []) {
    // A phone refuses a new case as a place that is taken.
    const place = isSameName(from, to) ? free(to) : from;
    if (place !== from) move(from, place);
    move(place, to);
  }
  // The outer folder comes first, so each one is in a folder that has its new name already.
  for (const { from, to } of change.recased) {
    const parent = dirname(to);
    const place = free(to);
    move(parent === "." ? basename(from) : `${parent}/${basename(from)}`, place);
    move(place, to);
  }

  const left = new Set(moves.map(({ from }) => from));
  for (const { path, before } of change.removed)
    if (!left.has(path)) {
      move(afterRecasing(path), inWork(write, steps.length, "gone"));
      removed.set(steps.at(-1)!, before);
    }
  // A disk can take two names in another case for one, so a place is free when no file leaves it under any case.
  let pending = moves.map(({ from, to }) => ({ from: afterRecasing(from), to })).filter(({ from, to }) => from !== to);
  const occupied = new Map<string, number>();
  const count = (path: string, more: number) => occupied.set(caseless(path), (occupied.get(caseless(path)) ?? 0) + more);
  for (const { from } of pending) count(from, 1);
  while (pending.length) {
    const waiting = pending.filter(({ from, to }) => {
      if (occupied.get(caseless(to))) return true;
      move(from, to);
      count(from, -1);
      return false;
    });
    // A circle: a file that is in the way goes aside, and its place is free.
    if (waiting.length === pending.length) {
      const first = waiting.find(({ from }) => waiting.some(({ to }) => caseless(to) === caseless(from)));
      const place = free(first!.to);
      move(first!.from, place);
      count(first!.from, -1);
      first!.from = place;
    }
    pending = waiting;
  }

  const origins = new Map(moves.map(({ from, to }) => [to, from]));
  const created: typeof change.files = [];
  for (const file of change.files) {
    const origin = origins.get(file.path);
    // The text of the path itself is the one of another note when that note left.
    const before = origin !== undefined ? old.get(origin) : left.has(file.path) ? undefined : file.before;
    if (!before) created.push(file);
    else if (!sameBytes(before, file.content)) steps.push({ kind: "text", path: file.path, before: keep("old", before), after: keep("new", file.content) });
  }
  for (const { path, content } of created) steps.push({ kind: "create", path, after: keep("new", content) });
  const folders = new Set(steps.map(({ path }) => dirname(path)).filter((folder) => folder !== "." && folder !== WORK && !now.exists(recased(folder))));
  return { steps, contents, removed, folders };
}

/** The files of a complete change that are not as planned. Of a file that only moves along, only the place counts. */
async function lastLook(files: VaultFiles, change: Change): Promise<string[]> {
  const other = new Set<string>();
  await each(change.files, async ({ path, content }) => {
    const now = await files.read(path);
    if (!now || !sameBytes(now, content)) other.add(path);
  });
  const changed = change.files.flatMap(({ path }) => (other.has(path) ? [path] : []));
  const look = looker(files);
  for (const { to } of [...change.carried, ...(change.folders ?? [])]) if (!(await look(to))) changed.push(to);
  return changed;
}

/**
 * What a path finds, with the name that its folder lists. Each folder is listed once, and below a file there is nothing. Only the disk knows which names are
 * one for it, so with `ignoresCase` it says whether another name finds something.
 */
function looker(files: VaultFiles, ignoresCase = false) {
  const folders = new Map<string, Map<string, Entry["kind"]>>();
  const look = async (path: string): Promise<Entry | undefined> => {
    const folder = dirname(path);
    let entries = folders.get(folder);
    if (!entries) {
      const listed = folder === "." ? await files.list("") : (await look(folder))?.kind === "folder" ? await files.list(folder) : [];
      entries = new Map(listed?.map(({ name, kind }) => [vaultName(name), kind]));
      folders.set(folder, entries);
    }
    const name = vaultName(basename(path));
    const kind = entries.get(name);
    if (kind) return { name, kind };
    if (!ignoresCase || !entries.size || !(await files.stat(path))) return undefined;
    const same = [...entries.keys()].filter((other) => caseless(other) === caseless(name));
    const found = same.find((other) => other.toLowerCase() === name.toLowerCase()) ?? same[0] ?? name;
    return { name: found, kind: entries.get(found) ?? "file" };
  };
  return look;
}

/** Whether the files are as a step leaves them. */
async function isDone(files: VaultFiles, step: Step, look: (path: string) => Promise<Entry | undefined>): Promise<boolean> {
  const there = await look(step.path);
  if (step.kind === "move") return there !== undefined && !(await look(step.from));
  if (there?.kind !== "file") return false;
  const now = await files.read(step.path);
  return now !== undefined && digest(now) === step.after;
}

/** How one step goes back. Without `move` and `text`, it is as if it never began. */
interface Undo {
  step: number;
  /** A folder that has to be there first. */
  folder?: string;
  /** An edited text to copy away first. */
  copy?: { path: string; content: Uint8Array };
  /** With `content` for a file that the write created, and that goes away. */
  move?: { from: string; to: string; content?: Uint8Array; folder?: true };
  /** Without `now`, the file is gone and comes back. */
  text?: { path: string; now?: Uint8Array; old: Uint8Array };
}
/** What is in the work folder. `planned`: nothing has changed. `begun`: files have to go back. `complete` and `undone`: only the folder is left. */
interface Found {
  state: "planned" | "begun" | "complete" | "undone";
  /** The token of the write. A write that stopped before its journal has none. */
  write?: string;
  recovery: Recovery;
  undo: Undo[];
  files: InterruptedFile[];
  /** All files were back, and a removed note came into the folder after that. */
  isLate?: boolean;
}
/** What the steps of a way back do to each file, all together. A file can move several times, and get its text between two moves. */
function filesOf(undo: readonly Undo[]): InterruptedFile[] {
  /** Each file or folder with its place now, and the one that it has after the steps up to here. */
  const found: Array<{ now?: string; place: string; text?: true; created?: true; folder?: true }> = [];
  const isIn = (path: string, folder: string) => `${path}/`.startsWith(`${folder}/`);
  const at = (path: string) => {
    const own = found.find(({ place }) => place === path);
    if (own) return own;
    // A folder that moved before took this file along.
    const above = found.filter(({ place }) => isIn(path, place)).sort((left, right) => right.place.length - left.place.length)[0];
    const now = above ? above.now && above.now + path.slice(above.place.length) : path;
    return found[found.push({ now, place: path }) - 1]!;
  };
  for (const { move, text } of undo) {
    if (text) {
      const own = at(text.path);
      own.text = true;
      if (!text.now) own.now = undefined;
    }
    if (!move) continue;
    const own = at(move.from);
    if (move.content) own.created = true;
    if (move.folder) own.folder = true;
    for (const other of found) if (other !== own && isIn(other.place, move.from)) other.place = move.to + other.place.slice(move.from.length);
    own.place = move.to;
  }
  return found
    .flatMap(({ now, place, text, created, folder }): InterruptedFile[] => {
      if (created) return [{ path: now!, created }];
      const isAway = now === undefined || isIn(now, WORK);
      if (!isAway && now === place && !text) return [];
      return [{ path: place, ...(isAway || now === place ? {} : { now }), ...(folder ? { folder } : {}) }];
    })
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/** Whether the end of a write would change a file, or has something to say. */
const hasQuestion = ({ state, recovery, undo }: Found) =>
  state === "begun" && (Object.values(recovery).some((paths) => paths.length) || undo.some(({ copy, move, text }) => copy ?? move ?? text));

const TOKEN = /^[\da-f]{12}$/u;
function parsed(text: Uint8Array | undefined): Record<string, unknown> | undefined {
  try {
    const value = text && (JSON.parse(textOf(text)) as unknown);
    return typeof value === "object" && value ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
const ownerIn = (text: Uint8Array | undefined): { id?: string; device?: string; pid?: number; host?: string } | undefined => parsed(text);
function tokenOf(text: Uint8Array | undefined): string | undefined {
  const { form, token } = parsed(text) ?? {};
  return form === FORM && typeof token === "string" && TOKEN.test(token) ? token : undefined;
}

/** Whether a work folder is one of this writer. A command has no token in its names, and no form in its journal. */
export async function isOfVault(files: VaultFiles): Promise<boolean> {
  const names = new Set((await files.list(WORK))?.map(({ name }) => name));
  if ([...names].some((name) => STEP_FILE.test(name)) || [COMPLETE, UNDOING, UNDONE].some((file) => names.has(nameOf(file)))) return true;
  const journal = [JOURNAL, PLANNED].find((file) => names.has(nameOf(file)));
  return journal !== undefined && parsed(await files.read(journal))?.form !== undefined;
}

function journalOf(text: Uint8Array | undefined): VaultJournal {
  const journal = parsed(text);
  if (journal && journal.form !== undefined && journal.form !== FORM)
    throw new InputError(`Another version of TypedMark wrote ${JOURNAL}, so nothing was restored. Recover with that version`);
  const { steps } = journal ?? {};
  const isText = (value: unknown) => typeof value === "string";
  const isStep = (step: unknown) => {
    const { kind, from, path, before, after } = (typeof step === "object" && step ? step : {}) as Record<string, unknown>;
    if (!isText(path)) return false;
    return kind === "move" ? isText(from) : isText(after) && (kind === "create" || (kind === "text" && isText(before)));
  };
  if (!tokenOf(text) || !Array.isArray(steps) || !steps.every(isStep)) throw new InputError(`${JOURNAL} cannot be read, so nothing was restored. ${BY_HAND}`);
  return journal as unknown as VaultJournal;
}

/** Stop before anything changes when a journal has a path that is no place in the collection. It can come from a sync tool. */
async function refuseOutside({ token, steps }: VaultJournal, windows: boolean, look: (path: string) => Promise<Entry | undefined>): Promise<void> {
  const known = new Set<string>();
  for (const [index, step] of steps.entries())
    for (const path of step.kind === "move" ? [step.from, step.path] : [step.path]) {
      if (known.has(path) || (step.kind === "move" && path === step.path && path === inWork(token, index, "gone"))) continue;
      known.add(path);
      let isInside = isPlace(path);
      for (let above = path; isInside && above !== "."; above = dirname(above)) {
        const found = await look(above);
        const isKept =
          found?.name === vaultName(basename(above)) ||
          !windows ||
          isName(basename(above), step.kind === "text" || (step.kind === "move" && path === step.from));
        isInside = isKept && (above === path || found?.kind !== "link");
      }
      if (!isInside)
        throw new InputError(
          `${JOURNAL} has the path ${path}, which is no place in this collection on this system, so nothing was restored. Recover on the device that wrote. ${BY_HAND}`,
        );
    }
}

/** What a write that runs knows about itself: its journal, and the step that it began last. */
interface Known extends VaultJournal {
  begun: number;
}

/** What an interrupted write left, and the way back from the last step that began. It only reads. With `id`, the journal has to be the one of that device. */
export async function examine(files: VaultFiles, windows: boolean, id?: string, known?: Known): Promise<Found> {
  const examined = () => examinedOnce(files, windows, id, known);
  // The write or the recovery of another window can go on between two calls, and then the reason is a wrong one.
  return known ? examined() : examined().catch(examined);
}

async function examinedOnce(files: VaultFiles, windows: boolean, id: string | undefined, known: Known | undefined): Promise<Found> {
  const recovery: Recovery = { half: [], edited: [], taken: [], missing: [], lost: [] };
  const undo: Undo[] = [];
  const names = new Set((await files.list(WORK))?.map(({ name }) => name));
  /** A file of the work folder. */
  const ownText = async (path: string) => {
    const text = await files.read(path);
    if (!text && !known && names.has(nameOf(path))) throw moving();
    return text;
  };
  const journals = new Map<string, Uint8Array>();
  for (const file of JOURNALS) if (names.has(nameOf(file))) journals.set(file, (await ownText(file)) ?? EMPTY);
  // For a write that runs, the journal of another one says nothing.
  const there = (...all: string[]) => all.find((file) => journals.has(file) && (!known || tokenOf(journals.get(file)) === known.token));
  const parts = [...names].flatMap((name) => {
    const [, , token, kind] = STEP_FILE.exec(name) ?? [];
    return token === undefined ? [] : [{ token, kind }];
  });
  let state: Found["state"] = "planned";
  // A removed note that came into the folder after the way back still has to go back.
  if (there(UNDONE) && !parts.some(({ kind }) => kind === "gone")) state = "undone";
  else if (there(COMPLETE) && !names.has(nameOf(UNDOING))) state = "complete";
  else if (there(JOURNAL, COMPLETE, UNDONE) || (known && known.begun >= 0)) state = "begun";

  let journal: VaultJournal | undefined = known;
  let write = known?.token;
  if (!known) {
    const name = there(JOURNAL, COMPLETE, UNDONE, PLANNED);
    const text = name && journals.get(name);
    if (state === "begun") journal = journalOf(text || undefined);
    write = tokenOf(text || undefined);
    const tokens = [...parts.map(({ token }) => token), ...[...journals.values()].map(tokenOf)];
    if (parts.length && (!name || (state === "planned" && parts.some(({ kind }) => kind !== "old" && kind !== "new"))))
      throw new InputError(`${WORK} has no journal, so nothing was restored. ${REST}`);
    if (tokens.some((token) => token !== write) || (id !== undefined && [...journals.values()].some((own) => (parsed(own)?.id ?? id) !== id)))
      throw new InputError(`${WORK} has the files of two writes, so nothing was restored. ${BY_HAND}`);
  }
  if (state !== "begun" || !journal || write === undefined) return { state, write, recovery, undo, files: [] };

  const { steps } = journal;
  const look = looker(files, (await files.stat(`${WORK}/${WRITER.toUpperCase()}`)) !== undefined);
  if (!known) await refuseOutside(journal, windows, look);
  const file = (step: number, kind: string) => inWork(write, step, kind);
  const has = (step: number, kind: string) => names.has(nameOf(file(step, kind)));
  /** With this name of the journal, the marks can be gone already. */
  const isLate = there(UNDONE) !== undefined;
  // The way back goes from the last step to the first, so with one mark the later steps are back too.
  let firstBack = isLate ? 0 : steps.findIndex((_, step) => has(step, "back"));
  const isBack = (step: number) => firstBack >= 0 && step >= firstBack;
  // The writer makes all texts before the first step, and no way back removes one.
  const away = steps.flatMap((step, index) =>
    step.kind === "move" ? [] : step.kind === "text" ? [file(index, "old"), file(index, "new")] : [file(index, "new")],
  );
  const absent = known || isLate ? undefined : away.find((path) => !names.has(nameOf(path)));
  if (absent !== undefined) throw incomplete(absent);
  /** What the steps before this one leave at a place when they are back. */
  const later = new Map<string, Entry["kind"] | undefined>();
  const at = async (path: string) => {
    const own = vaultName(path);
    if (later.has(own)) return later.get(own);
    const found = await look(path);
    if (!found) return undefined;
    // The disk can find a file that is gone by then, under another name.
    const real = dirname(own) === "." ? found.name : `${dirname(own)}/${found.name}`;
    return later.has(real) ? later.get(real) : found.kind;
  };
  /** Put something at a place, and give the folder that is missing for it. */
  const place = async (path: string, kind: Entry["kind"]) => {
    const folder = dirname(path);
    const needed = folder !== "." && !(await at(folder)) ? { folder } : {};
    for (let above = folder; above !== "."; above = dirname(above)) {
      const own = await at(above);
      if (!own) later.set(vaultName(above), "folder");
      else if (own !== "folder" && !recovery.taken.includes(above)) recovery.taken.push(above);
    }
    later.set(vaultName(path), kind);
    return needed;
  };
  /** Name a file by its place before the write, which it has when all is back. */
  const name = (list: string[], path: string, before: number) => {
    let old = path;
    for (const step of steps.slice(0, before).reverse())
      if (step.kind === "move" && `${old}/`.startsWith(`${step.path}/`)) old = step.from + old.slice(step.path.length);
    if (!list.includes(old)) list.push(old);
  };

  const placesOf = (step: Step) => (step.kind === "move" ? [step.from, step.path] : [step.path]);
  /** The places of a step and of each earlier one that is linked with it by a place. `filledAt` says which of them have a file when that many steps are done. */
  const chainOf = (index: number) => {
    const linked = new Set(placesOf(steps[index]!).map(caseless));
    const isLinked = (step: Step) => placesOf(step).some((path) => linked.has(caseless(path)));
    for (let size = 0; size < linked.size; ) {
      size = linked.size;
      for (const step of steps.slice(0, index).filter(isLinked)) for (const path of placesOf(step)) linked.add(caseless(path));
    }
    const chain = [...steps.slice(0, index + 1).entries()].filter(([, step]) => isLinked(step));
    const filledAt = (done: number) => {
      const filled = new Map<string, boolean>();
      for (const [at, step] of chain) {
        if (step.kind === "move") filled.set(step.from, at >= done && (filled.get(step.from) ?? true));
        if (at < done || !filled.has(step.path)) filled.set(step.path, at < done || step.kind === "text");
      }
      return filled;
    };
    return { filledAt, moves: (chain.findLast(([, { kind }]) => kind === "move")?.[0] ?? -1) + 1 };
  };
  type Filled = ReadonlyMap<string, boolean>;
  const isSame = (one: Filled, other: Filled) => [...one].every(([path, isFilled]) => other.get(path) === isFilled);
  const isNow = async (filled: Filled) => {
    for (const [path, isFilled] of filled) if (((await look(path))?.name === vaultName(basename(path))) !== isFilled) return false;
    return true;
  };
  let last = Math.max(
    known?.begun ?? -1,
    steps.findLastIndex((_, step) => isBack(step) || ["start", "undo", "gone", "away"].some((kind) => has(step, kind))),
  );
  // A recovery can have stopped after it put a file back and before its mark. With a lost mark, the step after that one is back too, and only the names show it.
  const next = (firstBack >= 0 || !names.has(nameOf(UNDOING)) ? firstBack : last + 1) - 1;
  if (!known && steps[next]?.kind === "move") {
    const { filledAt } = chainOf(next);
    const both = filledAt(next - 1);
    if (!isSame(both, filledAt(next)) && !isSame(both, filledAt(next + 1)) && (await isNow(both))) firstBack = next;
  }
  /** Whether the files are as the steps up to this one leave them. With `atStop`, the step can also have stopped in the middle. */
  const isShown = async (index: number, atStop = false): Promise<boolean> => {
    const own = steps[index]!;
    const found = await look(own.path);
    if (own.kind === "move") {
      const before = await look(own.from);
      // A removed note that is in neither place is lost, and somebody has to hear it.
      if (!found) return atStop && !before && own.path === file(index, "gone");
      if (before && before.name === vaultName(basename(own.from))) return false;
    } else {
      const now = found?.kind === "file" ? await files.read(own.path) : undefined;
      if (!now || (own.kind === "text" && digest(now) === own.before)) return false;
      if (digest(now) !== own.after && !(atStop && startOf(now, await ownText(file(index, "new"))))) return false;
    }
    const { filledAt, moves } = chainOf(index);
    const filled = filledAt(index + 1);
    if (!(await isNow(filled))) return false;
    // Two notes that change places leave the names as they were, and then the text here can be the one of the other note. The last step with a mark can also
    // have stopped before it did anything.
    for (let done = last; done < moves; done++) if (isSame(filled, filledAt(done))) return false;
    return true;
  };
  // A power loss or a sync tool can lose marks. The last step that did something counts, although it has none, and the one after it can be the one of the stop.
  if (!known) {
    let shown = steps.length - 1;
    while (shown > last && !(await isShown(shown))) shown--;
    last = Math.max(last, shown);
    if (last + 1 < steps.length && (await isShown(last + 1, true))) last++;
  }

  /** Where the write stopped, or a recovery after it: only of this step can the file be in each of its two places. */
  const stop = steps.findLastIndex((_, step) => step <= last && !isBack(step));
  /** The moves that go back when their place is free again. */
  const waiting: Undo[] = [];
  for (let step = last; step >= 0; step--) {
    const own = steps[step]!;
    const { path } = own;
    // A removed note in the work folder is not back, whatever the marks say.
    if (isBack(step) && !(path === file(step, "gone") && has(step, "gone"))) continue;
    const kind = await at(path);
    if (own.kind === "move") {
      const { from } = own;
      const before = await at(from);
      const back = { from: path, to: from, ...(kind === "folder" ? { folder: true as const } : {}) };
      if (kind && before) {
        recovery.taken.push(from, ...(step === stop ? [path] : []));
        // At the stop, nobody can tell which of the two files is the one of the write, except in its folder.
        if (step !== stop || path === file(step, "gone")) waiting.push({ step, move: back });
      } else if (kind) {
        undo.push({ step, ...(await place(from, kind)), move: back });
        later.set(vaultName(path), undefined);
        continue;
      } else if (!before) {
        // At the stop, a person can have removed it. Everywhere else, the note has to be in one of the two places.
        if (!known && step !== stop && path === file(step, "gone")) throw incomplete(path);
        name(recovery.missing, from, step);
      }
      undo.push({ step });
      continue;
    }
    if (kind && kind !== "file") {
      recovery.taken.push(path);
      continue;
    }
    const after = await ownText(file(step, "new"));
    const now = kind && (await files.read(path));
    const seen = now && digest(now);
    // Only the step of the stop can have the start of a text.
    const unfinished = now !== undefined && step === last && startOf(now, after);
    if (own.kind === "create") {
      const taken = file(step, "away");
      if (has(step, "away")) {
        // It is back already. Somebody can have saved it at that moment.
        const aside = (await ownText(taken)) ?? EMPTY;
        if (digest(aside) !== own.after && !(step === last && startOf(aside, after))) {
          recovery.edited.push({ path, digest: digest(aside) });
          undo.push({ step, copy: { path, content: aside } });
        } else undo.push({ step });
        continue;
      }
      if (!now) {
        undo.push({ step });
        continue;
      }
      const edited = seen !== own.after && !unfinished;
      if (seen !== own.after) recovery[edited ? "edited" : "half"].push({ path, digest: seen! });
      undo.push({ step, ...(edited ? { copy: { path, content: now } } : {}), move: { from: path, to: taken, content: now } });
      later.set(vaultName(path), undefined);
      continue;
    }
    const old = await ownText(file(step, "old"));
    if (seen === own.before) undo.push({ step });
    // Only a power loss leaves such a copy. The other files can still go back.
    else if (!old || digest(old) !== own.before) {
      name(now ? recovery.lost : recovery.missing, path, step);
      undo.push({ step });
    } else if (!now) undo.push({ step, ...(await place(path, "file")), text: { path, old } });
    else {
      const half = unfinished || (has(step, "undo") && startOf(now, old));
      const edited = seen !== own.after && !half;
      if (seen !== own.after) recovery[edited ? "edited" : "half"].push({ path, digest: seen! });
      undo.push({ step, ...(edited ? { copy: { path, content: now } } : {}), text: { path, now, old } });
    }
  }
  return { state, write, recovery, undo, files: filesOf([...undo, ...waiting].sort((left, right) => right.step - left.step)), isLate };
}

/**
 * Go back, one step after the other. Each one is noted, so that this can stop and start again. `still` stops it when somebody else has the lock. The caller
 * has copied each edited text away before.
 */
export async function putBack(
  files: VaultFiles,
  { state, write, undo }: Found,
  still: () => Promise<void> = async () => undefined,
  progress: (done: number, total: number) => unknown = () => undefined,
): Promise<void> {
  if (state !== "begun" || write === undefined) return;
  const changed = (path: string) => new InputError(`${path} changed during the recovery; start it again`);
  await still();
  await files.create(UNDOING, EMPTY);
  progress(0, undo.length);
  for (const [index, { step, folder, move, text }] of undo.entries()) {
    if (folder) await files.makeFolder(folder);
    if (text) await files.create(inWork(write, step, "undo"), EMPTY);
    if (text || move) await still();
    if (text && !(await (text.now ? files.replace(text.path, text.now, text.old) : files.create(text.path, text.old)))) throw changed(text.path);
    if (move) {
      if (!(await files.move(move.from, move.to))) throw new InputError(`${move.to} is taken`);
      if (move.content && !sameBytes((await files.read(move.to)) ?? EMPTY, move.content)) throw changed(move.from);
    }
    await files.create(inWork(write, step, "back"), EMPTY);
    progress(index + 1, undo.length);
  }
  await still();
  await named(files, UNDONE, JOURNAL, COMPLETE);
}
