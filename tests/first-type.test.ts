import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { applyRetype } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { planRetype, type RetypeOptions } from "../src/retype";

const roots: string[] = [];
const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const TYPES: Record<string, string> = {
  meeting: `storage: {folder_pattern: Meetings, note_name_pattern: "{title}"}
mandatory_tags: [type/meeting]
frontmatter:
  updated_at: {type: datetime, nullable: true}
  held_on: {type: date, nullable: false}
  kind: {type: text, const_value: call, nullable: true}
  actions: {type: list, items: {type: link, format: note_link, targets: [action]}, default_value: [], relationship_kind: contains, inverse: meeting}
headings: {required_h2: [Agenda, Decisions], optional_h2: [Notes]}`,
  action: `storage: {folder_pattern: Actions, note_name_pattern: "{title}"}
frontmatter:
  status: {type: text, allowed_values: [open, done], nullable: false, default_value: open}
  meeting: {type: link, format: note_link, targets: [meeting], nullable: true, default_value: null, relationship_kind: belongs_to, inverse: actions}
headings: {optional_h2: [Notes], allow_other_h2: false}`,
  page: `storage: {folder_pattern: Pages, note_name_pattern: "{title}"}
headings: {require_h1_title: true}`,
};
const RELATIONS: Record<string, string> = {
  meeting: "relationships: {belongs_to: {allowed_note_types: {}}, related_to: {allowed_note_types: {}}, contains: {allowed_note_types: {action: {}}}}",
  action: "relationships: {belongs_to: {allowed_note_types: {meeting: {max: 1}}}, related_to: {allowed_note_types: {}}}",
};

function collection(notes: Record<string, string>, config = "") {
  const root = mkdtempSync(join(tmpdir(), "typedmark-first-"));
  roots.push(root);
  const files: Record<string, string> = {
    "typedmark.md": `---\nspecification_version: 0.4.0\nname: first\ndescription: First types.\n${config}---\n`,
    ...Object.fromEntries(
      Object.entries(TYPES).map(([name, body]) => [
        `.typedmark/schemas/${name}.md`,
        `---\nspecification_version: 0.4.0\ndescription: ${name}.\n${RELATIONS[name] ? `${RELATIONS[name]}\n` : ""}${body}\n---\n`,
      ]),
    ),
    ...notes,
  };
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}
const plan = (root: string, path: string, to: string, options: RetypeOptions = {}) => planRetype(readingOf(root, schemaDirectory), path, to, options);
const text = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const errors = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.filter(({ severity }) => severity === "error");

test("a note without a type gets its first one, and keeps its own text", () => {
  const note =
    '---\n# From my old tool\nheld_on: "2026-11-02"   # a Monday\nproject: Launch\n---\r\n\r\nIntro.\n\n## Decisions\n\nGo.\n\n## Loose ends\n\nOne.\n';
  const root = collection({ "Inbox/Kickoff.md": note, "Diary.md": "See [[Inbox/Kickoff|the start]] and [k](Inbox/Kickoff.md).\n" });
  const first = plan(root, "Inbox/Kickoff.md", "meeting");
  expect(first.unresolved).toEqual([]);
  expect(first).toMatchObject({ from: "", to: "meeting", targetPath: "Meetings/Kickoff.md", addedTags: ["type/meeting"], addedHeadings: ["Agenda"] });
  expect(first).toMatchObject({ carried: ["held_on"], undeclared: ["project"], preservedFields: [], preservedSections: [] });
  // A preview writes nothing.
  expect(text(root, "Inbox/Kickoff.md")).toBe(note);
  applyRetype(root, first);
  const written = text(root, "Meetings/Kickoff.md");
  expect(written).toContain('# From my old tool\nheld_on: "2026-11-02"   # a Monday\n');
  expect(written).toContain("project: Launch\n");
  expect(written).toContain("Intro.\n\n## Agenda");
  expect(written.indexOf("## Agenda")).toBeLessThan(written.indexOf("## Decisions"));
  expect(written).toEndWith("## Decisions\n\nGo.\n\n## Loose ends\n\nOne.\n");
  expect(existsSync(join(root, "Inbox/Kickoff.md"))).toBe(false);
  expect(text(root, "Diary.md")).toBe("See [[Meetings/Kickoff|the start]] and [k](Meetings/Kickoff.md).\n");
  expect(errors(root)).toEqual([]);
});

test("a note without frontmatter gets some, behind its byte-order mark", () => {
  const root = collection({ "Ideas.md": "\uFEFFJust text.\r\n" });
  const first = plan(root, "Ideas.md", "page");
  applyRetype(root, first);
  expect(text(root, "Pages/Ideas.md")).toBe("\uFEFF---\r\nnote_type: page\r\n---\r\n# Ideas\r\n\r\nJust text.\r\n");
  expect(errors(root)).toEqual([]);
});

test("nothing is written while the note would not conform, and the answer says what it needs", () => {
  const root = collection({ "Kickoff.md": "Text.\n", "Todo.md": "---\nstatus: later\n---\n\n## Private\n\nX\n" });
  const needs = plan(root, "Kickoff.md", "meeting");
  expect(needs.unresolved.map(({ message }) => message).join("\n")).toContain("held_on");
  expect(needs.edit).toBeUndefined();
  expect(() => applyRetype(root, needs)).toThrow();
  const wrong = plan(root, "Todo.md", "action")
    .unresolved.map(({ message }) => message)
    .join("\n");
  expect(wrong).toContain("status");
  expect(wrong).toContain("Private");
  expect(plan(root, "Kickoff.md", "meeting", { values: { held_on: "2026-11-02" } }).unresolved).toEqual([]);
});

test("a field of the note can become another one", () => {
  const root = collection({ "Kickoff.md": "---\ndate: 2026-11-02\nnote: x\n---\n" });
  const first = plan(root, "Kickoff.md", "meeting", { map: { date: "held_on" } });
  expect(first.carried).toEqual(["date -> held_on"]);
  applyRetype(root, first);
  expect(text(root, "Meetings/Kickoff.md")).toMatch(/held_on: 2026-11-02\n/u);
  expect(text(root, "Meetings/Kickoff.md")).not.toMatch(/^date:/mu);
  const refused = (map: Record<string, string>, values = {}) => {
    const other = collection({ "Kickoff.md": "---\ndate: 2026-11-02\nheld_on: 2026-11-03\n---\n" });
    return plan(other, "Kickoff.md", "meeting", { map, values }).unresolved.map(({ rule }) => rule);
  };
  expect(refused({ day: "held_on" })).toEqual(["RT-2"]);
  expect(refused({ date: "nowhere" })).toEqual(["RT-2"]);
  expect(refused({ date: "held_on" })).toEqual(["RT-2"]);
  expect(refused({ date: "held_on" }, { held_on: "2026-11-04" })).toEqual(["RT-2"]);
});

test("a note comes in line with the type that it has, and a second time changes nothing", () => {
  const note = "---\nnote_type: meeting\nheld_on: 2026-11-02\nupdated_at: 2020-01-01T00:00:00Z\nkind: visit\ntags: [work]\n---\n\n## Decisions\n\nGo.\n";
  const root = collection({ "Inbox/Kickoff.md": note });
  const own = plan(root, "Inbox/Kickoff.md", "meeting");
  expect(own.unresolved).toEqual([]);
  expect(own).toMatchObject({
    from: "meeting",
    targetPath: "Meetings/Kickoff.md",
    addedTags: ["type/meeting"],
    addedHeadings: ["Agenda"],
    completed: ["kind", "updated_at"],
  });
  applyRetype(root, own);
  const written = text(root, "Meetings/Kickoff.md");
  expect(written).toContain("kind: call\n");
  expect(written).not.toContain("2020-01-01");
  expect(errors(root)).toEqual([]);
  const again = plan(root, "Meetings/Kickoff.md", "meeting");
  expect(again.unresolved).toEqual([]);
  expect(again.edit!.files).toEqual([]);
  expect(again).toMatchObject({ completed: [], addedTags: [], addedHeadings: [], moves: [] });
});

test("the headings go above a preservation block", () => {
  const block = "```typedmark-preserved\n- from: action\n  fields:\n    status: done\n```\n";
  const root = collection({ "Meetings/K.md": `---\nnote_type: meeting\nheld_on: 2026-11-02\ntags: [type/meeting]\n---\n\n## Agenda\n\nA\n\n${block}` });
  applyRetype(root, plan(root, "Meetings/K.md", "meeting"));
  expect(text(root, "Meetings/K.md")).toEndWith(`## Agenda\n\nA\n\n## Decisions\n\n${block}`);
});

test("the other side of its links follows, in both directions", () => {
  const root = collection({
    "Meetings/Kickoff.md":
      "---\nnote_type: meeting\nheld_on: 2026-11-02\ntags: [type/meeting]\nactions:\n  - '[[Book a room]]'\n---\n\n## Agenda\n\n## Decisions\n",
    "Meetings/Review.md": "---\nnote_type: meeting\nheld_on: 2026-11-03\ntags: [type/meeting]\n---\n\n## Agenda\n\n## Decisions\n",
    "Book a room.md": "Soon.\n",
    "Send the offer.md": '---\nmeeting: "[[Review]]"\n---\n',
  });
  applyRetype(root, plan(root, "Book a room.md", "action"));
  expect(text(root, "Actions/Book a room.md")).toContain('meeting: "[[Kickoff]]"');
  const second = plan(root, "Send the offer.md", "action");
  expect(second.inverse).toEqual([{ path: "Meetings/Review.md", field: "actions", added: ["[[Send the offer]]"], removed: [] }]);
  applyRetype(root, second);
  expect(text(root, "Meetings/Review.md")).toContain("[[Send the offer]]");
  expect(validateCollection({ collectionRoot: root, schemaDirectory }).results.filter(({ code }) => code === "inverse_mismatch")).toEqual([]);
});

test("a type that comes from the folder is stored only when the note leaves the folder", () => {
  const config =
    "note_type_mappings:\n  - {kind: frontmatter_field, field: note_type}\n  - {kind: folder, folder: Meetings/, note_type: meeting}\n  - {kind: folder, folder: Old/, note_type: meeting}\n";
  const root = collection({ "Meetings/A.md": "---\nheld_on: 2026-11-02\n---\n", "Old/B.md": "---\nheld_on: 2026-11-02\n---\n" }, config);
  applyRetype(root, plan(root, "Meetings/A.md", "meeting"));
  expect(text(root, "Meetings/A.md")).not.toContain("note_type");
  applyRetype(root, plan(root, "Old/B.md", "meeting"));
  expect(text(root, "Meetings/B.md")).not.toContain("note_type");
  expect(errors(root)).toEqual([]);
});

test("a taken place, a broken note, and a mapping that gives another type stop the plan", () => {
  const root = collection({
    "Pages/A.md": "---\nnote_type: page\n---\n# A\n",
    "A.md": "Text.\n",
    "Broken.md": "---\na: [\n---\n",
    "Folder/C.md": "Text.\n",
  });
  expect(plan(root, "A.md", "page").unresolved).toMatchObject([{ rule: "ER-14" }]);
  expect(plan(root, "Broken.md", "page").unresolved).toMatchObject([{ rule: "ER-1" }]);
  expect(plan(root, "Missing.md", "page").unresolved).toMatchObject([{ rule: "RT-1" }]);
  writeFileSync(
    join(root, "typedmark.md"),
    text(root, "typedmark.md").replace("description:", "note_type_mappings: [{kind: folder, folder: Folder/, note_type: action}]\ndescription:"),
  );
  expect(plan(root, "Folder/C.md", "page").unresolved).toMatchObject([{ rule: "CM-72" }]);
  expect(plan(root, "A.md", "meeting", { values: { held_on: "2026-11-02" } }).unresolved).toMatchObject([{ rule: "CM-72" }]);
});

const EXTENSIONS = "extensions:\n  typedmark:authoring: 0.1.0\n  typedmark:expressions: 0.1.0\n  typedmark:reuse: 0.1.0\n";
const type = (body: string) => ({ ".typedmark/schemas/card.md": `---\nspecification_version: 0.4.0\ndescription: Card.\n${body}\n---\n` });
const CARD = 'storage: {folder_pattern: Cards, note_name_pattern: "{title}"}\nfrontmatter:\n';
const rules = ({ unresolved }: { unresolved: Array<{ rule: string }> }) => unresolved.map(({ rule }) => rule);

test("a new name keeps the digits, the quotes, and the comments of a value, and two fields can swap", () => {
  const fields = "  cost: {type: number, nullable: true}\n  a: {type: text, nullable: true}\n  b: {type: text, nullable: true}";
  const own = "---\n# agreed with Ana\nprice: 1.2345678901234567890123 # net\na: 'x'   # one\nb: \"y\"\n---\nText.\n";
  const root = collection({ ...type(CARD + fields), "A.md": own });
  const change = plan(root, "A.md", "card", { map: { price: "cost", a: "b", b: "a" } });
  expect(change.unresolved).toEqual([]);
  expect(change.carried).toEqual(["price -> cost", "a -> b", "b -> a"]);
  expect(change.content).toBe(own.replace("price:", "cost:").replace("a: 'x'", "b: 'x'").replace('b: "y"', 'a: "y"\nnote_type: card'));
  expect(rules(plan(root, "A.md", "card", { map: { price: "note_type" } }))).toEqual(["RT-2"]);
  expect(rules(plan(root, "A.md", "card", { map: { a: "b" } }))).toEqual(["RT-2"]);
  // The place of the new name is free, or a null without a comment.
  const target = (line: string) => collection({ ...type(CARD + fields), "A.md": `---\n${line}\na: x\n---\n` });
  expect(plan(target("b:"), "A.md", "card", { map: { a: "b" } }).content).toBe("---\nb: x\nnote_type: card\n---\n");
  for (const line of ["b: null # ask Ana", "# ask Ana\nb:", "b: 'x'"]) expect(rules(plan(target(line), "A.md", "card", { map: { a: "b" } }))).toEqual(["RT-2"]);
});

test("a title that gets another name gives its place back to the name of the note", () => {
  const root = collection({ ...type(`${CARD}  a: {type: text, nullable: true}\nheadings: {require_h1_title: true}`), "K.md": "---\ntitle: Big One\n---\n" });
  const change = plan(root, "K.md", "card", { map: { title: "a" } });
  expect(change).toMatchObject({ unresolved: [], targetPath: "Cards/K.md", content: "---\na: Big One\nnote_type: card\n---\n# K\n" });
});

test("no value of the note gives way to one of the type", () => {
  const fields =
    "  kind: {type: text, const_value: call, nullable: true}\n  s: {type: text, default_value: open}\n  t: {type: text, default_value: open}\n  d: {type: date, nullable: true}\n  year: {type: text, nullable: true, from_date: {field: d, part: YYYY}}";
  const own = "---\nkind: a visit\ns: null # ask Ana\nt:\nd: 2020-02-03\nyear: a good one\n---\n";
  const root = collection({ ...type(CARD + fields), "A.md": own, "B.md": "---\nt:\nd: 2020-02-03\nyear: 2020\n---\n" }, EXTENSIONS);
  const stopped = plan(root, "A.md", "card");
  expect(rules(stopped).sort()).toEqual(["FDR-213", "FDR-233", "MN-99"]);
  expect(stopped.content).toBeUndefined();
  const change = plan(root, "B.md", "card");
  expect(change).toMatchObject({ unresolved: [], completed: ["t", "year"], carried: ["d", "year"] });
  expect(change.content).not.toContain("t:\n");
  const other = (own: string) =>
    plan(collection({ ...type(`${CARD + fields}\n  updated_at: {type: datetime, nullable: true}`), "A.md": `---\n${own}\n---\n` }, EXTENSIONS), "A.md", "card");
  expect(rules(other("updated_at: after the move"))).toContain("MN-303");
  expect(rules(other("d: 2020-02-03\nyear:\n  - '2020' # mine"))).toContain("FDR-233");
  expect(other("updated_at: 2020-01-01").unresolved).toEqual([]);
  expect(rules(other("t: &n null\nother: *n"))).toEqual(["ER-1"]);
});

test("a title that comes from the name stays the same when the name gets more parts", () => {
  const dated = 'storage: {folder_pattern: Cards, note_name_pattern: "{day} - {title}"}\nfrontmatter:\n  day: {type: date, nullable: false}';
  const own = "---\nday: 2026-11-02\n---\n";
  const root = collection({ ...type(dated), "Kickoff.md": own, "2026-11-02 - Review.md": own });
  for (const [from, title] of [
    ["Kickoff.md", "Kickoff"],
    ["2026-11-02 - Review.md", "Review"],
  ] as const) {
    const change = plan(root, from, "card");
    expect(change).toMatchObject({ unresolved: [], targetPath: `Cards/2026-11-02 - ${title}.md`, completed: ["title"] });
    expect(change.content).toContain(`title: ${title}\n`);
  }
  const both = dated.replace('{day} - {title}"', '{day} - {title}", note_name_prefix: {pattern: "T "}, note_name_suffix: {pattern: " (L)"}');
  const other = collection({ ...type(both), "2026-11-02 - Call.md": own, "2026-11-02 -  Review (L).md": own });
  expect(plan(other, "2026-11-02 - Call.md", "card").targetPath).toBe("Cards/T 2026-11-02 - Call (L).md");
  expect(plan(other, "2026-11-02 -  Review (L).md", "card").targetPath).toBe("Cards/T 2026-11-02 - Review (L).md");
});

test("headings go to a note that ends with its frontmatter, and stay apart from a block with other line ends", () => {
  const root = collection({
    ...type(`${CARD}  a: {type: text, nullable: true}\nheadings: {required_h2: [One]}`),
    "A.md": "---\na: x\n---",
    "B.md": "x\r\n\r\n```typedmark-preserved\r\n- from: a\r\n  fields: {x: 1}\r\n```\r\n",
  });
  expect(plan(root, "A.md", "card").content).toBe("---\na: x\nnote_type: card\n---\n## One\n");
  expect(plan(root, "B.md", "card").content).toContain("x\r\n\r\n## One\r\n\r\n```typedmark-preserved");
});

test("the folder of a note without a type stays, and its files are named", () => {
  const root = collection({
    ...type('storage: {folder_pattern: Cards, note_name_pattern: "{title}", note_folder: required}'),
    "Health/Health.md": "Map.\n",
    "Health/One.md": "1\n",
    "Health/scan.pdf": "p",
  });
  const change = plan(root, "Health/Health.md", "card");
  expect(change).toMatchObject({ unresolved: [], targetPath: "Cards/Health/Health.md", carriedFiles: [], leftBehind: ["Health/One.md", "Health/scan.pdf"] });
  expect(change.moves).toHaveLength(1);
});

test("nobody can accept an error that the link back brings to another note (ER-26)", () => {
  const meeting = TYPES.meeting!.replace("{type: date, nullable: false}", "{type: date, nullable: true}");
  const root = collection(
    {
      ".typedmark/schemas/meeting.md": `---\nspecification_version: 0.4.0\ndescription: Meeting.\n${RELATIONS.meeting}\n${meeting}\nconditions:\n  - {when: {actions: {exists: true}}, then: {require: [held_on]}}\n---\n`,
      "Meetings/K.md": "---\nnote_type: meeting\nkind: call\ntags: [type/meeting]\n---\n## Agenda\n\n## Decisions\n",
      "D.md": '---\nmeeting: "[[K]]"\n---\n',
    },
    EXTENSIONS,
  );
  expect(errors(root)).toEqual([]);
  for (const accept of [[], ["Meetings/K.md"]]) expect(rules(plan(root, "D.md", "action", { accept }))).toContain("ER-26");
});

test("a note that waited for this one does not stop its first type", () => {
  const root = collection({
    ...type(
      'storage: {folder_pattern: "{up:folder}/Cards", note_name_pattern: "{title}"}\nfrontmatter:\n  up: {type: link, format: note_link, nullable: true}',
    ),
    "Loose/C.md": '---\nnote_type: card\nup: "[[Home]]"\n---\n',
    "Home.md": "Text.\n",
  });
  expect(errors(root).map(({ code }) => code)).toEqual(["path"]);
  const change = plan(root, "Home.md", "page");
  expect(change.unresolved).toEqual([]);
  expect(change.affected.every(({ stops }) => !stops)).toBe(true);
});

test("a note without a place gets it with the link back to the note that has a type now (ER-12)", () => {
  const action = `${TYPES.action!.replace("folder_pattern: Actions", 'folder_pattern: "{meeting:folder}/Actions"')}`;
  const root = collection({
    ".typedmark/schemas/action.md": `---\nspecification_version: 0.4.0\ndescription: Action.\n${RELATIONS.action}\n${action}\n---\n`,
    "Loose/Call.md": "---\nnote_type: action\n---\n",
    "K.md": '---\nheld_on: 2026-11-02\nactions: ["[[Call]]"]\n---\n',
  });
  const change = plan(root, "K.md", "meeting");
  expect(change.unresolved).toEqual([]);
  expect(change.moves).toContainEqual({ from: "Loose/Call.md", to: "Meetings/Actions/Call.md" });
  applyRetype(root, change);
  expect(errors(root)).toEqual([]);
});
