import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { DONE, elsewhere, INTERRUPTED, isWork, MOVED_ON, STEP_FILE, WORK, WRITER } from "./paths";
import { InputError, messageOf } from "./errors";
import { removeAll, removeFile } from "./removal";

/** Longer than any process needs to write its name. */
const OLD = 10 * 60_000;

interface Owner {
  text: string;
  pid?: number;
  host?: string;
  /** Windows and Linux on one machine have one host name, and each its own processes. */
  platform?: string;
  /** The device of an app that writes in a vault. A phone names no process. */
  device?: string;
  /** The file with this name. */
  file?: string;
}
export const token = () => `${process.pid}-${randomUUID().slice(0, 8)}`;
const identity = (more = {}) => JSON.stringify({ pid: process.pid, host: hostname(), platform: process.platform, ...more });
const isOwn = (owner: Owner) => owner.pid === process.pid && owner.host === hostname() && !isUnseen(owner);

/** The process in a work folder; undefined when no file names one. Another text than JSON is an owner that nobody can find. */
function ownerOf(work: string): Owner | undefined {
  const named = namedIn(work, WRITER);
  // An app that gave up can still run.
  if (named) return existsSync(join(work, DONE)) ? { text: named.text } : named;
  // Written by version 0.6.1, or a recovery took the name away and stopped. It can have been the name of a writer that lives.
  try {
    for (const name of readdirSync(work)) {
      const taken = name.startsWith(`${WRITER}-`) ? namedIn(work, name) : undefined;
      if (taken && (isAlive(taken) || isUnseen(taken) || isElsewhere(taken))) return taken;
    }
  } catch {
    // The folder went away.
  }
  return undefined;
}
function namedIn(work: string, name: string): Owner | undefined {
  let text: string;
  try {
    text = readFileSync(join(work, name), "utf8");
  } catch {
    return undefined;
  }
  try {
    const { pid, host, platform, device, done } = JSON.parse(text) as Omit<Owner, "text"> & { done?: boolean };
    return done ? { text } : { text, pid, host, platform, device, file: name };
  } catch {
    return { text };
  }
}

/** Whether the owner is on another system of this machine, whose processes this one cannot see. */
const isUnseen = ({ pid, host, platform }: Owner) => pid !== undefined && host === hostname() && platform !== undefined && platform !== process.platform;

/** Whether the owner is an app on another device. A sync tool brought its folder, and nobody here can see whether it still writes. */
const isElsewhere = ({ device, pid, host }: Owner) => device !== undefined && (pid === undefined || host !== hostname());

/** Whether another process of this machine has the folder now. */
function isAlive(owner: Owner): boolean {
  const { pid, host } = owner;
  if (typeof pid !== "number" || host !== hostname() || pid === process.pid || isUnseen(owner)) return false;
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
  const work = join(collectionRoot, WORK);
  const owner = holder(work);
  if (!owner) return undefined;
  if (owner === "nobody") return INTERRUPTED;
  if (isElsewhere(owner)) return elsewhere(owner.device!, owner.file);
  if (isUnseen(owner))
    return `Another write started in process ${owner.pid} of ${owner.platform}, and this system cannot see whether it still runs; wait for it. If it stopped, recover there, or remove ${WORK}/${owner.file} and recover`;
  if (isAlive(owner))
    return `Another write is running in process ${owner.pid}; wait for it. If that process is something else, remove ${WORK}/${owner.file} and recover`;
  // It can have finished, and ended, after its name was read here. Then the folder is gone or of somebody else.
  return ownerOf(work)?.text === owner.text ? INTERRUPTED : interruption(collectionRoot);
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
  if (owner && (isAlive(owner) || isUnseen(owner) || isElsewhere(owner))) throw new InputError(interruption(collectionRoot) ?? MOVED_ON);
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
    // It was about the owner before, and with it another recovery could start beside this one.
    removeFile(join(work, DONE));
    writeFileSync(writer, identity(), { flag: "wx" });
  } catch (error) {
    throw late(error);
  }
  removeFile(taken);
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
    // Nothing more: from this moment the folder can be of a recovery, and then of another writer.
    try {
      writeFileSync(join(work, WRITER), identity({ done: true }));
    } catch {
      // Then the next writer says so.
    }
  }
}

/**
 * Folders that a stopped process prepared, or that nobody could remove at the time. None of them has a
 * journal. One without a readable name can be of a process that writes its name now, so it has to be old.
 */
function sweep(collectionRoot: string): void {
  try {
    for (const name of readdirSync(collectionRoot)) {
      if (name === WORK || !isWork(name)) continue;
      const folder = join(collectionRoot, name);
      // What an app left there can be the only copy of a note.
      if (readdirSync(folder).some((file) => file === "journal.json" || STEP_FILE.test(file))) continue;
      const owner = namedIn(folder, WRITER);
      const seen = owner?.pid !== undefined && owner.host === hostname() && !isUnseen(owner);
      if (seen ? !isAlive(owner) : Date.now() - statSync(folder).mtimeMs > OLD) remove(folder);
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
      retry(() => removeAll(join(folder, name)));
    }
    retry(() => removeAll(folder));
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
