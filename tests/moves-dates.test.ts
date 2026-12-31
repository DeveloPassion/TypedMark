import { expect, test } from "bun:test";
import { CHANGED_ROW, type Move } from "../src/moves";
import { config, days, type Files, Moving, note, schema, view, WRITTEN } from "./moves-fixture";

const DATE = { type: "date", nullable: true };
const TIME = { type: "datetime", nullable: true };
const FIELDS = { due: DATE, at: TIME, start: DATE, end: DATE, from: TIME, until: TIME };
const calendar = (
  more: object = {},
  dates: object[] = [
    { column: "due", label: "Same" },
    { column: "at", label: "Same" },
  ],
) => ({
  layout: "calendar",
  calendar: { dates, backlog: true, writable: true, ...more },
});
const timeline = (more: object = {}) => ({ layout: "timeline", timeline: { start: "start", end: "end", backlog: true, writable: true, ...more } });
const start = (values: object, more: Files = {}, timezone = "Europe/Brussels") =>
  new Moving({
    "typedmark.md": config({ timezone }),
    ".typedmark/schemas/task.md": schema("Tasks", FIELDS),
    ".typedmark/views/calendar.md": view("calendar", ["task"], ["due", "at"], calendar()),
    ".typedmark/views/bare.md": view("bare", ["task"], ["due", "at"], calendar({ backlog: false })),
    ".typedmark/views/plan.md": view("plan", ["task"], ["start", "end"], timeline()),
    ".typedmark/views/fixed.md": view("fixed", ["task"], ["start"], timeline({ end: undefined, backlog: false })),
    ".typedmark/views/hours.md": view("hours", ["task"], ["from", "until"], timeline({ start: "from", end: "until" })),
    "Tasks/A.md": note("A", values),
    ...more,
  });
const A = "Tasks/A.md";
const on = (dimension: string, day: string | null): Move => ({ to: "day", dimension, day });

test("an entry on another day changes that date only, and the backlog removes it (CM-606)", () => {
  const all = start({ due: "2027-01-10", at: "2027-01-10T09:30" });
  expect(all.view("calendar")).toMatchObject({ moves: "calendar", backlogs: { due: [], at: [] } });
  expect(days(all.view("calendar"))).toEqual({ "2027-01-10": "A:due A:at" });
  const plan = all.move("calendar", A, on("due", "2027-01-12"));
  expect(plan.undo).toEqual({ path: A, set: { due: "2027-01-10" } });
  all.apply(plan);
  expect(all.read(A)).toBe(
    `---\nnote_type: task\ntitle: A\nupdated_at: ${WRITTEN.replace("T03:04:05+00:00", "T04:04:05+01:00")}\ndue: 2027-01-12\nat: 2027-01-10T09:30\n---\n`,
  );
  expect(all.do("calendar", A, on("due", null))).toEqual([A]);
  expect(all.stored(A, "due")).toBeUndefined();
  expect(all.view("calendar").backlogs!.due!.map(({ path, digest }) => [path, typeof digest])).toEqual([[A, "string"]]);
  expect(all.do("calendar", A, on("due", "2027-02-01"))).toEqual([A]);
  expect(all.stored(A, "due")).toBe("2027-02-01");
  // The day that it has, and the backlog for a date that is not there or null: no write and no new time.
  for (const [dimension, day] of [
    ["due", "2027-02-01"],
    ["at", "2027-01-10"],
  ] as const) {
    const again = all.move("calendar", A, on(dimension, day));
    expect([again.files, again.completed, again.unresolved, again.undo]).toEqual([[], [], [], undefined]);
  }
  const empty = start({ due: null });
  expect(empty.do("calendar", A, on("due", null))).toEqual([]);
  expect(empty.do("calendar", A, on("at", null))).toEqual([]);
});

test("a calendar without a backlog takes no row there, and an unknown column or day is refused (CM-600, CM-606)", () => {
  const all = start({ due: "2027-01-10" });
  expect(all.do("bare", A, on("due", null))).toEqual(["CM-600"]);
  expect(all.do("bare", A, on("at", "2027-01-11"))).toEqual([CHANGED_ROW]);
  for (const day of ["2027-02-30", "2027-1-1", "tomorrow", "", "2027-01-11T10:00", 7] as string[])
    expect([day, all.do("calendar", A, on("due", day))]).toEqual([day, ["CM-606"]]);
  for (const dimension of ["title", "Same", "none"]) expect(all.do("calendar", A, on(dimension, "2027-01-11"))).toEqual(["CM-606"]);
  expect(all.do("bare", A, on("due", "2027-01-11"))).toEqual([A]);
});

test("a moved time keeps its clock and its form, and a skipped or repeated one is refused (CM-608)", () => {
  const moved = (at: string, day: string, timezone?: string) => {
    const all = start({ at }, {}, timezone);
    const reasons = all.do("calendar", A, on("at", day));
    return reasons[0] === A ? all.stored(A, "at") : reasons[0];
  };
  // Europe/Brussels: 02:00 to 03:00 is skipped on 2027-03-28, and repeated on 2027-10-31.
  expect(moved("2027-03-27T10:15", "2027-03-29")).toBe("2027-03-29T10:15");
  expect(moved("2027-03-27T10:15:30.25", "2027-03-28")).toBe("2027-03-28T10:15:30.25");
  expect(moved("2027-03-27T10:15+01:00", "2027-03-29")).toBe("2027-03-29T10:15+02:00");
  expect(moved("2027-03-27T09:15Z", "2027-03-29")).toBe("2027-03-29T08:15Z");
  // The clock is the one of the collection, and not the one of the offset.
  expect(moved("2027-03-27T23:30-05:00", "2027-03-29")).toBe("2027-03-29T06:30+02:00");
  for (const at of ["2027-03-27T02:30", "2027-03-27T02:30+01:00", "2027-03-27T01:30Z"]) {
    expect(moved(at, "2027-03-28")).toBe("CM-608");
    expect(moved(at, "2027-03-29")).toMatch(/^2027-03-29T0/u);
    expect(moved(at, "2027-10-31")).toBe("CM-608");
  }
  // From the backlog, a time begins with its day. Beirut skips midnight on 2027-03-28.
  const first = start({});
  expect(first.do("calendar", A, on("at", "2027-01-11"))).toEqual([A]);
  expect([first.stored(A, "at"), first.findings()]).toEqual(["2027-01-11T00:00", []]);
  expect(start({}, {}, "Asia/Beirut").do("calendar", A, on("at", "2027-03-28"))).toEqual(["CM-608"]);
  expect(start({}, {}, "Asia/Beirut").do("calendar", A, on("due", "2027-03-28"))).toEqual([A]);
});

test("a span moves with both dates, and an end moves alone (CM-607)", () => {
  const all = start({ start: "2027-01-10", end: "2027-01-12" });
  const shown = all.view("plan");
  expect([shown.moves, shown.ends, shown.spans![0]!.days]).toEqual(["timeline", true, { start: "2027-01-10", end: "2027-01-12" }]);
  const dates = () => [all.stored(A, "start"), all.stored(A, "end")];
  const plan = all.move("plan", A, { to: "span", days: -20 });
  expect(plan.undo).toEqual({ path: A, set: { start: "2027-01-10", end: "2027-01-12" } });
  all.apply(plan);
  expect(dates()).toEqual(["2026-12-21", "2026-12-23"]);
  expect(all.do("plan", A, { to: "start", day: "2026-12-23" })).toEqual([A]);
  expect(all.do("plan", A, { to: "end", day: "2027-01-01" })).toEqual([A]);
  expect(dates()).toEqual(["2026-12-23", "2027-01-01"]);
  // An end before the start is refused, on both sides, and one day is possible.
  expect(all.do("plan", A, { to: "end", day: "2026-12-22" })).toEqual(["CM-607"]);
  expect(all.do("plan", A, { to: "start", day: "2027-01-02" })).toEqual(["CM-607"]);
  expect(all.do("plan", A, { to: "start", day: "2027-01-01" })).toEqual([A]);
  for (const move of [
    { to: "span", days: 0 },
    { to: "start", day: "2027-01-01" },
    { to: "end", day: "2027-01-01" },
  ] as Move[]) {
    const again = all.move("plan", A, move);
    expect([again.files, again.completed, again.unresolved, again.undo]).toEqual([[], [], [], undefined]);
  }
  for (const days of [1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e15, "1"] as number[]) expect(all.do("plan", A, { to: "span", days })).toEqual(["CM-607"]);
  expect(all.do("plan", A, { to: "span", days: 40_000_000 })).toEqual(["MN-165"]);
  expect(all.do("plan", A, { to: "end", day: "soon" })).toEqual(["CM-607"]);
});

test("the backlog takes the start only, and a row comes back with a start (CM-607)", () => {
  const all = start({ start: "2027-01-10", end: "2027-01-12" });
  expect(all.do("plan", A, { to: "backlog" })).toEqual([A]);
  expect([all.stored(A, "start"), all.stored(A, "end")]).toEqual([undefined, "2027-01-12"]);
  expect(all.view("plan").backlogs!.start!.map(({ path }) => path)).toEqual([A]);
  expect(all.do("plan", A, { to: "backlog" })).toEqual([]);
  expect(all.do("plan", A, { to: "span", days: 1 })).toEqual(["CM-607"]);
  expect(all.do("plan", A, { to: "end", day: "2027-01-13" })).toEqual(["CM-607"]);
  expect(all.do("plan", A, { to: "start", day: "2027-01-13" })).toEqual(["CM-607"]);
  expect(all.do("plan", A, { to: "start", day: "2027-01-11" })).toEqual([A]);
  expect(all.view("plan").spans!.map(({ days }) => days)).toEqual([{ start: "2027-01-11", end: "2027-01-12" }]);
  // Without an end column and without a backlog.
  expect(all.view("fixed")).not.toHaveProperty("ends");
  expect(all.do("fixed", A, { to: "end", day: "2027-01-13" })).toEqual(["CM-607"]);
  expect(all.do("fixed", A, { to: "backlog" })).toEqual(["CM-604"]);
  expect(all.do("fixed", A, { to: "span", days: 1 })).toEqual([A]);
  expect([all.stored(A, "start"), all.stored(A, "end")]).toEqual(["2027-01-12", "2027-01-12"]);
  expect(start({}).do("fixed", A, { to: "start", day: "2027-01-13" })).toEqual([CHANGED_ROW]);
});

test("a span of times shifts over a clock change by days, both ends or none (CM-607, CM-608)", () => {
  const all = start({ from: "2027-03-27T10:00", until: "2027-03-27T12:00+01:00" });
  const times = () => [all.stored(A, "from"), all.stored(A, "until")];
  expect(all.do("hours", A, { to: "span", days: 2 })).toEqual([A]);
  expect(times()).toEqual(["2027-03-29T10:00", "2027-03-29T12:00+02:00"]);
  // The end would be at a time that is skipped, so the start stays too.
  const late = start({ from: "2027-03-26T22:00", until: "2027-03-27T02:30" });
  expect(late.do("hours", A, { to: "span", days: 1 })).toEqual(["CM-608"]);
  expect(late.stored(A, "from")).toBe("2027-03-26T22:00");
  expect(late.do("hours", A, { to: "span", days: 2 })).toEqual([A]);
  // A new end covers its day, so it can be the day of the start. A new start begins with its day.
  const open = start({ from: "2027-01-10T09:00" });
  expect(open.do("hours", A, { to: "end", day: "2027-01-10" })).toEqual([A]);
  expect(open.stored(A, "until")).toBe("2027-01-10T23:59");
  const backlog = start({});
  expect(backlog.do("hours", A, { to: "start", day: "2027-01-10" })).toEqual([A]);
  expect([backlog.stored(A, "from"), backlog.findings()]).toEqual(["2027-01-10T00:00", []]);
  // An end that is before the start already shifts with it.
  const turned = start({ start: "2027-01-10", end: "2027-01-05" });
  expect(turned.view("plan").spans![0]!.days).toEqual({ start: "2027-01-10", end: "2027-01-05" });
  expect(turned.do("plan", A, { to: "span", days: 1 })).toEqual([A]);
  expect([turned.stored(A, "start"), turned.stored(A, "end")]).toEqual(["2027-01-11", "2027-01-06"]);
});

test("a date outside the limits of its field, or one that a note needs, stays (MN-165, MN-320)", () => {
  const all = start({ due: "2027-01-10" }, { ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, due: { type: "date", max: "2027-01-31" } }) });
  expect(all.do("calendar", A, on("due", "2027-02-01"))).toEqual(["MN-165"]);
  expect(all.do("calendar", A, on("due", null))).toEqual(["MN-320"]);
  expect(all.do("calendar", A, on("due", "2027-01-31"))).toEqual([A]);
  // Without a value of its own, the note has the default again.
  const fallback = start(
    { due: "2027-01-10" },
    { ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, due: { type: "date", default_value: "2027-01-01" } }) },
  );
  expect(fallback.do("calendar", A, on("due", null))).toEqual([A]);
  expect(fallback.view("calendar").backlogs!.due!.map(({ path }) => path)).toEqual([A]);
});

test("derived values, the place, and the links follow a date (FDR-298, ER-12, ER-7)", () => {
  const all = start(
    {},
    {
      ".typedmark/schemas/task.md": schema("Tasks/{due:YYYY}", {
        ...FIELDS,
        year: { type: "integer", nullable: true, from_date: { field: "due", part: "YYYY" } },
      }),
      "Tasks/2027/B.md": note("B", { due: "2027-01-10", year: 2027 }),
      "Log.md": "See [[Tasks/2027/B]].\n",
    },
  );
  all.delete(A);
  expect(all.findings()).toEqual([]);
  const plan = all.move("calendar", "Tasks/2027/B.md", on("due", "2028-01-10"));
  expect([plan.moves, plan.undo]).toEqual([[{ from: "Tasks/2027/B.md", to: "Tasks/2028/B.md" }], { path: "Tasks/2028/B.md", set: { due: "2027-01-10" } }]);
  all.apply(plan);
  expect([all.stored("Tasks/2028/B.md", "year"), all.read("Log.md"), all.findings()]).toEqual(["2028", "See [[Tasks/2028/B]].\n", []]);
  all.apply(all.edit(plan.undo!));
  expect([all.stored("Tasks/2027/B.md", "year"), all.read("Log.md"), all.findings()]).toEqual(["2027", "See [[Tasks/2027/B]].\n", []]);
});
