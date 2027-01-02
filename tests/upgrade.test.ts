import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateCollection } from "../src/folder";
import { regionDigest } from "../src/template-drift";
import { applyUpgrade, planUpgrade } from "../src/upgrade";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const cli = resolve(import.meta.dir, "../src/cli.ts");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function write(root: string, path: string, content: string | Buffer) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}
function collection(files: Record<string, string | Buffer>) {
  const root = mkdtempSync(join(tmpdir(), "typedmark-upgrade-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}
/** Every file with its bytes. */
function contents(root: string) {
  const paths = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  return Object.fromEntries(
    paths.map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [path.slice(root.length + 1).replaceAll("\\", "/"), readFileSync(path, "latin1")];
    }),
  );
}
const plan = (root: string) => planUpgrade(root, schemaDirectory);
const validate = (root: string) => validateCollection({ collectionRoot: root, schemaDirectory });
const extensions = ["automation", "expansion", "expressions", "queries", "reuse", "systems", "template-tracking", "views"]
  .map((name) => `  typedmark:${name}: 0.1.0\n`)
  .join("");
const configuration = `---\nspecification_version: 0.1.0\nname: upgrade\ndescription: Upgrade.\nextensions:\n${extensions}---\n`;
const schema = (type: string, extra = "") =>
  `---\nspecification_version: 0.1.0\nnote_type: ${type}\ndescription: ${type}.\nstorage: {folder_pattern: "", note_name_pattern: "{title}"}\n${extra}---\n`;
const marker = (query: string, state: string, region = "", kind = "query") =>
  `<!-- typedmark:expansion {"id":"list","mode":"manual","state":"${state}","source":{"kind":"${kind}","query":${query},"column":"path"},"render":{"item":"\${value}"}} -->\n${region}<!-- /typedmark:expansion -->\n`;
const query = (version: string) => `{ "specification_version": "${version}", "note_types":["other"], "select":[{"kind":"path","as":"path"}]}`;

/** Every place of a version, in several spellings, line endings, and with a byte-order mark. */
const everything = (): Record<string, string> => ({
  "typedmark.md": `﻿${configuration.replace("0.1.0", "'0.1.0' # the line")}\nThis collection follows specification_version: 0.1.0.\n`.replaceAll("\n", "\r\n"),
  ".typedmark/schemas/note.md": schema("note", "x_editor: {specification_version: 0.1.0}\n").replace("0.1.0", '"0.1.0"   # quoted'),
  ".typedmark/schemas/other.md": schema("other", "property_sets: [shared]\n").replace("0.1.0", "0.1.2"),
  ".typedmark/schemas/new.md": schema("new").replace("0.1.0", "0.5.0"),
  ".typedmark/property-sets/shared.md":
    "---\ndescription: Shared.\nproperty_set: shared\nspecification_version:    0.1.1\nfrontmatter: {source: {type: text, nullable: true}}\n---\nText.",
  ".typedmark/automations/tag.md":
    "---\nspecification_version: 0.1.0\nautomation: tag\ndescription: Tag.\ntrigger: {kind: event, event: note.created}\nscope: {note_types: [note]}\nactions:\n  - {kind: add_tag, tag: new}\n---\n",
  ".typedmark/datasets/others.md":
    "---\nspecification_version: &line 0.1.0\ndataset: others\ndescription: Others.\nrow_identity: path\nquery:\n  specification_version: *line\n  note_types: [other]\n  select:\n    - {kind: path, as: path}\n---\n",
  ".typedmark/views/others.md":
    '---\nspecification_version: 0.1.0\nview: others\ndescription: Others.\nquery: {note_types: [other], "specification_version": "0.1.0", select: [{kind: path, as: path}]}\npresentation:\n  layout: list\n  fields: [{column: path}]\n---\n',
  ".typedmark/history.md": "---\nspecification_version: 0.1.0\nhistory: []\n---\n",
  ".typedmark/templates/note.md": `---\nnote_type: note\n---\n${marker(query("0.1.0"), "pending")}`,
  ".typedmark/licenses/base/source.md": `---\nspecification_version: 0.1.0\n---\n${marker(query("0.1.0"), "pending")}`,
  "Note.md": `---\nnote_type: note\nspecification: 0.1.0\n---\r\n# Über 🎉\r${marker(query("0.1.0"), "materialized", "Other.md\n")}\`\`\`\n${marker(query("0.1.0"), "pending")}\`\`\`\nspecification_version 0.1.0`,
  "Other.md": "---\nnote_type: other\n---\n",
  "Untyped.md": marker(query("0.1.0"), "materialized", "Other.md\n"),
  "data.json": '{"specification_version": "0.1.0"}\n',
});

test("an upgrade changes only the bytes of each version, and a second one changes nothing", () => {
  const root = collection(everything());
  const before = contents(root);
  expect(validate(root)).toMatchObject({
    specification_version: "0.1.0",
    evaluation: "complete",
    results: [expect.objectContaining({ code: "unknown_field" })],
  });
  const planned = plan(root);
  expect(planned).toMatchObject({ to: "0.5.0", findings: [], unresolved: [] });
  expect(planned.files.map(({ path, versions }) => `${path} ${versions}`)).toEqual([
    ".typedmark/automations/tag.md 1",
    ".typedmark/datasets/others.md 1",
    ".typedmark/history.md 1",
    ".typedmark/property-sets/shared.md 1",
    ".typedmark/schemas/note.md 1",
    ".typedmark/schemas/other.md 1",
    ".typedmark/templates/note.md 1",
    ".typedmark/views/others.md 2",
    "Note.md 1",
    "Untyped.md 1",
    "typedmark.md 1",
  ]);
  expect(contents(root)).toEqual(before);
  applyUpgrade(root, planned);
  // The first version of a file is the one of the artifact or the marker; a view has two.
  const expected = Object.fromEntries(
    Object.entries(before).map(([path, text]) => {
      const count = planned.files.find((file) => file.path === path)?.versions ?? 0;
      let left = count;
      return [path, text.replace(/(specification_version"?:\s*(?:&line )?["']?)0\.1\.\d/gu, (whole, lead) => (left-- > 0 ? `${lead}0.5.0` : whole))];
    }),
  );
  expect(contents(root)).toEqual(expected);
  expect(validate(root)).toMatchObject({
    specification_version: "0.5.0",
    evaluation: "complete",
    results: [expect.objectContaining({ code: "unknown_field" })],
  });
  expect(plan(root)).toMatchObject({ to: "0.5.0", files: [], findings: [], unresolved: [] });
});

const part = (parent: string) => `---\nnote_type: part\nparent: "[[${parent}]]"\n---\n`;
const owned =
  "frontmatter:\n  parent: {type: link, format: note_link, nullable: true, relationship_kind: belongs_to}\nrelationships:\n  belongs_to: {allowed_note_types: {part: {}}}\n  related_to: {allowed_note_types: {}}\n";

test("an upgrade that would give a new error stops and lists it", () => {
  const files = { "typedmark.md": configuration, ".typedmark/schemas/part.md": schema("part", owned), "A.md": part("B"), "B.md": part("A") };
  const root = collection(files);
  const before = contents(root);
  expect(validate(root).results).toEqual([]);
  const planned = plan(root);
  expect(planned.findings.map(({ path, rule_id }) => `${path} ${rule_id}`)).toEqual(["A.md RHT-304", "B.md RHT-304"]);
  expect(planned.unresolved.map(({ rule }) => rule)).toEqual(["RHT-304", "RHT-304"]);
  expect(() => applyUpgrade(root, planned)).toThrow("unresolved");
  const run = Bun.spawnSync(["bun", cli, "upgrade", root, "--schemas", schemaDirectory, "--write"]);
  expect(run.exitCode).toBe(1);
  expect(JSON.parse(run.stdout.toString())).toMatchObject({
    written: false,
    files: [{ path: ".typedmark/schemas/part.md", versions: 1 }, { path: "typedmark.md" }],
  });
  expect(contents(root)).toEqual(before);
  // A new warning is listed too, and stops nothing.
  write(root, "typedmark.md", configuration.replace("---\n", "---\nvalidation_defaults: {invalid_relationship_instance: warn}\n"));
  expect(plan(root)).toMatchObject({ findings: [{ severity: "warn" }, { severity: "warn" }], unresolved: [] });
});

test.each([
  ["a newer version of the line", { "typedmark.md": configuration.replace("0.1.0", "0.1.99") }, "typedmark.md", "newer than this tool"],
  ["frontmatter that cannot be read", { ".typedmark/schemas/bad.md": "---\nspecification_version: 0.1.0\nnote_type: [\n---\n" }, "schemas/bad.md", "safely"],
  ["bytes that are not UTF-8", { ".typedmark/schemas/bad.md": Buffer.concat([Buffer.from(schema("bad")), Buffer.from([0xff])]) }, "schemas/bad.md", "UTF-8"],
  [
    "a version that a set shares",
    { ".typedmark/schemas/bad.md": schema("bad", "x_editor: !!set {*v : }\n").replace("0.1.0", "&v 0.1.0") },
    "schemas/bad.md",
    "without another value",
  ],
  [
    "a version that another key shares",
    { ".typedmark/schemas/bad.md": schema("bad", "x_editor: *v\n").replace("0.1.0", "&v 0.1.0") },
    "schemas/bad.md",
    "without another value",
  ],
  ["a version in block style", { ".typedmark/schemas/bad.md": schema("bad").replace("0.1.0", "|-\n  0.1.0") }, "schemas/bad.md", "a form"],
])("an upgrade stops at %s", (_, files: Record<string, string | Buffer>, path, reason) => {
  const root = collection({ "typedmark.md": configuration, ".typedmark/schemas/note.md": schema("note"), ...files });
  const { unresolved } = plan(root);
  expect(unresolved.map(({ rule }) => rule)).toEqual(["ER-14"]);
  expect(unresolved[0]!.message).toContain(path);
  expect(unresolved[0]!.message).toContain(reason);
});

test("an artifact behind a link stops the upgrade", () => {
  const root = collection({ "typedmark.md": configuration, ".typedmark/schemas/note.md": schema("note") });
  const elsewhere = collection({ "views/a.md": "A.\n" });
  symlinkSync(join(elsewhere, "views"), join(root, ".typedmark/views"), "junction");
  expect(plan(root).unresolved).toMatchObject([{ rule: "ER-14", message: expect.stringContaining(".typedmark/views is a link") }]);
});

test("a folder in another case is upgraded where the validator reads it, and nowhere else", () => {
  const root = collection({
    "typedmark.md": configuration,
    ".typedmark/Schemas/note.md": schema("note"),
    ".typedmark/Templates/note.md": marker(query("0.1.0"), "pending"),
    ".typedmark/History.md": "---\nspecification_version: 0.1.0\nhistory: []\n---\n",
  });
  const reads = existsSync(join(root, ".typedmark/schemas"));
  const planned = plan(root);
  expect(planned.files.map(({ path }) => path)).toEqual(
    reads ? [".typedmark/History.md", ".typedmark/Schemas/note.md", ".typedmark/Templates/note.md", "typedmark.md"] : ["typedmark.md"],
  );
  if (!reads) return;
  expect(planned.unresolved).toEqual([]);
  applyUpgrade(root, planned);
  expect(Object.keys(contents(root)).sort()).toContain(".typedmark/Schemas/note.md");
  expect(plan(root).files).toEqual([]);
});

test("the configuration keeps its name on the disk, also after a recovery (ER-14)", () => {
  const root = collection({ "TypedMark.md": configuration, ".typedmark/schemas/note.md": schema("note") });
  if (!existsSync(join(root, "typedmark.md"))) return;
  const before = contents(root);
  const planned = plan(root);
  expect(planned.unresolved).toEqual([]);
  // The last file changed after the plan, so the write stops.
  const stale = { ...planned, files: planned.files.map((file) => (file.path === "typedmark.md" ? file : { ...file, before: "0" })) };
  expect(() => applyUpgrade(root, stale)).toThrow("changed after the plan");
  expect(contents(root)).toEqual(before);
  applyUpgrade(root, planned);
  expect(readdirSync(root).sort()).toEqual([".typedmark", "TypedMark.md"]);
  expect(contents(root)["TypedMark.md"]).toContain("specification_version: 0.5.0");
  expect(plan(root).files).toEqual([]);
});

test("a system is evaluated as a system, and what is not of the collection stays", () => {
  const system = configuration.replace("name: upgrade\n", "name: upgrade\nversion: 1.0.0\nscaffold: {}\nexclude_paths: [drafts/**]\n");
  const root = collection({
    "typedmark.md": system,
    ".typedmark/schemas/note.md": schema("note"),
    ".typedmark/history.md": "---\nspecification_version: 0.1.0\nhistory: [{version: 1.0.0, changes: []}]\n---\n",
    "drafts/Draft.md": marker(query("0.1.0"), "materialized"),
    "nested/typedmark.md": configuration,
  });
  const before = contents(root);
  const planned = plan(root);
  expect(planned).toMatchObject({ findings: [], unresolved: [] });
  applyUpgrade(root, planned);
  const after = contents(root);
  expect(
    Object.keys(after)
      .filter((path) => after[path] !== before[path])
      .sort(),
  ).toEqual([".typedmark/history.md", ".typedmark/schemas/note.md", "typedmark.md"]);
  expect(validateCollection({ collectionRoot: root, schemaDirectory, mode: "system_definition" })).toMatchObject({
    valid: true,
    specification_version: "0.5.0",
  });
});

test("a template receipt over a marker is no silent drift", () => {
  // A region may not hold an expansion (RHT-191), so the receipt is not compared before or after, and the finding stays.
  const inside = marker(query("0.1.0"), "pending");
  const region = `<!-- typedmark:template-region {"id":"intro"} -->\n${inside}<!-- /typedmark:template-region -->\n`;
  const root = collection({
    "typedmark.md": configuration,
    ".typedmark/schemas/note.md": schema("note"),
    ".typedmark/schemas/other.md": schema("other"),
    ".typedmark/templates/note.md": `---\nnote_type: note\n---\n${region}`,
    "Note.md": `---\nnote_type: note\ntemplate_regions: {intro: {baseline: "${regionDigest(inside.slice(0, -1))}"}}\n---\n${region}`,
  });
  expect(validate(root).results.map(({ path, rule_id }) => `${path} ${rule_id}`)).toContain("Note.md RHT-191");
  const planned = plan(root);
  expect(planned.files.map(({ path }) => path)).toContain("Note.md");
  expect(planned.findings).toEqual([]);
});

test("a write that stops puts every file back, also after a crash", () => {
  const root = collection(everything());
  const before = contents(root);
  const planned = plan(root);
  // Another program saves a file after the plan.
  write(root, "Untyped.md", "Changed.\n");
  expect(() => applyUpgrade(root, planned)).toThrow("Untyped.md changed after the plan");
  write(root, "Untyped.md", Buffer.from(before["Untyped.md"]!, "latin1"));
  expect(contents(root)).toEqual(before);
  // The state of a process that ended in the middle: the work folder is complete, and some files are new.
  const work = join(root, ".typedmark-update");
  const copy = collection({});
  cpSync(root, copy, { recursive: true });
  applyUpgrade(copy, planned);
  const after = contents(copy);
  mkdirSync(work);
  const entries = planned.files.map(({ path, content, before: digest }, index) => {
    writeFileSync(join(work, `${index}.old`), readFileSync(join(root, path)));
    writeFileSync(join(work, `${index}.new`), content);
    return { path, before: digest, after: new Bun.CryptoHasher("sha256").update(content).digest("hex"), mode: 0o666 };
  });
  writeFileSync(join(work, "journal.json"), JSON.stringify({ entries, moved: [], recased: [], folders: [] }));
  for (const index of [0, 1, 2]) renameSync(join(work, `${index}.new`), join(root, planned.files[index]!.path));
  expect(plan(root).unresolved).toMatchObject([{ rule: "ER-14", message: expect.stringContaining("--recover") }]);
  const recovery = Bun.spawnSync(["bun", cli, "update", root, "--recover"]);
  expect(recovery.exitCode).toBe(0);
  expect(JSON.parse(recovery.stdout.toString())).toMatchObject({ recovered: true });
  expect(contents(root)).toEqual(before);
  expect(existsSync(work)).toBe(false);
  const run = () => JSON.parse(Bun.spawnSync(["bun", cli, "upgrade", root, "--schemas", schemaDirectory, "--write"]).stdout.toString());
  expect(run()).toMatchObject({ written: true, unresolved: [] });
  expect(contents(root)).toEqual(after);
  expect(run()).toMatchObject({ written: false, files: [] });
});

test("an upgrade raises a collection of line 0.2 too", () => {
  const root = collection({ "typedmark.md": configuration.replace("0.1.0", "0.2.0"), ".typedmark/schemas/note.md": schema("note").replace("0.1.0", "0.2.0") });
  expect(plan(root)).toMatchObject({ to: "0.5.0", unresolved: [] });
  applyUpgrade(root, plan(root));
  expect(validate(root)).toMatchObject({ specification_version: "0.5.0", valid: true });
});

test("an upgrade to line 0.5 lists what another reading of [[Name.md]] changes (NL-18)", () => {
  const raised = (text: string) => text.replaceAll("specification_version: 0.1.0", "specification_version: 0.4.0");
  const note = (title: string, more = "") => `---\nnote_type: note\ntitle: ${title}\n${more}---\n`;
  const link = "frontmatter: {up: {type: link, format: note_link, nullable: true}}\n";
  const own =
    '<!-- typedmark:expansion {"id":"own","mode":"auto","state":"materialized","source":{"kind":"note_field","note":"[[Hub.md]]","field":"title"},"render":{"item":"${value}"}} -->\nOne\n<!-- /typedmark:expansion -->\n';
  const root = collection({
    "typedmark.md": raised(configuration),
    ".typedmark/schemas/note.md": raised(schema("note", link)),
    "Hub.md": note("Hub"),
    "One.md": note("One", "aliases: [Hub.md]\n"),
    "Text.md": own,
    "a/B.md": note("B"),
    "c/B.md": note("B"),
    "Two.md": note("Two", 'up: "[[B.md]]"\n'),
  });
  const planned = plan(root);
  // The expansion shows another note now, and the link can mean two notes.
  expect(planned.findings.map(({ path, code, severity }) => [path, code, severity])).toEqual([
    ["Text.md", "expansion_drift", "error"],
    ["Two.md", "invalid_note_link", "error"],
  ]);
  const drift = "Its link [[Hub.md]] reaches Hub.md after the upgrade. To keep One.md, write [[/One]] in its start marker, and upgrade then";
  expect(planned.unresolved.map(({ rule, message }) => [rule, message.includes(drift)])).toEqual([
    ["RHT-164", true],
    ["NL-19", false],
  ]);
  write(root, "Text.md", own.replace("[[Hub.md]]", "[[/One]]"));
  expect(plan(root).unresolved.map(({ rule }) => rule)).toEqual(["NL-19"]);
  // The path stays one that a person can copy, also in the JSON of the command.
  renameSync(join(root, "One.md"), join(root, "O--ne.md"));
  write(root, "O--ne.md", note("O--ne", "aliases: [Hub.md]\n").replace("O--ne\n", "O--ne\nlabel: One\n"));
  write(root, "Text.md", own.replace("\nOne\n", "\nO--ne\n"));
  const [stop] = plan(root).unresolved;
  expect(stop!.message).toEndWith(
    "write [[/O--ne]] in its start marker, and upgrade then. In a marker, each hyphen that follows another one is written as a backslash and u002d",
  );
  expect(stop!.message).not.toContain("\\");
});

test("an upgrade lists each link that reaches another file after it (NL-18)", () => {
  const raised = (text: string) => text.replaceAll("specification_version: 0.1.0", "specification_version: 0.4.0");
  const note = (title: string, more = "") => `---\nnote_type: note\ntitle: ${title}\n${more}---\n`;
  const root = collection({
    "typedmark.md": raised(configuration),
    ".typedmark/schemas/note.md": raised(schema("note", "frontmatter: {up: {type: link, format: note_link, nullable: true}}\n")),
    ".typedmark/schemas/memo.md": raised(schema("memo", 'frontmatter: {to: {type: link, format: note_link, default_value: "[[Hub.md]]"}}\n')).replace(
      'folder_pattern: ""',
      "folder_pattern: Memos",
    ),
    "Memos/A.md": note("A").replace("note_type: note", "note_type: memo"),
    "Memos/B.md": note("B").replace("note_type: note", "note_type: memo"),
    "Memos/C.md": note("C", 'to: "[[Alias]]"\n').replace("note_type: note", "note_type: memo"),
    "Hub.md": note("Hub"),
    "Other.md": note("Other", "aliases: [Hub.md]\n"),
    "a/B.md": "",
    "c/B.md": "",
    "Alias.md": `${note("Alias", 'up: "[[Hub.md]]"\n')}[[Hub.md]] [[Hub.md]] [[Hub]] [[Hub.md|x]] \`[[Hub.md]]\` [[#Part]]\n`,
    "Free.md": "[[B.md]] [[Alias.md]] [[Nobody.md]] [[a/B.md]]\n",
  });
  const planned = plan(root);
  expect(planned.unresolved).toEqual([]);
  const hub = { path: "Alias.md", before: "Other.md", after: "Hub.md" };
  expect(planned.links).toEqual([
    { ...hub, link: "[[Hub.md]]", field: "up" },
    { ...hub, link: "[[Hub.md]]" },
    { ...hub, link: "[[Hub.md|x]]" },
    { path: "Free.md", link: "[[B.md]]", before: null, after: null, problem: expect.stringContaining("Ambiguous") },
    { path: "Free.md", link: "[[Alias.md]]", before: null, after: "Alias.md" },
    // Once for all notes of the type without the field.
    { path: "Memos/A.md", link: "[[Hub.md]]", field: "to", type: "memo", before: "Other.md", after: "Hub.md" },
  ]);
  const { stdout } = Bun.spawnSync([process.execPath, cli, "upgrade", root, "--schemas", schemaDirectory]);
  expect(JSON.parse(stdout.toString()).links).toHaveLength(6);
});
