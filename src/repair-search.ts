import type { NoteRepair } from "./edits";

/** A repair that is not a part of the plan, because it causes a problem. */
export interface HeldBack {
  /** Whether the note gets nothing. Otherwise it only stays in its place, and gets its values. */
  all: boolean;
  /** The problem. */
  reason: string;
  /** For a place that is not free: the repaired notes that must move for this reason, and that this note does not stop. */
  place?: readonly string[];
}

/** A repaired note that brings a problem into a plan: its new place, or all that it gets. */
export interface Cause {
  path: string;
  all: boolean;
  /** Why this note cannot be repaired, when that is not the message of the issue. */
  reason?: string;
}
/** A reason against a plan. */
export interface Issue {
  rule: string;
  message: string;
  /** The same problem has the same key in another try, although its message can name another path. */
  key: string;
  /** The repaired notes that bring it, when the plan knows them. */
  causes: () => Cause[];
  /** Repaired notes that can have to do with it. */
  near: () => string[];
  /** No repair brings it, so the plan stops. */
  final?: true;
}
export interface Tried<Plan> {
  plan: Plan;
  issues: Issue[];
  /** The repairs that cannot be done because a place is not free. The plan is not complete then. */
  held?: Map<string, HeldBack>;
}

/** How many complete plans a repair makes to find what stops it, before it stops dividing the repairs. */
const TRIES = 40;
type Held = Map<string, HeldBack>;

/**
 * The largest part of the repairs that has no problem, in one plan. A repair that brings a problem is left out,
 * and the plan is made again, so one note does not stop the other ones. When the plan does not know which
 * repair it is, parts of the repairs show it. Only a problem that no repair brings stays in the plan.
 */
export function withoutProblems<Plan>(
  asked: ReadonlyMap<string, NoteRepair>,
  plan: (repairs: ReadonlyMap<string, NoteRepair>) => Tried<Plan>,
  limit = TRIES,
): {
  plan: Plan;
  held: ReadonlyMap<string, HeldBack>;
  /** How many plans were made. `complete` counts those whose places were all free: only these read all notes again. */
  plans: { all: number; complete: number };
} {
  const plans = { all: 0, complete: 0 };
  /** The plan in which each repair was left out. */
  const heldIn = new Map<string, number>();
  const hold = (held: Held, path: string, next: HeldBack) => {
    const old = held.get(path);
    if (old && !(next.all && !old.all)) return;
    held.set(path, next);
    heldIn.set(path, plans.all);
  };
  const without = (held: Held) =>
    new Map(
      [...asked].flatMap(([path, repair]): Array<[string, NoteRepair]> => {
        const all = held.get(path)?.all;
        if (all === undefined) return [[path, repair]];
        return all || !hasValues(repair) ? [] : [[path, { ...repair, refile: false }]];
      }),
    );
  /** A plan whose places are all free, with the repairs that it leaves out for that. */
  const planned = (start: Held): Result<Plan> => {
    const held = new Map(start);
    for (;;) {
      const tried = plan(without(held));
      plans.all++;
      if (!tried.held?.size) {
        plans.complete++;
        return { plan: tried.plan, issues: tried.issues, held };
      }
      for (const [path, next] of tried.held) hold(held, path, next);
    }
  };

  /**
   * Do each part of the repairs that has no problem together with the parts before it, and divide the other parts,
   * until each repair with a problem is alone. After `limit` plans, a part is tried as it is, and not divided any more.
   */
  const search = (start: Held, known: readonly Issue[]): Result<Plan> => {
    const end = plans.complete + limit;
    let done: Held = new Map(start);
    const undecided = new Set([...asked.keys()].filter((path) => !start.get(path)?.all));
    /** Try some repairs with those that are done already. Without a problem, they are done too. */
    const add = (paths: readonly string[], more?: [string, HeldBack]): Result<Plan> => {
      const held = new Map(done);
      for (const path of undecided) held.set(path, { all: true, reason: "" });
      for (const path of paths) {
        const old = done.get(path);
        if (old) held.set(path, old);
        else held.delete(path);
      }
      if (more) held.set(...more);
      const result = planned(held);
      if (result.issues.length) return result;
      for (const path of paths) undecided.delete(path);
      done = new Map([...result.held].filter(([path]) => !undecided.has(path)));
      return result;
    };
    const divided = (paths: readonly string[], issues: readonly Issue[]): string[][] => {
      const near = new Set(issues.flatMap((issue) => [...issue.causes().map(({ path }) => path), ...issue.near()]));
      const [inside, outside] = [paths.filter((path) => near.has(path)), paths.filter((path) => !near.has(path))];
      if (inside.length && outside.length) return [outside, inside];
      const middle = paths.length >> 1;
      return [paths.slice(0, middle), paths.slice(middle)];
    };
    const all = [...undecided];
    const parts = all.length > 1 ? divided(all, known) : [all];
    const again = new Set<string>();
    /** The repairs that had no free place beside the parts that were done then. All parts are known now. */
    const waiting = () => {
      const paths = [...done].filter(([path, { place }]) => place && !again.has(path)).map(([path]) => path);
      for (const path of paths) {
        again.add(path);
        undecided.add(path);
        done.delete(path);
      }
      return paths.length ? paths : undefined;
    };
    for (let part = parts.shift(); part; part = parts.shift() ?? waiting()) {
      const { issues } = part.length ? add(part) : { issues: [] };
      if (!issues.length) continue;
      const reason = issues[0]!.message;
      if (part.length === 1) {
        const [path] = part as [string];
        const repair = asked.get(path)!;
        // Its values can be right without its move.
        const stays: [string, HeldBack] = [path, { all: false, reason }];
        if (repair.refile && hasValues(repair) && !done.has(path) && !add(part, stays).issues.length) continue;
        undecided.delete(path);
        hold(done, path, { all: true, reason });
      } else if (plans.complete < end) parts.push(...divided(part, issues));
      else
        for (const path of part) {
          undecided.delete(path);
          hold(done, path, { all: true, reason: notFound(path, part.length, reason) });
        }
    }
    // A repair that was done without its move can be left out completely after that plan, so the plan is made again.
    return planned(done);
  };

  let held: Held = new Map();
  let best: Result<Plan> | undefined;
  /** The repairs that were left out for each problem. */
  const guesses = new Map<string, string[]>();
  const unknown = new Set<string>();
  const released = new Set<string>();
  /** The plan after which a repair came back. */
  let changed = 0;
  let found: Result<Plan> | undefined;
  for (;;) {
    const result: Result<Plan> = found ?? planned(held);
    found = undefined;
    held = new Map(result.held);
    const { issues } = result;
    if (issues.some(({ final }) => final)) return { plan: result.plan, held, plans };
    if (!issues.length) {
      if (!best || held.size <= best.held.size) best = result;
      // A reason can be gone when another note was left out or came back after it, so such a note gets one more try.
      const last = Math.max(changed, ...[...held.keys()].map((path) => heldIn.get(path) ?? 0));
      const free = [...held].filter(([path, { place }]) => !released.has(path) && ((heldIn.get(path) ?? 0) < last || place?.some((other) => held.has(other))));
      if (!free.length) break;
      for (const [path] of free) {
        released.add(path);
        held.delete(path);
      }
      continue;
    }
    let progress = false;
    // Two issues of one plan can have the same key. Only a guess of an earlier plan can be wrong already.
    const earlier = new Map(guesses);
    for (const issue of plans.complete > limit ? [] : issues) {
      const guess = earlier.get(issue.key);
      if (!unknown.has(issue.key) && guess?.every((path) => held.has(path))) {
        // The problem is still there, so these repairs do not bring it.
        for (const path of guess)
          if (![...guesses].some(([key, paths]) => key !== issue.key && paths.includes(path))) if (held.delete(path)) changed = plans.all;
        unknown.add(issue.key);
      }
      const causes = unknown.has(issue.key) ? [] : issue.causes();
      for (const { path, all, reason } of causes) {
        progress = true;
        hold(held, path, { all, reason: reason ?? issue.message });
      }
      if (causes.length) guesses.set(issue.key, [...new Set([...(guesses.get(issue.key) ?? []), ...causes.map(({ path }) => path)])]);
    }
    if (progress) continue;
    found = search(held, issues);
    // The search has judged each of them with the other ones.
    for (const path of found.held.keys()) released.add(path);
  }
  return { plan: best.plan, held: best.held, plans };
}
interface Result<Plan> {
  plan: Plan;
  issues: Issue[];
  held: Held;
}
const hasValues = ({ complete, set }: NoteRepair) => complete || Object.keys(set).length > 0;
const notFound = (path: string, count: number, problem: string) =>
  `One of ${count} repairs brings a problem, and the search ended before it found which one: ${problem}. Repair this note alone, with --note "${path}": that does it, or gives its own reason`;
