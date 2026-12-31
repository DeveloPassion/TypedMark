import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { composeSystems, CompositionError } from "../src/compose";
import { parseMarkdown } from "../src/frontmatter";
import { example, EXAMPLES, folder, propertySet, REUSE, system, type } from "./compose-fixture";
import { read, schemaDirectory, snapshot, write } from "./update-fixture";

const compose = (sourceRoots: string[], targetRoot = join(folder(), "deep", "mine")) =>
  composeSystems({ sourceRoots, targetRoot, collectionName: "mine", description: "Mine.", schemaDirectory }).then((result) => ({
    ...result,
    root: targetRoot,
  }));
/** The reasons of a refused composition, after checking that it left nothing behind. */
async function refused(sourceRoots: string[]): Promise<string> {
  const parent = folder();
  const error = await compose(sourceRoots, join(parent, "deep", "mine")).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(CompositionError);
  expect(readdirSync(parent)).toEqual([]);
  return (error as CompositionError).message;
}
const config = (root: string) => parseMarkdown(read(root, "typedmark.md")).data as Record<string, any>;

test.each(EXAMPLES)("real systems combine into one valid collection, and two runs are identical, %s (SCE-52, SCE-70, SCE-144)", async (line) => {
  const sources = [resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems/meeting-management"), example(line)];
  const [first, second] = await Promise.all([compose(sources), compose(sources)]);
  expect(snapshot(first.root)).toEqual(snapshot(second.root));
  expect(first.report).toMatchObject({ evaluation: "complete", valid: true, results: [] });
  expect(first.validateOffline().valid).toBe(true);
  expect(first.collisions).toEqual([]);
  // The specification version is in the list only when the two releases declare different ones.
  if (line === "example at line 0.1") expect(first.settings.map(({ setting }) => setting)).toContain("specification_version");
  expect(first.settings.filter(({ setting }) => setting !== "specification_version")).toEqual([
    { setting: "mandatory_tags", value: "typedmark/example", declared_by: ["@developassion/typedmark-example"] },
  ]);
  expect(config(first.root).composition.sources.map((source: { name: string }) => source.name)).toEqual([
    "@developassion/meeting-management",
    "@developassion/typedmark-example",
  ]);
  // The tag of one source reaches the starter notes of the other.
  expect(parseMarkdown(read(first.root, "People/Alex Martin.md")).data.tags).toEqual(["typedmark/example"]);
  expect(existsSync(join(first.root, ".typedmark/history.md"))).toBe(false);
});

test("a later source replaces a file whole, and the report names both (SCE-57, SCE-67, SCE-68, SCE-152)", async () => {
  const shared = (field: string) => ({ ".typedmark/schemas/person.md": type("person", [field]), LICENSE: `License of ${field}\n` });
  const first = system("first", {
    config: "license: MIT\npublisher: {name: Ann}\nlabel: First\n",
    scaffold: "{folders: [Inbox], notes: [{path: persons/Ann.md, note_type: person, values: {title: Ann}}]}",
    files: { ...shared("email: {type: text, nullable: true}"), ".typedmark/templates/shared.md": "Same\n" },
  });
  const second = system("second", {
    scaffold: "{folders: [Inbox], notes: [{path: persons/Ann.md, note_type: person, values: {title: Ann, phone: '1'}}]}",
    files: { ...shared("phone: {type: text, nullable: true}"), ".typedmark/templates/shared.md": "Same\r\n" },
  });
  const result = await compose([first, second]);
  const both = { sources: ["first", "second"], winner: "second" };
  expect(result.collisions).toEqual([
    { artifact: ".typedmark/schemas/person.md", ...both, identical: false },
    { artifact: ".typedmark/templates/shared.md", ...both, identical: true },
    { artifact: "persons/Ann.md", ...both, identical: false },
  ]);
  expect(Object.keys(parseMarkdown(read(result.root, ".typedmark/schemas/person.md")).data.frontmatter as object)).toEqual(["title", "phone"]);
  expect(parseMarkdown(read(result.root, "persons/Ann.md")).data.phone).toBe("1");
  expect(config(result.root)).not.toHaveProperty("license");
  expect(config(result.root)).not.toHaveProperty("label");
  expect(read(result.root, ".typedmark/licenses/first/LICENSE")).toBe("License of email: {type: text, nullable: true}\n");
  expect(read(result.root, ".typedmark/licenses/second/LICENSE")).toContain("phone");
  expect(parseMarkdown(read(result.root, ".typedmark/licenses/first/source.md")).data).toEqual({
    name: "first",
    version: "1.0.0",
    license: "MIT",
    publisher: { name: "Ann" },
  });
  // The other order gives the other winner.
  expect((await compose([second, first])).collisions[0]!.winner).toBe("first");
});

test("configuration merges by its own rules (SCE-59, SCE-65, SCE-66, SCE-143)", async () => {
  const first = system("first", {
    config:
      "mandatory_tags: [a, b]\nvalidation_defaults: {unknown_field: error, template_drift: warn}\nvocabularies: {size: {values: [s, m]}}\ntimezone: Europe/Brussels\n",
  });
  const second = system("second", {
    config:
      "mandatory_tags: [b, c]\nvalidation_defaults: {unknown_field: warn}\nvocabularies: {size: {values: [s, m, l]}}\nexclude_paths: [Drafts/**]\nnote_type_mappings: [{kind: folder, folder: seconds/, note_type: second}]\n",
  });
  const result = await compose([first, second]);
  expect(config(result.root)).toMatchObject({
    mandatory_tags: ["a", "b", "c"],
    validation_defaults: { unknown_field: "warn", template_drift: "warn" },
    vocabularies: { size: { values: ["s", "m", "l"] } },
    timezone: "Europe/Brussels",
    // A key that a source leaves out still brings its default (CM-67, CM-200).
    exclude_paths: [".git/**", "Drafts/**"],
    note_type_mappings: [
      { kind: "frontmatter_field", field: "note_type" },
      { kind: "folder", folder: "seconds/", note_type: "second" },
    ],
  });
  expect(result.collisions.map(({ artifact, winner }) => [artifact, winner])).toEqual([
    ["typedmark.md#validation_defaults.unknown_field", "second"],
    ["typedmark.md#vocabularies.size", "second"],
  ]);
  // A list that every source declares still tells which entries reach the others.
  expect(result.settings).toContainEqual({ setting: "mandatory_tags", value: "a", declared_by: ["first"] });
  expect(result.settings).toContainEqual({ setting: "mandatory_tags", value: "c", declared_by: ["second"] });
  expect(result.settings).toContainEqual({ setting: "exclude_paths", value: "Drafts/**", declared_by: ["second"] });
  // The second source replaced this default, so it reaches its notes only through the first.
  expect(result.settings).toContainEqual({ setting: "exclude_paths", value: ".git/**", declared_by: ["first"] });
  expect(result.settings.some(({ value }) => value === "b")).toBe(false);
  expect(result.settings).toContainEqual({ setting: "timezone", value: "Europe/Brussels", declared_by: ["first"] });
});

test("the default property sets of one source stay away from the types of another (SCE-60, SCE-61, SCE-63)", async () => {
  const first = system("first", {
    extensions: REUSE,
    config: "default_property_sets: [audit, rank]\n",
    files: {
      ".typedmark/property-sets/audit.md": propertySet("audit", "checked: {type: checkbox, default_value: false}"),
      ".typedmark/property-sets/rank.md": propertySet("rank", "rank: {type: integer, nullable: true}"),
    },
  });
  // Uses one of the names as an opt-in set, which must keep working.
  const second = system("second", {
    extensions: REUSE,
    files: {
      ".typedmark/schemas/second.md": type("second", [], "property_sets: [rank]\n"),
      ".typedmark/property-sets/rank.md": propertySet("rank", "rank: {type: integer, nullable: true}"),
    },
  });
  const result = await compose([first, second]);
  expect(result.exclusions).toEqual(
    ["audit", "rank"].map((set) => ({ note_type: "second", property_set: set, schema_source: "second", default_of: ["first"] })),
  );
  expect(parseMarkdown(read(result.root, ".typedmark/schemas/second.md")).data).toMatchObject({
    property_sets: ["rank"],
    exclude_property_sets: ["audit", "rank"],
  });
  expect(parseMarkdown(read(result.root, ".typedmark/schemas/first.md")).data).not.toHaveProperty("exclude_property_sets");
});

test("a composition that needs a decision stops and writes nothing (SCE-54, SCE-58, SCE-154)", async () => {
  const plain = system("plain");
  expect(await refused([plain, plain])).toContain("plain is named twice");
  expect(await refused([plain, system("mine")])).toContain("mine is the name of a source");
  expect(await refused([system("a", { config: "timezone: UTC\n" }), system("b", { config: "timezone: Europe/Brussels\n" })])).toBe(
    "SCE-54 timezone has no merge rule, and its value differs between a, b",
  );
  const other = system("other", {
    config: "metadata_directory: meta\n",
    files: { ".typedmark/schemas/other.md": null, "meta/schemas/other.md": type("other") },
  });
  expect(await refused([plain, other])).toContain("SCE-58 The metadata directories differ: .typedmark, meta");
  expect(await refused([plain, join(plain, "missing")])).toContain("is not a system");
  const cased = [system("a", { scaffold: "{folders: [Notes/Old]}" }), system("b", { scaffold: "{folders: [notes]}" })];
  expect(await refused(cased)).toContain("Notes and notes differ only in case");
});

test("a type or a starter note never ends with the template of another source (SCE-56)", async () => {
  const person = (field: string) => type("person", [field]);
  const EMAIL = "email: {type: text, nullable: true}";
  const first = (extra: Record<string, string> = {}, scaffold?: string) =>
    system("first", { scaffold, files: { ".typedmark/schemas/person.md": person(EMAIL), ".typedmark/templates/person.md": "First\n", ...extra } });
  const without = system("second", { files: { ".typedmark/schemas/person.md": person("phone: {type: text, nullable: true}") } });
  // Line 0.1 stops, and 0.2.0 leaves the template out (FND-97, SCE-188).
  expect(await refused([first(), without])).toBe(
    "SCE-56 The type person comes from second, but its template .typedmark/templates/person.md comes from first; specification 0.2.0 leaves that template out, so raise one of the sources to 0.5.0 with the upgrade command first",
  );
  // The same schema in both sources is the one the template was written for.
  const equal = system("second", { files: { ".typedmark/schemas/person.md": person(EMAIL) } });
  expect((await compose([first(), equal])).report.valid).toBe(true);
  const starter = "{notes: [{path: persons/Ann.md, note_type: person, from_template: starter/hello.md, values: {title: Ann}}]}";
  const replacing = system("second", { files: { ".typedmark/templates/starter/hello.md": "Other\n" } });
  expect(await refused([first({ ".typedmark/templates/starter/hello.md": "Hello\n" }, starter), replacing])).toContain(
    "The starter note persons/Ann.md comes from first",
  );
});

test("a result that does not conform stops, although each source does (SCE-64, SCE-150)", async () => {
  const link = "owner: {type: link, format: note_link, validate_exists: true, targets: [person], nullable: true}";
  const scaffold = "{notes: [{path: persons/Ann.md, note_type: person, values: {title: Ann, email: a@example.com}}]}";
  const first = system("first", {
    scaffold,
    files: { ".typedmark/schemas/first.md": type("first", [link]), ".typedmark/schemas/person.md": type("person", ["email: {type: text, nullable: true}"]) },
  });
  const second = system("second", { files: { ".typedmark/schemas/person.md": type("person") } });
  expect(await refused([first, second])).toContain("email");
});

test("an existing target or one inside a source is refused", async () => {
  const [first, second, target] = [system("first"), system("second"), folder()];
  mkdirSync(join(target, "mine"));
  await expect(compose([first, second], join(target, "mine"))).rejects.toThrow("Target already exists");
  await expect(compose([first, second], join(second, "mine"))).rejects.toThrow("outside the source system");
});

test("licenses that a source inherited do not replace those of a source (SCE-152)", async () => {
  const b = system("b", { config: "license: Apache-2.0\n", files: { LICENSE: "New\n" } });
  const a = system("a", { files: { ".typedmark/licenses/b/LICENSE": "Old\n" } });
  write(a, "typedmark.md", `${read(a, "typedmark.md")}Copyright Ann.\n`);
  const result = await compose([b, a]);
  expect(result.collisions).toEqual([]);
  expect(read(result.root, ".typedmark/licenses/b/LICENSE")).toBe("New\n");
  expect(read(result.root, ".typedmark/licenses/a/licenses/b/LICENSE")).toBe("Old\n");
  expect(read(result.root, ".typedmark/licenses/a/source.md")).toContain("Copyright Ann.");
});

test("license files keep their names and content, and never pass for artifacts (SCE-191 to SCE-194)", async () => {
  const names = [
    "LICENSE",
    "licenses/MIT.txt",
    "Licence.md",
    "LICENCES-old/a/b.txt",
    "Notice_1",
    "NOTICES",
    "copying.LESSER",
    "COPYRIGHT",
    "Authors",
    "ATTRIBUTION",
  ];
  const kept = Object.fromEntries(names.map((name) => [name, `${name}  \r\n`]));
  // Files that would be broken artifacts in another place.
  const inherited = { ".typedmark/licenses/b/schemas/x.md": "---\n[\n---\n", ".typedmark/licenses/b/typedmark.md": "---\nname: [\n---\n" };
  const a = system("a", { config: "license: MIT\n", files: { ...kept, ...inherited, LICENSED: "no\n", "README.md": "no\n" } });
  const result = await compose([a, system("b")]);
  for (const [name, content] of Object.entries(kept)) expect(read(result.root, `.typedmark/licenses/a/${name}`)).toBe(content);
  for (const [path, content] of Object.entries(inherited)) expect(read(result.root, path.replace("licenses/", "licenses/a/licenses/"))).toBe(content);
  for (const name of ["LICENSED", "README.md"]) expect(existsSync(join(result.root, ".typedmark/licenses/a", name))).toBe(false);
  expect(read(result.root, ".typedmark/licenses/a/source.md")).toBe("---\nlicense: MIT\nname: a\nversion: 1.0.0\n---\n");
  expect(result.validateOffline().results).toEqual([]);
  // Two places of one source that become one never lose a file.
  const twice = system("twice", { files: { "licenses/b/LICENSE": "Mine\n", ".typedmark/licenses/b/LICENSE": "Other\n" } });
  expect(await refused([twice, system("b")])).toContain("SCE-193 twice has two different license files for .typedmark/licenses/twice/licenses/b/LICENSE");
});

test("vendor values never change in silence (EXT-27, EXT-28)", async () => {
  const person = (extra: string) => ({ ".typedmark/schemas/person.md": type("person", [], extra) });
  const first = system("first", { files: person("x_ui: {color: red}\nx_first: keep\n") });
  expect(await refused([first, system("second", { files: person("x_ui: {color: blue}\n") })])).toContain(
    "EXT-28 .typedmark/schemas/person.md: first and second give x_ui",
  );
  const result = await compose([first, system("second", { files: person("x_ui: {color: red}\n") })]);
  expect(result.collisions[0]!.lost_vendor_keys).toEqual(["x_first"]);
  expect(await refused([system("a", { config: "x_ui: 1\n" }), system("b", { config: "x_ui: 2\n" })])).toContain("EXT-28 x_ui");
});

test("two sources that disagree on a vendor key stay a conflict when a third one replaces both (SCE-165)", async () => {
  const from = (name: string, extra: string) => system(name, { files: { ".typedmark/schemas/person.md": type("person", [], extra) } });
  for (const extras of [
    ["x_ui: 1\n", "x_ui: 2\n", ""],
    ["x_ui: 1\n", "", "x_ui: 2\n"],
  ])
    expect(await refused(extras.map((extra, index) => from(`source-${index}`, extra)))).toContain("EXT-28 .typedmark/schemas/person.md");
});

test("a mapping rule that several sources bring is written once (SCE-65, SCE-162)", async () => {
  const rule = "note_type_mappings: [{kind: folder, folder: seconds/, note_type: second}]\n";
  const result = await compose([system("first"), system("second", { config: rule }), system("third")]);
  expect(config(result.root).note_type_mappings).toEqual([
    { kind: "frontmatter_field", field: "note_type" },
    { kind: "folder", folder: "seconds/", note_type: "second" },
  ]);
});

test("a changed order of default property sets is reported (SCE-59)", async () => {
  const sets = Object.fromEntries(["x", "y"].map((set) => [`.typedmark/property-sets/${set}.md`, propertySet(set, `f: {type: text, default_value: ${set}}`)]));
  const [a, b] = [
    ["a", "[x, y]"],
    ["b", "[y, x]"],
  ].map(([name, order]) => system(name!, { extensions: REUSE, config: `default_property_sets: ${order}\n`, files: sets }));
  expect((await compose([a!, b!])).collisions).toContainEqual({
    artifact: "typedmark.md#default_property_sets",
    sources: ["a", "b"],
    winner: "a",
    identical: false,
  });
});

test("an equal schema counts as an author of the template, wherever it comes in the order", async () => {
  const person = (field: string) => ({ ".typedmark/schemas/person.md": type("person", [`${field}: {type: text, nullable: true}`]) });
  const a = system("a", { files: { ...person("email"), ".typedmark/templates/person.md": "Hello\n" } });
  expect((await compose([a, system("b", { files: person("phone") }), system("c", { files: person("email") })])).report.valid).toBe(true);
});

test("a template whose text would become frontmatter is refused", async () => {
  const a = system("a", { files: { ".typedmark/templates/a.md": "--- \naliases: [Z]\n--- \nBody\n" } });
  expect(await refused([a, system("b")])).toContain("has no canonical form");
});

test("a folder that cannot be made leaves no parents behind", async () => {
  const parent = folder();
  // The second name is too long for any disk.
  await expect(compose([system("a"), system("b")], join(parent, "new", "x".repeat(300), "mine"))).rejects.not.toBeInstanceOf(CompositionError);
  expect(readdirSync(parent)).toEqual([]);
});

test("the command prints an integer of a source, whatever its size", async () => {
  const target = join(folder(), "mine");
  const [a, b] = [system("a", { config: "x_account: 12345678901234567891\nx_level: 5\n" }), system("b")];
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const run = Bun.spawnSync([
    process.execPath,
    cli,
    "compose",
    target,
    "--name",
    "mine",
    "--description",
    "d",
    "--source",
    a,
    "--source",
    b,
    "--schemas",
    schemaDirectory,
  ]);
  expect(run.exitCode).toBe(0);
  expect(JSON.parse(run.stdout.toString()).settings).toEqual([
    { setting: "x_account", value: "12345678901234567891", declared_by: ["a"] },
    { setting: "x_level", value: 5, declared_by: ["a"] },
  ]);
});
