import { lstatSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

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
  const found = lstatSync(path, { throwIfNoEntry: false });
  if (!found?.isDirectory()) return removeFile(path);
  for (const name of readdirSync(path)) removeAll(join(path, name));
  rmdirSync(path);
}
