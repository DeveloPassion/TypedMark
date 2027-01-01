import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { planCapture } from "../src/capture";
import { inspectBodyLinks } from "../src/note-links";
import { planRefresh } from "../src/plan-refresh";
import { type Descriptor, evaluateQueryWithColumns } from "../src/query-engine";
import { readNote } from "../src/read";
import { modelOf } from "../src/reading";
import { planRetype } from "../src/retype";
import { applyUpdate } from "../src/update";
import { config, type Files, LINE, Moving, NOW, note, schema } from "./moves-fixture";
import { collection, plan as planUpdate, problems, read, system, write } from "./update-fixture";

/** The links of a body. Each one has its place in the exact text. */
function links(body: string): string[] {
  const { links, failures } = inspectBodyLinks(body);
  for (const { raw, start, end } of [...links, ...failures].map(({ source }) => source)) expect(body.slice(start, end)).toBe(raw);
  expect(links.map(({ source }) => source.start)).toEqual(links.map(({ source }) => source.start).toSorted((one, other) => one - other));
  return links.map(({ source }) => source.raw);
}

test.each([
  ["a whole footnote", "x[^1]\n\n[^1]: [[A]]\n", ["[[A]]"]],
  [
    "each form of a link",
    "[^1]: [a](A.md)\n[^2]: ![[A#x|y z]]\n[^3]: ![i](A.md#^b)\n[^4]: [[Two words]]\n",
    ["[a](A.md)", "![[A#x|y z]]", "![i](A.md#^b)", "[[Two words]]"],
  ],
  ["a label with a bracket", "[^a\\]b]: [[A]]\n", ["[[A]]"]],
  ["a quote", "> [^1]: [[A]]\n> [^2]: [[B]]\n", ["[[A]]", "[[B]]"]],
  ["a list", "- [^1]: [[A]]\n\n1. x\n\n   [^2]:\t[[B]]\n", ["[[A]]", "[[B]]"]],
  ["a quote in a list in a quote", "> 1. > [^1]: [[A]]\n", ["[[A]]"]],
  ["the next line", "> [^1]:\n>   [[A]]\n> and [[B]]\n", ["[[A]]", "[[B]]"]],
  ["the title of a definition", "[^1]: [[A]] \"see [[B]]\"\n[r]: ../N.md 'or\n[[C]]'\n", ["[[A]]", "[[B]]", "[[C]]"]],
  ["text below it", "[^1]: [[A]]\n    [[B]]\n\n[[C]]\n", ["[[A]]", "[[B]]", "[[C]]"]],
  ["a line that could make it a heading", "[^1]: [[A]]\n===\n[[B]]\n---\n\n[^2]: [[C]]\n---\n", ["[[A]]", "[[B]]", "[[C]]"]],
  ["a second paragraph", "[^1]: [[A]]\n\n  [[B]]\n\n- [^2]: x\n\n    [[C]]\n", ["[[A]]", "[[B]]", "[[C]]"]],
  ["a code span that would end in the next definition", "[^1]: `[[A]]\n[^2]: [[B]]`\n", ["[[A]]", "[[B]]"]],
  ["a definition with another label", "[r]: [[A]]\n", ["[[A]]"]],
  ["a paragraph with a space that Markdown keeps", "[^1]: [[A]]\n\n[[B]]\n\n\u00a0\n\n[^2]: [[C]]\n\n[[D]]\n", ["[[A]]", "[[B]]", "[[C]]", "[[D]]"]],
  ["characters that a parser replaces", "[^1]: \u00a0\n[^é]: [[🧭\0]]\n\n\u00a0\n", ["[[🧭\0]]"]],
])("the links of a footnote are links of the body (NL-34): %s", (_, body, expected) => {
  for (const end of ["\n", "\r\n", "\r"]) expect(links(body.replaceAll("\n", end))).toEqual(expected.map((raw) => raw.replaceAll("\n", end)));
});

test.each([
  ["a code span", "[^1]: `[[A]]`\n"],
  ["a fenced code block", "```\n[^1]: [[A]]\n```\n"],
  ["an indented code block", "    [^1]: [[A]]\n"],
  // For CommonMark this is an indented code block too, so NL-35 takes it out.
  ["a second paragraph with four spaces", "[^1]: x\n\n    [[A]]\n\n[^2]: x\n\n\t[[A]]\n"],
  ["an escaped bracket", "[^1]: \\[[A]]\n"],
  // None of these has a link in one of the forms of NL-1.
  ["a definition with a path", '[r]: ../A.md\n[s]: <../A.md> "title"\n[^1]: A.md\n'],
  ["an address", "[r]: https://example.com/A.md\n[^1]: [a](https://example.com)\n"],
])("no link is in %s (NL-1, NL-35)", (_, body) => {
  expect(links(body)).toEqual([]);
});

test("a link with a wrong address in a footnote gives its failure (NL-6)", () => {
  expect(inspectBodyLinks("> [^1]: [a](%zz.md)\n").failures).toMatchObject([{ raw: "[a](%zz.md)", source: { start: 8 }, error: { rule_id: "NL-6" } }]);
});

const TASK = ".typedmark/schemas/task.md";
const related = (most: object) => ({ relationships: { belongs_to: { allowed_note_types: {} }, related_to: { allowed_note_types: { task: most } } } });
const base = (more: object = {}): Files => ({
  "typedmark.md": config(),
  [TASK]: schema("Tasks", {}, more),
  ".typedmark/schemas/project.md": schema("Projects", {}),
});
const text = (title: string, body: string, type = "task") => `---\nnote_type: ${type}\ntitle: ${title}\nupdated_at: "2026-01-01T00:00:00+00:00"\n---\n${body}`;
const bodyOf = (moving: Moving, path: string) => moving.read(path).replace(/^---\n[\s\S]*?\n---\n/u, "");

/** Every place of a link to A. The code, the path, and the address stay as they are. */
const notes = (name: string, path: string) => `x[^1] and [^2]

[^1]: [[${name}]]
[^2]:   ![[${name}#Part|shown]]  "see [[${name}]]"
> [^3]: [a](${path}.md#part)
>
> [^4]:
>   [[${path}]]

- [^5]: [[${name}]]
  more [[${name}]]

`;
const KEPT = "[^6]: `[[A]]`\n[^7]: [[Nobody]]\n[r]: Tasks/A.md\n\n```\n[^8]: [[A]]\n```\n\n[^9]: x\n\n    [[A]]\n";

test("a rename changes the target of each link in a footnote, and nothing else (ER-7, ER-8)", () => {
  const start = text("B", notes("A", "Tasks/A") + KEPT);
  for (const end of ["\n", "\r\n"]) {
    const moving = new Moving({
      ...base(),
      "Tasks/A.md": text("A", "[^1]: [[A]]\n"),
      "Free.md": start.replaceAll("\n", end).replace(/^---[\s\S]*?---\r?\n/u, ""),
    });
    for (const [from, to] of [
      ["A", "New"],
      // A target with a space makes a paragraph of the definition for CommonMark, and the way back makes a definition of it.
      ["New", "Two words"],
      ["Two words", "A"],
    ]) {
      const plan = moving.edit({ path: `Tasks/${from}.md`, set: {}, renameTo: `Tasks/${to}.md` });
      expect([plan.unresolved, plan.notRewritten]).toEqual([[], []]);
      moving.apply(plan);
      const path = `Tasks/${to}`;
      const expected = (notes(to!, path) + KEPT).replaceAll(`(${path}.md`, `(${path.replaceAll(" ", "%20")}.md`);
      expect(moving.read("Free.md")).toBe(expected.replaceAll("\n", end));
      expect(bodyOf(moving, `${path}.md`)).toBe(`[^1]: [[${to}]]\n`);
    }
  }
});

test("a note that moves keeps what its footnotes reach (ER-10)", () => {
  const moving = new Moving({
    ...base(),
    "Tasks/A.md": note("A"),
    "Notes/B.md": "[^1]: [a](../Tasks/A.md)\n[^2]: [[C]]\n",
    "Notes/C.md": "x\n",
    "Other/C.md": "y\n",
  });
  moving.apply(moving.edit({ path: "Notes/B.md", set: {}, renameTo: "Other/Deep/B.md" }));
  expect(moving.read("Other/Deep/B.md")).toBe("[^1]: [a](../../Tasks/A.md)\n[^2]: [[Notes/C]]\n");
});

test("a change of type moves the note, and the footnotes follow (RT-9, RT-12)", () => {
  const moving = new Moving({ ...base(), "Tasks/A.md": note("A"), "Free.md": "[^1]: [[Tasks/A]]\n> [^2]: [a](Tasks/A.md)\n" });
  moving.apply(planRetype(moving.reading(), "Tasks/A.md", "project").edit!);
  expect(moving.read("Free.md")).toBe("[^1]: [[Projects/A]]\n> [^2]: [a](Projects/A.md)\n");
});

test("an update that moves notes takes the footnotes along (ME-9)", async () => {
  const from = system();
  const to = system({
    version: "0.2.0",
    storage: { person: '{folder_pattern: Contacts, note_name_pattern: "{title}"}' },
    changes: ["      - {op: change_storage, note_type: person}"],
  });
  const root = await collection(from);
  write(root, "Free.md", "[^1]: [[People/Ann]]\n[^2]: [a](People/Ann.md)\n");
  const result = planUpdate(root, from, to);
  expect(problems(result)).toEqual([]);
  applyUpdate(root, result);
  expect(existsSync(join(root, "People"))).toBe(false);
  expect(read(root, "Free.md")).toBe("[^1]: [[Contacts/Ann]]\n[^2]: [a](Contacts/Ann.md)\n");
});

test("the rules for links in a body hold in a footnote, and a link that reaches nothing is no finding", () => {
  const findings = (body: string, more: object = {}) => {
    const moving = new Moving({
      ...base(more),
      "Tasks/A.md": note("A"),
      "Tasks/C.md": note("C"),
      "X/Same.md": "x\n",
      "Y/Same.md": "y\n",
      "Tasks/B.md": text("B", body),
    });
    const { results } = modelOf(moving.reading()).report;
    return results.map(({ path, code, rule_id }) => [path, code, rule_id].join(" "));
  };
  for (const at of ["", "[^1]: "]) {
    expect(findings(`${at}[[Nobody]]\n`)).toEqual([]);
    expect(findings(`${at}[[Same]]\n`)).toEqual(["Tasks/B.md invalid_note_link NL-19"]);
    expect(findings(`${at}[[../../Up]]\n`)).toEqual(["Tasks/B.md invalid_note_link NL-16"]);
    expect(findings(`${at}[a](%zz.md)\n`)).toEqual(["Tasks/B.md invalid_note_link NL-6"]);
    // A footnote counts for the notes that a type relates to (RHT-7, NL-39).
    expect(findings(`${at}[[A]]\n\n${at}[[C]]\n`, related({ max: 1 }))).toEqual(["Tasks/B.md invalid_relationship_instance RHT-31"]);
  }
});

test("an expansion over a relationship counts a footnote, and a refresh writes it (RHT-164)", () => {
  const query = {
    specification_version: LINE,
    note_types: ["task"],
    select: [{ kind: "field", field: "title", as: "title" }],
    where: { kind: "relationship", relationship: "related_to", count: { min: 1 } },
  };
  const marker = { id: "own", mode: "auto", state: "materialized", source: { kind: "query", column: "title", query }, render: { item: "- ${value}" } };
  const shown = (text: string) => `<!-- typedmark:expansion ${JSON.stringify(marker)} -->\n${text}<!-- /typedmark:expansion -->\n`;
  const moving = new Moving({ ...base(related({})), "Tasks/A.md": note("A"), "Tasks/B.md": text("B", "[^1]: [[A]]\n"), "Show.md": shown("") });
  expect(moving.findings()).toEqual(["expansion_drift Show.md"]);
  moving.apply(planRefresh(moving.reading(), {}));
  expect([moving.read("Show.md"), moving.findings()]).toEqual([shown("- B\n"), []]);
});

test("a reading of a note and a row of a task item have the links of a footnote (ITM-19)", () => {
  const moving = new Moving({ ...base(), "Tasks/A.md": note("A"), "Tasks/B.md": text("B", "- [ ] [^1]: [[A]]\n\n[^2]: [[A|a]]\n") });
  const model = modelOf(moving.reading());
  expect(readNote(model, "Tasks/B.md").links_out).toMatchObject([
    { raw: "[[A]]", path: "Tasks/A.md" },
    { raw: "[[A|a]]", path: "Tasks/A.md" },
  ]);
  const query = { specification_version: LINE, rows: "items", note_types: ["task"], select: [{ kind: "item", property: "links", as: "links" }] } as const;
  expect(evaluateQueryWithColumns(model, query as unknown as Descriptor).result.rows).toEqual([{ links: ["Tasks/A.md"] }]);
  expect(readNote(model, "Tasks/A.md").links_in).toMatchObject([{ path: "Tasks/B.md" }]);
});

test("a link of a footnote in a marker stays, and the plan names its note (ER-49)", () => {
  const marker = (source: object, item: string) =>
    `<!-- typedmark:expansion ${JSON.stringify({ id: "own", mode: "manual", state: "materialized", source, render: { item } })} -->`;
  const shown = `${marker({ kind: "self_field", field: "title" }, "[^1]: [[A]]")}\nx\n<!-- /typedmark:expansion -->\n`;
  // This one only looks like a marker.
  const text = `[^1]: ${marker({ kind: "note_field", note: "[[A]]", field: "title" }, "${value}")}\n`;
  const moving = new Moving({ ...base(), "Tasks/A.md": note("A"), "Shown.md": shown, "Text.md": text, "Code.md": "[^1]: `[[A]]`\n" });
  const plan = moving.edit({ path: "Tasks/A.md", set: {}, renameTo: "Tasks/New.md" });
  expect([plan.unresolved, plan.files.map(({ path }) => path), plan.notRewritten]).toEqual([[], ["Tasks/New.md"], ["Shown.md", "Text.md"]]);
});

test("a footnote with a link can be added, and an old one stays as it is (ER-45)", () => {
  const moving = new Moving({ ...base(), "Tasks/A.md": note("A"), "Tasks/B.md": text("B", "x[^2]\n\n[^1]: [[A]]\n\n## Log\n\ny\n") });
  const runtime = { instant: () => NOW, uuid: () => "" };
  moving.apply(planCapture(moving.reading(), { path: "Tasks/B.md", text: "[^2]: [[A]]", heading: "Log", runtime }));
  expect(bodyOf(moving, "Tasks/B.md")).toBe("x[^2]\n\n[^1]: [[A]]\n\n## Log\n\ny\n\n[^2]: [[A]]\n");
});
