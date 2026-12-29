import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { applyEdit } from "../src/folder-writes";
import { schemasIn, readingOf } from "../src/folder";
import { planEdit, type EditRequest } from "../src/edits";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = schemasIn(schemaDirectory);
const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const HEAD = "specification_version: 0.4.0\ndescription: D.\n";
const FILES: Record<string, string> = {
  "typedmark.md": `---\n${HEAD}name: items\nmandatory_tags: [all]\nnote_type_mappings:\n  - {kind: frontmatter_field, field: note_type}\n  - {kind: tag, tag: person, note_type: person}\n  - {kind: tag, tag: meeting, note_type: meeting}\nextensions: {typedmark:authoring: 0.1.0}\n---\n`,
  ".typedmark/schemas/person.md": `---\n${HEAD}storage: {folder_pattern: People}\nmandatory_tags: [person]\nrelationships:\n  belongs_to: {allowed_note_types: {}}\n  related_to: {allowed_note_types: {meeting: {}}}\nfrontmatter:\n  meetings: {type: list, items: {type: link, format: note_link, targets: [meeting]}, relationship_kind: related_to, inverse: attendees, default_value: []}\n---\n`,
  ".typedmark/schemas/meeting.md": `---\n${HEAD}storage: {folder_pattern: Meetings}\nmandatory_tags: [meeting]\nrelationships:\n  belongs_to: {allowed_note_types: {}}\n  related_to: {allowed_note_types: {person: {}}}\nfrontmatter:\n  attendees: {type: list, items: {type: link, format: note_link, targets: [person]}, relationship_kind: related_to, inverse: meetings, default_value: []}\n  topics: {type: list, items: {type: text}, nullable: true}\n  days: {type: list, items: {type: date}, default_value: ["2026-01-01"]}\n  sizes: {type: list, items: {type: number}, nullable: true}\n  fixed: {type: list, items: {type: text}, immutable: true, nullable: true}\n  rows: {type: list, items: {type: object, fields: {a: {type: integer}, b: {type: text, default_value: x}}}, nullable: true}\n  few: {type: list, items: {type: text}, max: 1, nullable: true}\n  place: {type: text, nullable: true}\n---\n`,
  "People/Ana.md": '---\nnote_type: person\ntags: [all, person]\naliases: [Annie]\nmeetings: ["[[Kickoff]]"]\n---\n',
  "People/Bob.md": "---\nnote_type: person\ntags: [all, person]\n---\n",
  "Meetings/Kickoff.md":
    '---\nnote_type: meeting\ntags:\n  # both of them\n  - all # collection\n  - \'meeting\'\n  - "2026"\nattendees: ["[[Ana]]"]\ntopics: [Budget]\nplace: Room 1\n---\nText.\n',
};
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "typedmark-items-"));
  roots.push(root);
  for (const [path, text] of Object.entries(FILES)) put(path, text);
});
function put(path: string, text: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const NOTE = "Meetings/Kickoff.md";
const text = (path = NOTE) => readFileSync(join(root, path), "utf8");
const plan = (items: EditRequest["items"], more: Partial<EditRequest> = {}) =>
  planEdit(readingOf(root, schemaDirectory, { registry }), { path: NOTE, items, ...more });
/** Write the plan, and give the frontmatter lines of the note. */
function done(items: EditRequest["items"], more: Partial<EditRequest> = {}, path = NOTE): string[] {
  const edit = plan(items, more);
  expect(edit.unresolved).toEqual([]);
  applyEdit(root, edit);
  return text(path)
    .split(/---\r?\n/u)[1]!
    .trimEnd()
    .split("\n");
}
const refused = (items: EditRequest["items"], more: Partial<EditRequest> = {}) => {
  const { unresolved, files } = plan(items, more);
  expect(files).toEqual([]);
  return unresolved.map(({ rule }) => rule);
};

test("an item goes to the end, and the others keep their text (MN-166, MN-169, MN-314)", () => {
  const before = text();
  done({ add: { tags: ["urgent", "client/acme"] } });
  expect(text()).toBe(before.replace('  - "2026"\n', '  - "2026"\n  - urgent\n  - client/acme\n'));
  done({ remove: { tags: ["urgent", "2026"] } });
  expect(text()).toBe(before.replace('  - "2026"\n', "  - client/acme\n"));
});

test("CRLF and a byte-order mark stay", () => {
  put(NOTE, `\ufeff${FILES[NOTE]!.replaceAll("\n", "\r\n")}`);
  const before = text();
  done({ add: { tags: ["urgent"] } });
  expect(text()).toBe(before.replace('  - "2026"\r\n', '  - "2026"\r\n  - urgent\r\n'));
});

test("a list starts from the effective value, and null is an empty list (MN-313)", () => {
  expect(done({ add: { days: ["2026-01-02"], sizes: [1.5] } })).toEqual(
    expect.arrayContaining(["days:", "  - 2026-01-01", "  - 2026-01-02", "sizes:", "  - 1.5"]),
  );
  put(NOTE, FILES[NOTE]!.replace("topics: [Budget]", "topics: null"));
  expect(done({ add: { topics: ["Plan"] } }).join("\n")).toContain("topics:\n  - Plan");
  expect(done({ remove: { topics: ["Plan"] } })).toContain("topics: []");
});

test("an item that changes nothing is named, and a plan of only such items writes nothing (MN-200, MN-304)", () => {
  const edit = plan({ add: { tags: ["all", "all"], topics: ["Budget"] }, remove: { topics: ["Nope"] } });
  expect(edit.noEffect).toEqual([
    { field: "tags", item: "all", action: "add" },
    { field: "topics", item: "Budget", action: "add" },
    { field: "topics", item: "Nope", action: "remove" },
  ]);
  expect([edit.files, edit.unresolved]).toEqual([[], []]);
  expect(plan({ add: { tags: ["new"] } }).noEffect).toBeUndefined();
  // An item that is given twice, in the same or another spelling, is added once.
  const twice = plan({ add: { tags: ["new", "new"], sizes: [2.5, "2.50"] } });
  expect(twice.noEffect).toMatchObject([{ field: "tags", item: "new", action: "add" }]);
});

test("items are compared as values of the field (MN-314, MN-315)", () => {
  put(NOTE, FILES[NOTE]!.replace("topics: [Budget]", 'topics: ["Cafe\u0301", A, A]\nsizes: [1, 2.50]\nrows: [{a: 1}, {a: 2, b: y}]'));
  expect(done({ remove: { topics: ["Caf\u00e9", "A"], sizes: [2.5], rows: [{ a: 1, b: "x" }] } })).toEqual(
    expect.arrayContaining(["topics: []", "sizes:", "  - 1", "rows:", "  - a: 2", "    b: y"]),
  );
  // A stored number in a list of texts is no text.
  put(NOTE, FILES[NOTE]!.replace("topics: [Budget]", "topics: [5]"));
  expect(plan({ remove: { topics: ["5"] } }).noEffect).toEqual([{ field: "topics", item: "5", action: "remove" }]);
});

test("two links to one note are one item, and the other side follows (ER-19, ER-20, ER-27)", () => {
  expect(plan({ add: { attendees: ["[[Annie]]", "[Ana](../People/Ana.md)"] } }).noEffect).toEqual([
    { field: "attendees", item: "[[Annie]]", action: "add" },
    { field: "attendees", item: "[Ana](../People/Ana.md)", action: "add" },
  ]);
  expect(plan({ add: { attendees: ["[[Bob]]", "[[People/Bob]]"] } }).noEffect).toEqual([{ field: "attendees", item: "[[People/Bob]]", action: "add" }]);
  // Another heading of the note is another place.
  expect(plan({ add: { attendees: ["[[Ana#Work]]"] } }).noEffect).toBeUndefined();
  done({ add: { attendees: ["[[Bob]]"] }, remove: { attendees: ["[[People/Ana]]"] } });
  expect(text()).toContain('attendees:\n  - "[[Bob]]"\n');
  expect(text("People/Bob.md")).toContain('meetings:\n  - "[[Kickoff]]"\n');
  expect(text("People/Ana.md")).toContain("meetings: []\n");
});

test("what cannot be one item of a list is refused", () => {
  expect(refused({ add: { place: ["Room 2"] } })).toEqual(["MN-311"]);
  expect(refused({ add: { nothing: ["x"] } })).toEqual(["MN-311"]);
  expect(refused({ remove: { tags: ["meeting"] } })).toEqual(["MN-168"]);
  expect(refused({ remove: { tags: ["all"] } })).toEqual(["MN-168"]);
  expect(refused({ add: { tags: ["a"] } }, { set: { tags: ["b"] } })).toEqual(["MN-317"]);
  expect(refused({ add: { tags: ["a"] } }, { set: { tags: undefined } })).toEqual(["MN-317"]);
  expect(refused({ add: { attendees: ["[[Ana]]"] }, remove: { attendees: ["[[Annie]]"] } })).toEqual(["MN-317"]);
  expect(refused({ add: { topics: [null] } })).toEqual(["MN-312"]);
  put(NOTE, FILES[NOTE]!.replace("topics: [Budget]", "topics: Budget\nfixed: [a]\nsizes: [0.12345678901234567890]"));
  expect(refused({ add: { topics: ["x"] } })).toEqual(["FDR-20"]);
  expect(refused({ add: { fixed: ["b"] } })).toEqual(["FDR-98"]);
  // The old decimal would lose digits.
  expect(refused({ add: { sizes: [2] } })).toEqual(["ER-1"]);
  put("Free.md", "---\na: [1]\n---\n");
  expect(refused({ add: { a: [2] } }, { path: "Free.md" })).toEqual(["ER-12"]);
});

test("a tag can change the type, and the items are read with the fields of the new one", () => {
  put("People/Kim.md", "---\ntags: [all, person]\n---\n");
  const moved = plan({ add: { tags: ["meeting"], topics: ["Budget"] }, remove: { tags: ["person"] } }, { path: "People/Kim.md" });
  expect(moved.unresolved).toEqual([]);
  expect(moved.files[0]!.content).toBe("---\ntags:\n  - all\n  - meeting\ntopics:\n  - Budget\n---\n");
  // The tag stays mandatory as long as the note keeps its type.
  expect(refused({ remove: { tags: ["person"] } }, { path: "People/Kim.md" })).toEqual(["MN-168"]);
});

test("another writer cannot lose an item: the older plan is refused (ER-14)", () => {
  const [one, two] = [plan({ add: { tags: ["one"] } }), plan({ add: { tags: ["two"] } })];
  applyEdit(root, one);
  expect(() => applyEdit(root, two)).toThrow("ER-14");
  done({ add: { tags: ["two"] } });
  expect(text()).toContain('  - "2026"\n  - one\n  - two\n');
});

async function run(...args: string[]) {
  const child = Bun.spawn(["bun", cli, ...args, "--schemas", schemaDirectory], { stdout: "pipe", stderr: "pipe" });
  const [out, error] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code: await child.exited, error: error.trim(), ...(out ? { answer: JSON.parse(out) } : {}) };
}
const SLOW = 60_000;

test(
  "--add and --remove take one item each, without quotes for a text or a link",
  async () => {
    const edit = await run(
      "edit",
      root,
      NOTE,
      "--add",
      "tags=urgent",
      "--add",
      "tags=2027",
      "--add",
      "attendees=[[Bob]]",
      "--remove",
      "topics=Budget",
      "--add",
      "rows={a: 3}",
      "--write",
    );
    expect(edit).toMatchObject({ code: 0, answer: { unresolved: [], written: true, inverse: [{ path: "People/Bob.md", field: "meetings" }] } });
    expect(text()).toContain('  - urgent\n  - "2027"\n');
    expect(text()).toContain('attendees:\n  - "[[Ana]]"\n  - "[[Bob]]"\ntopics: []\n');
    expect(text()).toContain("rows:\n  - a: 3\n");
    // A value that breaks the type is written, and shown.
    const long = await run("rename", root, NOTE, "Meetings/Start.md", "--add", "few=one", "--add", "few=two");
    expect(long.answer).toMatchObject({ unresolved: [], written: false, moves: [{ to: "Meetings/Start.md" }], findings: [{ rule: "FDR-192", field: "few" }] });
  },
  SLOW,
);

test(
  "a wrong item ends the command before anything is written",
  async () => {
    expect(await run("edit", root, NOTE, "--add", "tags")).toEqual({ code: 2, error: "--add tags needs an item: --add tags=<item>" });
    expect(await run("edit", root, NOTE, "--add", "days=[")).toMatchObject({ code: 2, error: expect.stringContaining("--add days:") });
    expect(await run("edit", root, NOTE, "--add", "tags=")).toMatchObject({ code: 1, answer: { unresolved: [{ rule: "MN-312" }], written: false } });
  },
  SLOW,
);
