import { expect, test } from "bun:test";
import { digest } from "../src/digest";
import { changeOf } from "../src/change";
import { VaultWriter } from "../src/vault-write";
import { DEVICE, Vault } from "./vault-fixture";
import { bytesOf } from "../src/bytes";
import { compareNumbers } from "../src/field-values";
import { findingsOfEdit } from "../src/added-findings";
import { CHANGED_ROW, type Move, ranksFor } from "../src/moves";
import { cards, config, type Files, Moving, note, schema, view, WRITTEN } from "./moves-fixture";

const FIELDS = {
  status: { type: "text", default_value: "todo" },
  rank: { type: "number", nullable: true },
  area: { type: "text", nullable: true },
};
const COLUMNS = [{ value: "todo" }, { value: "doing" }, { value: "done" }];
const board = (more: object = {}) => ({ layout: "board", board: { column: "status", columns: COLUMNS, writable: true, ...more } });
const start = (notes: Record<string, object>, more: Files = {}) =>
  new Moving({
    "typedmark.md": config(),
    ".typedmark/schemas/task.md": schema("Tasks", FIELDS),
    ".typedmark/views/plain.md": view("plain", ["task"], ["status"], board()),
    ".typedmark/views/board.md": view("board", ["task"], ["status", "rank"], board({ rank: "rank" })),
    ".typedmark/views/lanes.md": view("lanes", ["task"], ["status", "rank", "area"], board({ rank: "rank", lanes: { column: "area" } })),
    ...Object.fromEntries(Object.entries(notes).map(([title, values]) => [`Tasks/${title}.md`, note(title, values)])),
    ...more,
  });
const at = (title: string) => `Tasks/${title}.md`;
const to = (value: unknown, more: object = {}) => ({ to: "column", value, ...more }) as Move;

test("a card in another column gets the value of that column, as an ordinary edit (CM-577)", () => {
  const all = start({ A: { status: "todo" }, B: { status: "blocked" }, C: {} });
  expect(cards(all.view("plain"))).toEqual({ todo: "A C", doing: "", done: "", Other: "B" });
  expect(all.do("plain", at("A"), to("doing"))).toEqual([at("A")]);
  expect(all.read(at("A"))).toBe(`---\nnote_type: task\ntitle: A\nupdated_at: ${WRITTEN}\nstatus: doing\n---\n`);
  // Out of the unmapped column, and out of the column of the default.
  expect(all.do("plain", at("B"), to("done"))).toEqual([at("B")]);
  expect(all.do("plain", at("C"), to("doing"))).toEqual([at("C")]);
  expect(cards(all.view("plain"))).toEqual({ todo: "", doing: "A C", done: "B" });
  // The column that the card is in already: nothing is written, also when the value is only the default.
  const again = start({ C: {} });
  const plan = again.move("plain", at("C"), to("todo"));
  expect([plan.files, plan.completed, plan.unresolved, plan.undo]).toEqual([[], [], [], undefined]);
});

test("no card moves into the unmapped column or to another lane (CM-581)", () => {
  const all = start({ A: { status: "todo", area: "home", rank: 1 }, B: { status: "blocked", area: "work", rank: 2 }, C: { status: "done" } });
  for (const value of ["blocked", "Other", null, 7, true, { a: 1 }]) expect([value, all.do("plain", at("A"), to(value))]).toEqual([value, ["CM-581"]]);
  for (const lane of ["work", null, "None"]) expect(all.do("lanes", at("A"), to("done", { lane }))).toEqual(["CM-581"]);
  expect(all.do("lanes", at("C"), to("todo", { lane: "home" }))).toEqual(["CM-581"]);
  // Its own lane, also the one without a value, and a board without lanes.
  expect(all.do("lanes", at("A"), to("done", { lane: "home" }))).toEqual([at("A")]);
  expect(all.do("lanes", at("C"), to("todo", { lane: null }))).toEqual([at("C")]);
  expect(all.do("plain", at("B"), to("todo", { lane: null }))).toEqual([at("B")]);
  expect(cards(all.view("lanes"))).toEqual({
    "home/todo": "",
    "home/doing": "",
    "home/done": "A",
    "work/todo": "B",
    "work/doing": "",
    "work/done": "",
    "None/todo": "C",
    "None/doing": "",
    "None/done": "",
  });
  // A neighbour in another lane is no neighbour.
  expect(all.do("lanes", at("C"), to("todo", { after: at("B") }))).toEqual([CHANGED_ROW]);
});

test("a move that would change the lane in another way is refused (CM-581)", () => {
  const derived = (area: object, storage: object = {}) =>
    schema("Tasks", { ...FIELDS, area }, { storage: { folder_pattern: "Tasks", note_name_pattern: "{title}", ...storage } });
  // The lane shows the field of the board itself, a value derived from it, or a value that the new place gives.
  const same = start(
    { A: {} },
    {
      ".typedmark/views/same.md": view("same", ["task"], ["status"], board({ lanes: { column: "again" } }), {
        select: [
          { kind: "field", field: "status", as: "status" },
          { kind: "field", field: "status", as: "again" },
          { kind: "field", field: "title", as: "title" },
        ],
      }),
    },
  );
  expect(same.do("same", at("A"), to("done"))).toEqual(["CM-581"]);
  const computed = start(
    { A: { status: "todo", area: "is todo" }, B: { status: "todo", area: "is todo" } },
    { ".typedmark/schemas/task.md": derived({ type: "text", nullable: true, computed: "is ${status}" }) },
  );
  expect(computed.findings()).toEqual([]);
  const plan = computed.move("lanes", at("A"), to("done"));
  expect([plan.unresolved.map(({ rule }) => rule), plan.files, plan.undo]).toEqual([["CM-581"], [], undefined]);
  expect(computed.do("lanes", at("A"), to("todo", { before: null })).sort()).toEqual([at("A"), at("B")]);
});

test("a column can be a boolean, a number, or null, and a caller can give the text of a value (CM-577)", () => {
  const typed = (type: object, values: unknown[], notes: Record<string, object>) =>
    start(notes, {
      ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, status: type }),
      ".typedmark/views/plain.md": view("plain", ["task"], ["status"], board({ columns: values.map((value) => ({ value })) })),
    });
  const flags = typed({ type: "checkbox", nullable: true }, [true, false, null], { A: { status: true }, B: {} });
  expect(cards(flags.view("plain"))).toEqual({ true: "A", false: "", null: "B" });
  expect(flags.do("plain", at("A"), to(false))).toEqual([at("A")]);
  expect(flags.stored(at("A"), "status")).toBe("false");
  expect(flags.do("plain", at("A"), to(null))).toEqual([at("A")]);
  expect(flags.stored(at("A"), "status")).toBe("null");
  // The omitted field is null already.
  expect(flags.do("plain", at("B"), to(null))).toEqual([]);
  expect(flags.do("plain", at("B"), to("true"))).toEqual([at("B")]);
  expect(flags.stored(at("B"), "status")).toBe("true");
  // A default is another value than null.
  const fallback = typed({ type: "checkbox", nullable: true, default_value: true }, [true, null], { A: {} });
  expect(fallback.do("plain", at("A"), to(null))).toEqual([at("A")]);
  expect(cards(fallback.view("plain"))).toEqual({ true: "", null: "A" });
  const numbers = typed({ type: "integer" }, [1, 2], { A: { status: 1 } });
  expect(numbers.do("plain", at("A"), to("2"))).toEqual([at("A")]);
  expect(numbers.stored(at("A"), "status")).toBe("2");
  expect(numbers.do("plain", at("A"), to(1n))).toEqual([at("A")]);
  // An integer above 2^53 is a text in the answer of a view, and keeps each digit.
  const large = start(
    { A: { status: 1 } },
    {
      ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, status: { type: "integer" } }),
      ".typedmark/views/plain.md": `---\nspecification_version: 0.5.0\nview: plain\ndescription: A view.\nquery: {specification_version: 0.5.0, note_types: [task], select: [{kind: field, field: status, as: status}]}\npresentation: {layout: board, fields: [{column: status}], board: {column: status, writable: true, columns: [{value: 1}, {value: 9007199254740993}]}}\n---\n`,
    },
  );
  expect(large.do("plain", at("A"), to("9007199254740993"))).toEqual([at("A")]);
  expect(large.stored(at("A"), "status")).toBe("9007199254740993");
  // The text "true" and the value true are not the same column.
  const texts = typed({ type: "text" }, ["true", "1"], { A: { status: "1" } });
  expect(texts.do("plain", at("A"), to("true"))).toEqual([at("A")]);
  expect(texts.stored(at("A"), "status")).toBe('"true"');
  // A text that is no date is no column of a board of dates.
  const dates = typed({ type: "date" }, ["2027-01-01", "2027-02-01"], { A: { status: "2027-01-01" } });
  expect(dates.do("plain", at("A"), to("soon"))).toEqual(["CM-581"]);
  expect(dates.do("plain", at("A"), to("2027-02-01"))).toEqual([at("A")]);
});

test("a writable board of an older line moves its cards by the values of that line (CM-577, CM-623)", () => {
  for (const line of ["0.1.0", "0.2.0", "0.4.0"]) {
    const old = new Moving({
      "typedmark.md": { ...config({}, line), extensions: { "typedmark:queries": "0.1.0", "typedmark:views": "0.1.0" } },
      ".typedmark/schemas/task.md": schema("Tasks", FIELDS, {}, line),
      ".typedmark/views/plain.md": view("plain", ["task"], ["status", "rank"], board({ rank: "rank" }), {}, line),
      [at("A")]: note("A"),
      [at("B")]: note("B", { status: "todo", rank: 3 }),
    });
    const shown = old.view("plain");
    expect([line, shown.moves, shown.ranked]).toEqual([line, "board", true]);
    // In line 0.1 a note without a status is in no declared column, and a move into the column of the default writes it.
    expect(cards(shown)).toEqual(line === "0.1.0" ? { todo: "B", doing: "", done: "", Other: "A" } : { todo: "B A", doing: "", done: "" });
    expect(old.do("plain", at("A"), to("todo"))).toEqual(line === "0.1.0" ? [at("A")] : []);
    expect(old.do("plain", at("A"), to("done"))).toEqual([at("A")]);
    expect(cards(old.view("plain"))).toEqual({ todo: "B", doing: "", done: "A" });
  }
});

test("a rank goes between its neighbours, below the first, or above the last (CM-578, CM-579)", () => {
  const four = () => start({ A: { rank: 1 }, B: { rank: 2 }, C: { rank: 5 }, D: { status: "done", rank: 5 } });
  const ranked = (more: object, title = "D") => {
    const all = four();
    const paths = all.do("board", at(title), to("todo", more));
    return [paths.length === 1 && paths[0] === at(title), cards(all.view("board")).todo, all.stored(at(title), "rank")];
  };
  expect(ranked({ after: at("A") })).toEqual([true, "A D B C", "1.5"]);
  expect(ranked({ before: at("B") })).toEqual([true, "A D B C", "1.5"]);
  expect(ranked({ after: at("A"), before: at("B") })).toEqual([true, "A D B C", "1.5"]);
  // A whole number when there is one.
  expect(ranked({ after: at("B") })).toEqual([true, "A B D C", "4"]);
  expect(ranked({ after: null })).toEqual([true, "D A B C", "0"]);
  expect(ranked({ before: null })).toEqual([true, "A B C D", "6"]);
  expect(ranked({})).toEqual([true, "A B C D", "6"]);
  // Inside one column, over other cards and back.
  expect(ranked({ after: null }, "C")).toEqual([true, "C A B", "0"]);
  expect(ranked({ after: at("B") }, "A")).toEqual([true, "B A C", "4"]);
  // The place that it has: no write, and no other rank.
  const all = four();
  for (const more of [{}, { after: at("A") }, { before: at("C") }, { after: at("A"), before: at("C") }])
    expect(all.do("board", at("B"), to("todo", more))).toEqual([]);
  expect(all.do("board", at("A"), to("todo", { after: null }))).toEqual([]);
  expect(all.do("board", at("C"), to("todo", { before: null }))).toEqual([]);
  // The rank that a card has can fit in the other column too, and then only the value changes.
  const fits = start({ A: { rank: 1 }, B: { rank: 9 }, C: { status: "done", rank: 4 } });
  const plan = fits.move("board", at("C"), to("todo", { after: at("A") }));
  expect(plan.undo).toEqual({ path: at("C"), set: { status: "done" } });
});

test("a place needs a rank, and cards that are there and are neighbours (CM-444, CM-579)", () => {
  const all = start({ A: { rank: 1 }, B: { rank: 2 }, C: { rank: 3 }, D: { status: "done" } });
  expect(all.do("plain", at("D"), to("todo", { after: at("A") }))).toEqual(["CM-444"]);
  expect(all.do("plain", at("D"), to("todo", { before: null }))).toEqual(["CM-444"]);
  for (const more of [{ after: at("A"), before: at("C") }, { after: at("X") }, { before: at("D") }, { after: null, before: null }])
    expect(all.do("board", at("D"), to("todo", more))).toEqual([CHANGED_ROW]);
  // The moved card itself does not count between two others.
  expect(all.do("board", at("B"), to("todo", { after: at("A"), before: at("C") }))).toEqual([]);
  expect(all.do("board", at("D"), to("doing", { after: null, before: null }))).toEqual([at("D")]);
  expect(all.stored(at("D"), "rank")).toBe("1");
});

test("cards without a rank get one only when the place needs it (CM-578, CM-580)", () => {
  const all = () => start({ A: { rank: 7 }, B: {}, C: {}, D: {}, E: { status: "done" } });
  const first = all();
  expect(cards(first.view("board")).todo).toBe("A B C D");
  // Behind the last rank and in front of the cards without one.
  expect(first.do("board", at("E"), to("todo", { after: at("A") }))).toEqual([at("E")]);
  expect([first.stored(at("E"), "rank"), cards(first.view("board")).todo]).toEqual(["8", "A E B C D"]);
  const second = all();
  const plan = second.move("board", at("E"), to("todo", { after: at("C") }));
  expect(plan.undo).toEqual({
    path: at("E"),
    set: { status: "done", rank: undefined },
    alsoSet: [
      { path: at("B"), set: { rank: undefined } },
      { path: at("C"), set: { rank: undefined } },
    ],
  });
  second.apply(plan);
  expect(["A", "B", "C", "D", "E"].map((title) => second.stored(at(title), "rank"))).toEqual(["7", "8", "9", undefined, "10"]);
  expect(cards(second.view("board")).todo).toBe("A B C E D");
  // Every note that gets a rank is a written note, with the time of the write.
  expect(plan.completed.map(({ path }) => path).sort()).toEqual([at("B"), at("C"), at("E")]);
});

test("a board whose rank is its column moves no card to a column that nobody asked for (CM-577, CM-579)", () => {
  const all = start(
    { A: { rank: 1 }, B: { rank: 2 } },
    { ".typedmark/views/one.md": view("one", ["task"], ["rank"], board({ column: "rank", rank: "rank", columns: [{ value: 1 }, { value: 2 }] })) },
  );
  expect(all.do("one", at("A"), to(2))).toEqual(["CM-579"]);
  expect(all.do("one", at("A"), to(1))).toEqual([]);
});

test("new ranks change the lane of no other card, also when the lane is the rank under another name (CM-580, CM-581)", () => {
  const fields = { select: ["title", "status", "rank", "lane"].map((as) => ({ kind: "field", field: as === "lane" ? "rank" : as, as })) };
  const all = start(
    { A: { rank: 5 }, B: { rank: 5 }, C: { rank: 5 }, D: { rank: 5 }, E: { rank: 5 }, X: { status: "done", rank: 5 } },
    { ".typedmark/views/ranks.md": view("ranks", ["task"], [], board({ rank: "rank", lanes: { column: "lane" } }), fields) },
  );
  // As the fifth of six cards, X would keep its 5 and each other card would get another one.
  const plan = all.move("ranks", at("X"), to("todo", { after: at("D") }));
  expect([plan.unresolved.map(({ rule }) => rule), plan.files, plan.undo]).toEqual([["CM-581"], [], undefined]);
  // A column where its rank can stay.
  expect(all.do("ranks", at("X"), to("doing"))).toEqual([at("X")]);
  expect(all.stored(at("X"), "rank")).toBe("5");
});

test("a lane is found again when the plan can change it: a default, a new place, and a mapped field (CM-581, CM-623)", () => {
  const area = { type: "text", default_value: "home" };
  const lanes = (lane: object, storage = "Tasks") =>
    start(
      {},
      {
        ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, area }, { storage: { folder_pattern: storage, note_name_pattern: "{title}" } }),
        ".typedmark/views/other.md": view("other", ["task"], [], board({ lanes: { column: "lane" } }), {
          select: [...["title", "status"].map((field) => ({ kind: "field", field, as: field })), lane],
        }),
        [storage === "Tasks" ? at("A") : "Tasks/todo/A.md"]: note("A", { status: "todo" }),
      },
    );
  // The default of an omitted field stays the lane, also through another name.
  expect(lanes({ kind: "field", field: "area", as: "lane" }).do("other", at("A"), to("done"))).toEqual([at("A")]);
  const mapped = (field: string) => ({
    kind: "mapped_field",
    as: "lane",
    definition: { type: "text", nullable: true },
    sources: [{ note_types: ["task"], field }],
  });
  expect(lanes(mapped("area")).do("other", at("A"), to("done"))).toEqual([at("A")]);
  expect(lanes(mapped("status")).do("other", at("A"), to("done"))).toEqual(["CM-581"]);
  // The place of the note is its lane, or the note moves and its lane stays.
  expect(lanes({ kind: "path", as: "lane" }, "Tasks/{status}").do("other", "Tasks/todo/A.md", to("done"))).toEqual(["CM-581"]);
  expect(lanes({ kind: "field", field: "area", as: "lane" }, "Tasks/{status}").do("other", "Tasks/todo/A.md", to("done"))).toEqual(["Tasks/done/A.md"]);
});

test("a card in a wrong place that gets a new rank goes to the place of that rank (CM-580, ER-12)", () => {
  const all = start(
    {},
    {
      ".typedmark/schemas/task.md": schema("Tasks", FIELDS, { storage: { folder_pattern: "Ranks/{rank}", note_name_pattern: "{title}" } }),
      "Ranks/5/A.md": note("A", { rank: 5 }),
      "Ranks/9/B.md": note("B", { rank: 5 }),
      "Ranks/7/X.md": note("X", { status: "done", rank: 7 }),
    },
  );
  const plan = all.move("board", "Ranks/7/X.md", to("todo", { after: "Ranks/5/A.md" }));
  expect(plan.unresolved).toEqual([]);
  expect(plan.moves).toContainEqual({ from: "Ranks/9/B.md", to: "Ranks/3/B.md" });
});

test("a column gets new ranks when no number is between two neighbours, in one plan (CM-580)", () => {
  const next = 1 + Number.EPSILON;
  for (const [low, high] of [
    [5, 5],
    [1, next],
    [0, Number.MIN_VALUE],
    [2 ** 60, 2 ** 60],
  ] as const) {
    const all = start({ A: { rank: -2 }, B: { rank: low }, C: { rank: high }, D: { rank: Math.max(high, 9) }, E: { status: "done", rank: 5 } });
    const before = new Map(all.files);
    expect(cards(all.view("board")).todo).toBe("A B C D");
    const plan = all.move("board", at("E"), to("todo", { after: at("B") }));
    expect(plan.unresolved).toEqual([]);
    all.apply(plan);
    expect([low, high, cards(all.view("board")).todo]).toEqual([low, high, "A B E C D"]);
    expect(["A", "B", "E", "C", "D"].map((title) => all.stored(at(title), "rank"))).toEqual(["1", "2", "3", "4", "5"]);
    // The undo is one plan too. Only the times differ.
    all.apply(all.edit(plan.undo!));
    for (const [path, text] of all.files) expect(text.replace(/^updated_at.*$/mu, "")).toBe(before.get(path)!.replace(/^updated_at.*$/mu, ""));
  }
  // Other lanes and other columns keep their ranks.
  const lanes = start({
    A: { rank: 5, area: "home" },
    B: { rank: 5, area: "home" },
    C: { rank: 5, area: "work" },
    D: { status: "done", rank: 5, area: "home" },
  });
  expect(lanes.do("lanes", at("D"), to("todo", { after: at("A") })).sort()).toEqual([at("A"), at("B"), at("D")]);
  expect(lanes.stored(at("C"), "rank")).toBe("5");
});

test("new ranks are written completely or not at all (CM-580, ER-14)", () => {
  const files = () => ({ A: { rank: 5 }, B: { rank: 5 }, C: { status: "done" } });
  const all = start(files(), { [at("B")]: "---\nnote_type: task\ntitle: B\nrank: &r 5\ncopy: *r\n---\n" });
  const plan = all.move("board", at("C"), to("todo", { after: at("A") }));
  // The number of B cannot change without another key of its frontmatter.
  expect([plan.unresolved.map(({ rule }) => rule), plan.files, plan.undo]).toEqual([["ER-1"], [], undefined]);
  const between = start(files());
  const second = between.move("board", at("C"), to("todo", { after: at("A") }));
  between.write(at("B"), between.read(at("B")).replace("rank: 5", "rank: 6"));
  expect(() => between.apply(second)).toThrow(/Tasks\/B\.md changed after the plan/u);
});

test("ranks stay inside the limits of their field, and very large ones stay numbers (CM-579, CM-580)", () => {
  const limits = (min?: number, max?: number) => ({
    min,
    max,
    fits: (rank: number | bigint) => (min === undefined || rank >= min) && (max === undefined || rank <= max),
  });
  const give = (ranks: Array<number | bigint | null>, at: number, min?: number, max?: number, own: number | null = null) => {
    const found = ranksFor(ranks, at, own, limits(min, max), () => limits(min, max));
    return found && [found.moved, [...found.others]];
  };
  expect(give([], 0)).toEqual([1, []]);
  expect(give([], 0, 5)).toEqual([5, []]);
  expect(give([], 0, undefined, -5)).toEqual([-5, []]);
  expect(give([3], 0, 0)).toEqual([2, []]);
  expect(give([0.5], 0, 0)).toEqual([0, []]);
  expect(give([0], 0, 0)).toEqual([1, [[0, 2]]]);
  expect(give([10], 1, 0, 10)).toEqual([2, [[0, 1]]]);
  expect(give([9.5], 1, 0, 10)).toEqual([10, []]);
  expect(give([1, 1], 1, 0, 1)).toEqual([
    0.5,
    [
      [0, 0],
      [1, 1],
    ],
  ]);
  expect(give([1], 1, 1, 1)).toBeUndefined();
  expect(give([-1, 0.3], 1)?.[0]).toBe(0);
  expect(give([-1, 1], 1)?.[0]).toBe(0);
  expect(Object.is(give([-0.5, 0.4], 1)?.[0], -0)).toBe(false);
  // No step of one is left above 2^53, and nothing is above the largest number.
  expect(give([2 ** 53], 1)?.[0]).toBe(2n ** 54n);
  expect(compareNumbers(give([9007199254740993n], 1)![0], 9007199254740993n)).toBe(1);
  expect(give([-(2 ** 53)], 0)?.[0]).toBe(-(2n ** 54n));
  expect(give([1e300], 1)?.[0]).toBe(2e300);
  expect(give([Number.MAX_VALUE], 1)).toEqual([2, [[0, 1]]]);
  expect(give([-Number.MAX_VALUE, Number.MAX_VALUE], 1)?.[0]).toBe(0);
  expect(give([9007199254740992n, 9007199254740993n], 1)).toEqual([
    2,
    [
      [0, 1],
      [1, 3],
    ],
  ]);
  // The limits come from the field of the note.
  const all = start(
    { A: { rank: 1 }, B: { status: "done", rank: 1 } },
    { ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, rank: { type: "number", min: 1, max: 1 } }) },
  );
  expect(all.do("board", at("B"), to("todo"))).toEqual(["CM-580"]);
  expect(all.do("plain", at("B"), to("todo"))).toEqual([at("B")]);
});

test("a large rank in a file keeps its order after a move (CM-579)", () => {
  const all = start({ A: {}, B: { status: "done" } });
  all.write(at("A"), all.read(at("A")).replace("---\n", "---\nrank: 1152921504606846977\n"));
  expect(all.do("board", at("B"), to("todo", { before: null }))).toEqual([at("B")]);
  expect(cards(all.view("board")).todo).toBe("A B");
  expect(all.do("board", at("B"), to("todo", { after: null }))).toEqual([at("B")]);
  expect(cards(all.view("board")).todo).toBe("B A");
});

test("a view that is out of date has one reason of its own (CM-421)", () => {
  const all = start({ A: {}, B: { status: "done" } });
  const seen = digest(bytesOf(all.read(at("A"))));
  all.write(at("A"), all.read(at("A")).replace("title: A", "title: A\narea: home"));
  const plan = all.move("plain", at("A"), to("done"), seen);
  expect(plan.unresolved).toEqual([{ rule: CHANGED_ROW, message: "Tasks/A.md changed since it was read. Make the view again" }]);
  expect(all.do("plain", "Tasks/None.md", to("done"))).toEqual([CHANGED_ROW]);
  // The note is the same, and the view leaves it out by now.
  all.write(
    ".typedmark/views/plain.md",
    all.read(".typedmark/views/plain.md").replace("  order_by:", "  where: {kind: field, field: status, operator: equals, value: done}\n  order_by:"),
  );
  expect(all.do("plain", at("A"), to("done"))).toEqual([CHANGED_ROW]);
  // A row may leave the view with its move.
  expect(all.do("plain", at("B"), to("todo"))).toEqual([at("B")]);
  expect(cards(all.view("plain"))).toEqual({ todo: "", doing: "", done: "" });
});

test("a move needs a writable view of its own layout, and a view that is valid (CM-523, CM-576)", () => {
  const all = start(
    { A: {} },
    {
      ".typedmark/views/still.md": view("still", ["task"], ["status"], board({ writable: false })),
      ".typedmark/views/list.md": view("list", ["task"], ["status"], { layout: "list" }),
      // The types keep the value in different fields, so the board can only be shown.
      ".typedmark/views/mapped.md": view("mapped", ["task"], [], board(), {
        select: [
          { kind: "mapped_field", as: "status", definition: { type: "text", nullable: true }, sources: [{ note_types: ["task"], field: "area" }] },
          { kind: "field", field: "title", as: "title" },
        ],
      }),
    },
  );
  expect(all.do("still", at("A"), to("done"))).toEqual(["CM-523"]);
  expect(all.do("list", at("A"), to("done"))).toEqual(["CM-523"]);
  for (const move of [{ to: "backlog" }, { to: "parent", from: null, under: null }, { to: "toString" }, {}] as Move[])
    expect(all.do("plain", at("A"), move)).toEqual(["CM-523"]);
  expect(() => all.do("mapped", at("A"), to("done"))).toThrow(/^CM-576/u);
  expect(() => all.do("none", at("A"), to("done"))).toThrow(/^CM-409/u);
  expect(all.view("still")).not.toHaveProperty("moves");
  expect(JSON.stringify(all.view("still"))).not.toContain("digest");
});

test("the reasons of an edit come first: an interrupted write and a broken configuration (ER-14)", async () => {
  const { planMove } = await import("../src/moves");
  const all = start({ A: {} });
  const request = { view: "none", path: at("A"), digest: "", move: to("done") };
  expect(planMove(all.reading("Another write runs"), request).unresolved).toEqual([{ rule: "ER-14", message: "Another write runs" }]);
  all.write("typedmark.md", "---\nname: [\n---\n");
  expect(planMove(all.reading(), request).unresolved.map(({ rule }) => rule)).toEqual(["CM-537"]);
});

test("a move files its note, and the other findings are for the caller (ER-12, MN-165)", () => {
  const all = start(
    { A: { rank: 1 }, B: { rank: 1 }, C: { status: "done", rank: 1 } },
    {
      ".typedmark/schemas/task.md": schema(
        "Tasks/{status}",
        { ...FIELDS, closed: { type: "text", nullable: true } },
        { conditions: [{ when: { status: { equals: "done" } }, then: { require: ["closed"] } }] },
      ),
      ...Object.fromEntries(["A", "B", "C"].map((title) => [at(title), "x"])),
      "Tasks/todo/A.md": note("A", { rank: 1 }),
      "Tasks/todo/B.md": note("B", { rank: 1 }),
      "Tasks/done/C.md": note("C", { status: "done", rank: 1 }),
      "Log.md": "See [[Tasks/todo/A]].\n",
    },
  );
  for (const title of ["A", "B", "C"]) all.delete(at(title));
  const plan = all.move("board", "Tasks/todo/A.md", to("done", { before: null }));
  expect(plan.unresolved).toEqual([]);
  expect(plan.moves).toEqual([{ from: "Tasks/todo/A.md", to: "Tasks/done/A.md" }]);
  expect(plan.undo).toEqual({ path: "Tasks/done/A.md", set: { status: undefined } });
  const added = findingsOfEdit(all.reading(), "Tasks/todo/A.md", plan, Object.keys(plan.undo!.set));
  expect(added?.map(({ path, field }) => [path, field])).toEqual([["Tasks/done/A.md", "closed"]]);
  all.apply(plan);
  expect(all.read("Log.md")).toBe("See [[Tasks/done/A]].\n");
  all.apply(all.edit(plan.undo!));
  expect([all.read("Log.md"), all.stored("Tasks/todo/A.md", "status"), all.stored("Tasks/todo/A.md", "rank")]).toEqual([
    "See [[Tasks/todo/A]].\n",
    undefined,
    "1",
  ]);
  // A taken place stops the move, as it stops each edit.
  all.write("Tasks/done/A.md", "In the way.\n");
  expect(all.do("board", "Tasks/todo/A.md", to("done"))).toEqual(["ER-14"]);
});

test("a view over a dataset moves its rows as one with a query", () => {
  const { query, ...rest } = view("shared", ["task"], ["status"], board());
  const { select, ...wanted } = query;
  const all = start(
    { A: { status: "todo" } },
    {
      ".typedmark/datasets/all.md": {
        specification_version: "0.5.0",
        dataset: "all",
        description: "Tasks.",
        row_identity: "title",
        query: { ...wanted, select },
      },
      ".typedmark/views/shared.md": { ...rest, dataset: "all" },
    },
  );
  expect(all.findings()).toEqual([]);
  expect(all.do("shared", at("A"), to("doing"))).toEqual([at("A")]);
  expect(cards(all.view("shared"))).toEqual({ todo: "", doing: "A", done: "" });
});

test("the writer of a vault takes a move with new ranks, and its undo", async () => {
  const all = start({ A: { rank: 1 }, B: { rank: 1 }, C: { status: "done" } });
  const vault = new Vault(Object.fromEntries(all.files));
  const write = async (plan: ReturnType<typeof all.edit>) => {
    expect(await new VaultWriter(vault, DEVICE).write(changeOf(all.reading(), plan), plan.state)).toMatchObject({ kind: "written" });
    all.apply(plan);
    for (const [path, content] of all.files) expect([path, vault.get(path)]).toEqual([path, content]);
  };
  const plan = all.move("board", at("C"), to("todo", { after: at("A") }));
  await write(plan);
  expect(["A", "C", "B"].map((title) => all.stored(at(title), "rank"))).toEqual(["1", "2", "3"]);
  await write(all.edit(plan.undo!));
  expect(["A", "C", "B"].map((title) => all.stored(at(title), "rank"))).toEqual(["1", undefined, "1"]);
  expect(cards(all.view("board"))).toEqual({ todo: "A B", doing: "", done: "C" });
});

test("an edit with values for further notes takes each note once, and no link with another side", () => {
  const link = { type: "link", format: "note_link", nullable: true, relationship_kind: "belongs_to", inverse: "parts" };
  const parts = { type: "list", items: { type: "link", format: "note_link" }, relationship_kind: "contains", inverse: "whole" };
  const all = start({ A: {}, B: {} }, { ".typedmark/schemas/task.md": schema("Tasks", { ...FIELDS, whole: link, parts }) });
  const edit = (...alsoSet: Array<{ path: string; set: Record<string, unknown> }>) => all.edit({ path: at("A"), set: { rank: 1 }, alsoSet });
  const rules = (...others: Parameters<typeof edit>) => edit(...others).unresolved.map(({ rule }) => rule);
  expect(rules({ path: at("X"), set: { rank: 2 } })).toEqual(["ER-12"]);
  expect(rules({ path: at("A"), set: { rank: 2 } })).toEqual(["ER-12"]);
  expect(rules({ path: at("B"), set: { rank: 2 } }, { path: at("B"), set: { rank: 3 } })).toEqual(["ER-12"]);
  expect(rules({ path: at("B"), set: { whole: "[[A]]" } })).toEqual(["RHT-299"]);
  expect(edit({ path: at("B"), set: { rank: 2 } }).files.map(({ path }) => path)).toEqual([at("A"), at("B")]);
  // A value that a note has already writes nothing there.
  expect(edit({ path: at("B"), set: { status: undefined } }).files.map(({ path }) => path)).toEqual([at("A")]);
});
