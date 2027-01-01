import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";

/*
 * Removes files and folders without `rmSync`. On Windows, some versions of Node (24.7 is one) do nothing
 * there for a path with a letter such as é, and say nothing. A journal that stays takes a good write back.
 * `cpSync` of such a folder ends the process without a word in 22.24 and 24.7, so nothing here uses it.
 */

/** Remove a file, or a link and not what is behind it. A file that is not there is removed already. */
export function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/** Remove a file, or a folder with everything in it. */
export function removeAll(path: string): void {
  // Linux looks behind a link whose path ends with a slash.
  const place = resolve(path);
  const found = lstatSync(place, { throwIfNoEntry: false });
  if (!found?.isDirectory()) return removeFile(place);
  for (const name of readdirSync(place)) removeAll(join(place, name));
  rmdirSync(place);
}

/**
 * Remove a temporary folder. A scanner can hold a file there for a moment, and on Windows the first versions
 * of Node 22 then refuse the folder. What stays only takes some space, so it never stands in for the answer of a caller.
 */
export function removeTemporary(path: string): void {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      return removeAll(path);
    } catch {
      pause(20 << attempt);
    }
  }
}
const pause = (milliseconds: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
