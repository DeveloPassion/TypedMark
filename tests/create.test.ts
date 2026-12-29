import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { applyCreate } from "../src/folder-writes";
import { validateCollection, readingOf } from "../src/folder";
import { planCreate, type CreateRequest } from "../src/create";
import { instantiateSystem } from "../src/system";
import { regionDigest } from "../src/template-drift";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Data = Record<string, unknown>;
function folder() {
  const root = mkdtempSync(join(tmpdir(), "typedmark-create-"));
  roots.push(root);
  return root;
}
const markdown = (data: Data, body = "") => `---\n${stringify(data, { version: "1.2" })}---\n${body}`;
function write(root: string, path: string, content: string | Data) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), typeof content === "string" ? content : markdown(content));
}
const read = (root: string, path: string) => readFileSync(join(root, path), "utf8");
const link = (targets: string[], extra: Data = {}) => ({ type: "link", format: "note_link", targets, ...extra });
const list = (targets: string[], extra: Data = {}) => ({ type: "list", items: link(targets), default_value: [], ...extra });
const allowed = (...types: string[]) => ({ allowed_note_types: Object.fromEntries(types.map((type) => [type, {}])) });
const version = { specification_version: "0.4.0" };
const titled = (folder_pattern: string) => ({ folder_pattern, note_name_pattern: "{title}" });
const nothing = { belongs_to: allowed(), related_to: allowed() };

interface Options {
  config?: Data;
  types?: Record<string, Data>;
  templates?: Record<string, string>;
}
/** Projects list their tasks and tasks name one project, beside the types and templates of a test. */
function collection(notes: Record<string, string | Data>, { config = {}, types = {}, templates = {} }: Options = {}) {
  const root = folder();
  write(root, "typedmark.md", { ...version, name: "create", description: "Creation.", ...config });
  const all: Record<string, Data> = {
    project: {
      storage: titled("Projects"),
      relationships: { ...nothing, contains: allowed("task") },
      frontmatter: { tasks: list(["task"], { relationship_kind: "contains", inverse: "project" }), updated_at: { type: "datetime", nullable: true } },
    },
    task: {
      storage: titled("Tasks"),
      relationships: { ...nothing, belongs_to: allowed("project") },
      frontmatter: { title: { type: "text" }, project: link(["project"], { relationship_kind: "belongs_to", inverse: "tasks", nullable: true }) },
    },
    ...types,
  };
  for (const [type, schema] of Object.entries(all)) write(root, `.typedmark/schemas/${type}.md`, { ...version, description: "A type.", ...schema });
  for (const [path, text] of Object.entries(templates)) write(root, `.typedmark/templates/${path}`, text);
  for (const [path, content] of Object.entries(notes)) write(root, path, content);
  return root;
}
const runtime = { instant: () => "2027-01-02T10:00:00Z", uuid: () => "00000000-0000-4000-8000-000000000000" };
const plan = (root: string, noteType: string, values: Data = {}, extra: Partial<CreateRequest> = {}) =>
  planCreate(readingOf(root, schemaDirectory), { noteType, values, runtime, ...extra });
function create(root: string, noteType: string, values: Data = {}, extra: Partial<CreateRequest> = {}) {
  const planned = plan(root, noteType, values, extra);
  expect(planned.unresolved).toEqual([]);
  applyCreate(root, planned);
  expect(read(root, planned.path!)).toBe(planned.content!);
  return planned;
}
/** Nothing is written, and the plan says why. */
function refused(root: string, noteType: string, values: Data = {}, extra: Partial<CreateRequest> = {}) {
  const planned = plan(root, noteType, values, extra);
  expect(planned.unresolved).not.toEqual([]);
  expect(planned.edit).toBeUndefined();
  expect(() => applyCreate(root, planned)).toThrow("ER-34");
  return planned;
}
const rules = (planned: { unresolved: Array<{ rule: string }> }) => planned.unresolved.map(({ rule }) => rule);
const results = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory }).results.map(({ code, path }) => `${code}:${path}`);
const project = (title: string, extra: Data = {}) => ({ note_type: "project", title, ...extra });

test("a note gets its path, its defaults, and the other side of its links (ER-28, ER-30)", () => {
  const root = collection({ "Projects/P.md": project("P", { updated_at: "2020-01-01T00:00:00Z" }) });
  const planned = create(root, "task", { project: "[[P]]", title: "Write" });
  expect(planned.path).toBe("Tasks/Write.md");
  expect(planned.content).toBe('---\nnote_type: task\ntitle: Write\nproject: "[[P]]"\n---\n');
  expect(planned.edit!.inverse).toEqual([{ path: "Projects/P.md", field: "tasks", added: ["[[Write]]"], removed: [] }]);
  expect(planned.edit!.completed).toEqual([{ path: "Projects/P.md", fields: ["updated_at"] }]);
  expect(planned.findings).toEqual([]);
  expect(results(root)).toEqual([]);
});

test("a given title that differs from the name is stored (ER-28)", () => {
  const root = collection({}, { types: { idea: { storage: { folder_pattern: "", note_name_pattern: "{title:safe}" }, relationships: nothing } } });
  const planned = create(root, "idea", { title: "A/B testing: now?" });
  expect(planned.path).toBe("A-B testing - now.md");
  expect(planned.content).toContain('title: "A/B testing: now?"');
  expect(results(root)).toEqual([]);
});

test("a free name is asked for, and gives the title (NTS-150, NTS-192)", () => {
  const free = { storage: { folder_pattern: "Notes", note_name_regex: "[A-Z].*" }, relationships: nothing, frontmatter: { title: { type: "text" } } };
  const root = collection({}, { types: { free } });
  const asked = refused(root, "free");
  expect(asked.needs).toEqual({ name: { message: "A new free needs a name", regex: "[A-Z].*" }, fields: [] });
  expect(rules(asked)).toEqual(["NTS-150"]);
  expect(rules(refused(root, "free", {}, { name: "lower" }))).toEqual(["NTS-182"]);
  expect(rules(refused(root, "free", {}, { name: "A/B" }))).toEqual(["NTS-180"]);
  expect(create(root, "free", {}, { name: "Mine" }).content).toContain("title: Mine\n");
  expect(create(root, "free", { title: "Other" }, { name: "Second" }).content).toContain("title: Other\n");
  expect(results(root)).toEqual([]);
  expect(rules(refused(root, "task", { title: "T" }, { name: "T" }))).toEqual(["NTS-148"]);
});

test("needs names each value to give, inputs first and in their order (NTS-196, NTS-197, ER-34)", () => {
  const visit: Data = {
    storage: { folder_pattern: "Visits", note_name_pattern: "{day} - {title}" },
    relationships: { ...nothing, related_to: { allowed_note_types: { project: { min: 1 } } } },
    inputs: ["day", "mood", "title"],
    frontmatter: {
      kind: { type: "text", allowed_values: ["short", "long"], description: "How long it takes." },
      title: { type: "text" },
      mood: { type: "text", nullable: true, label: "Mood" },
      day: { type: "date" },
      about: { type: "list", items: link(["project"]), default_value: [], relationship_kind: "related_to" },
    },
  };
  const root = collection({ "Projects/P.md": project("P") }, { types: { visit } });
  const asked = refused(root, "visit");
  expect(asked.path).toBeUndefined();
  expect(asked.needs.fields).toEqual([
    { field: "day", required: true, input: true, type: "date", rule: "NTS-130", message: "The path of the note reads day" },
    { field: "mood", required: false, input: true, type: "text", label: "Mood" },
    { field: "title", required: true, input: true, type: "text", rule: "NTS-130", message: "The path of the note reads title" },
    {
      field: "kind",
      required: true,
      input: false,
      type: "text",
      rule: "MN-99",
      message: "kind needs a value",
      description: "How long it takes.",
      allowed_values: ["short", "long"],
    },
    {
      field: "about",
      required: true,
      input: false,
      type: "list of link",
      rule: "RHT-31",
      message: "related_to target project has 0 resolved instances",
      format: "note_link",
      targets: ["project"],
    },
  ]);
  // The path is known now. A wrong value is a need too, with what is wrong (ER-34).
  const next = refused(root, "visit", { day: "2027-01-02", title: "First", kind: "odd" });
  expect(next.path).toBe("Visits/2027-01-02 - First.md");
  expect(next.needs.fields.filter(({ required }) => required).map(({ field }) => field)).toEqual(["kind", "about"]);
  expect(next.needs.fields.find(({ field }) => field === "kind")).toMatchObject({ rule: "FDR-198", message: 'kind is "odd"; allowed: short, long' });
  expect(next.unresolved.filter(({ message }) => message.includes("kind"))).toHaveLength(1);
  const last = create(root, "visit", { day: "2027-01-02", title: "First", kind: "long", about: ["[[P]]"] });
  expect(last.needs.fields.map(({ field, required }) => [field, required])).toEqual([["mood", false]]);
  expect(results(root)).toEqual([]);
});

test("a request that cannot be planned is refused with the rule", () => {
  const root = collection({}, { types: { base: { abstract: true, relationships: nothing } }, config: { extensions: { "typedmark:reuse": "0.1.0" } } });
  expect(rules(refused(root, "nobody"))).toEqual(["CM-114"]);
  expect(rules(refused(root, "base"))).toEqual(["CM-114"]);
  expect(rules(refused(root, "task", { title: "T", colour: "red" }))).toEqual(["MN-111"]);
  expect(rules(refused(root, "task", { title: "T", note_type: "project" }))).toEqual(["MN-40"]);
  expect(rules(refused(root, "task", { title: "T", template_regions: {} }))).toEqual(["RHT-201"]);
  write(root, ".typedmark/schemas/later.md", { specification_version: "0.9.0", description: "Later.", storage: titled(""), relationships: nothing });
  expect(rules(refused(root, "later", { title: "T" }))).toEqual(["FND-92"]);
  write(root, "typedmark.md", { ...version, name: 3 });
  expect(rules(refused(root, "task", { title: "T" }))).toEqual(["ER-34"]);
});

test("a note at the path is the answer, and nothing is written (NTS-152)", () => {
  const day = {
    storage: { folder_pattern: "Days/{day:YYYY}", note_name_pattern: "{day}" },
    relationships: nothing,
    frontmatter: { day: { type: "date", generated: "now", unique: "collection" }, plan: { type: "text" } },
  };
  const root = collection({}, { types: { day } });
  const first = create(root, "day", { plan: "Rest" });
  expect(first.path).toBe("Days/2027/2027-01-02.md");
  const again = refused(root, "day");
  expect(again).toMatchObject({ path: "Days/2027/2027-01-02.md", exists: "Days/2027/2027-01-02.md" });
  expect(rules(again)).toEqual(["NTS-152"]);
  // Another day has the same path only when the date is the same.
  create(root, "day", { plan: "Work", day: "2027-01-03" });
  expect(results(root)).toEqual([]);
});

test("a plan does not write over a file that came after it (ER-14)", () => {
  const root = collection({ "Projects/P.md": project("P") });
  const planned = plan(root, "task", { title: "T", project: "[[P]]" });
  write(root, "Tasks/T.md", "Mine.\n");
  expect(() => applyCreate(root, planned)).toThrow("taken");
  expect(read(root, "Tasks/T.md")).toBe("Mine.\n");
  expect(read(root, "Projects/P.md")).not.toContain("[[T]]");
  // The other side is checked too.
  rmSync(join(root, "Tasks/T.md"));
  write(root, "Projects/P.md", project("P", { updated_at: null }));
  expect(() => applyCreate(root, planned)).toThrow("changed");
  expect(existsSync(join(root, "Tasks/T.md"))).toBe(false);
});

test("places that cannot hold the note are refused", () => {
  const types = Object.fromEntries(
    Object.entries({ excluded: "Drafts", meta: ".typedmark", file: "Board.txt" }).map(([type, place]) => [
      type,
      { storage: titled(place), relationships: nothing },
    ]),
  );
  const root = collection({ "Board.txt": "x" }, { types, config: { exclude_paths: ["Drafts/**"] } });
  expect(refused(root, "excluded", { title: "A" }).unresolved[0]!.message).toContain("the collection excludes this path");
  expect(refused(root, "meta", { title: "A" }).unresolved[0]!.message).toContain("does not hold notes");
  expect(refused(root, "file", { title: "A" }).unresolved[0]!.message).toContain("Board.txt is a file");
  if (process.platform === "win32") expect(refused(root, "task", { title: "What?" }).unresolved[0]!.message).toContain("Windows does not keep this name");
  expect(rules(refused(root, "task", { title: "A/B" }))).toEqual(["NTS-133"]);
  mkdirSync(join(root, "Tasks/Folder.md"), { recursive: true });
  expect(refused(root, "task", { title: "Folder" }).unresolved[0]!.message).toContain("taken");
});

test("names on the disk in another case or another Unicode form are found", () => {
  const decomposed = "Café".normalize("NFD");
  const root = collection({ [`Tasks/${decomposed}.md`]: { note_type: "task", title: "Café" } });
  expect(refused(root, "task", { title: "Café" }).exists).toBe("Tasks/Café.md");
  if (process.platform === "win32") expect(refused(root, "task", { title: "CAFÉ" }).unresolved.length).toBeGreaterThan(0);
  write(root, "Tasks/One.md", { note_type: "task", title: "One" });
  if (process.platform === "win32") expect(refused(root, "task", { title: "ONE" }).exists).toBe("Tasks/One.md");
  // A new note goes into the folder that exists, in the form that it has.
  const place = `Ordre ${"é".normalize("NFD")}`;
  write(root, ".typedmark/schemas/plain.md", { ...version, description: "P.", storage: titled(place.normalize("NFC")), relationships: nothing });
  mkdirSync(join(root, place));
  applyCreate(root, plan(root, "plain", { title: "In" }));
  expect(readdirSync(join(root, place))).toEqual(["In.md"]);
  expect(readdirSync(root).filter((name) => name.startsWith("Ordre"))).toHaveLength(1);
});

test("the body has the headings of the type (ER-29, ER-41)", () => {
  const headings = { required_h2: ["Why", "What", "Next"], require_h1_title: true, require_order: true };
  const region = (id: string, text: string) => `<!-- typedmark:template-region {"id":"${id}"} -->\n${text}\n<!-- /typedmark:template-region -->\n`;
  const type = { storage: titled(""), relationships: nothing, headings };
  const root = collection(
    {},
    {
      types: { bare: type, part: type, held: type },
      templates: { "part.md": "\nIntro.\n\n## What\n\nText.", "held.md": `\n${region("body", "## What\nHeld.")}` },
      config: { extensions: { "typedmark:template-tracking": "0.1.0" } },
    },
  );
  expect(create(root, "bare", { title: "One" }).content).toEndWith("---\n# One\n\n## Why\n\n## What\n\n## Next\n");
  expect(create(root, "part", { title: "Two" }).content).toEndWith("---\n\n# Two\n\nIntro.\n\n## Why\n\n## What\n\nText.\n\n## Next\n");
  const held = create(root, "held", { title: "Three" });
  expect(held.content).toEndWith(`---\n\n# Three\n\n## Why\n\n${region("body", "## What\nHeld.")}\n## Next\n`);
  // A copied region gets the digest of the template as its receipt (RHT-200 to RHT-202).
  expect(held.content).toContain(`template_regions:\n  body:\n    baseline: ${regionDigest("## What\nHeld.")}\n`);
  expect(results(root)).toEqual([]);
});

test("a template keeps its text, line endings, and values that are no placeholder", () => {
  const type = {
    storage: titled(""),
    relationships: nothing,
    mandatory_tags: ["work"],
    frontmatter: { stage: { type: "text", default_value: "new" }, size: { type: "integer" } },
  };
  const root = collection(
    { "P.md": "# P\n" },
    { types: { form: type }, templates: { "form.md": "---\r\nstage: draft\r\nsize: null\r\n---\r\n\r\nSee [[P]].\r\n" } },
  );
  const { content } = create(root, "form", { title: "F", size: 3 });
  expect(content).toBe("---\r\nnote_type: form\r\nstage: draft\r\nsize: 3\r\ntags:\r\n  - work\r\ntitle: F\r\n---\r\n\r\nSee [[P]].\r\n");
  expect(results(root)).toEqual([]);
  write(root, ".typedmark/templates/form.md", "---\n[\n---\n");
  expect(rules(refused(root, "form", { title: "G", size: 1 }))[0]).toMatch(/^(RHT|MN|FND)-/u);
});

test("generated and derived values come from the schema, and a wrong derived value is refused", () => {
  const type = {
    storage: { folder_pattern: "Log/{year}", note_name_pattern: "{number} - {full}" },
    relationships: nothing,
    frontmatter: {
      title: { type: "text" },
      number: { type: "integer", generated: { sequence: { start: 7 } }, unique: true },
      key: { type: "text", generated: "uuid", unique: "collection" },
      day: { type: "date", generated: "now" },
      year: { type: "text", from_date: { field: "day", part: "YYYY" } },
      full: { type: "text", computed: "${title}!" },
      changed: { type: "datetime", generated: "now_on_write" },
      code: { type: "text", generated: "ulid", nullable: true },
    },
  };
  const root = collection({}, { types: { entry: type }, config: { extensions: { "typedmark:authoring": "0.1.0", "typedmark:expressions": "0.1.0" } } });
  const code = "01arz3ndektsv4rrffq69g5fav";
  const missing = refused(root, "entry", { title: "A" });
  expect(missing.needs.fields.map(({ field, rule }) => [field, rule])).toEqual([["code", "FDR-74"]]);
  const first = create(root, "entry", { title: "A", code, changed: "2020-01-01T00:00:00Z" });
  expect(first.path).toBe("Log/2027/7 - A!.md");
  expect(first.content).toContain("changed: 2020-01-01T00:00:00Z\n");
  // The next value of the generator is taken until one is free (FDR-75).
  const ids = ["00000000-0000-4000-8000-000000000000", "00000000-0000-4000-8000-000000000001"];
  const second = create(root, "entry", { title: "A", code }, { runtime: { ...runtime, uuid: () => ids.shift()! } });
  expect(second.path).toBe("Log/2027/8 - A!.md");
  expect(second.content).toContain("key: 00000000-0000-4000-8000-000000000001\n");
  expect(results(root)).toEqual([]);
  expect(rules(refused(root, "entry", { title: "B", code, year: "1999" }))).toContain("FDR-298");
  expect(rules(refused(root, "entry", { title: "B", code }))).toContain("FDR-75");
  // What the caller can give is the source of a derived value.
  const sourceless = refused(root, "entry", { code, key: "x" });
  expect(sourceless.needs.fields.map(({ field }) => field)).toEqual(["title"]);
});

test("a link that reached nothing now reaches the note, which links back (ER-31)", () => {
  const root = collection({ "Projects/P.md": project("P", { tasks: ["[[New]]"] }), "Projects/Q.md": project("Q", { tasks: ["[[Later]]"], deleted: true }) });
  const text = read(root, "Projects/P.md");
  expect(create(root, "task", { title: "New" }).content).toContain('project: "[[P]]"');
  expect(read(root, "Projects/P.md")).toBe(text);
  // A deleted note does not count.
  expect(create(root, "task", { title: "Later" }).content).toContain("project: null");
  expect(results(root)).toEqual([]);
});

test("a second link in a field that holds one is refused (ER-32)", () => {
  const root = collection({ "Projects/P.md": project("P", { tasks: ["[[New]]"] }), "Projects/Q.md": project("Q", { tasks: ["[[New]]"] }) });
  expect(rules(refused(root, "task", { title: "New" }))).toEqual(["ER-32"]);
  expect(rules(refused(root, "task", { title: "New", project: "[[P]]" }))).toEqual(["ER-32"]);
  expect(rules(refused(root, "task", { title: "New", project: null }))).toEqual(["ER-31"]);
  // A list takes each of them, beside the links that are given.
  const tasks = { "Tasks/A.md": { note_type: "task", title: "A", project: "[[Big]]" }, "Tasks/B.md": { note_type: "task", title: "B" } };
  const many = collection({ ...tasks, "Tasks/C.md": { note_type: "task", title: "C", project: "[[Big]]" } });
  expect(create(many, "project", { title: "Big", tasks: ["[[B]]"] }).content).toContain('tasks:\n  - "[[B]]"\n  - "[[A]]"\n  - "[[C]]"\n');
  expect(results(many)).toEqual([]);
});

test("a link of the new note takes the place of another one on the other side (ER-23)", () => {
  const root = collection({
    "Projects/Old.md": project("Old", { tasks: ["[[A]]"] }),
    "Tasks/A.md": { note_type: "task", title: "A", project: "[[Old]]" },
  });
  const planned = create(root, "project", { title: "New", tasks: ["[[A]]"] });
  expect(planned.edit!.inverse).toEqual([
    { path: "Projects/Old.md", field: "tasks", added: [], removed: ["[[A]]"] },
    { path: "Tasks/A.md", field: "project", added: ["[[New]]"], removed: ["[[Old]]"] },
  ]);
  expect(results(root)).toEqual([]);
});

test("the path can read a link back, also from a dangling link", () => {
  const step = {
    storage: { folder_pattern: "{project:folder}/{project:name}", note_name_pattern: "{title}" },
    relationships: { ...nothing, belongs_to: allowed("board") },
    frontmatter: { project: link(["board"], { relationship_kind: "belongs_to", inverse: "steps" }) },
  };
  const board = {
    storage: titled("Boards"),
    relationships: { ...nothing, contains: allowed("step") },
    frontmatter: { steps: list(["step"], { relationship_kind: "contains", inverse: "project" }) },
  };
  const root = collection({ "Boards/B.md": { note_type: "board", title: "B", steps: ["[[Go]]"] } }, { types: { step, board } });
  // The board lists the step already, so the link back gives the folder.
  const found = create(root, "step", { title: "Go" });
  expect(found.path).toBe("Boards/B/Go.md");
  expect(found.content).toContain('project: "[[B]]"');
  const asked = refused(root, "step", { title: "Other" });
  expect(asked.needs.fields.map(({ field }) => field)).toEqual(["project"]);
  expect(create(root, "step", { title: "Other", project: "[[B]]" }).path).toBe("Boards/B/Other.md");
  expect(results(root)).toEqual([]);
});

test("a link back that archives the note changes its path", () => {
  const root = collection(
    { "Projects/Old.md": project("Old", { tasks: ["[[Go]]"] }) },
    { config: { extensions: { "typedmark:archive-markers": "0.1.0" }, archive_markers: [{ frontmatter: { project: { equals: "[[Old]]" } } }] } },
  );
  write(
    root,
    ".typedmark/schemas/task.md",
    read(root, ".typedmark/schemas/task.md").replace("storage:\n", 'storage:\n  archive:\n    folder_pattern: Archive\n    note_name_pattern: "{title}"\n'),
  );
  expect(create(root, "task", { title: "Go" }).path).toBe("Archive/Go.md");
  expect(create(root, "task", { title: "Stay" }).path).toBe("Tasks/Stay.md");
  expect(results(root)).toEqual([]);
});

test("a name that becomes ambiguous keeps its note, and a dangling link stays (ER-10, ER-11, ER-33)", () => {
  const plain = (place: string) => ({ storage: titled(place), relationships: { ...nothing, related_to: allowed("one", "two", "task") } });
  const root = collection(
    {
      "One/Kickoff.md": { note_type: "one", title: "Kickoff" },
      "One/Reader.md": markdown({ note_type: "one", title: "Reader" }, "[[Kickoff]] and [[Nobody]].\n"),
      "Two/Reader.md": markdown({ note_type: "two", title: "Reader" }, "[[Kickoff|the start]].\n"),
    },
    { types: { one: plain("One"), two: { ...plain("Two"), frontmatter: { see: link(["one"], { nullable: true }) } } } },
  );
  const planned = create(root, "two", { title: "Kickoff" });
  // One/Reader.md is beside its note, so the name still reaches it from there.
  expect(planned.edit!.rewrites).toEqual([{ path: "Two/Reader.md", links: 1 }]);
  expect(read(root, "Two/Reader.md")).toContain("[[One/Kickoff|the start]].");
  expect(read(root, "One/Reader.md")).toContain("[[Kickoff]] and [[Nobody]].");
});

test("a given link that the new name would capture must have a path (ER-10, ER-28)", () => {
  const note = { storage: titled("New"), relationships: nothing, frontmatter: { see: link(["task", "note"], { nullable: true }) } };
  const root = collection({ "Tasks/Same.md": { note_type: "task", title: "Same" } }, { types: { note } });
  const planned = refused(root, "note", { title: "Same", see: "[[Same]]" });
  expect(planned.unresolved).toEqual([
    { rule: "ER-10", message: 'New/Same.md: a link in see would not reach the same note any more. Give "[[Tasks/Same]]" instead' },
  ]);
  create(root, "note", { title: "Same", see: "[[Tasks/Same]]" });
  expect(results(root)).toEqual([]);
});

test("a new error on another note or an artifact stops the creation (ER-34)", () => {
  const root = collection(
    { "Projects/P.md": project("P") },
    {
      types: {
        single: { storage: titled("S"), relationships: nothing, max_instances: 1 },
        key: { storage: titled("K"), relationships: nothing, frontmatter: { code: { type: "text", unique: "collection" } } },
      },
    },
  );
  create(root, "key", { title: "Z", code: "a" });
  const twice = refused(root, "key", { title: "A", code: "a" });
  expect(twice.unresolved[0]!.message).toContain("K/Z.md");
  // A bound on the other side holds too.
  write(root, ".typedmark/schemas/project.md", read(root, ".typedmark/schemas/project.md").replace("default_value: []", "default_value: []\n    max: 1"));
  create(root, "task", { title: "T1", project: "[[P]]" });
  expect(refused(root, "task", { title: "T2", project: "[[P]]" }).unresolved[0]!.message).toContain("Projects/P.md");
});

test("the mapping of the collection must give the type (MN-40, CM-73)", () => {
  const mappings = [
    { kind: "folder", folder: "Tasks/", note_type: "project" },
    { kind: "folder", folder: "Projects/", note_type: "project" },
  ];
  const root = collection({}, { config: { note_type_mappings: mappings } });
  expect(rules(refused(root, "task", { title: "T" }))).toEqual(["CM-73"]);
  expect(create(root, "project", { title: "P" }).content).toStartWith("---\nnote_type: project\n");
  const none = collection({}, { config: { note_type_mappings: mappings.slice(1) } });
  expect(rules(refused(none, "task", { title: "T" }))).toEqual(["CM-72"]);
});

const extensions = { "typedmark:expansion": "0.1.0", "typedmark:expressions": "0.1.0", "typedmark:queries": "0.1.0" };
const pending = (id: string, mode: string, source: Data) =>
  `<!-- typedmark:expansion ${JSON.stringify({ id, mode, state: "pending", source, render: { item: "${value}" } })} -->\n<!-- /typedmark:expansion -->\n`;

test("the expansions of a template are filled in the created note (RHT-147 to RHT-151, RHT-174)", () => {
  const filled = {
    storage: titled("Filled"),
    relationships: nothing,
    frontmatter: { title: { type: "text" }, tags: { type: "tags" } },
  };
  const query = { ...version, note_types: ["filled"], select: [{ kind: "path", as: "path" }], order_by: [{ column: "path" }] };
  const body = [
    pending("title", "auto", { kind: "self_field", field: "title" }),
    pending("place", "once", { kind: "file", value: "path" }),
    pending("day", "once_and_eject", { kind: "now", format: "YYYY-MM-DD" }),
    pending("all", "manual", { kind: "query", query, column: "path" }),
  ];
  const root = collection(
    { "Notes.md": `${pending("list", "auto", { kind: "query", query, column: "path" }).replace("pending", "materialized")}` },
    { types: { filled }, templates: { "filled.md": `\n${body.join("\n")}` }, config: { extensions, timezone: "Pacific/Kiritimati" } },
  );
  const planned = create(root, "filled", { title: "F" });
  const text = planned.content!;
  expect(text).toContain('"mode":"auto","state":"materialized"');
  expect(text).toContain("-->\nF\n<!-- /");
  expect(text.match(/-->\nFilled\/F\.md\n<!-- \//gu)).toHaveLength(2);
  expect(text).toContain("\n\n2027-01-03\n\n");
  expect(text).not.toContain("once_and_eject");
  expect(text).not.toContain("pending");
  expect(planned.edit!.refreshed).toEqual([{ path: "Notes.md", expansions: ["list"] }]);
  expect(read(root, "Notes.md")).toContain("-->\nFilled/F.md\n");
  expect(results(root)).toEqual([]);
});

test("a pending expansion without a text stops the creation (RHT-162)", () => {
  const type = { storage: titled("X"), relationships: nothing };
  const templates = { "x.md": pending("lost", "auto", { kind: "note_field", note: "[[Nobody]]", field: "title" }) };
  const root = collection({}, { types: { x: type }, templates, config: { extensions } });
  const planned = refused(root, "x", { title: "A" });
  expect(planned.unresolved).toHaveLength(1);
  expect(planned.unresolved[0]!.message).toContain("expansion lost");
});

const systems = resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems");
async function meetings() {
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: join(systems, "meeting-management"), targetRoot: root, collectionName: "mine", schemaDirectory });
  return root;
}

test("a meeting and its actions in a real system", async () => {
  const root = await meetings();
  const asked = refused(root, "meeting", { title: "Kickoff" });
  expect(asked.needs.fields.map(({ field, required }) => [field, required])).toEqual([
    ["meeting_date", true],
    ["attendees", true],
  ]);
  create(root, "meeting", { title: "Kickoff", meeting_date: "2026-12-01", attendees: ["[[Alex Martin]]"] });
  // The template has the line endings of its checkout.
  expect(read(root, "Meetings/2026-12-01 - Kickoff.md").replaceAll("\r\n", "\n")).toBe(
    '---\nnote_type: meeting\ntitle: Kickoff\nmeeting_date: 2026-12-01\nstatus: planned\nattendees:\n  - "[[Alex Martin]]"\ndecisions: []\nactions: []\n---\n\n## Agenda\n\n## Minutes\n',
  );
  const planned = create(root, "action", { title: "Send the offer", meeting: "[[2026-12-01 - Kickoff]]" });
  expect(planned.needs.fields.map(({ field }) => field)).toEqual(["owner", "due"]);
  expect(read(root, "Meetings/2026-12-01 - Kickoff.md")).toMatch(/actions:\r?\n {2}- "\[\[Send the offer\]\]"\r?\n/u);
  expect(results(root)).toEqual([]);
});

test("the command plans, writes with --write, and exits 1 with anything unresolved", async () => {
  const root = await meetings();
  const run = (...args: string[]) => {
    const done = Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/cli.ts"), "create", root, ...args, "--schemas", schemaDirectory]);
    return { code: done.exitCode, out: done.stdout.toString(), error: done.stderr.toString() };
  };
  const plain = ["--set", "title=Call Ana", "--set", "meeting=[[2026-01-19 - Website design review]]"];
  const quoted = ["--set", "title=Call Ana", "--set", 'meeting="[[2026-01-19 - Website design review]]"'];
  const dry = run("action", ...quoted);
  expect(run("action", ...plain).out).toBe(dry.out);
  expect(dry.code).toBe(0);
  const answer = JSON.parse(dry.out);
  expect(answer).toMatchObject({ path: "Actions/Call Ana.md", written: false, unresolved: [], findings: [], refreshed: [], notEvaluated: [], rewrites: [] });
  expect(answer.inverse).toHaveLength(1);
  expect(Object.keys(answer)).not.toContain("files");
  expect(existsSync(join(root, "Actions/Call Ana.md"))).toBe(false);
  expect(JSON.parse(run("action", ...quoted, "--write").out).written).toBe(true);
  expect(read(root, "Actions/Call Ana.md")).toBe(answer.content);
  const again = run("action", ...quoted, "--write");
  expect(again.code).toBe(1);
  expect(JSON.parse(again.out)).toMatchObject({ exists: "Actions/Call Ana.md", written: false });
  expect(run().code).toBe(2);
});

test("needs has the fields of an object, and what a value must meet (ER-34)", () => {
  const thing: Data = {
    storage: titled("Things"),
    relationships: { ...nothing, related_to: allowed("project") },
    frontmatter: {
      title: { type: "text" },
      size: { type: "text", allowed_values_from: "sizes" },
      code: { type: "text", regex: "[A-Z]{3}", not_blank: true },
      n: { type: "integer", min: 5, max: 9 },
      part: { type: "object", fields: { name: { type: "text", regex: "[a-z]+" }, note: { type: "text", nullable: true } } },
      about: { type: "list", items: link(["project"]), default_value: [], relationship_kind: "related_to" },
      main: link(["project"], { nullable: true }),
    },
  };
  const root = collection({ "Projects/P.md": project("P") }, { types: { thing }, config: { vocabularies: { sizes: { values: ["small", "big"] } } } });
  const need = (values: Data, field: string) => refused(root, "thing", values).needs.fields.find((candidate) => candidate.field === field)!;
  const good = { title: "T", size: "big", code: "ABC", n: 6, part: { name: "x" } };
  expect(need({}, "size")).toMatchObject({ allowed_values: ["small", "big"], allowed_values_from: "sizes", message: "size needs a value" });
  expect(need({}, "code")).toMatchObject({ regex: "[A-Z]{3}", not_blank: true });
  expect(need({}, "n")).toMatchObject({ min: 5, max: 9 });
  expect(need({}, "part").fields).toEqual([
    { field: "name", required: true, type: "text", regex: "[a-z]+" },
    { field: "note", required: false, type: "text" },
  ]);
  expect(need({ ...good, n: 3 }, "n")).toMatchObject({ required: true, rule: "FDR-187", message: "n is below the minimum" });
  expect(need({ ...good, code: null }, "code").message).toBe("code is explicitly null but is not nullable");
  expect(need({ ...good, part: {} }, "part").message).toBe("part.name needs a value");
  // YAML reads [[P]] without quotes as a list in a list.
  expect(need({ ...good, main: [["P"]] }, "main").message).toEndWith('. Put quotes around the link: "[[P]]"');
  expect(need({ ...good, about: [["P"]] }, "about").message).toEndWith('. Put quotes around the link: "[[P]]"');
  expect(create(root, "thing", good).needs.fields).toEqual([]);
});

const big = "9007199254740993";
test("an integer above 2^53 is stored with each digit, and everything that reads it has them (#101)", () => {
  const count = {
    storage: titled("N"),
    relationships: nothing,
    frontmatter: {
      title: { type: "text" },
      a: { type: "integer", nullable: true },
      b: { type: "integer", nullable: true },
      c: { type: "any", nullable: true },
    },
  };
  const named = { ...count, storage: { folder_pattern: "Named", note_name_pattern: "{a}" } };
  const limited = { ...count, storage: titled("L"), frontmatter: { ...count.frontmatter, a: { type: "integer", max: 9007199254740992 } } };
  const ready = { ...count, storage: titled("R"), frontmatter: { ...count.frontmatter, a: { type: "integer", default_value: 9007199254740992 } } };
  const next = { ...count, storage: titled("X"), frontmatter: { title: { type: "text" }, a: { type: "integer", generated: { sequence: {} } } } };
  const own = { id: "own", mode: "auto", state: "pending", source: { kind: "self_field", field: "a" }, render: { item: "${value}" } };
  const root = collection(
    {},
    {
      types: { count, named, limited, ready, next, shown: { ...count, storage: titled("S") } },
      templates: {
        "count.md": `---\nb: ${big}\nc: [0x20000000000001]\n---\n`,
        "shown.md": `<!-- typedmark:expansion ${JSON.stringify(own)} -->\n<!-- /typedmark:expansion -->\n`,
      },
      config: { extensions: { "typedmark:expansion": "0.1.0", "typedmark:expressions": "0.1.0", "typedmark:authoring": "0.1.0" } },
    },
  );
  const { content } = create(root, "count", { title: "One", a: BigInt(big) });
  expect(content).toContain(`a: ${big}\nb: ${big}\nc:\n  - ${big}\n`);
  expect(create(root, "named", { title: "N", a: BigInt(big) }).path).toBe(`Named/${big}.md`);
  expect(create(root, "shown", { title: "S", a: BigInt(big) }).content).toContain(`-->\n${big}\n<!--`);
  expect(rules(refused(root, "limited", { title: "L", a: BigInt(big) }))).toEqual(["FDR-193"]);
  expect(create(root, "limited", { title: "L", a: BigInt(big) - 1n }).content).toContain("a: 9007199254740992\n");
  expect(create(root, "ready", { title: "R" }).content).toContain("a: 9007199254740992\n");
  create(root, "next", { title: "Last", a: Number.MAX_SAFE_INTEGER });
  for (const next of ["9007199254740992", big, "9007199254740994"]) expect(create(root, "next", { title: `After ${next}` }).content).toContain(`a: ${next}\n`);
});

test("a relative link that the folder reads is right from the place of the note (NTS-148)", () => {
  const types = {
    step: {
      storage: { folder_pattern: "Tasks/{project:name}", note_name_pattern: "{title}" },
      relationships: nothing,
      frontmatter: { title: { type: "text" }, project: link(["project"], { nullable: true }) },
    },
    near: {
      storage: { folder_pattern: "{project:folder}/Near", note_name_pattern: "{title}" },
      relationships: nothing,
      frontmatter: { title: { type: "text" }, project: link(["project"], { nullable: true }) },
    },
  };
  const root = collection({ "Projects/P.md": project("P"), "Projects/Q.md": project("Q"), "Old/Q.md": "loose\n" }, { types });
  expect(create(root, "step", { title: "x", project: "[[../../Projects/P]]" }).path).toBe("Tasks/P/x.md");
  expect(create(root, "step", { title: "y", project: "[p](../../Projects/P.md)" }).path).toBe("Tasks/P/y.md");
  expect(create(root, "near", { title: "z", project: "[[../P]]" }).path).toBe("Projects/Near/z.md");
  expect(results(root)).toEqual([]);
  expect(refused(root, "step", { title: "w", project: "[[../Projects/P]]" }).unresolved[0]).toMatchObject({ rule: "NTS-186" });
  expect(rules(refused(root, "step", { title: "a/b", project: "[[../../Projects/P]]" }))).toEqual(["NTS-133"]);
  // Without a path yet, nobody can say that the link leaves the collection.
  expect(rules(refused(root, "step", { project: "[[../../Projects/P]]" }))).toEqual(["NTS-130"]);
  // Two places can each be right, so the link does not say which one.
  write(root, "Other/Projects/P.md", project("P"));
  write(root, ".typedmark/schemas/project.md", {
    ...version,
    description: "P.",
    storage: { folder_pattern: "{place}", note_name_pattern: "{title}" },
    relationships: nothing,
    frontmatter: { place: { type: "text", default_value: "Projects" } },
  });
  expect(refused(root, "near", { title: "v", project: "[[../P]]" }).unresolved[0]!.message).toContain("[[../P]]");
});

test("a template with CRLF gets the same blank lines as one with LF (ER-29)", () => {
  const type = { storage: titled(""), relationships: nothing, headings: { required_h2: ["Context", "Decision"] } };
  for (const text of ["<div>x</div>\n", "Last line\n", "Last line\n\n", "Last line"]) {
    const [one, two] = ["\n", "\r\n"].map((eol) => {
      const root = collection({}, { types: { form: type }, templates: { "form.md": text.replaceAll("\n", eol) } });
      return create(root, "form", { title: "T" }).content!;
    });
    if (text.endsWith("\n")) expect(two!.replaceAll("\r\n", "\n")).toBe(one!);
    expect(one).toEndWith(`${text.trimEnd()}\n\n## Context\n\n## Decision\n`);
  }
});

test("the H1 reads back as the title, also with a # at its end (RHT-53)", () => {
  const type = { storage: { folder_pattern: "", note_name_pattern: "{title:safe}" }, relationships: nothing, headings: { require_h1_title: true } };
  const root = collection({}, { types: { page: type } });
  expect(create(root, "page", { title: "A #" }).content).toEndWith("---\n# A # #\n");
  expect(create(root, "page", { title: "C ##" }).content).toEndWith("---\n# C ## #\n");
  expect(create(root, "page", { title: "F#" }).content).toEndWith("---\n# F#\n");
  expect(results(root)).toEqual([]);
});

const reading = (note: string, text: string, mode = "auto") => {
  const descriptor = { id: "own", mode, state: "materialized", source: { kind: "note_field", note, field: "title" }, render: { item: "${value}" } };
  return `<!-- typedmark:expansion ${JSON.stringify(descriptor)} -->\n${text}\n<!-- /typedmark:expansion -->\n`;
};
const expanding = { extensions: { "typedmark:expansion": "0.1.0", "typedmark:expressions": "0.1.0" } };
test("a creation names the note_field links that it takes, and refuses an ambiguous one (ER-34, ER-47)", () => {
  const root = collection(
    { "Projects/Q.md": project("Q", { aliases: ["Nick"] }), "Dash.md": reading("[[Nick]]", "Q"), "Hand.md": reading("[[Nick]]", "Q", "manual") },
    { config: expanding },
  );
  const { edit } = create(root, "task", { title: "Nick" });
  expect(edit!.refreshed).toEqual([{ path: "Dash.md", expansions: ["own"] }]);
  expect(edit!.retargeted).toEqual([
    { path: "Dash.md", expansion: "own", from: "Projects/Q.md", to: "Tasks/Nick.md" },
    { path: "Hand.md", expansion: "own", from: "Projects/Q.md", to: "Tasks/Nick.md" },
  ]);
  const two = collection({ "Projects/Ann.md": project("Ann"), "Dash.md": reading("[[Ann]]", "Ann") }, { config: expanding });
  const { unresolved } = refused(two, "task", { title: "Ann" });
  expect(unresolved).toEqual([{ rule: "NL-19", message: expect.stringContaining("Dash.md: expansion own: ") }]);
  expect(unresolved[0]!.message).toContain("Ann");
});

test("a decimal above 2^53 in a default or in the template is asked for, and an integer is not (ER-28)", () => {
  const big = "9007199254740993";
  // The schema is text, because a number of this file would be rounded already.
  const root = collection({}, { templates: { "decimal.md": `---\na: ${big}.5\n---\n`, "partly.md": "---\no: {t: x}\n---\n" } });
  const schema = (type: string, frontmatter: string) => {
    const kinds = "{belongs_to: {allowed_note_types: {}}, related_to: {allowed_note_types: {}}}";
    write(
      root,
      `.typedmark/schemas/${type}.md`,
      `---\nspecification_version: 0.4.0\ndescription: T.\nstorage: {folder_pattern: N}\nrelationships: ${kinds}\nfrontmatter: ${frontmatter}\n---\n`,
    );
  };
  const object = `{o: {type: object, fields: {t: {type: text}, i: {type: number, default_value: ${big}.5}}}}`;
  schema("long", "{a: {type: integer, default_value: 1000000000000000000001}}");
  schema("exact", `{a: {type: any, default_value: {deep: [${big}]}}}`);
  schema("inner", object);
  schema("partly", object);
  schema("items", `{l: {type: list, items: ${object.slice(4, -1)}}}`);
  schema("decimal", "{a: {type: number}}");
  schema("whole", `{a: {type: any, default_value: {deep: [${big}.5]}}}`);
  const asked = (type: string, values: Data = {}) => {
    const { needs, unresolved } = plan(root, type, values, { name: type });
    expect(unresolved.map(({ rule }) => rule)).toEqual(["ER-28"]);
    return needs.fields.filter(({ required }) => required).map(({ field, message }) => [field, message]);
  };
  const rounded = (field: string) => `The default of ${field} is a decimal above 2^53, which this tool would round, so it needs a value`;
  expect(create(root, "long", {}, { name: "long" }).content).toContain("a: 1000000000000000000001\n");
  expect(create(root, "exact", {}, { name: "exact" }).content).toContain(`    - ${big}\n`);
  schema("point", `{a: {type: any, default_value: [${big}.0]}}`);
  expect(create(root, "point", {}, { name: "point" }).content).toContain(`a:\n  - ${big}\n`);
  // The value of a schema does not show whether it was rounded.
  for (const [type, value] of Object.entries({ short: "1e23", fraction: "100000000000000000000.5" })) {
    schema(type, `{a: {type: number, default_value: ${value}}}`);
    expect(asked(type)).toEqual([["a", rounded("a")]]);
  }
  expect(asked("inner", { o: { t: "x" } })).toEqual([["o", rounded("o.i")]]);
  expect(asked("partly")).toEqual([["o", rounded("o.i")]]);
  expect(asked("items", { l: [{ t: "x", i: 1 }, { t: "y" }] })).toEqual([["l", rounded("l.i")]]);
  expect(asked("whole")).toEqual([["a", rounded("a.deep")]]);
  expect(asked("decimal")).toEqual([["a", `The template gives a the number ${big}.5, which this tool would round, so it needs a value`]]);
  // A given value makes the default harmless.
  expect(create(root, "inner", { o: { t: "x", i: BigInt(big) } }, { name: "given" }).content).toContain(`  i: ${big}\n`);
  expect(create(root, "decimal", { a: 2 }, { name: "decimal" }).content).toContain("a: 2\n");
});

test("needs says that a field must be empty, and what a name must meet (ER-34)", () => {
  const root = collection(
    {},
    {
      types: {
        ticket: {
          storage: { folder_pattern: "N", note_name_regex: "^L-[0-9]+$" },
          relationships: nothing,
          frontmatter: { state: { type: "text", default_value: "open" }, day: { type: "date", nullable: true } },
          conditions: [{ when: { state: { equals: "open" } }, then: { require_null: ["day"] } }],
        },
      },
      config: { extensions: { "typedmark:reuse": "0.1.0" } },
    },
  );
  const filled = plan(root, "ticket", { day: "2027-01-02" }, { name: "L-1" });
  expect(filled.needs.fields).toEqual([
    {
      field: "day",
      required: false,
      input: false,
      must_be_empty: true,
      type: "date",
      rule: "NTS-90",
      message: "day must have no value here, because of a condition of the type",
    },
  ]);
  expect(filled.unresolved.map(({ rule }) => rule)).toEqual(["NTS-90"]);
  const pattern = { regex: "^L-[0-9]+$" };
  expect(plan(root, "ticket", {}, { name: "x" }).needs).toEqual({
    name: { message: "Free note name x does not match note_name_regex", ...pattern },
    fields: [],
  });
  const unsafe = plan(root, "ticket", {}, { name: "a/b" });
  expect(unsafe.needs).toEqual({ name: { message: 'The name "a/b" cannot be the name of a file', ...pattern }, fields: [] });
  expect(unsafe.unresolved.map(({ rule }) => rule)).toEqual(["NTS-180"]);
  expect(plan(root, "ticket", {}, { name: ".x" }).needs.name).toEqual({ message: expect.any(String), ...pattern });
});
