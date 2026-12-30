import { bytesOf, sameBytes, textOf } from "./bytes";
import type { Change } from "./change";
import { type Entry, MemoryFiles } from "./collection-files";
import { type CollectionState, collectionState, refuseChanged } from "./collection-state";
import { digest } from "./digest";
import { blockedTargets } from "./edits";
import { type ErrorReason, InputError, reasonOf } from "./errors";
import { beforeRecasing, namesOf } from "./names";
import { DONE, elsewhere, INTERRUPTED, isWork, MOVED_ON, WORK, WRITER } from "./paths";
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
  /** Notes that keep the text that they have, because the copy of the old one is not complete. */
  lost: string[];
}

/** A write or a recovery that keeps each new one from starting. `recovery` is there when this device can put the files back. */
export interface Interruption {
  reason: ErrorReason;
  recovery?: Recovery;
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
  /** It is not what the person saw, or a place is taken. Nothing changed. */
  | { kind: "look"; recovery: Recovery }
  /** It did not start, or it stopped. It can start again. */
  | { kind: "refused"; reason: ErrorReason };

/** One file and one change. A removed file moves into the work folder. */
type Step =
  | { kind: "move"; from: string; path: string }
  | { kind: "text"; path: string; before: string; after: string }
  | { kind: "create"; path: string; after: string };

/**
 * In the work folder, each step has files with its number: `old` and `new` are its two texts, `start` says that it began, and
 * `back` that it is as if it never began. `undo` says that a recovery writes its old text. `gone` is a removed file, and `away` a new one that a recovery took back.
 */
interface VaultJournal {
  form: number;
  steps: Step[];
}
const FORM = 2;
const JOURNAL = `${WORK}/journal.json`;
const LOCK = `${WORK}/${WRITER}`;
const EMPTY = new Uint8Array();
const pathOf = (step: Step) => (step.kind === "move" ? step.from : step.path);
const inWork = (step: number, kind: string) => `${WORK}/${step}.${kind}`;
const stay = "nothing was written";

/** The name that Obsidian gives to a file: composed letters, and a normal space for one that does not break. */
const NO_BREAK = /[\u00A0\u202F]/gu;
export const vaultName = (path: string): string => path.replace(NO_BREAK, " ").normalize("NFC");
const caseless = (path: string) => vaultName(path).toLowerCase();

const token = () => [...crypto.getRandomValues(new Uint8Array(6))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const startOf = (part: Uint8Array, whole: Uint8Array | undefined) =>
  whole !== undefined && part.length < whole.length && sameBytes(part, whole.subarray(0, part.length));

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
function answered(files: VaultFiles): VaultFiles {
  return {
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
  #queue: Promise<unknown> = Promise.resolve();
  /** What the last look at a complete write found, until the person decides. */
  #changed: string[] | undefined;

  constructor(files: VaultFiles, device: Device) {
    if (!/^[\w-]+$/.test(device.id)) throw new Error(`${device.id} cannot be a part of the name of a folder`);
    this.#files = answered(files);
    this.#device = device;
  }

  /**
   * Write a change with the state of its plan. Every note is read again and compared, or with `seen` only the ones of the
   * plan and those whose time or size is another one. `seen` has the answers of `stat` that were the same before and after the reading of the plan.
   */
  write(change: Change, state: CollectionState, seen?: ReadonlyMap<string, Seen>): Promise<WriteResult> {
    return this.#next(async () => {
      try {
        await this.#lock();
      } catch (error) {
        return { kind: "refused", reason: told(error) };
      }
      try {
        const { steps, contents, removed, folders } = await prepared(this.#files, change, state, seen);
        for (const [name, content] of contents) await this.#work(name, content);
        await this.#work(`${WORK}/journal.tmp`, bytesOf(JSON.stringify({ form: FORM, steps } satisfies VaultJournal)));
        // Without this name, nothing has changed yet.
        if (!(await this.#files.move(`${WORK}/journal.tmp`, JOURNAL))) throw new InputError(`${JOURNAL} is taken`);
        for (const [index, step] of steps.entries()) {
          await this.#do(step, index, contents, folders);
          // A text that was saved at the last moment went along, and goes back with the file.
          const before = removed.get(step);
          if (before && !sameBytes((await this.#files.read(step.path)) ?? EMPTY, before)) throw new InputError(`${pathOf(step)} changed during the write`);
        }
        const changed = await lastLook(this.#files, change);
        if (changed.length) {
          this.#changed = changed;
          return { kind: "changed", paths: changed };
        }
        await this.#complete();
      } catch (error) {
        return await this.#goBack(error);
      }
      await this.#release();
      return { kind: "written" };
    });
  }

  /** Complete a write whose files are not as planned any more. */
  keep(): Promise<WriteResult> {
    return this.#next(async () => {
      const paths = this.#changed;
      if (!paths) throw new Error("No write waits for an answer");
      try {
        // A command can have taken the lock from an app that waits.
        const found = await this.#interruption();
        if (!found?.own || !found.text || !(await this.#files.stat(JOURNAL))) {
          this.#changed = undefined;
          return { kind: "refused", reason: { rule_id: "ER-14", message: "A recovery came first, and put the old files back" } };
        }
        await this.#complete();
      } catch (error) {
        return { kind: "changed", paths, reason: told(error) };
      }
      this.#changed = undefined;
      await this.#release();
      return { kind: "written" };
    });
  }

  /** What keeps a write from starting, and what a recovery would do. It changes nothing. Undefined when a write can start. */
  look(): Promise<Interruption | undefined> {
    return this.#next(async () => {
      try {
        const found = await this.#interruption();
        if (!found?.own) return found && { reason: found.reason };
        return { reason: found.reason, recovery: (await examine(this.#files)).recovery };
      } catch (error) {
        return { reason: told(error) };
      }
    });
  }

  /**
   * Put the old files back. `shown` is the recovery that the person saw and accepted: with another half-written or edited note, nothing changes.
   * `copy` keeps an edited text outside the collection, and gives the name of the copy when that is complete.
   */
  recover(shown: Recovery, copy: (path: string, content: Uint8Array) => Promise<string>): Promise<RecoveryResult> {
    return this.#next(async () => {
      try {
        await this.#takeOver();
      } catch (error) {
        return { kind: "refused", reason: told(error) };
      }
      try {
        const { recovery, undo } = await examine(this.#files);
        const known = new Set([...shown.half, ...shown.edited].map(({ path, digest }) => `${digest} ${path}`));
        if (recovery.taken.length || [...recovery.half, ...recovery.edited].some(({ path, digest }) => !known.has(`${digest} ${path}`))) {
          await this.#giveUp();
          return { kind: "look", recovery };
        }
        // From here the way goes back, so the write cannot be kept any more.
        this.#changed = undefined;
        const copies = await putBack(this.#files, undo, asked(copy));
        await this.#complete();
        await this.#release();
        return { kind: "recovered", recovery, copies };
      } catch (error) {
        await this.#giveUp();
        return { kind: "refused", reason: told(error) };
      }
    });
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

  async #do(step: Step, index: number, contents: ReadonlyMap<string, Uint8Array>, folders: Set<string>): Promise<void> {
    const files = this.#files;
    const folder = dirname(step.path);
    if (folders.delete(folder)) await files.makeFolder(folder);
    await this.#work(inWork(index, "start"), EMPTY);
    const after = contents.get(inWork(index, "new"));
    const done =
      step.kind === "move"
        ? await files.move(step.from, step.path)
        : step.kind === "text"
          ? await files.replace(step.path, contents.get(inWork(index, "old"))!, after!)
          : await files.create(step.path, after!);
    if (!done) {
      // The file there is of somebody else, or has the text of somebody else, so the way back leaves it alone.
      await this.#work(inWork(index, "back"), EMPTY);
      throw new InputError(step.kind === "text" ? `${step.path} changed during the write` : `${step.path} is taken`);
    }
  }

  /** Put all files back after an error, without a question, because this write knows what it did. */
  async #goBack(error: unknown): Promise<WriteResult> {
    let recovery: Recovery | undefined;
    let failure: unknown;
    try {
      const found = await examine(this.#files);
      recovery = found.recovery;
      if (recovery.taken.length || recovery.edited.length) throw new InputError(`Not all files are back: ${message(recovery)}`);
      await putBack(this.#files, found.undo);
      await this.#complete();
      await this.#release();
    } catch (other) {
      failure = other;
      await this.#giveUp();
    }
    // The files that are not back matter also when a defect of this tool stopped the write.
    if (!failure) return { kind: "refused", reason: told(error), ...(recovery!.missing.length || recovery!.lost.length ? { recovery } : {}) };
    if (!reasonOf(error) || !reasonOf(failure)) throw new Error(`${String(error)}; ${String(failure)}`, { cause: error });
    return { kind: "interrupted", reason: { ...told(error), message: `${told(error).message}; ${told(failure).message}` }, ...(recovery ? { recovery } : {}) };
  }

  /** Without its journal, the work folder puts nothing back. */
  async #complete(): Promise<void> {
    if (!(await this.#files.stat(JOURNAL))) return;
    try {
      await this.#files.remove(JOURNAL);
    } catch (error) {
      if (await this.#files.stat(JOURNAL)) throw error;
    }
  }

  /** Take the lock, or stop. The folder gets its name in one step and with its owner in it. */
  async #lock(): Promise<void> {
    const found = await this.#interruption();
    if (found) throw new InputError(found.reason.message);
    const own = `${WORK}-${this.#device.id}`;
    await this.#clear(own);
    try {
      await this.#files.makeFolder(own);
      if (!(await this.#files.create(`${own}/${WRITER}`, this.#identity()))) throw new InputError(`${own} still has files; ${stay}`);
      if (!(await this.#files.move(own, WORK))) throw new InputError(MOVED_ON);
    } catch (error) {
      await this.#clear(own);
      throw error;
    }
  }
  #identity(): Uint8Array {
    const { id, name, process } = this.#device;
    // The last one makes each text another one, so that a recovery sees whose name it takes away.
    return bytesOf(JSON.stringify({ ...process, device: name, id, token: token() }));
  }

  /** Why no write can start: another one has the lock, or one of this device did not end. */
  async #interruption(): Promise<{ own: boolean; reason: ErrorReason; text?: Uint8Array } | undefined> {
    const entries = await this.#files.list(WORK);
    if (!entries) return undefined;
    const reason = (text: string): ErrorReason => ({ rule_id: "ER-14", message: text });
    // Where a recovery stopped while it took the lock, the old name is beside the new one, which can be incomplete.
    const names = entries.map(({ name }) => name).filter((name) => name === WRITER || name.startsWith(`${WRITER}-`));
    const own = names.includes(WRITER) ? await this.#files.read(LOCK) : undefined;
    for (const name of names.sort()) {
      const owner = named(name === WRITER ? own : await this.#files.read(`${WORK}/${name}`));
      if (!owner) continue;
      if (owner.id === this.#device.id) return { own: true, reason: reason("An earlier write was interrupted; put the old files back first"), text: own };
      if (owner.device !== undefined) return { own: false, reason: reason(elsewhere(owner.device)) };
      if (owner.pid === undefined) break;
      return { own: false, reason: reason(`Process ${owner.pid} of ${owner.host} writes; wait for it. If it stopped: ${INTERRUPTED}`) };
    }
    return { own: false, reason: reason(INTERRUPTED) };
  }

  /** Take the lock of an earlier write of this device. Of several recoveries, only one can move the name away. */
  async #takeOver(): Promise<void> {
    const files = this.#files;
    const found = await this.#interruption();
    if (!found) throw new InputError("There is no interrupted write to recover");
    if (!found.own) throw new InputError(found.reason.message);
    const taken = `${LOCK}-${token()}`;
    if (found.text) {
      if (!(await files.move(LOCK, taken))) throw new InputError(MOVED_ON);
      if (!sameBytes((await files.read(taken)) ?? EMPTY, found.text)) {
        await files.move(taken, LOCK);
        throw new InputError(MOVED_ON);
      }
    }
    if (await files.stat(`${WORK}/${DONE}`)) await files.remove(`${WORK}/${DONE}`);
    if (!(await files.create(LOCK, this.#identity()))) throw new InputError(MOVED_ON);
    if (found.text) await files.remove(taken);
  }

  /** Give the lock back, in one step too. The result is complete here, so nothing that fails is a failure of the write. */
  async #release(): Promise<void> {
    const files = this.#files;
    const aside = `${WORK}-${this.#device.id}`;
    try {
      // Obsidian knows a note that moved here by this path, so it goes before the folder gets another name.
      for (const { name } of (await files.list(WORK)) ?? []) if (/\.(?:gone|away)$/u.test(name)) await files.remove(`${WORK}/${name}`);
      if (!(await files.move(WORK, aside)) && !(await files.move(WORK, `${aside}-${token()}`))) throw new InputError(`${aside} is taken`);
    } catch {
      return this.#giveUp();
    }
    await this.#clear(aside);
  }

  /** Say that nobody writes any more, although the lock is there, so that another program can recover while this one still runs. */
  async #giveUp(): Promise<void> {
    try {
      await this.#files.create(`${WORK}/${DONE}`, EMPTY);
    } catch {
      // Then the other program waits for the end of this one.
    }
  }

  /** Remove a folder beside the lock. The name goes last, because it says whose folder this is. What stays only takes some space. */
  async #clear(folder: string): Promise<void> {
    try {
      const names = (await this.#files.list(folder))?.map(({ name }) => name);
      if (!names) return;
      for (const name of names.sort((left, right) => Number(left === WRITER) - Number(right === WRITER))) await this.#files.remove(`${folder}/${name}`);
      if (!(await this.#files.list(folder))?.length) await this.#files.removeFolder(folder);
    } catch {
      // The next write tries again.
    }
  }
}

const message = ({ taken, edited }: Recovery) =>
  [...taken.map((path) => `${path} is taken`), ...edited.map(({ path }) => `${path} has another text`)].join(", ");

function named(text: Uint8Array | undefined): { id?: string; device?: string; pid?: number; host?: string } | undefined {
  try {
    const owner = text && (JSON.parse(textOf(text)) as unknown);
    return typeof owner === "object" && owner ? owner : undefined;
  } catch {
    return undefined;
  }
}

/** Compare the collection with the plan, look at each place, and make the steps. Nothing changes. */
async function prepared(files: VaultFiles, change: Change, state: CollectionState, seen: ReadonlyMap<string, Seen> = new Map()) {
  const moves = [...change.moves, ...change.carried];
  const [olds, sources, targets] = [
    [...change.files, ...change.removed].flatMap(({ path, before }) => (before ? [{ path, before }] : [])),
    [...change.removed.map(({ path }) => path), ...moves.map(({ from }) => from)],
    [...change.files.filter(({ before }) => !before).map(({ path }) => path), ...moves.map(({ to }) => to)],
  ];
  const planned = new Set([...olds.map(({ path }) => path), ...sources]);
  const odd = [...planned, ...targets].find((path) => path.search(NO_BREAK) >= 0);
  if (odd !== undefined) throw new InputError(`Obsidian writes a normal space for the no-break space in ${odd}; ${stay}`);

  const ignoresCase = (await files.stat(`${WORK}/${WRITER.toUpperCase()}`)) !== undefined;
  const { now, known } = await walked(files, ignoresCase, async (path) => {
    const [before, digest] = [seen.get(path), state.get(path.normalize("NFC"))];
    // Two files with one path have one entry, which says nothing about each of them.
    if (!before || !digest || digest.includes(" ") || planned.has(path)) return undefined;
    const after = await files.stat(path);
    return after?.mtime === before.mtime && after.size === before.size ? digest : undefined;
  });
  refuseChanged(state, collectionState(now, { known }));
  for (const { path, before } of olds) if (!now.holds(path, before)) throw new InputError(`${path} changed after the plan; ${stay}`);
  for (const path of sources) if (!now.has(path)) throw new InputError(`${path} is gone since the plan; ${stay}`);
  const leaving = new Set(sources.map((path) => path.normalize("NFC")));
  const places = [...moves, ...targets.map((path) => ({ from: path, to: path }))].map(({ from, to }) => ({ from: from.normalize("NFC"), to }));
  const [blocked] = blockedTargets(now, namesOf(now), places, (path) => leaving.has(path), change.recased);
  if (blocked) throw new InputError(`${blocked}; ${stay}`);
  return stepsOf(change, now);
}

/** The files as they are now, for a comparison with the plan. `known` gives the digest of a note that needs no reading. */
async function walked(files: VaultFiles, ignoresCase: boolean, known: (path: string) => Promise<string | undefined>) {
  const [now, digests] = [new MemoryFiles([], { ignoresCase }), new Map<string, string>()];
  const scope = scopeOf(await files.read("typedmark.md"));
  const walk = async (folder: string): Promise<void> => {
    const entries = (await files.list(folder)) ?? [];
    const nested = folder !== "" && !scope.governs(folder) && entries.some(({ name }) => (ignoresCase ? name.toLowerCase() : name) === "typedmark.md");
    for (const { name, kind } of entries) {
      const path = folder ? `${folder}/${name}` : name;
      if (!folder && isWork(name)) continue;
      if (kind === "folder") {
        now.mark(path, nested || scope.excludes(path, "folder") ? "unlisted" : "folder");
        if (!nested && !scope.excludes(path, "folder")) await walk(path);
      } else if (kind === "link") now.mark(path, "link");
      else if (nested || !path.endsWith(".md") || scope.excludes(path, "file")) now.set(path);
      else {
        const digest = scope.governs(path) ? undefined : await known(path);
        if (digest) digests.set(path, digest);
        // Of a file that nobody can read, the plan had only the name too.
        now.set(path, digest ? undefined : await files.read(path).catch(() => undefined));
      }
    }
  };
  await walk("");
  return { now, known: (path: string) => digests.get(path) };
}

/** The steps of a change, the texts for the work folder, and the folders that a step needs and that are not there. */
function stepsOf(change: Change, now: MemoryFiles) {
  const steps: Step[] = [];
  const contents = new Map<string, Uint8Array>();
  const removed = new Map<Step, Uint8Array>();
  const recased = beforeRecasing(change.recased);
  const afterRecasing = beforeRecasing(change.recased.map(({ from, to }) => ({ from: to, to: from })));
  const old = new Map([...change.files, ...change.removed].flatMap(({ path, before }) => (before ? [[path, before]] : [])));
  const moves = [...change.moves, ...change.carried];
  const wanted = new Set([...moves.map(({ to }) => to), ...change.files.map(({ path }) => path)].map(caseless));
  const keep = (kind: string, content: Uint8Array) => {
    contents.set(inWork(steps.length, kind), content);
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
      move(afterRecasing(path), inWork(steps.length, "gone"));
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
    // A circle: one file goes aside, and its place is free.
    if (waiting.length === pending.length) {
      const [first] = waiting;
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
  const changed: string[] = [];
  for (const { path, content } of change.files) {
    const now = await files.read(path);
    if (!now || !sameBytes(now, content)) changed.push(path);
  }
  const look = looker(files, vaultName);
  for (const { to } of change.carried) if (!(await look(to))) changed.push(to);
  return changed;
}

/** What is at a path. Each folder is listed once. */
function looker(files: VaultFiles, keyOf: (path: string) => string) {
  const folders = new Map<string, Map<string, Entry["kind"]>>();
  return async (path: string): Promise<Entry["kind"] | undefined> => {
    const folder = dirname(path);
    let entries = folders.get(folder);
    if (!entries) {
      const listed = (await files.list(folder === "." ? "" : folder)) ?? [];
      entries = new Map(listed.map(({ name, kind }) => [keyOf(name), kind]));
      folders.set(folder, entries);
    }
    return entries.get(keyOf(basename(path)));
  };
}

/** How one step goes back. Without `move` and `text`, it is as if it never began. */
interface Undo {
  step: number;
  /** A folder that has to be there first. */
  folder?: string;
  /** An edited text to copy away first. */
  copy?: { path: string; content: Uint8Array };
  move?: { from: string; to: string; content?: Uint8Array };
  /** Without `now`, the file is gone and comes back. */
  text?: { path: string; now?: Uint8Array; old: Uint8Array };
}

/** Whether a journal is one of this writer. The one of `writeFiles` has no form. */
export function isVaultJournal(text: Uint8Array): boolean {
  try {
    return (JSON.parse(textOf(text)) as { form?: unknown }).form !== undefined;
  } catch {
    return false;
  }
}
function journalOf(text: Uint8Array | undefined): VaultJournal {
  let journal: VaultJournal | null;
  try {
    journal = JSON.parse(textOf(text ?? EMPTY)) as VaultJournal | null;
  } catch {
    throw new InputError(`${JOURNAL} cannot be read, so nothing was restored. The old texts are in that folder, as <number>.old and <number>.gone`);
  }
  if (journal?.form !== FORM) throw new InputError(`Another version of TypedMark wrote ${JOURNAL}, so nothing was restored. Recover with that version`);
  return journal;
}

/** What an interrupted write left, and the way back from the last step that began. It only reads. */
export async function examine(files: VaultFiles): Promise<{ recovery: Recovery; undo: Undo[] }> {
  const recovery: Recovery = { half: [], edited: [], taken: [], missing: [], lost: [] };
  const undo: Undo[] = [];
  const names = new Set((await files.list(WORK))?.map(({ name }) => name));
  if (!names.has(basename(JOURNAL))) return { recovery, undo };
  const { steps } = journalOf(await files.read(JOURNAL));
  const has = (step: number, kind: string) => names.has(`${step}.${kind}`);
  const keyOf = (await files.stat(JOURNAL.toUpperCase())) ? caseless : vaultName;
  const onDisk = looker(files, keyOf);
  /** What the steps before this one leave at a place when they are back. */
  const later = new Map<string, Entry["kind"] | undefined>();
  const at = async (path: string) => (later.has(keyOf(path)) ? later.get(keyOf(path)) : await onDisk(path));
  /** Put something at a place, and give the folder that is missing for it. */
  const place = async (path: string, kind: Entry["kind"]) => {
    const folder = dirname(path);
    const needed = folder !== "." && !(await at(folder)) ? { folder } : {};
    for (let above = folder; above !== "."; above = dirname(above)) if (!(await at(above))) later.set(keyOf(above), "folder");
    later.set(keyOf(path), kind);
    return needed;
  };
  /** Name a file by its place before the write. */
  const missing = (path: string, before: number) => {
    let old = path;
    for (const step of steps.slice(0, before).reverse())
      if (step.kind === "move" && `${old}/`.startsWith(`${step.path}/`)) old = step.from + old.slice(step.path.length);
    if (!recovery.missing.includes(old)) recovery.missing.push(old);
  };
  const last = steps.findLastIndex((_, step) => has(step, "start"));
  for (let step = last; step >= 0; step--) {
    if (has(step, "back")) continue;
    const own = steps[step]!;
    const { path } = own;
    const kind = await at(path);
    if (own.kind === "move") {
      const { from } = own;
      const before = await at(from);
      if (kind && before) recovery.taken.push(from, ...(step === last ? [path] : []));
      else if (kind) {
        undo.push({ step, ...(await place(from, kind)), move: { from: path, to: from } });
        later.set(keyOf(path), undefined);
        continue;
      } else if (!before) missing(from, step);
      undo.push({ step });
      continue;
    }
    if (kind && kind !== "file") {
      recovery.taken.push(path);
      continue;
    }
    const after = await files.read(inWork(step, "new"));
    const now = kind && (await files.read(path));
    const seen = now && digest(now);
    // Only the step of the stop can have the start of a text.
    const unfinished = now !== undefined && step === last && startOf(now, after);
    if (own.kind === "create") {
      const taken = inWork(step, "away");
      if (has(step, "away")) {
        // It is back already. Somebody can have saved it at that moment.
        const aside = (await files.read(taken)) ?? EMPTY;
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
      later.set(keyOf(path), undefined);
      continue;
    }
    const old = await files.read(inWork(step, "old"));
    if (seen === own.before) undo.push({ step });
    // Only a power loss leaves such a copy. The other files can still go back.
    else if (!old || digest(old) !== own.before) {
      if (now) recovery.lost.push(path);
      else missing(path, step);
      undo.push({ step });
    } else if (!now) undo.push({ step, ...(await place(path, "file")), text: { path, old } });
    else {
      const half = unfinished || (has(step, "undo") && startOf(now, old));
      const edited = seen !== own.after && !half;
      if (seen !== own.after) recovery[edited ? "edited" : "half"].push({ path, digest: seen! });
      undo.push({ step, ...(edited ? { copy: { path, content: now } } : {}), text: { path, now, old } });
    }
  }
  return { recovery, undo };
}

/** Go back, one step after the other. Each one is noted, so that this can stop and start again. */
export async function putBack(
  files: VaultFiles,
  undo: readonly Undo[],
  copy?: (path: string, content: Uint8Array) => Promise<string>,
): Promise<Array<{ path: string; copy: string }>> {
  const copies: Array<{ path: string; copy: string }> = [];
  const changed = (path: string) => new InputError(`${path} changed during the recovery; start it again`);
  for (const { step, folder, copy: edited, move, text } of undo) {
    if (edited) {
      if (!copy) throw changed(edited.path);
      copies.push({ path: edited.path, copy: await copy(edited.path, edited.content) });
    }
    if (folder) await files.makeFolder(folder);
    if (text) {
      await files.create(inWork(step, "undo"), EMPTY);
      if (!(await (text.now ? files.replace(text.path, text.now, text.old) : files.create(text.path, text.old)))) throw changed(text.path);
    }
    if (move) {
      if (!(await files.move(move.from, move.to))) throw new InputError(`${move.to} is taken`);
      if (move.content && !sameBytes((await files.read(move.to)) ?? EMPTY, move.content)) throw changed(move.from);
    }
    await files.create(inWork(step, "back"), EMPTY);
  }
  return copies;
}
