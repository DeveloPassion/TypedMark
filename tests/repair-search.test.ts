import { expect, test } from "bun:test";
import type { NoteRepair } from "../src/edits";
import { withoutProblems, type HeldBack, type Issue } from "../src/repair-search";

const names = (count: number) => Array.from({ length: count }, (_, index) => `N${String(index).padStart(3, "0")}.md`);
const repairs = (paths: readonly string[], more: Partial<NoteRepair> = {}) =>
  new Map(paths.map((path) => [path, { set: { a: 1 }, refile: false, complete: false, ...more }]));
/** A problem that the plan cannot give a cause for. */
const problem = (message: string, near: string[] = []): Issue => ({ rule: "X-1", message, key: message, causes: () => [], near: () => near });
const reasons = (held: ReadonlyMap<string, HeldBack>) => Object.fromEntries([...held].map(([path, { reason }]) => [path, reason]));

test("a search without known causes leaves out only the repairs with a problem", () => {
  const paths = names(100);
  const bad = ["N007.md", "N050.md"];
  // The last one is a problem only together with another one.
  const { plan, held } = withoutProblems(repairs(paths), (asked) => ({
    plan: [...asked.keys()],
    issues: [...bad.filter((path) => asked.has(path)), ...(asked.has("N020.md") && asked.has("N090.md") ? ["pair"] : [])].map((name) => problem(name)),
  }));
  expect(held.size).toBe(3);
  expect(reasons(held)).toMatchObject({ "N007.md": "N007.md", "N050.md": "N050.md" });
  expect([...held.keys()].some((path) => ["N020.md", "N090.md"].includes(path))).toBe(true);
  expect(plan).toEqual(paths.filter((path) => !held.has(path)));
});

test("the values of a note stay in the plan when only its move is the problem", () => {
  const { plan, held } = withoutProblems(repairs(names(9), { refile: true }), (asked) => ({
    plan: [...asked].map(([path, { refile }]) => [path, refile]),
    issues: asked.get("N004.md")?.refile ? [problem("no move")] : [],
  }));
  expect([...held]).toEqual([["N004.md", { all: false, reason: "no move" }]]);
  expect(plan).toEqual(names(9).map((path) => [path, path !== "N004.md"]));
});

test("at the limit, each part is tried once, and a part with a problem says what to do", () => {
  const paths = names(64);
  const { plan, held, plans } = withoutProblems(
    repairs(paths),
    (asked) => ({ plan: [...asked.keys()], issues: ["N000.md", "N040.md"].filter((path) => asked.has(path)).map((path) => problem(`${path} is wrong`)) }),
    6,
  );
  // One bad note does not remove the notes after it.
  expect(plan).toEqual(paths.filter((path) => !held.has(path)));
  expect([plan.length >= 32, held.has("N000.md"), held.has("N040.md"), plans.complete <= 20]).toEqual([true, true, true, true]);
  for (const [path, { reason }] of held) if (/^One of/u.test(reason)) expect(reason).toContain(`--note "${path}"`);
  expect([...held.values()].some(({ reason }) => /^One of \d+ repairs brings a problem/u.test(reason))).toBe(true);
});

test("a repair that had no free place beside a part is tried again at the end", () => {
  // B gets the place of A, so B can only move when A does. C has a problem, so the parts are divided.
  const free = (asked: ReadonlyMap<string, NoteRepair>) => asked.has("N001.md") || !asked.has("N000.md");
  const { held } = withoutProblems(repairs(names(8)), (asked) => ({
    plan: [...asked.keys()],
    issues: asked.has("N005.md") ? [problem("wrong", ["N001.md", "N005.md"])] : [],
    ...(free(asked) ? {} : { held: new Map([["N000.md", { all: true, reason: "taken", place: [] }]]) }),
  }));
  expect(reasons(held)).toEqual({ "N005.md": "wrong" });
});

test("the plan has exactly the repairs that are not left out, also after the limit", () => {
  let seed = 7;
  const below = (count: number) => (seed = (seed * 48271) % 2147483647) % count;
  let kept = 0;
  for (let round = 0; round < 1500; round++) {
    const paths = names(4 + below(9));
    const pick = () => paths[below(paths.length)]!;
    const alone = new Set(Array.from({ length: below(3) }, pick));
    const pairs = Array.from({ length: 1 + below(4) }, () => [pick(), pick()] as const).filter(([one, other]) => one !== other);
    // The first note needs the place of the second one, so it moves only when that one moves too.
    const places = new Map(Array.from({ length: 1 + below(3) }, () => [pick(), pick()] as const).filter(([one, other]) => one !== other));
    const { plan, held } = withoutProblems(
      repairs(paths, { refile: true }),
      (asked) => {
        const moves = (path: string) => asked.get(path)?.refile === true;
        const taken = [...places].filter(([path, other]) => moves(path) && !moves(other));
        return {
          plan: asked,
          issues: [
            ...[...alone].filter((path) => asked.has(path)).map((path) => problem(path)),
            ...pairs.filter((pair) => pair.every(moves)).map((pair) => problem(pair.join(" and "))),
          ],
          ...(taken.length ? { held: new Map(taken.map(([path, other]) => [path, { all: false, reason: "taken", place: [other] }])) } : {}),
        };
      },
      below(4),
    );
    for (const path of paths) {
      const left = held.get(path);
      expect(plan.get(path)?.refile).toBe(left ? (left.all ? undefined : false) : true);
      if (left?.all === false) kept++;
    }
  }
  expect(kept).toBeGreaterThan(100);
});

test("a problem that one plan has two times does not bring its repairs back", () => {
  const twice = (path: string): Issue => ({ ...problem("one link"), causes: () => [{ path, all: true }] });
  const { held, plans } = withoutProblems(repairs(names(30)), (asked) => ({
    plan: [...asked.keys()],
    issues: asked.has("N003.md") ? [twice("N003.md"), twice("N003.md")] : [],
  }));
  expect([[...held.keys()], plans.complete]).toEqual([["N003.md"], 2]);
});
