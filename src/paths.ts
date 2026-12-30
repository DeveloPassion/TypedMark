/** Holds the new files, the old files, and the journal while a change is written. It is also the lock: only one process can have it. */
export const WORK = ".typedmark-update";
/** Whether an entry of the collection root is this folder, or one that a writer prepares or removes beside it. */
export const isWork = (name: string): boolean => name === WORK || name.startsWith(`${WORK}-`);
/** In the work folder: who writes or recovers. */
export const WRITER = "writer";
/** In the work folder: the writer that is named there gave up, and its program can still run. */
export const DONE = "done";
export const INTERRUPTED = "An earlier write was interrupted; put the old files back with update <collection> --recover";
export const MOVED_ON = "Another write or recovery came first. Make the plan again; nothing was written";
export const elsewhere = (device: string) =>
  `Another device writes: ${device}; wait for it. If it stopped, recover there. If that is not possible, remove ${WORK}/${WRITER} and recover here`;

export function exclusionPatterns(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [".git/**"];
}

// Only an unrestricted trailing globstar proves that every descendant is out
// of scope. A glob matching a directory alone says nothing about its children.
export function isSubtreeExcluded(path: string, globs: string[]): boolean {
  return globs.some((glob) => glob.endsWith("**") && isExcluded(path, [glob]));
}

export function isExcluded(path: string, globs: string[]) {
  return globs.some((input) => {
    const glob = input
      .normalize("NFC")
      .split("/")
      .filter((segment, index, all) => segment !== "**" || all[index - 1] !== "**")
      .join("/");
    let regex = "";
    for (let index = 0; index < glob.length; ) {
      if (glob.slice(index) === "/**") {
        regex += "(?:/[\\s\\S]*)?";
        break;
      }
      if (glob.slice(index, index + 3) === "**/" && (index === 0 || glob[index - 1] === "/")) {
        regex += "(?:[^/]+/)*";
        index += 3;
      } else if (glob.slice(index, index + 2) === "**") {
        regex += "[\\s\\S]*";
        index += 2;
      } else if (glob[index] === "*") {
        regex += "[^/]*";
        index++;
      } else if (glob[index] === "?") {
        regex += "[^/]";
        index++;
      } else {
        regex += glob[index]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
        index++;
      }
    }
    return new RegExp(`^(?:${regex})(?![\\s\\S])`, "u").test(path.normalize("NFC"));
  });
}
