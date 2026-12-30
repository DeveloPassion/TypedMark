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
export const OVERTAKEN = "Another start of this app, or a command, took this write over, so it stopped here. Look at what is left";
export const elsewhere = (device: string, file = WRITER) =>
  `Another device writes: ${device}; wait for it. If it stopped, recover there. If that is not possible, remove ${WORK}/${file} and recover here`;
/** A file of the vault writer in the work folder: the number of its step, the token of its write, and its kind. */
export const STEP_FILE = /^(\d+)\.([\da-f]{12})\.(old|new|start|back|undo|gone|away)$/u;

/** Names that Windows reads as something else: a stream of another file, a device, or the same name without its last sign (NTS-154). */
export const WINDOWS_NAME = /[<>:"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu;
/** Whether a path of a journal can be a place in the collection: from its root, not above it, and not in the work folder. */
export function isPlace(path: string): boolean {
  const segments = path.split("/");
  return !path.includes("\0") && !segments.some((segment) => ["", ".", ".."].includes(segment)) && !isWork(segments[0]!.toLowerCase());
}
/** A name such as `aux.md`. Windows 11 keeps it, and an older one gives the device. */
const DEVICE_FILE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\.[^<>:"|?*\\]*[^<>:"|?*\\. ]$/iu;
/**
 * Whether Windows keeps a name of a journal that no folder lists: not a stream of another file, and not another name, which `a.md.` gives. `had` says that
 * a file with this name was there before the write.
 */
export const isName = (name: string, had: boolean) => (had && DEVICE_FILE.test(name)) || !(name.includes("\\") || WINDOWS_NAME.test(name));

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
