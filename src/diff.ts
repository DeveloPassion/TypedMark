import { textOf } from "./bytes";
import type { CollectionFiles } from "./collection-files";
import { digest } from "./digest";
import type { EditPlan } from "./edits";
import { InputError } from "./errors";
import { namesOf } from "./names";

/** Lines that a write replaces. `line` is the first one in the old text, from 1. */
export interface Part {
  line: number;
  old: string[];
  new: string[];
}
export interface FileDiff {
  path: string;
  /** The old path of a note that moves. */
  from?: string;
  /** The file does not exist yet. */
  created?: true;
  /** Absent when they are too long for the answer. Then `lines` says how many there are. */
  parts?: Part[];
  lines?: { old: number; new: number };
}

/** Characters of all parts of one plan. A result has room for them beside the rest of the plan. */
export const DIFF_LIMIT = 40_000;
/** Above this many comparisons, lines are compared at their place only, or are one part when their number changes. */
const COMPARISONS = 1_000_000;

/** The parts in which two texts differ, line by line. */
export function partsOf(before: string, after: string): Part[] {
  const [old, now] = [before.split("\n"), after.split("\n")];
  let start = 0;
  while (start < old.length && start < now.length && old[start] === now[start]) start++;
  let [oldEnd, newEnd] = [old.length, now.length];
  while (oldEnd > start && newEnd > start && old[oldEnd - 1] === now[newEnd - 1]) [oldEnd, newEnd] = [oldEnd - 1, newEnd - 1];
  if (start === oldEnd && start === newEnd) return [];
  const [left, right] = [old.slice(start, oldEnd), now.slice(start, newEnd)];
  if (left.length * right.length > COMPARISONS) {
    if (left.length !== right.length) return [{ line: start + 1, old: left, new: right }];
    // New links in a long note, for example.
    return left.reduce<Part[]>((parts, line, index) => {
      if (line === right[index]) return parts;
      const last = parts.at(-1);
      if (last && last.line + last.old.length === start + index + 1) last.old.push(line);
      else parts.push({ line: start + index + 1, old: [line], new: [] });
      parts.at(-1)!.new.push(right[index]!);
      return parts;
    }, []);
  }
  // The longest common subsequence: `common` has its length for the rest of both texts from each pair of lines.
  const width = right.length + 1;
  const common = new Uint32Array((left.length + 1) * width);
  for (let i = left.length - 1; i >= 0; i--)
    for (let j = right.length - 1; j >= 0; j--)
      common[i * width + j] = left[i] === right[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
  const parts: Part[] = [];
  let open: Part | undefined;
  for (let [i, j] = [0, 0]; i < left.length || j < right.length; ) {
    if (i < left.length && j < right.length && left[i] === right[j]) {
      open = undefined;
      [i, j] = [i + 1, j + 1];
      continue;
    }
    if (!open) parts.push((open = { line: start + i + 1, old: [], new: [] }));
    if (j === right.length || (i < left.length && common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) open.old.push(left[i++]!);
    else open.new.push(right[j++]!);
  }
  return parts;
}

/**
 * What a plan changes in each file that it writes, the note of the plan first. The parts of the
 * later files are left out when all of them together are too long, and never cut.
 */
export function diffOf({ files }: { files: CollectionFiles }, plan: Pick<EditPlan, "files" | "moves" | "read">, path: string, limit = DIFF_LIMIT): FileDiff[] {
  const names = namesOf(files);
  const origins = new Map(plan.moves.map(({ from, to }) => [to, from]));
  const written = [...plan.files].sort((left, right) => Number(right.path === path) - Number(left.path === path));
  let rest = limit;
  return written.map(({ path, content }) => {
    const source = origins.get(path) ?? path;
    const read = plan.read.get(source);
    let old = "";
    if (read !== undefined) {
      const bytes = files.read(names.of(source));
      if (digest(bytes) !== read) throw new InputError(`${source} changed while the plan was made; make the plan again`, { rule_id: "ER-14" });
      old = textOf(bytes);
    }
    const parts = read === undefined ? [{ line: 1, old: [], new: content.split("\n") }] : partsOf(old, content);
    const lines = { old: 0, new: 0 };
    let size = 0;
    for (const part of parts) {
      lines.old += part.old.length;
      lines.new += part.new.length;
      size += JSON.stringify(part).length;
    }
    const about = { path, ...(source === path ? {} : { from: source }), ...(read === undefined ? { created: true as const } : {}) };
    if (size > rest) return { ...about, lines };
    rest -= size;
    return { ...about, parts };
  });
}
