import { expect, test } from "bun:test";
import { CHANGED_ROW, type Move } from "../src/moves";
import { config, type Files, Moving, note, outline, schema, view, WRITTEN } from "./moves-fixture";

const LINK = { type: "link", format: "note_link" };
const tree = (more: object = {}) => ({ layout: "tree", tree: { parent: "parent", writable: true, ...more } });
const OPEN = { where: { kind: "field", field: "area", operator: "equals", value: "open" } };
/** Tasks whose parent field is one link, or a list of them. `of` gives the parents of each note. */
const start = (parent: object, of: Record<string, unknown>, more: Files = {}, values: Record<string, object> = {}) =>
  new Moving({
    "typedmark.md": config(),
    ".typedmark/schemas/task.md": schema("Tasks", { area: { type: "text", default_value: "open" }, parent }),
    ".typedmark/views/all.md": view("all", ["task"], ["parent"], tree()),
    ".typedmark/views/open.md": view("open", ["task"], ["parent"], tree(), OPEN),
    ".typedmark/views/above.md": view("above", ["task"], ["parent"], tree({ context: "ancestors" }), OPEN),
    ...Object.fromEntries(
      Object.entries(of).map(([title, parents]) => [
        `Tasks/${title}.md`,
        note(title, { ...values[title], ...(parents === undefined ? {} : { parent: parents }) }),
      ]),
    ),
    ...more,
  });
const one = { ...LINK, nullable: true };
const many = { type: "list", items: LINK, nullable: true };
const at = (title: string) => `Tasks/${title}.md`;
const to = (from: string | null, under: string | null): Move => ({ to: "parent", from: from && at(from), under: under && at(under) });

test("a row under another one gets a link to it, and none at the root (CM-594)", () => {
  const all = start(one, { A: undefined, B: "[[A]]", C: undefined });
  expect(outline(all.view("all"))).toBe("A(B) C");
  expect(all.do("all", at("B"), to("A", "C"))).toEqual([at("B")]);
  expect([outline(all.view("all")), all.stored(at("B"), "parent")]).toEqual(["A C(B)", '"[[C]]"']);
  const plan = all.move("all", at("B"), to("C", null));
  expect(plan.undo).toEqual({ path: at("B"), set: { parent: "[[C]]" } });
  all.apply(plan);
  expect([outline(all.view("all")), all.read(at("B"))]).toEqual(["A B C", `---\nnote_type: task\ntitle: B\nupdated_at: ${WRITTEN}\n---\n`]);
  // The undo of a new field removes it.
  const first = all.move("all", at("C"), to(null, "B"));
  expect(first.undo).toEqual({ path: at("C"), set: { parent: undefined } });
  all.apply(first);
  expect(outline(all.view("all"))).toBe("A B(C)");
  // The place that the row has.
  for (const [title, from] of [
    ["C", "B"],
    ["A", null],
  ] as const) {
    const again = all.move("all", at(title), to(from, from));
    expect([again.files, again.completed, again.unresolved, again.undo]).toEqual([[], [], [], undefined]);
  }
});

test("a row goes neither under itself nor below itself, and a context row does not move (CM-595)", () => {
  for (const [field, link] of [
    [one, (title: string) => `[[${title}]]`],
    [many, (title: string) => [`[[${title}]]`]],
  ] as const) {
    const all = start(field, { A: undefined, B: link("A"), C: link("B"), D: undefined }, {}, { A: { area: "closed" } });
    for (const under of ["A", "B", "C"]) expect(all.do("all", at("A"), to(null, under))).toEqual(["CM-595"]);
    expect(all.do("all", at("B"), to("A", "C"))).toEqual(["CM-595"]);
    expect(outline(all.view("above"))).toBe("[A](B(C)) D");
    expect(all.do("above", at("A"), to(null, "D"))).toEqual(["CM-595"]);
    expect(all.view("above").tree!.map((node) => "digest" in node)).toEqual([false, true]);
    // A row beside it, out of its descendants, and also under a context row.
    expect(all.do("above", at("D"), to(null, "A"))).toEqual([at("D")]);
    expect(outline(all.view("above"))).toBe("[A](B(C) D)");
    expect(all.do("all", at("C"), to("B", "D"))).toEqual([at("C")]);
    expect(outline(all.view("all"))).toBe("A(B D(C))");
  }
});

test("a cycle over a note that the view does not show is refused too (CM-595)", () => {
  for (const [field, link] of [
    [one, (title: string) => `[[${title}]]`],
    [many, (title: string) => [`[[${title}]]`]],
  ] as const) {
    // D is below A through C, which the filter leaves out, so the view shows both as roots.
    const all = start(field, { A: undefined, B: link("A"), C: link("B"), D: link("C"), E: undefined }, {}, { C: { area: "closed" } });
    expect(outline(all.view("open"))).toBe("A(B) D E");
    const plan = all.move("open", at("A"), to(null, "D"));
    expect(plan.unresolved).toEqual([
      { rule: "CM-595", message: "Tasks/D.md is below Tasks/A.md through Tasks/B.md, which this view does not show, so the row cannot move there" },
    ]);
    expect(all.do("open", at("B"), to("A", "D"))).toEqual(["CM-595"]);
    // The other direction makes no cycle, and neither does another branch.
    expect(all.do("open", at("A"), to(null, "E"))).toEqual([at("A")]);
    expect(all.do("open", at("E"), to(null, "D"))).toEqual(["CM-595"]);
    expect(all.do("open", at("D"), to(null, "B"))).toEqual([at("D")]);
    expect(outline(all.view("open"))).toBe(field === one ? "E(A(B(D)))" : "E(A(B(D)))");
  }
});

test("a row of a cycle that is there already can leave it (CM-589, CM-595)", () => {
  const all = start(one, { A: "[[B]]", B: "[[A]]", C: undefined });
  expect(outline(all.view("all"))).toBe("C A(B)");
  expect(all.do("all", at("A"), to(null, "B"))).toEqual(["CM-595"]);
  expect(all.do("all", at("B"), to("A", "C"))).toEqual([at("B")]);
  expect(outline(all.view("all"))).toBe("C(B(A))");
});

test("only the moved occurrence changes in a list of parents (CM-617)", () => {
  const all = start(many, { P: undefined, Q: undefined, R: undefined, T: ["[[P]]", "[[Gone]]", "[[Q]]"] });
  expect(outline(all.view("all"))).toBe("P(T) Q(T) R");
  // R takes the place of P, and the link that reaches nothing stays.
  const plan = all.move("all", at("T"), to("P", "R"));
  expect(plan.undo).toEqual({ path: at("T"), set: { parent: ["[[P]]", "[[Gone]]", "[[Q]]"] } });
  all.apply(plan);
  expect(all.stored(at("T"), "parent")).toBe('- "[[R]]"\n  - "[[Gone]]"\n  - "[[Q]]"');
  expect(outline(all.view("all"))).toBe("P Q(T) R(T)");
  // Q lists it already, so the occurrence under R only goes.
  expect(all.do("all", at("T"), to("R", "Q"))).toEqual([at("T")]);
  expect(all.stored(at("T"), "parent")).toBe('- "[[Gone]]"\n  - "[[Q]]"');
  // An occurrence that is not there.
  expect(all.do("all", at("T"), to("P", "R"))).toEqual([CHANGED_ROW]);
  expect(all.do("all", at("T"), to(null, "R"))).toEqual([CHANGED_ROW]);
});

test("each spelling of a link to the parent counts, and the first one keeps its place (CM-617, CM-618)", () => {
  const files = { "Tasks/Deep/Q.md": note("Q", { aliases: ["Second"] }) };
  const spelled = ["[[Other]]", "[[Tasks/P|the first]]", "[[First]]", "[P](P.md)", "[[P]]", "[[Second]]"];
  const make = (parents: string[]) => start(many, { P: undefined, R: undefined, T: parents }, { ...files, [at("P")]: note("P", { aliases: ["First"] }) }, {});
  const all = make(spelled);
  expect(outline(all.view("all"))).toBe("P(T) Q(T) R");
  expect(all.do("all", at("T"), to("P", "R"))).toEqual([at("T")]);
  expect(all.stored(at("T"), "parent")).toBe('- "[[Other]]"\n  - "[[R]]"\n  - "[[Second]]"');
  const root = make(spelled);
  expect(root.do("all", at("T"), to("P", null))).toEqual([at("T")]);
  expect(root.stored(at("T"), "parent")).toBe('- "[[Other]]"\n  - "[[Second]]"');
  const known = make(spelled);
  expect(known.do("all", at("T"), { to: "parent", from: at("P"), under: "Tasks/Deep/Q.md" })).toEqual([at("T")]);
  expect(known.stored(at("T"), "parent")).toBe('- "[[Other]]"\n  - "[[Second]]"');
  // One link: an alias is the parent, and the new link is one that reaches the row.
  const single = start(one, { P: undefined, R: undefined, T: "[[First]]" }, { [at("P")]: note("P", { aliases: ["First", "R"] }) });
  expect(outline(single.view("all"))).toBe("P(T) R");
  expect(single.do("all", at("T"), to("P", "R"))).toEqual([at("T")]);
  expect(outline(single.view("all"))).toBe("P R(T)");
});

test("the root takes the link away, and a row of the root gets one more (CM-618)", () => {
  const all = start(many, { P: undefined, Q: undefined, T: ["[[P]]", "[[Q]]"], U: ["[[Gone]]"], V: undefined });
  expect(all.do("all", at("T"), to("P", null))).toEqual([at("T")]);
  expect(outline(all.view("all"))).toBe("P Q(T) U V");
  // The last link takes the field with it.
  expect(all.do("all", at("T"), to("Q", null))).toEqual([at("T")]);
  expect([outline(all.view("all")), all.stored(at("T"), "parent")]).toEqual(["P Q T U V", undefined]);
  expect(all.do("all", at("U"), to(null, "P"))).toEqual([at("U")]);
  expect(all.stored(at("U"), "parent")).toBe('- "[[Gone]]"\n  - "[[P]]"');
  expect(all.do("all", at("V"), to(null, "Q"))).toEqual([at("V")]);
  expect(all.stored(at("V"), "parent")).toBe('- "[[Q]]"');
  expect(outline(all.view("all"))).toBe("P(U) Q(V) T");
});

test("a row in two places is moved once, under the parent that the request names (CM-587, CM-617)", () => {
  // P is in the tree twice, so T is too, and both occurrences are the same link.
  const all = start(many, { A: undefined, B: undefined, C: undefined, P: ["[[A]]", "[[B]]"], T: ["[[P]]"] });
  expect(outline(all.view("all"))).toBe("A(P(T)) B(P(T)) C");
  expect(all.do("all", at("T"), to("P", "C"))).toEqual([at("T")]);
  expect(outline(all.view("all"))).toBe("A(P) B(P) C(T)");
  expect(all.do("all", at("P"), to("B", "C"))).toEqual([at("P")]);
  expect(outline(all.view("all"))).toBe("A(P) C(P T)".replace("A(P) ", "A(P) B "));
});

test("the new link reaches the row, by its name or by its path (CM-594, FDR-163)", () => {
  const goal = schema("Goals", { parent: one });
  const typed = start(
    { ...one, targets: ["goal"] },
    { T: "[[G]]", U: undefined, Same: undefined },
    {
      ".typedmark/schemas/goal.md": goal,
      ".typedmark/views/all.md": view("all", ["task", "goal"], ["parent"], tree(), {
        select: [
          { kind: "field", field: "title", as: "title" },
          { kind: "field", field: "parent", as: "parent" },
        ],
      }),
      "Goals/G.md": note("G", {}, "goal"),
      "Goals/Same.md": note("Same", {}, "goal"),
    },
  );
  // A field for goals takes no task as the parent.
  expect(typed.do("all", at("T"), { to: "parent", from: "Goals/G.md", under: at("U") })).toEqual(["MN-165"]);
  // The name of the goal is the one of a task too, so a reader without the field needs the path.
  expect(typed.do("all", at("T"), { to: "parent", from: "Goals/G.md", under: "Goals/Same.md" })).toEqual([at("T")]);
  expect(typed.stored(at("T"), "parent")).toBe('"[[Goals/Same]]"');
  const list = start({ ...many, items: { ...LINK, targets: ["task"] } }, { A: undefined, B: ["[[A]]"] });
  expect(list.do("all", at("B"), to("A", null))).toEqual([at("B")]);
});

test("the other side of the link and the place of the note follow (ER-19, ER-20, ER-12)", () => {
  const all = start(
    { ...one, inverse: "children", relationship_kind: "belongs_to" },
    { A: undefined, B: "[[A]]", C: undefined },
    {
      ".typedmark/schemas/task.md": schema(
        "Tasks/{parent:name}",
        {
          area: { type: "text", default_value: "open" },
          parent: { ...one, inverse: "children", relationship_kind: "belongs_to" },
          children: { ...many, inverse: "parent", relationship_kind: "contains" },
        },
        { storage: { folder_pattern: "Tasks", note_name_pattern: "{title}" } },
      ),
      [at("A")]: note("A", { children: ["[[B]]"] }),
    },
  );
  expect(all.findings()).toEqual([]);
  const plan = all.move("all", at("B"), to("A", "C"));
  expect(plan.inverse.map(({ path, field, added, removed }) => [path, field, added, removed])).toEqual([
    [at("A"), "children", [], ["[[B]]"]],
    [at("C"), "children", ["[[B]]"], []],
  ]);
  all.apply(plan);
  expect(all.findings()).toEqual([]);
  all.apply(all.edit(plan.undo!));
  expect([outline(all.view("all")), all.findings()]).toEqual(["A(B) C", []]);
});

test("a field that a note needs keeps its parent (MN-320)", () => {
  const all = start(LINK, { A: "[[Top]]", B: "[[A]]", Top: "[[A]]" });
  expect(all.do("all", at("B"), to("A", null))).toEqual(["MN-320"]);
  expect(all.do("all", at("B"), to("A", "Top"))).toEqual([at("B")]);
  const bound = start({ ...many, max: 1 }, { A: undefined, B: undefined, C: ["[[Gone]]"] });
  expect(bound.do("all", at("C"), to(null, "A"))).toEqual(["MN-165"]);
  expect(bound.do("all", at("B"), to(null, "A"))).toEqual([at("B")]);
});

test("a target, a parent, and a row that are not in the view any more (CM-421)", () => {
  const all = start(one, { A: undefined, B: "[[A]]", C: undefined }, {}, { C: { area: "closed" } });
  expect(all.do("open", at("B"), to("A", "C"))).toEqual([CHANGED_ROW]);
  expect(all.do("open", at("C"), to(null, "A"))).toEqual([CHANGED_ROW]);
  expect(all.do("open", at("B"), to("C", "A"))).toEqual([CHANGED_ROW]);
  expect(all.do("open", at("B"), to(null, "A"))).toEqual([CHANGED_ROW]);
});

test("a tree whose types keep the parent in different fields is read-only (CM-593)", () => {
  const mapped = (writable: boolean) =>
    start(
      one,
      { A: undefined, B: "[[A]]" },
      {
        ".typedmark/views/all.md": view("all", ["task"], [], tree({ writable }), {
          select: [
            { kind: "field", field: "title", as: "title" },
            { kind: "mapped_field", as: "parent", definition: one, sources: [{ note_types: ["task"], field: "parent" }] },
          ],
        }),
      },
    );
  expect(() => mapped(true).do("all", at("B"), to("A", null))).toThrow(/^CM-593/u);
  expect(mapped(false).view("all")).not.toHaveProperty("moves");
  expect(mapped(false).do("all", at("B"), to("A", null))).toEqual(["CM-523"]);
});

test("a move without the old or the new parent says what is missing (CM-594)", () => {
  const all = start(one, { A: undefined, B: "[[A]]" });
  for (const move of [{ under: null }, { from: at("A") }]) {
    const { unresolved, files } = all.move("all", at("B"), { to: "parent", ...move } as unknown as Move);
    expect([unresolved, files]).toEqual([[{ rule: "CM-594", message: expect.stringMatching(/needs `from`.*and `under`/u) }], []]);
  }
  expect(all.do("all", at("B"), to("A", null))).toEqual([at("B")]);
});
