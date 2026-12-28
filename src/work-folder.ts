import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { InputError, messageOf } from "./errors";

/** Holds the new files, the old files, and the journal while a change is written. It is also the lock: only one process can have it. */
export const WORK = ".typedmark-update";
/** Whether an entry of the collection root is this folder, or one that a writer prepares or removes beside it. */
export const isWork = (name: string): boolean => name === WORK || name.startsWith(`${WORK}-`);
/** In the work folder: the process that writes or recovers. */
const WRITER = "writer";
const INTERRUPTED = "An earlier write was interrupted; put the old files back with update <collection> --recover";
const MOVED_ON = "Another write or recovery came first. Make the plan again; nothing was written";

interface Owner {
  text: string;
  pid?: number;
  host?: string;
}
const token = () => `${process.pid}-${randomUUID().slice(0, 8)}`;
const identity = (more = {}) => JSON.stringify({ pid: process.pid, host: hostname(), ...more });
const isOwn = ({ pid, host }: Owner) => pid === process.pid && host === hostname();

/** The process in a work folder; undefined when no file names one. Another text than JSON is an owner that nobody can find. */
function ownerOf(work: string): Owner | undefined {
  let text: string;
  try {
    text = readFileSync(join(work, WRITER), "utf8");
  } catch {
    // Written by version 0.6.1, stopped before the first step, or between two owners.
    return undefined;
  }
  try {
    const { pid, host, done } = JSON.parse(text) as { pid?: number; host?: string; done?: boolean };
    return done ? { text } : { text, pid, host };
  } catch {
    return { text };
  }
}

/** Whether another process of this machine has the folder now. */
function isAlive({ pid, host }: Owner): boolean {
  if (typeof pid !== "number" || host !== hostname() || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The owner of the work folder, `nobody` for a folder without one, and undefined without a folder.
 * A recovery that takes a folder over leaves it without a name for a moment, and older versions did
 * so at the start and the end, so such a folder gets some time. One look decides: at the next one,
 * the folder can be of somebody else.
 */
function holder(work: string): Owner | "nobody" | undefined {
  for (let attempt = 0; existsSync(work); attempt++) {
    const owner = ownerOf(work);
    if (owner?.text) return owner;
    if (attempt === 5) return owner ?? "nobody";
    pause(20 << attempt);
  }
  return undefined;
}

/** Why no write can start now: another one is running, or was interrupted. */
export function interruption(collectionRoot: string): string | undefined {
  const owner = holder(join(collectionRoot, WORK));
  if (!owner) return undefined;
  return owner !== "nobody" && isAlive(owner)
    ? `Another write is running in process ${owner.pid}; wait for it. If that process is something else, remove ${WORK}/${WRITER} and recover`
    : INTERRUPTED;
}

/** Take the lock, or stop. The folder gets its name in one step and with its owner in it, so nobody sees a half of it. */
export function lock(collectionRoot: string): void {
  const work = join(collectionRoot, WORK);
  const own = `${work}-${token()}`;
  const busy = () => new InputError(interruption(collectionRoot) ?? MOVED_ON);
  try {
    mkdirSync(own);
    writeFileSync(join(own, WRITER), identity());
    retry(() => {
      if (existsSync(work)) throw busy();
      renameSync(own, work);
    });
  } catch (error) {
    remove(own);
    // Another writer had it between the look and the rename.
    if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw busy();
    throw new InputError(messageOf(error), {}, { cause: error });
  }
  sweep(collectionRoot);
}

/** Take the folder of a process that does not run any more. Only one of several recoveries can do so. */
export function takeOver(collectionRoot: string): void {
  const work = join(collectionRoot, WORK);
  sweep(collectionRoot);
  const found = holder(work);
  if (!found) throw new InputError("There is no interrupted write to recover");
  const writer = join(work, WRITER);
  const owner = found === "nobody" ? undefined : found;
  if (owner && isOwn(owner)) return;
  if (owner && isAlive(owner)) throw new InputError(interruption(collectionRoot) ?? MOVED_ON);
  const taken = `${writer}-${token()}`;
  const late = (error: unknown) =>
    ["ENOENT", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "") ? new InputError(MOVED_ON, {}, { cause: error }) : error;
  if (owner) {
    try {
      retry(() => renameSync(writer, taken));
    } catch (error) {
      throw late(error);
    }
    // Between the look and the rename, somebody else can have become the owner. Its name goes back.
    if (readFileSync(taken, "utf8") !== owner.text) {
      renameSync(taken, writer);
      throw new InputError(MOVED_ON);
    }
  }
  try {
    writeFileSync(writer, identity(), { flag: "wx" });
  } catch (error) {
    throw late(error);
  }
  rmSync(taken, { force: true });
}

/** Give the lock back, in one step too. The result is complete here, so nothing that fails is a failure of the write. */
export function release(collectionRoot: string): void {
  const work = join(collectionRoot, WORK);
  const aside = `${work}-${token()}`;
  try {
    retry(() => renameSync(work, aside));
    remove(aside);
  } catch {
    // Another program holds a file in it. This process can live on, so its name must not stay there as the one of a writer.
    try {
      writeFileSync(join(work, WRITER), identity({ done: true }));
    } catch {
      // Then the next writer says so.
    }
    remove(work);
  }
}

/** Folders that a stopped process prepared, or that nobody could remove at the time. None of them has a journal. */
function sweep(collectionRoot: string): void {
  try {
    for (const name of readdirSync(collectionRoot)) {
      if (name === WORK || !isWork(name)) continue;
      const folder = join(collectionRoot, name);
      const owner = ownerOf(folder);
      if (owner && !isAlive(owner) && !existsSync(join(folder, "journal.json"))) remove(folder);
    }
  } catch {
    // They only take some space.
  }
}

function remove(folder: string): void {
  try {
    // Windows does not remove a read-only file. The name goes last, because it says whose folder this is.
    const names = readdirSync(folder).sort((left, right) => Number(left === WRITER) - Number(right === WRITER));
    for (const name of names) {
      chmodSync(join(folder, name), 0o600);
      retry(() => rmSync(join(folder, name), { recursive: true, force: true }));
    }
    retry(() => rmSync(folder, { recursive: true, force: true }));
  } catch {
    // Another program holds a file in it.
  }
}

/** Sync tools, editors, and virus scanners hold files for a moment on Windows. */
export function retry<T>(action: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return action();
    } catch (error) {
      if (attempt === 5 || !["EPERM", "EBUSY", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      pause(20 << attempt);
    }
  }
}
const pause = (milliseconds: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
