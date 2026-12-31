import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyEdit, applyRetype } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { planEdit, type EditRequest } from "../src/edits";
import type { CollectionModel, ExpansionState } from "../src/collection-model";
import { expansionLinksOf, withExpansionLink } from "../src/expansion-links";
import { refreshExpansions, withRegion } from "../src/expansion-refresh";
import { planRetype } from "../src/retype";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Data = Record<string, unknown>;
const version = { specification_version: "0.4.0" };
const extensions = {
  "typedmark:expansion": "0.1.0",
  "typedmark:expressions": "0.1.0",
  "typedmark:queries": "0.1.0",
  "typedmark:views": "0.1.0",
  "typedmark:items": "0.1.0",
};
function write(root: string, path: string, data: Data, body = "") {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), `---\n${stringify(data, { version: "1.2" })}---\n${body}`);
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
function region(source: Data, text: string, extra: Data = {}, end = "\n") {
  const descriptor = { id: "own", mode: "auto", state: "materialized", source, render: { item: "${value}" }, ...extra };
  return `<!-- typedmark:expansion ${JSON.stringify(descriptor)} -->${end}${text ? `${text.replaceAll("\n", end)}${end}` : ""}<!-- /typedmark:expansion -->${end}`;
}
const summary = { kind: "self_field", field: "summary" };
/** Notes with a summary that can link to each other in their body, and tasks of a project. */
function collection(notes: Record<string, [Data, string?]>, config: Data = {}) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-refresh-"));
  roots.push(root);
  write(root, "typedmark.md", { ...version, name: "refresh", description: "Refresh.", extensions, ...config });
  const kinds = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });
  write(root, ".typedmark/schemas/note.md", {
    ...version,
    description: "Note.",
    storage: { folder_pattern: "", note_name_pattern: "{title}" },
    frontmatter: { summary: { type: "text", nullable: true }, updated_at: { type: "datetime", nullable: true } },
    relationships: { belongs_to: kinds(), related_to: kinds("note", "project", "task") },
  });
  write(root, ".typedmark/schemas/project.md", {
    ...version,
    description: "Project.",
    storage: { folder_pattern: "Projects", note_name_pattern: "{title}" },
    frontmatter: {
      tasks: {
        type: "list",
        default_value: [],
        items: { type: "link", format: "note_link", targets: ["task"] },
        relationship_kind: "contains",
        inverse: "project",
      },
    },
    relationships: { belongs_to: kinds(), related_to: kinds(), contains: kinds("task") },
  });
  write(root, ".typedmark/schemas/task.md", {
    ...version,
    description: "Task.",
    storage: { folder_pattern: "Tasks", note_name_pattern: "{title}" },
    frontmatter: {
      project: { type: "link", format: "note_link", targets: ["project"], nullable: true, relationship_kind: "belongs_to", inverse: "tasks" },
      summary: { type: "text", nullable: true },
    },
    relationships: { belongs_to: kinds("project"), related_to: kinds() },
  });
  for (const [path, [data, body]] of Object.entries(notes)) write(root, path, data, body);
  return root;
}
const note = (title: string, extra: Data = {}) => ({ note_type: "note", title, ...extra });
const results = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ code, path }) => `${code}:${path}`);
const plan = (root: string, request: EditRequest) =>
  planEdit(readingOf(root, schemaDirectory), { runtime: { instant: () => "2027-01-01T00:00:00Z", uuid: () => "" }, ...request });
function edit(root: string, request: EditRequest) {
  const planned = plan(root, request);
  expect(planned.unresolved).toEqual([]);
  applyEdit(root, planned);
  return planned;
}

test("an edit refreshes the region that shows its value, in the line endings of the note (ER-47)", () => {
  const body = `Before.\r\n\r\n${region(summary, "Old", {}, "\r\n")}\r\nAfter.`;
  const root = collection({ "A.md": [note("A", { summary: "Old" }), body] });
  const planned = edit(root, { path: "A.md", set: { summary: "One\nTwo" } });
  expect(planned.refreshed).toEqual([{ path: "A.md", expansions: ["own"] }]);
  expect(planned.notEvaluated).toEqual([]);
  expect(read(root, "A.md")).toEndWith(body.replace("Old\r\n", "One\r\nTwo\r\n"));
  expect(results(root)).toEqual([]);
  // An empty result leaves no line.
  edit(root, { path: "A.md", set: { summary: null } });
  expect(read(root, "A.md")).toEndWith(body.replace("Old\r\n", ""));
  expect(results(root)).toEqual([]);
});

test("another note is written only for its region, and keeps its time (MN-303)", () => {
  const other = region({ kind: "note_field", note: "[[A]]", field: "summary" }, "Old");
  const root = collection({
    "A.md": [note("A", { summary: "Old" })],
    "B.md": [note("B", { updated_at: "2020-01-01T00:00:00Z" }), other],
  });
  const text = read(root, "B.md");
  const planned = plan(root, { path: "A.md", set: { summary: "New" } });
  expect(planned.files.map(({ path }) => path)).toEqual(["A.md", "B.md"]);
  expect([...planned.read.keys()]).toEqual(["A.md", "B.md"]);
  expect(planned.completed.map(({ path }) => path)).not.toContain("B.md");
  applyEdit(root, planned);
  expect(read(root, "B.md")).toBe(text.replace("-->\nOld", "-->\nNew"));
  // The plan has the digest of the note that it only refreshes.
  const next = plan(root, { path: "A.md", set: { summary: "Later" } });
  writeFileSync(join(root, "B.md"), `${read(root, "B.md")}Mine.\n`);
  expect(() => applyEdit(root, next)).toThrow("B.md changed");
  expect(read(root, "A.md")).toContain("summary: New");
});

test("a rename refreshes the names and the links that a region shows, also in the note that moves", () => {
  const root = collection({
    "A.md": [
      note("A"),
      `[[B]]\n\n${region({ kind: "file", value: "stem" }, "A", { id: "name" })}${region({ kind: "relationship", relationship: "related_to" }, "[B](/B.md)")}`,
    ],
    "B.md": [note("B"), region({ kind: "relationship", relationship: "related_to", direction: "inbound" }, "[A](/A.md)")],
  });
  expect(results(root)).toEqual([]);
  const planned = edit(root, { path: "A.md", set: { title: "Go live" } });
  expect(planned.refreshed).toEqual([
    { path: "B.md", expansions: ["own"] },
    { path: "Go live.md", expansions: ["name"] },
  ]);
  expect(read(root, "B.md")).toContain("[Go live](/Go%20live.md)");
  expect(results(root)).toEqual([]);
});

test("a refresh that makes another expansion stale goes on until all are current", () => {
  // B shows the link that A stores, so B then links to C, and C lists the notes that link to it.
  const inbound = region({ kind: "relationship", relationship: "related_to", direction: "inbound" }, "");
  const root = collection({
    "A.md": [note("A", { summary: "Nothing" })],
    "B.md": [note("B"), region({ kind: "note_field", note: "[[A]]", field: "summary" }, "Nothing")],
    "C.md": [note("C"), inbound],
  });
  const planned = edit(root, { path: "A.md", set: { summary: "See [[C]]" } });
  expect(planned.refreshed.map(({ path }) => path)).toEqual(["B.md", "C.md"]);
  expect(read(root, "C.md")).toContain("[B](/B.md)");
  expect(results(root).filter((result) => result.startsWith("expansion"))).toEqual([]);
});

test("the other side of a relationship refreshes too, and only a materialized once stays (RHT-158)", () => {
  const list = { kind: "relationship", relationship: "contains" };
  const root = collection({
    "Projects/P.md": [{ note_type: "project", title: "P" }, `${region(list, "")}${region(list, "", { id: "first", mode: "once" })}`],
    "Tasks/T.md": [{ note_type: "task", title: "T" }],
  });
  const planned = edit(root, { path: "Tasks/T.md", set: { project: "[[P]]" } });
  expect(planned.refreshed).toEqual([{ path: "Projects/P.md", expansions: ["own"] }]);
  expect(read(root, "Projects/P.md").match(/\[T\]\(/gu)).toHaveLength(1);
  expect(results(root)).toEqual([]);
});

test("an expansion that was stale before the change stays, and so does a manual one (RHT-156)", () => {
  const root = collection({
    "A.md": [
      note("A", { summary: "Old" }),
      region(summary, "Older") + region(summary, "Old", { id: "asked", mode: "manual" }) + region(summary, "Old", { id: "own-too" }),
    ],
  });
  const planned = edit(root, { path: "A.md", set: { summary: "New" } });
  expect(planned.refreshed).toEqual([{ path: "A.md", expansions: ["own-too"] }]);
  expect(read(root, "A.md")).toContain("-->\nOlder\n");
  expect(results(root)).toEqual(["expansion_drift:A.md", "expansion_drift:A.md"]);
});

test("an expansion that reads its own text does not settle, stays as it was, and is reported", () => {
  const items = {
    kind: "query",
    column: "text",
    query: {
      ...version,
      rows: "items",
      where: { kind: "field", field: "summary", operator: "equals", value: "go" },
      select: [{ kind: "item", property: "text", as: "text" }],
    },
  };
  const root = collection({
    "A.md": [
      note("A", { summary: "stop" }),
      `- [ ] one\n\n${region(items, "", { render: { item: "- [ ] more ${value}" } })}${region(summary, "stop", { id: "plain" })}`,
    ],
  });
  expect(results(root)).toEqual([]);
  const before = read(root, "A.md");
  const planned = edit(root, { path: "A.md", set: { summary: "go" } });
  expect(planned.refreshed).toEqual([{ path: "A.md", expansions: ["plain"] }]);
  expect(planned.notEvaluated).toEqual([
    { path: "A.md", expansion: "own", reason: expect.stringMatching(/^its text still changes after 40 rounds\. It can read its own text, or /u) },
  ]);
  expect(read(root, "A.md")).toBe(before.replace("summary: stop", "updated_at: 2027-01-01T00:00:00+00:00\nsummary: go").replace("-->\nstop", "-->\ngo"));
});

test("a text that would break the markers of its note is not written, and is reported", () => {
  const root = collection({ "A.md": [note("A", { summary: "Old" }), region(summary, "Old")] });
  const planned = edit(root, { path: "A.md", set: { summary: "```" } });
  expect(planned.refreshed).toEqual([]);
  expect(planned.notEvaluated).toEqual([{ path: "A.md", expansion: "own", reason: "its text would change how the markers of the note are read" }]);
  expect(read(root, "A.md")).toContain("-->\nOld\n");
  expect(withRegion("no marker\n", "own", "x")).toBeUndefined();
});

test("an expansion without an evaluation is reported only when the change can matter for it", () => {
  // The collection asks for a version of the expansion contract that this tool does not have.
  const root = collection(
    {
      "A.md": [note("A", { summary: "Old" }), region(summary, "Old")],
      "B.md": [note("B"), region({ kind: "note_field", note: "[[A]]", field: "summary" }, "Old")],
      "C.md": [note("C"), region({ kind: "relationship", relationship: "related_to" }, "")],
      "D.md": [note("D"), region(summary, "")],
      "E.md": [note("E")],
    },
    { extensions: { ...extensions, "typedmark:expansion": "0.9.0" } },
  );
  const paths = (request: EditRequest) => plan(root, request).notEvaluated.map(({ path }) => path);
  expect(paths({ path: "A.md", set: { summary: "New" } })).toEqual(["A.md", "B.md", "C.md"]);
  expect(paths({ path: "E.md", set: { summary: "New" } })).toEqual(["C.md"]);
  expect(paths({ path: "A.md", set: { summary: "Old" } })).toEqual([]);
});

test("a source that breaks a rule is reported when the change breaks it, and not before", () => {
  const own = region({ kind: "note_field", note: "[[T]]", field: "project" }, "");
  const root = collection({
    "A.md": [note("A"), own],
    "Tasks/T.md": [{ note_type: "task", title: "T" }],
    "N.md": [note("N"), own.replace("[[T]]", "[[Nobody]]")],
  });
  expect(plan(root, { path: "A.md", set: { summary: "x" } }).notEvaluated).toEqual([]);
  const typed = planRetype(readingOf(root, schemaDirectory), "Tasks/T.md", "note", { accept: ["A.md"] });
  expect(typed.notEvaluated).toEqual([{ path: "A.md", expansion: "own", reason: "Undeclared source field project" }]);
});

test("a re-typing refreshes the note itself and the other notes", () => {
  const root = collection({
    "Tasks/T.md": [{ note_type: "task", title: "T", summary: "Same" }, region({ kind: "file", value: "path" }, "Tasks/T.md")],
    "A.md": [
      note("A"),
      region(
        { kind: "query", column: "path", query: { ...version, note_types: ["note"], select: [{ kind: "path", as: "path" }], order_by: [{ column: "path" }] } },
        "A.md",
      ),
    ],
  });
  expect(results(root)).toEqual([]);
  const typed = planRetype(readingOf(root, schemaDirectory), "Tasks/T.md", "note");
  expect(typed.unresolved).toEqual([]);
  expect(typed.affected).toEqual([]);
  expect(typed.refreshed.map(({ path }) => path)).toEqual(["A.md", "T.md"]);
  expect(typed.content).toContain("-->\nT.md\n");
  applyRetype(root, typed);
  expect(read(root, "A.md")).toContain("-->\nA.md\nT.md\n");
  expect(results(root)).toEqual([]);
});

test("a re-typing without a move refreshes what reads the type", () => {
  const root = collection({ "A.md": [note("A", { summary: "x" }), region({ kind: "self_field", field: "summary" }, "x")] });
  write(root, ".typedmark/schemas/plain.md", {
    ...version,
    description: "Plain.",
    storage: { folder_pattern: "", note_name_pattern: "{title}" },
    frontmatter: { summary: { type: "integer", nullable: true } },
  });
  const typed = planRetype(readingOf(root, schemaDirectory), "A.md", "plain");
  expect(typed.unresolved).toEqual([]);
  expect(typed.refreshed).toEqual([{ path: "A.md", expansions: ["own"] }]);
  applyRetype(root, typed);
  expect(results(root)).toEqual([]);
});

test("the moves of an update refresh what they make stale", () => {
  const own = region({ kind: "file", value: "path" }, "A.md");
  const root = collection({ "A.md": [note("A"), own], "B.md": [note("B"), region({ kind: "note_field", note: "[[A]]", field: "title" }, "A")] });
  const planned = edit(root, { path: "A.md", renameTo: "New/A.md", alsoRename: [{ from: "B.md", to: "New/B.md" }] });
  expect(planned.refreshed).toEqual([{ path: "New/A.md", expansions: ["own"] }]);
  expect(read(root, "New/A.md")).toEndWith(own.replace("-->\nA.md", "-->\nNew/A.md"));
});

const related = (direction: string, extra: Data = {}) => ({ kind: "relationship", relationship: "related_to", direction, ...extra });
/** A region that shows the summary of its note, so that a change of the summary changes the links of the body. */
const starting = (text = "") => region(summary, text, { id: "start" });
test("a chain of expansions settles, also after more than eight rounds (ER-47)", () => {
  const names = Array.from({ length: 15 }, (_, index) => `N${index}`);
  const after = (index: number) => (index < 14 ? `[[N${index + 1}]]` : "end");
  // One expansion that finds one more note in each round.
  const closure = collection({
    "A.md": [note("A", { summary: null }), starting() + region(related("outbound", { field: "summary" }), "")],
    ...Object.fromEntries(names.map((name, index): [string, [Data]] => [`${name}.md`, [note(name, { summary: after(index) })]])),
  });
  expect(results(closure)).toEqual([]);
  expect(edit(closure, { path: "A.md", set: { summary: "[[N0]]" } }).notEvaluated).toEqual([]);
  expect(read(closure, "A.md")).toContain("[[N14]]\nend\n");
  expect(results(closure)).toEqual([]);
  // Expansions that each wait for the one before.
  const chain = collection({
    "A.md": [note("A", { summary: null }), starting()],
    ...Object.fromEntries(
      names.map((name, index): [string, [Data, string]] => [`${name}.md`, [note(name), region(related("inbound"), "", { render: { item: after(index) } })]]),
    ),
  });
  const planned = edit(chain, { path: "A.md", set: { summary: "[[N0]]" } });
  expect(planned.notEvaluated).toEqual([]);
  expect(planned.refreshed).toHaveLength(16);
  expect(results(chain)).toEqual([]);
});

test("the limits do not stop a chain of 130 notes, or an expansion that shows all of it", () => {
  const names = Array.from({ length: 130 }, (_, index) => `N${index}.md`);
  const shown = (text: string) => /-->\n([^]*?)\n?<!-- \//u.exec(text)![1]!;
  const old = region(summary, "");
  let rounds = 0;
  // Each note shows the text of the one before, and the last one counts them. The evaluation is not a part of this test.
  const read = (files: ReadonlyMap<string, string>) => {
    rounds++;
    const texts = names.map((path) => shown(files.get(path) ?? old));
    const state = (path: string, expected: string): ExpansionState => {
      const stale = expected !== shown(files.get(path) ?? old);
      return { path, expansion: "own", mode: "auto", pending: false, source: summary, expected, stale };
    };
    const count = texts.filter(Boolean).length;
    const expansions = [...names.map((path, index) => state(path, index ? texts[index - 1]! : "go")), state("All.md", count ? String(count) : "")];
    return { expansions } as unknown as CollectionModel;
  };
  const settled = refreshExpansions({
    before: [],
    origin: (path) => path,
    files: new Map(),
    changed: [],
    text: () => old,
    bodyStart: () => 0,
    notes: 5000,
    read,
  });
  expect([settled.notEvaluated, settled.files.size, rounds]).toEqual([[], 131, 132]);
  expect(shown(settled.files.get("All.md")!)).toBe("130");
});

test("texts that grow together in many notes stop together, before they are large", () => {
  const tasks = { kind: "query", column: "text", query: { ...version, rows: "items", select: [{ kind: "item", property: "text", as: "text" }] } };
  const grows = region(tasks, "", { render: { item: "- [ ] ${value}" } });
  const root = collection({
    "S.md": [note("S"), region(summary, "", { id: "seed", render: { item: "- [ ] ${value}" } })],
    ...Object.fromEntries(Array.from({ length: 30 }, (_, index): [string, [Data, string]] => [`A${index}.md`, [note(`A${index}`), grows]])),
  });
  const planned = edit(root, { path: "S.md", set: { summary: "seed" } });
  expect(planned.refreshed).toEqual([{ path: "S.md", expansions: ["seed"] }]);
  expect(planned.notEvaluated).toHaveLength(30);
});

test("an expansion in a loop stays as it was, and one that only shows the loop gets its text", () => {
  const root = collection({
    "A.md": [note("A"), region(related("inbound"), "seen", { render: { item: "seen", empty: "[[A]] [[E]]" } })],
    "C.md": [note("C", { summary: "[[A]]" }), starting("[[A]]")],
    "E.md": [note("E"), region(related("inbound"), "nobody", { render: { item: "somebody", empty: "nobody" } })],
  });
  expect(results(root)).toEqual([]);
  const planned = edit(root, { path: "C.md", set: { summary: null } });
  expect(planned.notEvaluated).toEqual([
    { path: "A.md", expansion: "own", reason: "its source reads a loop of expansions, and the texts come back to earlier ones" },
  ]);
  expect(planned.refreshed.map(({ path }) => path)).toEqual(["C.md"]);
  expect(results(root)).toEqual(["expansion_drift:A.md"]);
});

test("a text that doubles in each round is given up before it is large", () => {
  const items = {
    kind: "query",
    column: "text",
    query: {
      ...version,
      rows: "items",
      where: { kind: "field", field: "summary", operator: "equals", value: "go" },
      select: [{ kind: "item", property: "text", as: "text" }],
    },
  };
  const root = collection({ "A.md": [note("A"), `- [ ] one\n\n${region(items, "", { render: { item: "- [ ] a ${value}\n- [ ] b ${value}" } })}`] });
  const planned = edit(root, { path: "A.md", set: { summary: "go" } });
  expect(planned.notEvaluated[0]!.reason).toMatch(/^its text grows to \d+ characters in \d+ rounds\. It can read its own text, or /u);
});

test("a note_field link keeps its note, in each mode (ER-49)", () => {
  const named = (link: string) => ({ kind: "note_field", note: link, field: "summary" });
  const root = collection({
    "Q.md": [note("Q", { summary: "q", aliases: ["Nick"] })],
    "R.md": [note("R", { summary: "r" })],
    "S.md": [note("S", { summary: "s" })],
  });
  writeFileSync(join(root, "Alias.md"), region(named("[[Nick]]"), "q"));
  writeFileSync(join(root, "Names.md"), region(named("[[S]]"), "s"));
  writeFileSync(join(root, "Hand.md"), region(named("[[S|the s]]"), "s", { mode: "manual" }));
  // In a code block it is an example, and a link that reaches nothing stays (ER-11).
  const example = `\`\`\`\n${region(named("[[S]]"), "s")}\`\`\`\n${region(named("[[None]]"), "", { mode: "manual" })}`;
  writeFileSync(join(root, "Example.md"), example);
  // The rename takes Nick, so the link by this alias gets the name of its note.
  const planned = edit(root, { path: "R.md", set: { title: "Nick" } });
  expect(planned.rewrites).toEqual([{ path: "Alias.md", links: 1 }]);
  expect(planned.refreshed).toEqual([]);
  expect(read(root, "Alias.md")).toBe(region(named("[[Q]]"), "q"));
  const gone = edit(root, { path: "S.md", renameTo: "T.md" });
  expect(gone.rewrites).toEqual([
    { path: "Hand.md", links: 1 },
    { path: "Names.md", links: 1 },
  ]);
  expect(read(root, "Names.md")).toBe(region(named("[[T]]"), "s"));
  expect(read(root, "Hand.md")).toBe(region(named("[[T|the s]]"), "s", { mode: "manual" }));
  expect(read(root, "Example.md")).toBe(example);
});

test("only the target changes in a start marker, and a comment cannot end in it (ER-49, RHT-175)", () => {
  const marker = (link: string, id = "own") =>
    `  <!-- typedmark:expansion { "render": {"item": "\${value}"}, "mode":"auto",  "id":"${id}","source": {"field":"summary", "note" : "${link}","kind":"note_field"}, "state":"materialized" } -->`;
  const texts = (link: string) => `Text.\r\n${marker(link)}\r\nq\r\n<!-- /typedmark:expansion -->\r\n`;
  for (const [title, before, after] of [
    ["R", "[[Q|a \\u002d- \\ud83d\\ude00 \\/ b]]", "[[R|a \\u002d- \\ud83d\\ude00 \\/ b]]"],
    ["Q--R", "[[Q]]", "[[Q-\\u002dR]]"],
    ["R-", "[[Q\\u002d]]", undefined],
    ["\u{1f601}", "[[Q]]", "[[\u{1f601}]]"],
    ["Q -", "[[\\u0051|-]]", "[[\\u0051 -|-]]"],
  ] as const) {
    const root = collection({ "Q.md": [note("Q", { summary: "q" })] });
    writeFileSync(join(root, "Dash.md"), texts(before));
    expect(edit(root, { path: "Q.md", set: { title } }).unresolved).toEqual([]);
    expect(read(root, "Dash.md")).toBe(texts(after ?? before));
    expect(results(root)).toEqual(after ? [] : ["invalid_expansion:Dash.md"]);
  }
  // Another value with the same text is not the link.
  const same = (link: string) => `${marker(link, "q")}\nq\n<!-- /typedmark:expansion -->\n`.replace('"mode"', '"note":"q", "mode"');
  expect(withExpansionLink(expansionLinksOf({ stored: {}, body: same("q") })[0]!, "r")).toBe(same("r").split("\n")[0]!);
});
