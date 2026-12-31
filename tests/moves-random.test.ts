import { expect, test } from "bun:test";
import { dayOf } from "../src/calendar-views";
import { CHANGED_ROW, type Move } from "../src/moves";
import type { Presentation, PresentedRow, PresentedTreeNode } from "../src/present";
import { config, Moving, note, schema, view } from "./moves-fixture";

/*
 * Random views and random moves. After each write, the view shows the row where it was put, no other row moved, nothing but the fields of
 * the move and the time changed, and the undo gives the old files back.
 */

function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, one: <T>(items: readonly T[]): T => items[below(items.length)]!, chance: (part: number) => next() < part };
}
type Random = ReturnType<typeof random>;

const TIMEZONE = "Europe/Brussels";
const STATUS = ["todo", "doing", "done", "blocked"];
const RANKS = [undefined, null, 0, 1, 1, 2, 2.5, -3, 1 + Number.EPSILON, 5e-324, 1e300, Number.MAX_VALUE, 2 ** 53, 2 ** 60];
const TIMES = ["T00:00", "T02:30", "T10:15:30", "T23:59", "T10:00Z", "T02:30Z", "T09:15+01:00", "T23:30-05:00"];
/** Days around the two clock changes of 2027. */
const DAYS = ["2027-03-26", "2027-03-27", "2027-03-28", "2027-03-29", "2027-10-30", "2027-10-31", "2027-11-01"];
const LINK = { type: "link", format: "note_link" };
const titles = ["A", "B", "C", "D", "E", "F", "G", "H"];
const at = (title: string) => `Tasks/${title}.md`;

function collection({ one, chance, below }: Random, only: string): Moving {
  const list = chance(0.6);
  const timed = () => (chance(0.5) ? "datetime" : "date");
  const kinds = { due: timed(), start: timed(), end: timed() };
  const date = (kind: string) => {
    if (chance(0.25)) return undefined;
    for (;;) {
      const value = one(DAYS) + (kind === "date" ? "" : one(TIMES));
      try {
        dayOf(value, TIMEZONE);
        return value;
      } catch {
        // A time that is skipped or repeated is not valid without its offset.
      }
    }
  };
  const link = () => one([`[[${one(titles)}]]`, `[[Tasks/${one(titles)}|x]]`, `[[alias ${one(titles)}]]`, `[y](${one(titles)}.md)`]);
  const parents = () => (chance(0.3) ? undefined : list ? Array.from({ length: 1 + below(4) }, () => (chance(0.1) ? "[[Gone]]" : link())) : link());
  const values = (title: string) =>
    Object.fromEntries(
      Object.entries({
        aliases: [`alias ${title}`],
        status: chance(0.2) ? undefined : one(STATUS),
        area: one([undefined, "home", "work"]),
        open: chance(0.8) ? undefined : false,
        rank: one(RANKS),
        parent: parents(),
        due: date(kinds.due),
        start: date(kinds.start),
        end: date(kinds.end),
      }).filter(([, value]) => value !== undefined),
    );
  const where = chance(0.5) ? {} : { where: { kind: "field", field: "open", operator: "equals", value: true } };
  const order = { order_by: [{ column: one(["title", "area", "due"]), direction: one(["asc", "desc"]) }] };
  const fields = ["status", "area", "rank", "parent", "due", "start", "end"];
  const shown = (id: string, presentation: object) =>
    [`.typedmark/views/${id}.md`, view(id, ["task"], fields, { layout: id, [id]: { writable: true, ...presentation } }, { ...where, ...order })] as const;
  const nullable = (type: string) => ({ type, nullable: true });
  return new Moving({
    "typedmark.md": config({ timezone: TIMEZONE }),
    ".typedmark/schemas/task.md": schema("Tasks", {
      status: { type: "text", default_value: "todo" },
      area: nullable("text"),
      open: { type: "checkbox", default_value: true },
      rank: nullable("number"),
      parent: list ? { type: "list", items: LINK, nullable: true } : { ...LINK, nullable: true },
      due: nullable(kinds.due),
      start: nullable(kinds.start),
      end: nullable(kinds.end),
    }),
    ...Object.fromEntries(
      [
        shown("board", {
          column: "status",
          columns: STATUS.slice(0, 3).map((value) => ({ value })),
          ...(chance(0.7) ? { rank: "rank" } : {}),
          ...(chance(0.5) ? { lanes: { column: "area" } } : {}),
        }),
        shown("tree", { parent: "parent", context: one(["none", "ancestors"]) }),
        shown("calendar", {
          dates: [
            { column: "due", label: "x" },
            { column: "start", label: "x" },
          ],
          backlog: true,
        }),
        shown("timeline", { start: "start", ...(chance(0.8) ? { end: "end" } : {}), backlog: true }),
      ].filter(([path]) => path.endsWith(`/${only}.md`)),
    ),
    ...Object.fromEntries(titles.map((title) => [at(title), note(title, values(title))])),
  });
}

interface Tried {
  path: string;
  move: Move;
  /** What must hold in the view after the move. */
  check: (after: Presentation) => void;
}
const paths = (rows: readonly PresentedRow[]) => rows.map(({ path }) => path);
const without = (rows: readonly PresentedRow[], path: string) => paths(rows).filter((other) => other !== path);

function boardMove(before: Presentation, { one, below, chance }: Random): Tried | undefined {
  const places = before.lanes!.flatMap((lane, index) => lane.columns.flatMap((column) => column.rows.map((row) => ({ lane: index, column, row }))));
  if (!places.length) return undefined;
  const { lane, column, row } = one(places);
  const target = one(before.lanes![lane]!.columns.filter(({ unmapped }) => !unmapped));
  const others = without(target.rows, row.path);
  const place = before.ranked && chance(0.9) ? below(others.length + 1) : undefined;
  const move: Move = { to: "column", value: target.value, lane: before.lanes![lane]!.value };
  if (place !== undefined) Object.assign(move, chance(0.5) ? { before: others[place] ?? null } : { after: others[place - 1] ?? null });
  const check = (after: Presentation) => {
    const shape = (shown: Presentation) =>
      shown.lanes!.map(({ value, columns }) => [value, columns.filter(({ unmapped }) => !unmapped).map(({ value, rows }) => [value, without(rows, row.path)])]);
    expect(shape(after)).toEqual(shape(before));
    const own = after.lanes![lane]!.columns.find(({ value, unmapped }) => !unmapped && value === target.value)!;
    expect(paths(own.rows)).toContain(row.path);
    if (place !== undefined) expect(paths(own.rows).indexOf(row.path)).toBe(place);
    else if (target === column) expect(paths(own.rows)).toEqual(paths(column.rows));
  };
  return { path: row.path, move, check };
}

type Edge = [parent: string | null, child: string];
function edges(nodes: readonly PresentedTreeNode[], parent: string | null = null): Edge[] {
  return nodes.flatMap((node): Edge[] => [[parent, node.path], ...edges(node.children, node.path)]);
}
function treeMove(before: Presentation, { one, chance }: Random): Tried | undefined {
  const all = edges(before.tree!);
  const context = new Set<string>();
  const visit = (node: PresentedTreeNode) => {
    if (node.context) context.add(node.path);
    node.children.forEach(visit);
  };
  before.tree!.forEach(visit);
  const movable = all.filter(([, child]) => !context.has(child));
  if (!movable.length) return undefined;
  const [from, path] = one(movable);
  const under = chance(0.2) ? null : one(all)[1];
  const check = (after: Presentation) => {
    const own = edges(after.tree!).filter(([, child]) => child === path);
    if (under !== null) expect(own.map(([parent]) => parent)).toContain(under);
    if (from !== under && from !== null) expect(own.map(([parent]) => parent)).not.toContain(from);
    // The other places of the row stay, unless a cycle hid or showed one.
    const cyclic = (shown: Presentation) => edges(shown.tree!).filter(([parent]) => parent === null);
    if (!cyclic(before).some(([, root]) => root === path) && under !== null)
      for (const [parent] of all.filter(([, child]) => child === path)) if (parent !== from) expect(own.map(([other]) => other)).toContain(parent);
  };
  return { path, move: { to: "parent", from, under }, check };
}

function calendarMove(before: Presentation, { one, chance }: Random): Tried | undefined {
  const flat = (shown: Presentation) => [
    ...shown.days!.flatMap(({ day, entries }) => entries.map(({ path, column }) => ({ path, column: column!, day: day as string | null }))),
    ...Object.entries(shown.backlogs!).flatMap(([column, rows]) => rows.map(({ path }) => ({ path, column, day: null as string | null }))),
  ];
  const entries = flat(before);
  if (!entries.length) return undefined;
  const { path, column } = one(entries);
  const day = chance(0.2) ? null : one(DAYS);
  const key = (entry: { path: string; column: string }) => `${entry.path} ${entry.column}`;
  const check = (after: Presentation) => {
    const places = (shown: Presentation) => Object.fromEntries(flat(shown).map((entry) => [key(entry), entry.day]));
    expect(places(after)).toEqual({ ...places(before), [key({ path, column })]: day });
  };
  return { path, move: { to: "day", dimension: column, day }, check };
}

function timelineMove(before: Presentation, { one, below, chance }: Random): Tried | undefined {
  const flat = (shown: Presentation) =>
    Object.fromEntries([...shown.spans!.map(({ path, days }) => [path, days]), ...shown.backlogs!.start!.map(({ path }) => [path, null])]);
  const places = flat(before) as Record<string, { start: string; end?: string } | null>;
  const path = one(Object.keys(places));
  if (!path) return undefined;
  const old = places[path];
  const add = (day: string, days: number) => new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
  const day = one(DAYS);
  const days = below(9) - 4;
  const move = one<Move>(
    chance(0.2)
      ? [{ to: "backlog" }]
      : old
        ? [{ to: "span", days }, { to: "start", day }, ...(before.ends ? [{ to: "end", day } as const] : [])]
        : [{ to: "start", day }],
  );
  const check = (after: Presentation) => {
    const { [path]: own, ...others } = flat(after);
    const { [path]: _, ...rest } = places;
    expect(others).toEqual(rest);
    if (move.to === "backlog") expect(own).toBeNull();
    else if (move.to === "span") expect(own).toEqual({ start: add(old!.start, days), ...(old!.end ? { end: add(old!.end, days) } : {}) });
    else if (old) expect(own).toEqual({ ...old, [move.to]: day });
    else expect(own).toMatchObject({ start: day });
  };
  return { path, move, check };
}

const MOVES = { board: boardMove, tree: treeMove, calendar: calendarMove, timeline: timelineMove };
/** The rules that can forbid a move that the view offers. */
const ALLOWED: Record<keyof typeof MOVES, string[]> = { board: [], tree: ["CM-595"], calendar: ["CM-608"], timeline: ["CM-607", "CM-608"] };
const SETS: Record<keyof typeof MOVES, RegExp> = { board: /^(?:status|rank)$/u, tree: /^parent$/u, calendar: /^(?:due|start)$/u, timeline: /^(?:start|end)$/u };

/** The top-level keys of a file with their text. */
const keysOf = (text: string) => Object.fromEntries([...text.matchAll(/^(\w+):(.*(?:\n(?: |- ).*)*)/gmu)].map((match) => [match[1]!, match[2]!]));

const tally: Record<string, number> = {};
/** Another number gives other rounds, for a longer search. */
const SEED = Number(process.env.MOVES_SEED ?? 0);
const SEEDS = 4;
for (let part = 0; part < SEEDS; part++)
  test(`random moves, part ${part + 1}`, () => {
    for (let round = 0; round < 12; round++) {
      const dice = random((SEED * SEEDS + part + 1) * 7919 + round * 104_729);
      const id = dice.one(Object.keys(MOVES) as Array<keyof typeof MOVES>);
      const all = collection(dice, id);
      for (let step = 0; step < 6; step++) {
        const before = all.view(id);
        const tried = MOVES[id](before, dice);
        if (!tried) continue;
        const { path, move, check } = tried;
        const context = () => JSON.stringify({ part, round, step, id, path, move, files: [...all.files] });
        const old = new Map(all.files);
        const plan = all.move(id, path, move);
        try {
          const outcome = plan.unresolved.length ? "refused" : plan.files.length ? "moved" : "same";
          tally[`${id} ${outcome}`] = (tally[`${id} ${outcome}`] ?? 0) + 1;
          if (plan.unresolved.length) {
            expect(ALLOWED[id]).toContain(plan.unresolved[0]!.rule);
            expect([plan.unresolved.length, plan.files, plan.undo]).toEqual([1, [], undefined]);
            continue;
          }
          all.apply(plan);
          check(all.view(id));
          expect(plan.undo === undefined).toBe(plan.files.length === 0);
          const written = new Set([plan.undo?.path, ...(plan.undo?.alsoSet ?? []).map((other) => other.path)]);
          for (const [file, text] of all.files) {
            const [now, then] = [keysOf(text), keysOf(old.get(file)!)];
            const changed = [...new Set([...Object.keys(now), ...Object.keys(then)])].filter((key) => now[key] !== then[key]);
            if (!written.has(file)) expect(text).toBe(old.get(file)!);
            else expect(changed.filter((key) => key !== "updated_at" && !SETS[id].test(key))).toEqual([]);
          }
          if (plan.undo && dice.chance(0.6)) {
            all.apply(all.edit(plan.undo));
            const untimed = (files: ReadonlyMap<string, string>) => [...files].sort().map(([file, text]) => [file, { ...keysOf(text), updated_at: "" }]);
            expect(untimed(all.files)).toEqual(untimed(old));
          }
        } catch (error) {
          console.error(context());
          throw error;
        }
      }
    }
  }, 60_000);

test("the random moves reach each layout, with moves and refusals", () => {
  for (const id of Object.keys(MOVES)) expect([id, (tally[`${id} moved`] ?? 0) > 5]).toEqual([id, true]);
  for (const id of ["tree", "timeline"]) expect([id, (tally[`${id} refused`] ?? 0) > 0]).toEqual([id, true]);
  expect(Object.keys(tally).join()).not.toContain(CHANGED_ROW);
});
