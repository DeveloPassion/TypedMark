import { expect, test } from "bun:test";
import { bytesOf } from "../src/bytes";
import { planDeletion } from "../src/deletion";
import { digest } from "../src/digest";
import { config, type Files, LINE, Moving, NOW, note, schema, view, WRITTEN } from "./moves-fixture";

const runtime = { instant: () => NOW, uuid: () => "" };
const TASK = ".typedmark/schemas/task.md";
const PROJECT = ".typedmark/schemas/project.md";
const link = (targets?: string[], more: object = {}) => ({ type: "link", format: "note_link", ...(targets ? { targets } : {}), nullable: true, ...more });
const links = (targets?: string[], more: object = {}) => {
  const { nullable: _, ...items } = link(targets);
  return { type: "list", items, default_value: [], ...more };
};
const kinds = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });
/** Projects with the actions that belong to them, both sides of each link. */
const pair = (action: object = {}, project: object = {}): Files => ({
  "typedmark.md": config(),
  [TASK]: schema(
    "Tasks",
    { project: link(["project"], { relationship_kind: "belongs_to", inverse: "actions", ...action }), see: link() },
    { relationships: { belongs_to: kinds("project"), related_to: kinds(), depends_on: kinds() } },
  ),
  [PROJECT]: schema(
    "Projects",
    { actions: links(["task"], { relationship_kind: "contains", inverse: "project", ...project }), related: links() },
    { relationships: { belongs_to: kinds(), related_to: kinds(), contains: kinds("task") } },
  ),
});
const text = (values: object, body: string) => {
  const lines = Object.entries(values).map(([key, value]) => `${key}: ${JSON.stringify(value)}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
};
const remove = (moving: Moving, path: string, more: { accept?: string; digest?: string } = {}) => planDeletion(moving.reading(), { path, runtime, ...more });
const rules = (plan: ReturnType<typeof remove>) => plan.unresolved.map(({ rule }) => rule);
/** Accept the list of a first plan, and write the second one. */
function accepted(moving: Moving, path: string) {
  const first = remove(moving, path);
  const plan = remove(moving, path, { accept: first.left!.accept });
  expect(plan.unresolved).toEqual([]);
  moving.apply(plan);
  return plan;
}

test("a note that nobody names goes away, and nothing else changes", () => {
  const moving = new Moving({ ...pair(), "Tasks/A.md": note("A"), "Tasks/B.md": note("B"), "Tasks/Free.md": "no frontmatter\n" });
  expect(moving.findings()).toEqual([]);
  const old = new Map(moving.files);
  for (const path of ["Tasks/A.md", "Tasks/Free.md"]) {
    const plan = remove(moving, path);
    expect([plan.unresolved, plan.files, plan.removed, plan.left, plan.leftBehind]).toEqual([[], [], [path], { links: [], nowReach: [] }, []]);
    moving.apply(plan);
    old.delete(path);
    expect(moving.files).toEqual(old);
  }
});

test("only the note that the caller saw goes away (ER-14)", () => {
  const moving = new Moving({ ...pair(), "Tasks/A.md": note("A") });
  const seen = digest(bytesOf(moving.read("Tasks/A.md")));
  expect(rules(remove(moving, "Tasks/A.md", { digest: seen }))).toEqual([]);
  moving.write("Tasks/A.md", `${moving.read("Tasks/A.md")}more\n`);
  expect(remove(moving, "Tasks/A.md", { digest: seen }).unresolved).toEqual([
    { rule: "ER-14", message: "Tasks/A.md changed since it was read. Read it again" },
  ]);
  for (const path of ["Tasks/None.md", TASK, "typedmark.md"])
    expect([path, remove(moving, path).files, rules(remove(moving, path))]).toEqual([path, [], ["ER-14"]]);
});

test("the other side of each relationship goes too, and the field keeps its key (ER-35, ER-25)", () => {
  const moving = new Moving({
    ...pair(),
    "Projects/P.md": note("P", { actions: ["[[A]]", "[[B]]"] }, "project"),
    "Projects/Q.md": note("Q", { actions: [], deleted: false }, "project"),
    "Tasks/A.md": note("A", { project: "[[P]]" }),
    "Tasks/B.md": note("B", { project: "[[P]]" }),
  });
  expect(moving.findings()).toEqual([]);
  const plan = remove(moving, "Tasks/A.md");
  expect([plan.unresolved, plan.left]).toEqual([[], { links: [], nowReach: [] }]);
  expect(plan.inverse).toEqual([{ path: "Projects/P.md", field: "actions", added: [], removed: ["[[A]]"] }]);
  moving.apply(plan);
  expect([moving.stored("Projects/P.md", "actions"), moving.stored("Projects/P.md", "updated_at")]).toEqual(['- "[[B]]"', WRITTEN]);
  expect(moving.findings()).toEqual([]);
  moving.apply(remove(moving, "Tasks/B.md"));
  expect(moving.stored("Projects/P.md", "actions")).toBe("[]");
  expect(moving.findings()).toEqual([]);
});

test("each link to the note leaves the field, in any form (ER-35)", () => {
  const actions = ["[[A]]", "[[B]]", "[[Tasks/A|again]]", "[a](../Tasks/A.md)"];
  const moving = new Moving({ ...pair(), "Projects/P.md": note("P", { actions }, "project"), "Tasks/A.md": note("A"), "Tasks/B.md": note("B") });
  const plan = remove(moving, "Tasks/A.md");
  expect([plan.unresolved, plan.left!.links]).toEqual([[], []]);
  moving.apply(plan);
  expect(moving.stored("Projects/P.md", "actions")).toBe('- "[[B]]"');
});

test("a single link becomes null, also in a note that is logically deleted (ER-35)", () => {
  const moving = new Moving({
    ...pair(),
    "Projects/P.md": note("P", { actions: ["[[A]]"] }, "project"),
    "Tasks/A.md": note("A", { project: "[[P]]" }),
    "Tasks/Gone.md": note("Gone", { project: "[[P]]", deleted: true }),
  });
  const plan = remove(moving, "Projects/P.md");
  expect(plan.unresolved).toEqual([]);
  moving.apply(plan);
  expect([moving.stored("Tasks/A.md", "project"), moving.stored("Tasks/Gone.md", "project")]).toEqual(["null", "null"]);
  expect(moving.findings()).toEqual([]);
});

test("a deletion that empties a field which needs a link is refused (ER-39)", () => {
  const files = { "Projects/P.md": note("P", { actions: ["[[A]]"] }, "project"), "Tasks/A.md": note("A", { project: "[[P]]" }) };
  const single = new Moving({ ...pair({ nullable: false }), ...files });
  expect(rules(remove(single, "Projects/P.md"))).not.toEqual([]);
  expect(remove(single, "Projects/P.md").removed).toEqual([]);
  // The other direction has an empty list, and that is a value.
  expect(rules(remove(single, "Tasks/A.md"))).toEqual([]);
  const list = new Moving({ ...pair({}, { min: 1, default_value: undefined }), ...files });
  expect(list.findings()).toEqual([]);
  expect(rules(remove(list, "Tasks/A.md"))).toEqual(["FDR-186"]);
  expect(rules(remove(list, "Projects/P.md"))).toEqual([]);
});

test("a value that must not change stops the deletion (ER-39)", () => {
  const authored = { ...config(), extensions: { ...config().extensions, "typedmark:authoring": "0.1.0" } };
  const files = { "Projects/P.md": note("P", { actions: ["[[A]]"] }, "project"), "Tasks/A.md": note("A", { project: "[[P]]" }) };
  const moving = new Moving({ ...pair({ immutable: true }), ...files, "typedmark.md": authored });
  expect(moving.findings()).toEqual([]);
  const plan = remove(moving, "Projects/P.md");
  expect(plan.unresolved[0]!.message).toContain("Tasks/A.md: project has a value that must not change");
  expect([plan.files, plan.removed]).toEqual([[], []]);
  expect(rules(remove(moving, "Tasks/A.md"))).toEqual([]);
});

test("each link that stays is on a list, with its place and what it reaches then (ER-36, ER-37)", () => {
  const moving = new Moving({
    ...pair(),
    "Tasks/A.md": note("A", { project: "[[P]]" }),
    "Projects/P.md": text(
      note("P", { actions: ["[[A]]"], related: ["[[B]]", "[[A|x]]"] }, "project"),
      "See [[A]] and\r\n[a](../Tasks/A.md#h), not [[B]] or `[[A]]`.\n",
    ),
    "Tasks/B.md": note("B", { see: "[[Tasks/A]]" }),
    "Other/A.md": "# Another\n",
    "Loose.md": "---\nkey: [broken\nsee: '[[Tasks/A]]'\n---\n![[Tasks/A#x]]\n",
  });
  const plan = remove(moving, "Tasks/A.md");
  const { links } = plan.left!;
  expect(links.map(({ path, field, line, link, after }) => [path, field ?? line, link, after])).toEqual([
    ["Loose.md", 3, "[[Tasks/A]]", null],
    ["Loose.md", 5, "![[Tasks/A#x]]", null],
    ["Projects/P.md", 9, "[a](../Tasks/A.md#h)", null],
    ["Tasks/B.md", "see", "[[Tasks/A]]", null],
  ]);
});

test("a name that the deleted note shares reaches the other note then, or reaches one for the first time (ER-37)", () => {
  const moving = new Moving({
    ...pair(),
    "Tasks/A.md": note("A"),
    "Projects/A.md": note("A", {}, "project"),
    "Tasks/B.md": text(note("B"), "[[Tasks/A]] [[A]]\n"),
  });
  const plan = remove(moving, "Tasks/A.md");
  expect(plan.left!.links.map(({ path, line, link, after }) => [path, line, link, after])).toEqual([
    ["Tasks/B.md", 6, "[[A]]", "Projects/A.md"],
    ["Tasks/B.md", 6, "[[Tasks/A]]", null],
  ]);
  // A field that takes tasks only does not reach the project, and a reader that does not know the field opens it.
  const typed = new Moving({
    "typedmark.md": config(),
    [TASK]: schema("Tasks", { see: link(["task"]) }),
    [PROJECT]: schema("Projects", {}),
    "Tasks/A.md": note("A"),
    "Projects/A.md": note("A", {}, "project"),
    "Tasks/B.md": note("B", { see: "[[A]]" }),
  });
  expect(remove(typed, "Tasks/A.md").left!.links).toEqual([{ path: "Tasks/B.md", link: "[[A]]", field: "see", after: "Projects/A.md" }]);
  // A name of two notes opens none of them, so the link did not reach the deleted one, and nobody has to accept it.
  const other = new Moving({ ...pair(), "X/A.md": "one\n", "Y/A.md": "two\n", "Tasks/B.md": text(note("B"), "[[A]]\n") });
  const { unresolved, left } = remove(other, "X/A.md");
  expect([unresolved, left!.links]).toEqual([[], []]);
  expect(left!.nowReach.map(({ path, line, link, after }) => [path, line, link, after])).toEqual([["Tasks/B.md", 6, "[[A]]", "Y/A.md"]]);
});

test("the caller accepts the list that it saw, and no other one (ER-38)", () => {
  const moving = new Moving({ ...pair(), "Tasks/A.md": note("A"), "Tasks/B.md": text(note("B"), "[[A]]\n") });
  const first = remove(moving, "Tasks/A.md");
  const { accept } = first.left!;
  expect([rules(first), first.files, first.removed]).toEqual([["ER-38"], [], []]);
  expect(first.unresolved[0]!.message).toContain(accept!);
  expect(rules(remove(moving, "Tasks/A.md", { accept: "another" }))).toEqual(["ER-38"]);
  // A new link makes another list, and so does one that goes away or to another line.
  const old = moving.read("Tasks/B.md");
  for (const body of ["[[A]] [[A]]\n", "\n[[A]]\n"]) {
    moving.write("Tasks/B.md", text(note("B"), body));
    expect([body, rules(remove(moving, "Tasks/A.md", { accept }))]).toEqual([body, ["ER-38"]]);
  }
  moving.write("Tasks/B.md", old);
  moving.write("Tasks/C.md", text(note("C"), "no link\n"));
  const plan = remove(moving, "Tasks/A.md", { accept });
  expect([plan.unresolved, plan.files, plan.removed]).toEqual([[], [], ["Tasks/A.md"]]);
  moving.apply(plan);
  expect(moving.read("Tasks/B.md")).toBe(old);
  // An acceptance that nobody asked for does no harm.
  // A list that got empty is another one too, and says nothing about the text of the note.
  expect(rules(remove(moving, "Tasks/C.md", { accept: "another" }))).toEqual(["ER-38"]);
});

test("the accepted list is no yes to another text of the note (ER-38)", () => {
  const moving = new Moving({ ...pair(), "Tasks/A.md": note("A"), "Tasks/B.md": text(note("B"), "[[A]]\n") });
  const { accept } = remove(moving, "Tasks/A.md").left!;
  moving.write("Tasks/A.md", `${moving.read("Tasks/A.md")}A text that nobody saw.\n`);
  expect(rules(remove(moving, "Tasks/A.md", { accept }))).toEqual(["ER-38"]);
  moving.write("Tasks/B.md", text(note("B"), "no link\n"));
  expect(rules(remove(moving, "Tasks/A.md", { accept }))).toEqual(["ER-38"]);
  // Without a list, the digest of the plan does the same.
  const { digest: seen, unresolved } = remove(moving, "Tasks/A.md");
  expect([unresolved, seen]).toEqual([[], digest(bytesOf(moving.read("Tasks/A.md")))]);
  expect(rules(remove(moving, "Tasks/A.md", { digest: seen! }))).toEqual([]);
  moving.write("Tasks/A.md", `${moving.read("Tasks/A.md")}More.\n`);
  expect(rules(remove(moving, "Tasks/A.md", { digest: seen! }))).toEqual(["ER-14"]);
});

test("the links in other forms of a definition are on the list with their lines, and code has none (NL-34)", () => {
  const at = (body: string) =>
    remove(new Moving({ ...pair(), "Tasks/A.md": note("A"), "Tasks/B.md": text(note("B"), body) }), "Tasks/A.md").left!.links.map(({ line, link }) => [
      line! - 5,
      link,
    ]);
  const one = [[1, "[[A]]"]];
  for (const body of ["1. [^1]: [[A]]\n", "- > [^1]: ![[A|x]]\n", "[a\\]b]: [[A]]\n", '[a]: x.md "[[A]]"\n', "[^1]: [[A]]\r\n[b]: [[Nobody]]\r\n"])
    expect([body, at(body).map(([line, link]) => [line, String(link).replace("![[A|x]]", "[[A]]")])]).toEqual([body, one]);
  expect(at("[^1]:\n[[A]]\n")).toEqual([[2, "[[A]]"]]);
  // Each link is there once, also beside a definition.
  expect(at("[[A]]\n[^1]: [[A]]\n\n[^2]: [[A]]\n")).toEqual([
    [1, "[[A]]"],
    [2, "[[A]]"],
    [4, "[[A]]"],
  ]);
  for (const body of ["    [^1]: [[A]]\n", "~~~\n[^1]: [[A]]\n~~~\n", "- a\n\n      [^1]: [[A]]\n", "> ```\n> [^1]: [[A]]\n> ```\n", "[^1]: `[[A]]`\n"])
    expect([body, at(body)]).toEqual([body, []]);
});

test("a note whose link only another program opens is named, and its link is on no list (NL-18)", () => {
  const named = (body: string, files: Files = {}, path = "Tasks/Method.md") => {
    const all = { ...pair(), "Tasks/Method.md": note("Method"), "Free.md": "---\naliases: [Way, Path]\n---\n", "Projects/B.md": body, ...files };
    const { left, notRewritten } = remove(new Moving(all), path);
    return [left!.links.length, notRewritten];
  };
  for (const body of [
    "[[method]]",
    "[[METHOD.md#x|y]]",
    "[a](../tasks/method.md)",
    "[a](Method.md)",
    "[[tasks/method]]",
    "[^1]: [[method]]",
    "---\na: '[[method]]'\n---\n",
  ])
    expect([body, named(body)]).toEqual([body, [0, ["Projects/B.md"]]]);
  for (const body of ["[[Way]]", "[[path]]", "[[free]]"]) expect([body, named(body, {}, "Free.md")]).toEqual([body, [0, ["Projects/B.md"]]]);
  for (const body of ["[[Methods]]", "[[Other/Method]]", "[a](../method.md)", "`[[method]]`", "[a](https://example.com/method)"])
    expect([body, named(body)]).toEqual([body, [0, []]]);
  // The format opens another note, or cannot choose one.
  expect(named("[[method]]", { "X/method.md": "x\n" })).toEqual([0, []]);
  expect(named("[[Same]]", { "X/Same.md": "x\n", "Y/Same.md": "y\n" }, "X/Same.md")).toEqual([0, []]);
  expect(named("[[Method]]")).toEqual([1, []]);
  // So is a canvas, and a template with a link from the folder of its notes.
  const canvas = JSON.stringify({ nodes: [{ id: "1", type: "text", text: "[[method]]" }], edges: [] });
  expect(named("x", { "M.canvas": canvas, ".typedmark/templates/task.md": "[x](../Tasks/Method.md)\n" })).toEqual([
    0,
    [".typedmark/templates/task.md", "M.canvas"],
  ]);
});

test("a link that is all of a footnote is on the list (ER-37, NL-34)", () => {
  const body = "x[^1] [^2]\n\n[^1]: [[A]]\n[^2]: [a](A.md)\n\n> [^3]: [[A]]\n\n```\n[^4]: [[A]]\n```\n\n[^5]: See [[A]]\n";
  const moving = new Moving({ ...pair(), "Tasks/A.md": note("A"), "Tasks/B.md": text(note("B"), body) });
  expect(remove(moving, "Tasks/A.md").left!.links.map(({ line, link }) => [line! - 5, link])).toEqual([
    [3, "[[A]]"],
    [4, "[a](A.md)"],
    [6, "[[A]]"],
    [12, "[[A]]"],
  ]);
});

test("a view that asks for the path of the note is named", () => {
  const one = (value: string) => view("one", ["task"], ["see"], { layout: "table" }, { where: { kind: "path", operator: "equals", value } });
  const named = (value: string) => remove(new Moving({ ...pair(), "Tasks/A.md": note("A"), ".typedmark/views/one.md": one(value) }), "Tasks/A.md").notRewritten;
  expect([named("Tasks/A.md"), named("Tasks/AA.md"), named("My Tasks/A.md"), named("Tasks/A.md, and more")]).toEqual([[".typedmark/views/one.md"], [], [], []]);
  const odd = new Moving({ ...pair(), "Tasks/Bob's, 1.md": note("Bob's, 1"), ".typedmark/views/one.md": one("Tasks/Bob's, 1.md") });
  expect(remove(odd, "Tasks/Bob's, 1.md").notRewritten).toEqual([".typedmark/views/one.md"]);
});

test("an accepted link can leave its error, and nothing else can (ER-39)", () => {
  const files = { "Tasks/A.md": note("A"), "Tasks/B.md": note("B", { see: "[[A]]" }) };
  const required = { [TASK]: schema("Tasks", { see: link(["task"], { validate_exists: true }) }) };
  const moving = new Moving({ "typedmark.md": config(), ...required, ...files });
  expect(moving.findings()).toEqual([]);
  accepted(moving, "Tasks/A.md");
  expect(moving.findings()).toEqual(["invalid_note_link Tasks/B.md"]);
  // The place of a note is no link.
  const placed = new Moving({
    "typedmark.md": config(),
    [PROJECT]: schema("Projects", {}),
    [TASK]: schema("{project:folder}/Tasks", { project: link(["project"], { nullable: false }) }),
    "Projects/P.md": note("P", {}, "project"),
    "Projects/Tasks/T.md": note("T", { project: "[[P]]" }),
  });
  expect(placed.findings()).toEqual([]);
  const plan = remove(placed, "Projects/P.md", { accept: remove(placed, "Projects/P.md").left!.accept });
  expect(plan.unresolved.map(({ message }) => message).join()).toContain("Projects/Tasks/T.md");
  expect([plan.files, plan.removed]).toEqual([[], []]);
});

test("the other files in the folder of the note stay, and are on the list (ER-37)", () => {
  const own = { ...schema("Tasks", {}), storage: { folder_pattern: "Tasks", note_name_pattern: "{title}", note_folder: "required" } };
  const moving = new Moving({
    "typedmark.md": config(),
    [TASK]: own,
    "Tasks/A/A.md": note("A"),
    "Tasks/A/photo.png": "x",
    "Tasks/A/deep/Extra.md": "text\n",
    "Tasks/B/B.md": note("B"),
  });
  const { accept } = remove(moving, "Tasks/A/A.md").left!;
  expect(rules(remove(moving, "Tasks/A/A.md"))).toEqual(["ER-38"]);
  moving.write("Tasks/A/late.png", "x");
  expect(rules(remove(moving, "Tasks/A/A.md", { accept }))).toEqual(["ER-38"]);
  moving.delete("Tasks/A/late.png");
  const plan = accepted(moving, "Tasks/A/A.md");
  expect(plan.leftBehind).toEqual(["Tasks/A/deep/Extra.md", "Tasks/A/photo.png"]);
  expect([moving.files.has("Tasks/A/photo.png"), moving.files.has("Tasks/A/deep/Extra.md"), moving.files.has("Tasks/A/A.md")]).toEqual([true, true, false]);
  // A note in the wrong place has the other files of that folder beside it too.
  moving.write("Tasks/Wrong/C.md", "---\nnote_type: task\ntitle: C\n---\n");
  moving.write("Tasks/Wrong/plan.png", "x");
  expect(remove(moving, "Tasks/Wrong/C.md").leftBehind).toEqual(["Tasks/Wrong/plan.png"]);
  // A note alone in its folder leaves nothing, and a note in a folder of many has no folder of its own.
  expect(remove(moving, "Tasks/B/B.md").unresolved).toEqual([]);
});

const region = (id: string, mode: string, source: object, body: string, render: object) =>
  `<!-- typedmark:expansion ${JSON.stringify({ id, mode, state: "materialized", source, render })} -->\n${body}\n<!-- /typedmark:expansion -->\n`;

test("an expansion that lists the note is made again, and its links are on no list (ER-47)", () => {
  const source = {
    kind: "query",
    column: "path",
    query: { specification_version: LINE, note_types: ["task"], select: [{ kind: "path", as: "path" }], order_by: [{ column: "path" }] },
  };
  const body = (mode: string) => region("all", mode, source, "- [[Tasks/A.md]]\n- [[Tasks/B.md]]", { item: "- [[${value}]]" });
  const files = { "typedmark.md": config(), [TASK]: schema("Tasks", {}), [PROJECT]: schema("Projects", {}), "Tasks/A.md": note("A"), "Tasks/B.md": note("B") };
  const moving = new Moving({ ...files, "Projects/P.md": text(note("P", {}, "project"), body("auto")) });
  expect(moving.findings()).toEqual([]);
  const plan = remove(moving, "Tasks/A.md");
  expect([plan.unresolved, plan.left, plan.refreshed]).toEqual([[], { links: [], nowReach: [] }, [{ path: "Projects/P.md", expansions: ["all"] }]]);
  moving.apply(plan);
  expect(moving.read("Projects/P.md")).toEndWith(body("auto").replace("- [[Tasks/A.md]]\n", ""));
  expect(moving.findings()).toEqual([]);
  // The new text can have the link again.
  const again = (...paths: string[]) => region("all", "auto", source, paths.map((path) => `- ${path} of [[A]]`).join("\n"), { item: "- ${value} of [[A]]" });
  const named = new Moving({ ...files, "Projects/P.md": text(note("P", {}, "project"), again("Tasks/A.md", "Tasks/B.md")) });
  expect(remove(named, "Tasks/A.md").left!.links.map(({ line, link }) => [line, link])).toEqual([
    [7, "[[A]]"],
    [8, "[[A]]"],
  ]);
  // A text that nobody makes again keeps its link, so that one is on the list. Its drift stops nothing.
  const manual = new Moving({ ...files, "Projects/P.md": text(note("P", {}, "project"), body("manual")) });
  expect(remove(manual, "Tasks/A.md").left!.links.map(({ line, link }) => [line, link])).toEqual([[7, "[[Tasks/A.md]]"]]);
  accepted(manual, "Tasks/A.md");
  expect(manual.read("Projects/P.md")).toEndWith(body("manual"));
});

test("the link in a start marker and a default value are on the list (ER-49)", () => {
  const source = { kind: "note_field", note: "[[A]]", field: "title" };
  const moving = new Moving({
    "typedmark.md": config(),
    [TASK]: schema("Tasks", {}),
    [PROJECT]: schema("Projects", { main: link(undefined, { default_value: "[[A]]" }) }),
    "Tasks/A.md": note("A"),
    "Projects/P.md": text(note("P", { main: null }, "project"), region("one", "auto", source, "A", { item: "${value}" })),
    "Projects/Q.md": note("Q", {}, "project"),
    "Projects/R.md": note("R", {}, "project"),
  });
  const plan = remove(moving, "Tasks/A.md");
  const { links } = plan.left!;
  expect(links).toEqual([
    { path: "Projects/P.md", link: "[[A]]", line: 7, expansion: "one", after: null },
    { path: "Projects/Q.md", link: "[[A]]", field: "main", type: "project", after: null },
  ]);
});

test("a saved view, a template, a canvas and a base that name the note are named (ER-37)", () => {
  const moving = new Moving({
    ...pair(),
    ".typedmark/views/one.md": view(
      "one",
      ["task"],
      ["see"],
      { layout: "table" },
      { where: { kind: "field", field: "see", operator: "equals", value: "[[A]]" } },
    ),
    ".typedmark/templates/task.md": "See [[A]].\n",
    "Map.canvas": JSON.stringify({ nodes: [{ id: "1", type: "file", file: "Tasks/A.md" }], edges: [] }),
    "Other.canvas": JSON.stringify({ nodes: [{ id: "1", type: "file", file: "Tasks/B.md" }], edges: [] }),
    "List.base": 'filters: file.hasLink("Tasks/A.md")\n',
    "Tasks/A.md": note("A"),
    "Tasks/B.md": note("B"),
  });
  const plan = remove(moving, "Tasks/A.md");
  expect(plan.notRewritten).toEqual([".typedmark/templates/task.md", ".typedmark/views/one.md", "List.base", "Map.canvas"]);
  // They are a part of what the caller accepts, so another one makes another list.
  expect(rules(plan)).toEqual(["ER-38"]);
  const { accept } = plan.left!;
  expect(remove(moving, "Tasks/A.md", { accept }).unresolved).toEqual([]);
  moving.write("Other.canvas", moving.read("Map.canvas"));
  expect(rules(remove(moving, "Tasks/A.md", { accept }))).toEqual(["ER-38"]);
});

test("a collection that cannot be read, or half of a write, gives no plan (ER-14)", () => {
  const moving = new Moving({ ...pair(), "Tasks/A.md": note("A") });
  expect(planDeletion(moving.reading("an earlier write was interrupted"), { path: "Tasks/A.md" }).unresolved).toEqual([
    { rule: "ER-14", message: "an earlier write was interrupted" },
  ]);
});

test("an id that gets free is an error less, and the link by it reaches the other note (ER-37, ER-39)", () => {
  const moving = new Moving({
    "typedmark.md": config(),
    [TASK]: schema("Tasks", {}),
    "Tasks/A.md": note("A", { id: "one" }),
    "Tasks/B.md": note("B", { id: "one" }),
    "Tasks/C.md": note("C", { id: "three", other: "[[one]]" }),
  });
  expect(moving.findings()).toContain("duplicate_unique_value Tasks/B.md");
  const plan = remove(moving, "Tasks/A.md");
  expect([plan.unresolved, plan.files, plan.completed]).toEqual([[], [], []]);
  expect(plan.left).toEqual({ links: [], nowReach: [{ path: "Tasks/C.md", link: "[[one]]", field: "other", after: "Tasks/B.md" }] });
  moving.apply(plan);
  expect(moving.findings()).not.toContain("duplicate_unique_value Tasks/B.md");
});

test("the values that a changed note derives follow (MN-303, FDR-233)", () => {
  const files = pair();
  const project = files[PROJECT] as { frontmatter: object };
  const moving = new Moving({
    ...files,
    [PROJECT]: {
      ...project,
      frontmatter: { ...project.frontmatter, label: { type: "text", nullable: true, from_date: { field: "updated_at", part: "YYYY-MM-DD" } } },
    },
    "Projects/P.md": note("P", { actions: ["[[A]]"], label: "2026-01-01" }, "project"),
    "Tasks/A.md": note("A", { project: "[[P]]" }),
  });
  expect(moving.findings()).toEqual([]);
  const plan = remove(moving, "Tasks/A.md");
  expect(plan.completed).toEqual([{ path: "Projects/P.md", fields: ["label", "updated_at"] }]);
  moving.apply(plan);
  expect([moving.stored("Projects/P.md", "label"), moving.findings()]).toEqual(["2027-01-02", []]);
});

test("a changed note goes where its new time puts it, and its accepted link may leave an error there (ER-12, ER-39)", () => {
  const files = pair();
  const task = files[TASK] as { frontmatter: object };
  const placed = (folder: string): Files => ({
    ...files,
    [TASK]: {
      ...task,
      storage: { folder_pattern: folder, note_name_pattern: "{title}" },
      frontmatter: { ...task.frontmatter, part: { type: "object", nullable: true, fields: { link: link(undefined, { validate_exists: true }) } } },
    },
    "Projects/P.md": note("P", { actions: ["[[A]]"] }, "project"),
  });
  const moving = new Moving({ ...placed("Tasks/{updated_at:YYYY}"), "Tasks/2026/A.md": note("A", { project: "[[P]]", part: { link: "[[P]]" } }) });
  expect(moving.findings()).toEqual([]);
  expect(remove(moving, "Projects/P.md").left!.links).toEqual([{ path: "Tasks/2026/A.md", link: "[[P]]", field: "part.link", after: null }]);
  expect(accepted(moving, "Projects/P.md").moves).toEqual([{ from: "Tasks/2026/A.md", to: "Tasks/2027/A.md" }]);
  expect(moving.findings()).toEqual(["invalid_note_link Tasks/2027/A.md"]);
  // Without the link, the note has no place.
  const lost = new Moving({ ...placed("Tasks/{project:name}"), "Tasks/P/A.md": note("A", { project: "[[P]]" }) });
  expect(lost.findings()).toEqual([]);
  expect(rules(remove(lost, "Projects/P.md"))).toEqual(["NTS-130"]);
  expect(rules(remove(lost, "Tasks/P/A.md"))).toEqual([]);
});
