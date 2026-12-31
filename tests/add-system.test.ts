import { expect, test } from "bun:test";
import { existsSync, renameSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateCollection } from "../src/folder";
import { type AddOptions, planAddition } from "../src/add-system";
import { parseMarkdown } from "../src/frontmatter";
import { instantiateSystem } from "../src/system";
import { recoverFiles } from "../src/journal";
import { applyUpdate } from "../src/update";
import { getCapabilities } from "../src/adapter";
import { example as exampleAt, EXAMPLE_VERSION, EXAMPLES, folder, propertySet, REUSE, system, type } from "./compose-fixture";
import { read, schemaDirectory, snapshot, write } from "./update-fixture";

const EMAIL = "email: {type: text, nullable: true}";
const PHONE = "phone: {type: text, nullable: true}";
const PERSON = ".typedmark/schemas/person.md";
const note = (noteType: string, title: string, extra = "") => `---\nnote_type: ${noteType}\ntitle: ${title}\n${extra}---\nText.\n`;
const data = (root: string, path: string) => parseMarkdown(read(root, path)).data as Record<string, any>;

/** A collection made from a system, with files of its own. */
async function collection(from: string, files: Record<string, string> = {}): Promise<string> {
  const root = join(folder(), "mine");
  await instantiateSystem({ sourceRoot: from, targetRoot: root, collectionName: "mine", schemaDirectory });
  for (const [path, content] of Object.entries(files)) write(root, path, content);
  return root;
}
const plan = (collectionRoot: string, systemRoot: string, options?: AddOptions) => planAddition({ collectionRoot, systemRoot, schemaDirectory, options });
const problems = (result: ReturnType<typeof plan>) => result.unresolved.map(({ rule, message }) => `${rule} ${message}`).join("\n");
/** Apply a plan without open points, and check the result as a user does. */
function add(root: string, systemRoot: string, options?: AddOptions) {
  const result = plan(root, systemRoot, options);
  expect(problems(result)).toBe("");
  applyUpdate(root, result);
  const report = validateCollection({
    collectionRoot: root,
    schemaDirectory,
    mode: "instantiated_collection",
    supportedExtensions: getCapabilities().extensions,
  });
  expect(report.results.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(existsSync(join(root, ".typedmark-update"))).toBe(false);
  return result;
}

test.each(EXAMPLES)("a real system joins a collection with notes, %s (SCE-52, SCE-55, SCE-144)", async (line) => {
  const [meetings, example] = [resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems/meeting-management"), exampleAt(line)];
  const root = await collection(meetings, { "Reading list.md": "No type.\n" });
  const before = snapshot(root);
  const result = plan(root, example);
  expect(snapshot(root)).toEqual(before);
  expect(result.artifacts).toContainEqual({ path: "typedmark.md#mandatory_tags", action: "add", value: ["typedmark/example"] });
  // Seven starter notes of the first system are notes of the user now.
  expect(result.tagged).toHaveLength(7);
  expect(result.starters).toEqual([{ path: "Notes/Welcome.md", action: "left_out" }]);
  expect(result.warnings).toEqual([]);
  add(root, example);
  expect(data(root, "typedmark.md").composition.sources.map(({ name }: { name: string }) => name)).toEqual([
    "@developassion/meeting-management",
    "@developassion/typedmark-example",
  ]);
  expect(data(root, "People/Alex Martin.md").tags).toEqual(["typedmark/example"]);
  expect(read(root, "Reading list.md")).toBe("No type.\n");
  expect(existsSync(join(root, "Notes/Welcome.md"))).toBe(false);
  expect(read(root, ".typedmark/licenses/@developassion/typedmark-example/source.md")).toContain("license: MIT");
  // A second time is an update, not an addition.
  expect(problems(plan(root, example))).toContain(`already comes from @developassion/typedmark-example ${EXAMPLE_VERSION}`);
});

test("starter notes are created only on request, and never over a note (SCE-44, SCE-45)", async () => {
  const scaffold =
    "{notes: [{path: persons/Ann.md, note_type: person, values: {title: Ann}}, {path: persons/Bob.md, note_type: person, values: {title: Bob}}]}";
  const people = system("people", { scaffold, files: { ".typedmark/schemas/people.md": null, [PERSON]: type("person") } });
  const root = await collection(system("first", { config: "mandatory_tags: [own]\n" }), { "persons/Ann.md": "Mine.\n" });
  const result = add(root, people, { starters: true });
  expect(result.starters).toEqual([
    { path: "persons/Ann.md", action: "taken" },
    { path: "persons/Bob.md", action: "create" },
  ]);
  expect(read(root, "persons/Ann.md")).toBe("Mine.\n");
  // The tags of the collection reach the new notes.
  expect(data(root, "persons/Bob.md").tags).toEqual(["own"]);
});

test("a file that differs waits for a choice, and the choice holds (SCE-57, SCE-68)", async () => {
  const first = system("first", { files: { [PERSON]: type("person", [EMAIL]), ".typedmark/templates/shared.md": "Same\n" } });
  const next = system("next", { files: { [PERSON]: type("person", [PHONE]), ".typedmark/templates/shared.md": "Same\r\n" } });
  const ann = { "persons/Ann.md": note("person", "Ann") };
  const root = await collection(first, ann);
  const open = plan(root, next);
  expect(problems(open)).toBe(`SCE-57 ${PERSON}: the collection and next differ; choose --keep or --take`);
  expect(open.artifacts).toContainEqual({ path: PERSON, action: "conflict" });
  expect(open.artifacts).toContainEqual({ path: ".typedmark/templates/shared.md", action: "identical" });
  expect(open.files).toEqual([]);
  expect(problems(plan(root, next, { keep: [PERSON], take: [PERSON] }))).toContain("choose --keep or --take");
  expect(problems(plan(root, next, { take: [PERSON, ".typedmark/schemas/none.md"] }))).toContain("none.md is not something that next brings");

  const kept = read(root, PERSON);
  add(root, next, { keep: [PERSON] });
  expect(read(root, PERSON)).toBe(kept);
  const other = await collection(first, ann);
  add(other, next, { take: [PERSON] });
  expect(Object.keys(data(other, PERSON).frontmatter)).toEqual(["title", "phone"]);
  const merged = await collection(first, ann);
  add(merged, next, { replace: { [PERSON]: Buffer.from(type("person", [EMAIL, PHONE])) } });
  expect(Object.keys(data(merged, PERSON).frontmatter)).toEqual(["title", "email", "phone"]);
  const fresh = await collection(first, ann);
  expect(problems(plan(fresh, next, { keep: [PERSON], replace: { "Notes/a.md": Buffer.from("x") } }))).toContain("only a file under .typedmark");
});

test("a taken schema that the notes do not follow stops, and names them (SCE-156)", async () => {
  const root = await collection(system("first", { files: { [PERSON]: type("person", [EMAIL]) } }), {
    "persons/Ann.md": note("person", "Ann", "email: ann@example.com\n"),
  });
  const next = system("next", { files: { [PERSON]: type("person", [PHONE]) } });
  expect(problems(plan(root, next, { take: [PERSON] }))).toBe("ME-15 persons/Ann.md: email is no longer declared for person");
  const strict = system("strict", { files: { [PERSON]: type("person", [EMAIL, "phone: {type: text}"]) } });
  expect(problems(plan(root, strict, { take: [PERSON] }))).toContain("persons/Ann.md");
});

test("a part that the user leaves out does not go in", async () => {
  const next = system("next", { config: "mandatory_tags: [theirs]\n", files: { ".typedmark/templates/extra.md": "Extra\n" } });
  const root = await collection(system("first"), { "firsts/One.md": note("first", "One") });
  const result = add(root, next, { keep: ["typedmark.md#mandatory_tags", ".typedmark/templates/extra.md"] });
  expect(result.tagged).toEqual([]);
  expect(data(root, "typedmark.md")).not.toHaveProperty("mandatory_tags");
  expect(existsSync(join(root, ".typedmark/templates/extra.md"))).toBe(false);
});

test("a note never changes type or leaves the collection in silence (CM-73)", async () => {
  const mapping = (rule: string) => ({ config: `note_type_mappings: [${rule}]\n` });
  const next = (options: object) => system("next", options);
  const first = system("first", {
    config: "note_type_mappings: [{kind: folder, folder: firsts/, note_type: first}, {kind: frontmatter_field, field: note_type}]\n",
  });
  const root = await collection(first, { "firsts/One.md": "---\ntitle: One\n---\n", "nexts/Two.md": "---\ntitle: Two\n---\n", "Drafts/x.md": "Draft.\n" });
  // The rules of the collection come first, so its note stays; an untyped note is announced.
  const result = add(root, next(mapping("{kind: folder, folder: firsts/, note_type: next}, {kind: folder, folder: nexts/, note_type: next}")));
  expect(result.managed).toEqual([{ path: "nexts/Two.md", note_type: "next" }]);
  expect(data(root, "typedmark.md").note_type_mappings).toHaveLength(4);
  const hiding = next({ config: 'exclude_paths: ["Drafts/**"]\n' });
  const second = await collection(first, { "Drafts/x.md": "Draft.\n" });
  expect(problems(plan(second, hiding))).toContain("Drafts/x.md: the system excludes what the collection has");
  add(second, hiding, { keep: ["typedmark.md#exclude_paths"] });
});

test("a setting that differs is a choice, and a new one is reported (SCE-66, SCE-154)", async () => {
  const first = system("first", { config: "timezone: UTC\nvalidation_defaults: {unknown_field: error}\n" });
  const next = system("next", { config: "timezone: Europe/Brussels\nvalidation_defaults: {unknown_field: warn, template_drift: warn}\n" });
  const root = await collection(first);
  const paths = ["typedmark.md#timezone", "typedmark.md#validation_defaults.unknown_field"];
  expect(
    problems(plan(root, next))
      .split("\n")
      .map((line) => line.split(" ")[1]),
  ).toEqual(
    paths
      .map((path) => `${path}:`)
      .sort()
      .reverse(),
  );
  const result = add(root, next, { keep: [paths[0]!], take: [paths[1]!] });
  expect(result.artifacts).toContainEqual({ path: "typedmark.md#validation_defaults.template_drift", action: "add", value: "warn" });
  expect(data(root, "typedmark.md")).toMatchObject({ timezone: "UTC", validation_defaults: { unknown_field: "warn", template_drift: "warn" } });
});

test("default property sets stay with their own types, and an unclear one is asked (SCE-60 to SCE-62)", async () => {
  const set = (name: string) => ({ [`.typedmark/property-sets/${name}.md`]: propertySet(name, `${name}: {type: text, nullable: true}`) });
  const next = system("next", { extensions: REUSE, config: "default_property_sets: [rank]\n", files: set("rank") });
  const first = system("first", { extensions: REUSE, config: "default_property_sets: [audit]\n", files: set("audit") });
  const root = await collection(first);
  expect(problems(plan(root, next))).toContain("audit");
  const result = add(root, next, { excludeSets: ["audit"] });
  expect(result.exclusions).toEqual([
    { note_type: "first", property_set: "rank", default_of: "next" },
    { note_type: "next", property_set: "audit", default_of: "the collection" },
  ]);
  expect(data(root, ".typedmark/schemas/first.md").exclude_property_sets).toEqual(["rank"]);
  expect(data(root, ".typedmark/schemas/next.md").exclude_property_sets).toEqual(["audit"]);
  const shared = await collection(first);
  add(shared, next, { applySets: ["audit"] });
  expect(data(shared, ".typedmark/schemas/next.md")).not.toHaveProperty("exclude_property_sets");
  // Without a source system, every default is the collection's own (SCE-62).
  const own = await collection(first);
  write(own, "typedmark.md", read(own, "typedmark.md").replace(/composition:\n(?: .*\n)+/u, ""));
  add(own, next);
  expect(data(own, ".typedmark/schemas/next.md")).not.toHaveProperty("exclude_property_sets");
  expect(data(own, "typedmark.md").composition.sources).toEqual([{ name: "next", version: "1.0.0" }]);
});

test("what cannot be combined stops with a reason (SCE-56, SCE-58, SCE-154)", async () => {
  const root = await collection(system("first", { files: { [PERSON]: type("person", [EMAIL]) } }), { "Notes/a.md": "Text.\n" });
  expect(problems(plan(root, system("mine")))).toContain("CM-131 mine is the name of the collection");
  const meta = system("other", {
    config: "metadata_directory: meta\n",
    files: { ".typedmark/schemas/other.md": null, "meta/schemas/other.md": type("other") },
  });
  expect(problems(plan(root, meta))).toContain("SCE-58");
  expect(problems(plan(root, join(root, "none")))).toContain("SCE-42");
  const template = system("next", { files: { [PERSON]: type("person", [PHONE]), ".typedmark/templates/person.md": "Next\n" } });
  expect(problems(plan(root, template, { keep: [PERSON] }))).toContain("SCE-56 The type person comes from the collection");
  const cased = system("next", {
    scaffold: "{notes: [{path: notes/b.md, note_type: next, values: {title: b}}]}",
    files: { ".typedmark/schemas/next.md": type("next").replace("nexts", "notes") },
  });
  expect(problems(plan(root, cased, { starters: true }))).toContain("Notes and notes differ only in case");
  write(root, "firsts/Bad.md", note("first", "Other name"));
  expect(problems(plan(root, system("next")))).toContain("SCE-119 The collection does not conform");
});

test("bytes that need no change stay, and a failed write puts them back (EXT-27)", async () => {
  const root = await collection(system("first"), { "firsts/One.md": "---\r\nnote_type: first\r\ntitle: One # name\r\n---\r\nText  \r\n" });
  const config = read(root, "typedmark.md").replace("name: mine\n", "# My notes\nname: mine\n");
  write(root, "typedmark.md", config);
  const next = system("next", { config: "mandatory_tags: [theirs]\n" });
  const before = snapshot(root);
  const result = plan(root, next);
  write(root, "firsts/One.md", "changed");
  expect(() => applyUpdate(root, result)).toThrow("changed after the plan");
  write(root, "firsts/One.md", before["firsts/One.md"]!);
  expect(snapshot(root)).toEqual(before);
  add(root, next);
  expect(read(root, "typedmark.md")).toContain("# My notes\nname: mine\n");
  expect(read(root, "firsts/One.md")).toBe("---\r\nnote_type: first\r\ntags:\r\n  - theirs\r\ntitle: One # name\r\n---\r\nText  \r\n");
  write(root, ".typedmark-update/x", "");
  expect(problems(plan(root, next))).toContain("--recover");
  recoverFiles(root);
});

test("a tag that is added keeps every other key and comment of a file (ER-1)", async () => {
  const next = system("next", { config: "mandatory_tags: [theirs]\nexclude_paths: [Old/**]\n" });
  const root = await collection(system("first", { config: "mandatory_tags: [own]\n" }), {
    "firsts/One.md": "---\nnote_type: first\ntitle: One\ntags:\n  - own # mine\ndc:creator: Bob\nC#: expert\n---\nText.\n",
    "firsts/Two.md": "---\nnote_type: first\ntitle: Two\ntags: &t [own]\nkeywords: *t\n---\n",
    "firsts/Three.md": "---\n{note_type: first, title: Three, tags: [own]}\n---\n",
  });
  write(root, "typedmark.md", read(root, "typedmark.md").replace(/mandatory_tags:.*\n(?: {2}- .*\n)*/u, "mandatory_tags:\n  # for search\n  - own\n"));
  // What the editor cannot change safely is named, not guessed.
  expect(
    problems(plan(root, next))
      .split("\n")
      .map((line) => line.split(":")[0]),
  ).toEqual(["ER-1 firsts/Three.md", "ER-1 firsts/Two.md"]);
  for (const name of ["Two", "Three"]) write(root, `firsts/${name}.md`, note("first", name, "tags: [own]\n"));
  add(root, next);
  expect(read(root, "firsts/One.md")).toBe("---\nnote_type: first\ntitle: One\ntags:\n  - own # mine\n  - theirs\ndc:creator: Bob\nC#: expert\n---\nText.\n");
  expect(read(root, "typedmark.md")).toContain("mandatory_tags:\n  # for search\n  - own\n  - theirs\n");
});

test("a starter note never lands outside the collection, and its type must be there (SCE-44)", async () => {
  const next = system("next", { scaffold: "{notes: [{path: nexts/Bob.md, note_type: next, values: {title: Bob}}]}" });
  const stop = async (change: (root: string) => void, options: AddOptions = {}) => {
    const root = await collection(system("first"));
    change(root);
    return problems(plan(root, next, { starters: true, ...options }));
  };
  expect(await stop((root) => symlinkSync(folder(), join(root, "nexts"), "junction"))).toContain("nexts is a link to another folder; run without --starters");
  expect(await stop((root) => write(root, "nexts/typedmark.md", "---\nname: other\n---\n"))).toContain("nexts is a collection of its own");
  const hide = (root: string) => write(root, "typedmark.md", read(root, "typedmark.md").replace("name: mine\n", "name: mine\nexclude_paths: [nexts/**]\n"));
  expect(await stop(hide)).toContain("the collection excludes this path");
  expect(await stop(() => undefined, { keep: [".typedmark/schemas/next.md"] })).toContain("the type next is left out");
  // The collection has another name for the metadata directory than the system (SCE-198).
  const rename = (root: string) => {
    renameSync(join(root, ".typedmark"), join(root, "nexts"));
    const config = read(root, "typedmark.md").replace(/^specification_version: .*$/mu, "specification_version: 0.5.0");
    write(root, "typedmark.md", config.replace("name: mine\n", "name: mine\nmetadata_directory: nexts\n"));
  };
  expect(await stop(rename)).toContain("SCE-44 The starter note nexts/Bob.md cannot be created: nexts does not hold notes; run without --starters");
  // Without the starter, the type could still file no note (CM-548).
  expect(await stop(rename, { starters: false })).toBe(
    "CM-548 The type next files its notes in nexts, the metadata directory of the collection; rename that directory first",
  );
});

test("a link of an existing note keeps its target, or the plan stops (ER-10)", async () => {
  const next = system("next", {
    config: "note_type_mappings: [{kind: folder, folder: nexts/, note_type: next}]\n",
    scaffold: "{notes: [{path: nexts/Ann.md, note_type: next, values: {title: Ann}}]}",
  });
  const root = await collection(system("first"), {
    "firsts/One.md": note("first", "One").replace("Text.", "See [[bob]] and [[Ann]]."),
    "Notes/bob.md": "Bob.\n",
    "Old/People/Ann.md": "Ann.\n",
    "nexts/Robert.md": "---\ntitle: Robert\nid: bob\n---\n",
  });
  const lines = problems(plan(root, next, { starters: true }));
  expect(lines).toContain("firsts/One.md: the link to Notes/bob.md would go to nexts/Robert.md");
  expect(lines).toContain("firsts/One.md: the link to Old/People/Ann.md would go to nexts/Ann.md");
});

test("a taken schema shows each value that it changes, at every depth (SCE-68, ME-15)", async () => {
  const person = (state: string, fields: string) =>
    type(
      "person",
      [`state: {type: text, default_value: ${state}}`, `address: {type: object, nullable: true, fields: {${fields}}}`],
      "x_owner: " + state + "\n",
    );
  const street = "street: {type: text, nullable: true}";
  const first = system("first", { files: { [PERSON]: person("active", `${street}, city: {type: text, nullable: true}`) } });
  const next = system("next", { files: { [PERSON]: person("retired", street) } });
  const root = await collection(first, {
    "persons/Ann.md": note("person", "Ann", "address: {street: A}\n"),
    "persons/Bob.md": note("person", "Bob", "state: active\n"),
  });
  const result = add(root, next, { take: [PERSON] });
  expect(result.values).toEqual([{ note_type: "person", field: "state", notes: 1 }]);
  expect(result.artifacts).toContainEqual({ path: PERSON, action: "replace", lost_vendor_keys: ["x_owner"] });
  const nested = await collection(first, { "persons/Ann.md": note("person", "Ann", "address: {street: A, city: B}\n") });
  expect(problems(plan(nested, next, { take: [PERSON] }))).toBe("ME-15 persons/Ann.md: address.city is no longer declared for person");
});

test("a reviewed file of a new type stays a type of the system (SCE-60, SCE-62)", async () => {
  const set = (name: string) => ({ [`.typedmark/property-sets/${name}.md`]: propertySet(name, `${name}: {type: text, nullable: true}`) });
  const next = system("next", { extensions: REUSE, config: "default_property_sets: [rank]\n", files: set("rank") });
  const root = await collection(system("first", { extensions: REUSE, config: "default_property_sets: [audit]\n", files: set("audit") }));
  const path = ".typedmark/schemas/next.md";
  const replace = { [path]: Buffer.from(`${type("next")}Reviewed.\n`) };
  expect(problems(plan(root, next, { replace }))).toContain("--exclude-set audit");
  add(root, next, { replace, excludeSets: ["audit"] });
  expect(data(root, path).exclude_property_sets).toEqual(["audit"]);
  expect(read(root, path)).toEndWith("Reviewed.\n");
});

test("exact integers, hidden attachments, unusual files, and Unicode names are safe (EXT-27, EXT-28)", async () => {
  const big = (value: string) => ({ config: `x_account: ${value}\n` });
  const first = system("first", big("12345678901234567891"));
  expect(problems(plan(await collection(first), system("next", big("12345678901234567892"))))).toContain(
    "typedmark.md#x_account: the collection and next differ",
  );
  const root = await collection(system("first"), {
    "firsts/One.md": note("first", "One").replace("Text.", "![[pic.png]]"),
    "firsts/pic.png": "x",
    // No type uses this template, and its frontmatter is not YAML.
    ".typedmark/templates/draft.md": '---\ntitle: "{{title}}" by {{author}}\n---\n',
    [".typedmark/templates/\u00e9/a.md".normalize("NFD")]: "Mine.\n",
  });
  const hiding = system("next", {
    config: 'x_account: 12345678901234567891\nexclude_paths: ["**/*.png"]\n',
    files: { ".typedmark/templates/\u00e9/b.md": "New.\n" },
  });
  expect(problems(plan(root, hiding))).toContain("firsts/pic.png: the system excludes what the collection has");
  const result = add(root, hiding, { keep: ["typedmark.md#exclude_paths"] });
  expect(read(root, "typedmark.md")).toContain("x_account: 12345678901234567891\n");
  expect(result.files.map(({ path }) => path)).toContain(".typedmark/templates/\u00e9/b.md".normalize("NFD"));
  // The attribution of a source cannot be left out (SCE-152).
  expect(problems(plan(await collection(system("first")), hiding, { keep: [".typedmark/licenses/next/source.md"] }))).toContain("SCE-113");
});
