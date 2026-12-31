import { expect, test } from "bun:test";
import { existsSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { validateCollection } from "../src/folder";
import { getCapabilities } from "../src/adapter";
import { type AddOptions, planAddition } from "../src/add-system";
import { parseMarkdown } from "../src/frontmatter";
import { applyUpdate, planUpdate, type UpdateOptions } from "../src/update";
import { composed, example as exampleAt, EXAMPLE_VERSION, EXAMPLES, folder, instantiated, propertySet, release, REUSE, type } from "./compose-fixture";
import { read, schemaDirectory, snapshot, write } from "./update-fixture";

const EMAIL = "email: {type: text, nullable: true}";
const PHONE = "phone: {type: text, nullable: true}";
const PERSON = ".typedmark/schemas/person.md";
const data = (root: string, path: string) => parseMarkdown(read(root, path)).data as Record<string, any>;
const note = (noteType: string, title: string, extra = "") => `---\nnote_type: ${noteType}\ntitle: ${title}\n${extra}---\nText.\n`;

function add(root: string, systemRoot: string, options?: AddOptions) {
  const result = planAddition({ collectionRoot: root, systemRoot, schemaDirectory, options });
  expect(result.unresolved).toEqual([]);
  applyUpdate(root, result);
}
const plan = (collectionRoot: string, fromRoot: string, toRoot: string, sourceRoots: string[], options?: UpdateOptions) =>
  planUpdate({ collectionRoot, fromRoot, toRoot, sourceRoots, schemaDirectory, options });
const problems = (result: ReturnType<typeof plan>) => result.unresolved.map(({ rule, message }) => `${rule} ${message}`).join("\n");
/** Apply a plan without open points, and check the result as a user does. */
function update(...input: Parameters<typeof plan>) {
  const result = plan(...input);
  expect(problems(result)).toBe("");
  applyUpdate(input[0], result);
  const report = validateCollection({
    collectionRoot: input[0],
    schemaDirectory,
    mode: "instantiated_collection",
    supportedExtensions: getCapabilities().extensions,
  });
  expect(report.results.filter(({ severity }) => severity === "error")).toEqual([]);
  return result;
}
const actions = (result: ReturnType<typeof plan>) => Object.fromEntries(result.artifacts.map(({ path, action }) => [path, action]));

test.each(EXAMPLES)("each source of a collection updates: instantiated, added, or composed, %s (SCE-109 to SCE-119)", async (line) => {
  const [meetings, example] = [resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems/meeting-management"), exampleAt(line)];
  const next = folder();
  for (const [path, content] of Object.entries({ ...snapshot(join(meetings, ".typedmark"), "") })) write(next, `.typedmark/${path}`, content);
  write(next, "typedmark.md", read(meetings, "typedmark.md").replace(/^version: .*$/mu, "version: 9.0.0"));
  const history = read(next, ".typedmark/history.md").replace(/\r\n/gu, "\n");
  const end = history.indexOf("\n---\n", 4);
  write(
    next,
    ".typedmark/history.md",
    `${history.slice(0, end)}\n  - version: 9.0.0\n    changes:\n      - {op: add_field, note_type: person, field: nickname}${history.slice(end)}`,
  );
  write(next, PERSON, read(next, PERSON).replace(/^frontmatter:\r?\n/mu, "frontmatter:\n  nickname: {type: text, nullable: true}\n"));

  const added = await instantiated(meetings);
  add(added, example);
  const first = update(added, meetings, next, [example]);
  // Only what the release changes is in the plan: nothing looks like a local change.
  expect(actions(first)).toEqual({ ".typedmark/history.md": "replace", [PERSON]: "replace" });
  expect(first.operations.map(({ notes }) => notes)).toEqual([2]);
  expect(data(added, "People/Alex Martin.md")).toHaveProperty("nickname", null);
  expect(data(added, "typedmark.md").composition.sources.map(({ version }: { version: string }) => version)).toEqual(["9.0.0", EXAMPLE_VERSION]);

  const both = await composed([meetings, example]);
  const license = ".typedmark/licenses/@developassion/meeting-management/source.md";
  expect(actions(update(both, meetings, next, [example]))).toEqual({ [license]: "replace", [PERSON]: "replace" });
  expect(existsSync(join(both, ".typedmark/history.md"))).toBe(false);
  expect(read(both, license)).toContain("version: 9.0.0");
});

test("a single source that joined with add updates without false conflicts", async () => {
  const from = release("first", { files: { LICENSE: "Free.\n" } });
  const to = release("first", { files: { LICENSE: "Free.\n", ".typedmark/schemas/first.md": type("first", [EMAIL]) } }, [
    "{op: add_field, note_type: first, field: email}",
  ]);
  const root = await instantiated(release("own"), { "firsts/A.md": "" });
  rmSync(join(root, "firsts"), { recursive: true });
  write(root, "typedmark.md", read(root, "typedmark.md").replace(/composition:\n(?: .*\n)+/u, ""));
  add(root, from);
  write(root, "firsts/A.md", note("first", "A"));
  expect(actions(update(root, from, to, []))).toEqual({
    ".typedmark/licenses/first/source.md": "replace",
    ".typedmark/schemas/first.md": "replace",
  });
  expect(data(root, "firsts/A.md")).toHaveProperty("email", null);
});

test("every other source is needed, at its recorded version (SCE-50)", async () => {
  const [first, second, third] = [release("first"), release("second"), release("third")];
  const next = release("first", {}, []);
  const root = await composed([first, second]);
  const before = snapshot(root);
  expect(problems(plan(root, first, next, []))).toContain("also comes from second 1.0.0; name the folder of that release with --source");
  expect(problems(plan(root, first, next, [release("second", {}, [])]))).toContain("but --source gives second 1.1.0");
  expect(problems(plan(root, first, next, [second, third]))).toContain("but --source gives third 1.0.0");
  expect(problems(plan(root, first, next, [second, second]))).toContain("second is given twice");
  expect(problems(plan(root, first, next, [second, first]))).toContain("first is given twice");
  expect(problems(plan(root, third, release("third", {}, []), [first, second]))).toContain("the old release is third 1.0.0");
  expect(snapshot(root)).toEqual(before);
});

test("a type that two sources share stays with the later one (SCE-57, SCE-116)", async () => {
  const shared = { [PERSON]: type("person", []) };
  const [first, second] = [release("first", { files: shared }), release("second", { files: shared })];
  const more = (name: string) => release(name, { files: { [PERSON]: type("person", [EMAIL]) } }, ["{op: add_field, note_type: person, field: email}"]);
  const gone = release("first", {}, ["{op: remove_note_type, note_type: person}"]);
  write(
    gone,
    ".typedmark/history.md",
    read(gone, ".typedmark/history.md").replace(
      "    changes:\n",
      "    changes:\n      - {op: add_note_type, note_type: person}\n      - {op: add_field, note_type: person, field: title}\n",
    ),
  );
  const make = async () => {
    const root = await instantiated(first, { "persons/Ann.md": note("person", "Ann") });
    add(root, second);
    return root;
  };
  // The first source changes or removes the type, and the second still brings it.
  for (const to of [more("first"), gone]) {
    const root = await make();
    update(root, first, to, [second]);
    expect(read(root, PERSON)).toBe(shared[PERSON]!);
    expect(read(root, "persons/Ann.md")).toBe(note("person", "Ann"));
  }
  const root = await make();
  const result = update(root, second, more("second"), [first]);
  expect(result.operations.map(({ notes }) => notes)).toEqual([1]);
  expect(data(root, "persons/Ann.md")).toHaveProperty("email", null);
});

test("a version that the user kept follows its own source", async () => {
  const [first, second] = [release("first", { files: { [PERSON]: type("person") } }), release("second", { files: { [PERSON]: type("person", [PHONE]) } })];
  const next = release("first", { files: { [PERSON]: type("person", [EMAIL]) } }, ["{op: add_field, note_type: person, field: email}"]);
  const root = await instantiated(first, { "persons/Ann.md": note("person", "Ann") });
  add(root, second, { keep: [PERSON] });
  update(root, first, next, [second]);
  expect(data(root, PERSON).frontmatter).toHaveProperty("email");
  expect(data(root, "persons/Ann.md")).toHaveProperty("email", null);
  // A local change still conflicts, and an update of the other source leaves the kept version alone.
  write(root, PERSON, type("person", [EMAIL, "mood: {type: text, nullable: true}"]));
  const other = release("second", { files: { [PERSON]: type("person", [PHONE, EMAIL]) } }, ["{op: add_field, note_type: person, field: email}"]);
  expect(problems(plan(root, second, other, [next]))).toContain(`${PERSON}: Both the collection and the release changed it`);
});

test("a collection of line 0.1 stops at the template of a replaced schema, and learns the way out (FND-97)", async () => {
  const template = ".typedmark/templates/person.md";
  const first = release("first", { files: { [PERSON]: type("person"), [template]: "First\n" } });
  const second = release("second", { files: { [PERSON]: type("person") } });
  const next = release("second", { files: { [PERSON]: type("person", [EMAIL]) } }, ["{op: add_field, note_type: person, field: email}"]);
  const root = await composed([first, second]);
  const before = snapshot(root);
  const way = "specification 0.2.0 leaves that template out, so raise the collection to 0.5.0 with the upgrade command first";
  expect(problems(plan(root, second, next, [first]))).toBe(
    `SCE-56 The type person comes from second, but its template ${template} comes from first; ${way}; settle it with --replace`,
  );
  expect(plan(root, second, next, [first]).left_out_templates).toEqual([]);
  const third = planAddition({
    collectionRoot: root,
    systemRoot: release("third", { files: { [PERSON]: type("person", [PHONE]) } }),
    schemaDirectory,
    options: { take: [PERSON] },
  });
  expect(third.unresolved.map(({ message }) => message).join()).toContain(way);
  expect(snapshot(root)).toEqual(before);
});

test("a schema that would come from another source waits for a choice (SCE-117, SCE-156)", async () => {
  const first = release("first", { files: { [PERSON]: type("person", [PHONE]) } });
  const second = release("second");
  const next = release("second", { files: { [PERSON]: type("person", [EMAIL]) } }, [
    "{op: add_note_type, note_type: person}",
    "{op: add_field, note_type: person, field: title}",
    "{op: add_field, note_type: person, field: email}",
  ]);
  write(
    next,
    ".typedmark/history.md",
    read(next, ".typedmark/history.md").replace(
      "      - {op: add_note_type, note_type: person}\n      - {op: add_field, note_type: person, field: title}\n",
      "",
    ),
  );
  const ann = note("person", "Ann", "phone: '1'\n");
  const root = await composed([first, second], { "persons/Ann.md": ann });
  expect(problems(plan(root, second, next, [first]))).toContain("It comes from first, and after the update from second, and no history connects the two");
  // Taking it never drops the value of a field in silence.
  expect(problems(plan(root, second, next, [first], { take: [PERSON] }))).toContain("phone is no longer declared for person");
  update(root, second, next, [first], { keep: [PERSON] });
  expect(read(root, "persons/Ann.md")).toBe(ann);
  expect(data(root, PERSON).frontmatter).toHaveProperty("phone");
});

test("lists merge by entry, and an entry that another source needs stays (SCE-65, SCE-143)", async () => {
  const first = release("first", { config: "mandatory_tags: [a, shared]\n" }),
    second = release("second", { config: "mandatory_tags: [shared, b]\n" });
  const next = release("first", { config: "mandatory_tags: [c]\n" }, ["{op: change_collection}"]);
  const root = await composed([first, second], { "firsts/A.md": note("first", "A", "tags: [a, shared, b, mine]\n") });
  write(root, "typedmark.md", read(root, "typedmark.md").replace("mandatory_tags:\n", "mandatory_tags:\n  - mine\n"));
  const result = update(root, first, next, [second]);
  expect(data(root, "typedmark.md").mandatory_tags).toEqual(["mine", "c", "shared", "b"]);
  expect(result.artifacts).toContainEqual({ path: "typedmark.md#mandatory_tags", action: "replace", added: ["c"], removed: ["a"] });
  // Stored tags stay (ME-22).
  expect(data(root, "firsts/A.md").tags).toEqual(["a", "shared", "b", "mine", "c"]);
});

test("a new order of a list that the collection changed is a question", async () => {
  const rules = (...tags: string[]) => `note_type_mappings:\n${tags.map((tag) => `  - {kind: tag, tag: ${tag}, note_type: first}\n`).join("")}`;
  const first = release("first", { config: rules("x", "y") }),
    second = release("second");
  const next = release("first", { config: rules("y", "x") }, ["{op: change_collection}"]);
  const path = "typedmark.md#note_type_mappings";
  const root = await composed([first, second]);
  expect(problems(plan(root, first, next, [second]))).toBe("");
  write(
    root,
    "typedmark.md",
    read(root, "typedmark.md").replace("note_type_mappings:\n", "note_type_mappings:\n  - kind: tag\n    note_type: first\n    tag: mine\n"),
  );
  expect(problems(plan(root, first, next, [second]))).toContain(`${path}: The release changes the order of a list that the collection changed`);
  update(root, first, next, [second], { keep: [path] });
  expect(data(root, "typedmark.md").note_type_mappings[0].tag).toBe("mine");
});

test("settings merge by key, and one without a merge rule waits when the sources disagree (SCE-66, SCE-154)", async () => {
  const first = release("first", { config: "timezone: UTC\nvalidation_defaults: {unknown_field: warn, path: warn}\n" }),
    second = release("second", { config: "timezone: UTC\nvalidation_defaults: {path: warn}\n" });
  const next = release("first", { config: "timezone: Europe/Brussels\n" }, ["{op: change_collection}"]);
  const root = await composed([first, second]);
  expect(problems(plan(root, first, next, [second]))).toContain("typedmark.md#timezone: first and second give it different values");
  update(root, first, next, [second], { take: ["typedmark.md#timezone"] });
  expect(data(root, "typedmark.md")).toMatchObject({ timezone: "Europe/Brussels", validation_defaults: { path: "warn" } });
  expect(data(root, "typedmark.md").validation_defaults).not.toHaveProperty("unknown_field");
  // The collection has its own description, and a composition inherits no publishing field (SCE-67).
  expect(data(root, "typedmark.md")).toMatchObject({ name: "mine", description: "Mine." });
});

test("default property sets stay with their own types through an update (SCE-60 to SCE-63)", async () => {
  const set = (name: string) => ({ [`.typedmark/property-sets/${name}.md`]: propertySet(name, `${name}: {type: text, nullable: true}`) });
  const files = { ...set("rank"), ...set("late") };
  const first = release("first", { extensions: REUSE, config: "default_property_sets: [audit]\n", files: set("audit") });
  const second = release("second", { extensions: REUSE, config: "default_property_sets: [rank]\n", files });
  const next = release(
    "second",
    { extensions: REUSE, config: "default_property_sets: [rank, late]\n", files: { ...files, ".typedmark/schemas/second.md": type("second", [EMAIL]) } },
    ["{op: change_collection}", "{op: add_field, note_type: second, field: email}"],
  );
  const root = await instantiated(first, { ".typedmark/schemas/own.md": type("own"), "firsts/A.md": note("first", "A") });
  // The user gives a default of the collection to the new type; that is a decision, not a change to the schema.
  add(root, second, { applySets: ["audit"] });
  const result = update(root, second, next, [first]);
  expect(result.exclusions).toEqual([
    { note_type: "first", property_set: "late", default_of: ["second"] },
    { note_type: "own", property_set: "late", default_of: ["second"] },
  ]);
  expect(data(root, ".typedmark/schemas/first.md").exclude_property_sets).toEqual(["rank", "late"]);
  expect(data(root, ".typedmark/schemas/own.md").exclude_property_sets).toEqual(["rank", "late"]);
  expect(data(root, ".typedmark/schemas/second.md")).not.toHaveProperty("exclude_property_sets");
  expect(data(root, ".typedmark/schemas/second.md").frontmatter).toHaveProperty("email");
  expect(read(root, "firsts/A.md")).toBe(note("first", "A"));
});

test("a comment of the user is a local change, and other files keep their bytes", async () => {
  const [first, second] = [release("first"), release("second")];
  const next = release("first", { files: { ".typedmark/schemas/first.md": type("first", [EMAIL]) } }, ["{op: add_field, note_type: first, field: email}"]);
  const path = ".typedmark/schemas/first.md";
  const root = await composed([first, second]);
  write(root, path, read(root, path).replace("frontmatter:\n", "# Agreed in May\nfrontmatter:\n"));
  write(root, ".typedmark/schemas/second.md", `${read(root, ".typedmark/schemas/second.md")}\nMine.\n`);
  const second_ = read(root, ".typedmark/schemas/second.md");
  expect(problems(plan(root, first, next, [second]))).toContain(`${path}: Both the collection and the release changed it`);
  const result = update(root, first, next, [second], { keep: [path] });
  expect(actions(result)[".typedmark/schemas/second.md"]).toBe("keep");
  expect(read(root, path)).toContain("# Agreed in May");
  expect(read(root, ".typedmark/schemas/second.md")).toBe(second_);
});

test("vendor values of two sources that begin to differ are a question (EXT-28)", async () => {
  const person = (value: number, extra: string[] = []) => ({ [PERSON]: type("person", extra, `x_rank: ${value}\n`) });
  const [first, second] = [release("first", { files: person(1) }), release("second", { files: person(1) })];
  const next = release("second", { files: person(2) }, []);
  const root = await composed([first, second]);
  expect(problems(plan(root, second, next, [first]))).toContain("Two sources give x_rank different values");
  // When the other source wins, its value stays, and the plan says so.
  expect(plan(root, first, release("first", { files: person(2) }, []), [second]).warnings.join()).toContain(
    "different values; the collection keeps that of second",
  );
  update(root, second, next, [first], { take: [PERSON] });
  expect(data(root, PERSON).x_rank).toBe(2);
});

const LATE = { ".typedmark/property-sets/late.md": propertySet("late", "late: {type: text, nullable: true}") };
const LISTS = ["{op: change_collection}"];

test("a default that the collection declares itself still reaches every type (SCE-62)", async () => {
  const [first, second] = [release("first", { extensions: REUSE, files: LATE }), release("second", { extensions: REUSE })];
  const next = release("first", { extensions: REUSE, config: "default_property_sets: [late]\n", files: LATE }, LISTS);
  const mine = note("second", "A", "late: null # ask Ann\n");
  const root = await composed([first, second]);
  write(root, "typedmark.md", read(root, "typedmark.md").replace("description:", "default_property_sets: [late]\ndescription:"));
  write(root, "seconds/A.md", mine);
  expect(update(root, first, next, [second]).exclusions).toEqual([]);
  expect(read(root, "seconds/A.md")).toBe(mine);
});

test("exclusions follow the defaults: a set that ends leaves every schema, and a reviewed schema keeps the choice of the user (CM-166)", async () => {
  const [first, second] = [
    release("first", { extensions: REUSE }),
    release("second", { extensions: REUSE, config: "default_property_sets: [late]\n", files: LATE }),
  ];
  // Without a canonical form, a file is still edited in place.
  const own = type("own", [], "x_id: !!str 12\n");
  const root = await instantiated(first, { ".typedmark/schemas/own.md": own });
  add(root, second);
  expect(data(root, ".typedmark/schemas/own.md").exclude_property_sets).toEqual(["late"]);
  const less = release("second", { extensions: REUSE, files: LATE }, LISTS);
  const more = release("second", { extensions: REUSE, config: "default_property_sets: [late]\n", files: LATE }, []);
  const reviewed = Buffer.from(type("own", [EMAIL]));
  const kept = plan(root, second, more, [first], { replace: { ".typedmark/schemas/own.md": reviewed } });
  expect(problems(kept)).toBe("");
  expect(kept.files.find(({ path }) => path.endsWith("own.md"))!.content.toString()).toContain("exclude_property_sets:\n  - late");
  const result = update(root, second, less, [first]);
  expect(actions(result)[".typedmark/schemas/own.md"]).toBe("replace");
  expect(read(root, ".typedmark/schemas/own.md")).toBe(own);
});

test("an identical type from another source changes nothing, and lost vendor values are named (EXT-27)", async () => {
  const [first, second] = [
    release("first", { extensions: REUSE, config: "default_property_sets: [late]\n", files: { ...LATE, [PERSON]: type("person", [], "x_rank: 1\n") } }),
    release("second", { extensions: REUSE }),
  ];
  const joined = (extra: string) => release("second", { extensions: REUSE, files: { [PERSON]: type("person", [], extra) } }, []);
  const person = "      - {op: add_note_type, note_type: person}\n      - {op: add_field, note_type: person, field: title}\n";
  const next = joined("x_rank: 1\n");
  const history = read(next, ".typedmark/history.md");
  write(next, ".typedmark/history.md", history.replace(person, "").replace("changes: []\n", `changes:\n${person}`));
  const ann = note("person", "Ann", "late: precious\n");
  const root = await composed([first, second], { "persons/Ann.md": ann });
  const result = update(root, second, next, [first]);
  expect(result.exclusions).toEqual([]);
  expect(read(root, "persons/Ann.md")).toBe(ann);
  const gone = joined("");
  write(gone, "typedmark.md", read(gone, "typedmark.md").replace("version: 1.1.0", "version: 1.2.0"));
  write(
    gone,
    ".typedmark/history.md",
    read(next, ".typedmark/history.md")
      .replace("\n---\n", "\n---\n")
      .replace(/---\n$/u, "  - version: 1.2.0\n    changes: []\n---\n"),
  );
  expect(plan(root, next, gone, [first], { drop: ["person.late"] }).artifacts).toContainEqual({
    path: PERSON,
    action: "replace",
    lost_vendor_keys: ["x_rank"],
  });
});

test("a list change can be declined, and an entry that both sides replaced is a question", async () => {
  const rule = (to: string) =>
    `mandatory_tags: [${to}]\nnote_type_mappings:\n  - {kind: frontmatter_field, field: note_type}\n  - {kind: tag, tag: x, note_type: ${to}}\n`;
  const files = { ".typedmark/schemas/other.md": type("other"), ".typedmark/schemas/third.md": type("third") };
  const first = release("first", { config: rule("first"), files }),
    next = release("first", { config: rule("other"), files }, LISTS);
  const root = await instantiated(first);
  const [tags, rules] = ["typedmark.md#mandatory_tags", "typedmark.md#note_type_mappings"];
  write(
    root,
    "typedmark.md",
    read(root, "typedmark.md")
      .replace("note_type: first }", "note_type: third }")
      .replace("mandatory_tags: [ first ]", "mandatory_tags:\n  - first\n  # For the tax office\n  - mine # since 2024"),
  );
  expect(problems(plan(root, first, next, []))).toContain(`${rules}: Both the collection and the release replaced an entry`);
  const declined = plan(root, first, next, [], { keep: [rules, tags] });
  expect(problems(declined)).toBe("");
  expect(actions(declined)).toMatchObject({ [rules]: "keep", [tags]: "keep" });
  update(root, first, next, [], { keep: [rules] });
  expect(data(root, "typedmark.md").note_type_mappings[1].note_type).toBe("third");
  expect(read(root, "typedmark.md")).toContain("  # For the tax office\n  - mine # since 2024\n  - other\n");
});

test("the defaults of a collection that no source created stay its own (CM-67, CM-200)", async () => {
  const first = release("first"),
    next = release("first", { config: 'exclude_paths: ["Drafts/**"]\nnote_type_mappings: [{kind: tag, tag: x, note_type: first}]\n' }, LISTS);
  const root = folder();
  write(root, "typedmark.md", "---\nspecification_version: 0.1.0\nname: mine\ndescription: Mine.\n---\n");
  write(root, ".typedmark/schemas/own.md", type("own"));
  write(root, "owns/A.md", note("own", "A"));
  add(root, first);
  update(root, first, next, []);
  expect(data(root, "typedmark.md").exclude_paths).toEqual([".git/**", "Drafts/**"]);
  expect(data(root, "typedmark.md").note_type_mappings).toHaveLength(2);
});

/** A system or a collection of line 0.5, with another name for its metadata directory. */
function named(root: string, name: string): string {
  for (const [path, content] of Object.entries(snapshot(root)))
    if (path.endsWith(".md")) write(root, path, content.replace(/(specification_version"?: ?"?)0\.\d\.0/gu, "$10.5.0"));
  const config = read(root, "typedmark.md").replace(/^metadata_directory: .*\n/mu, "");
  const old = /^metadata_directory: (.*)$/mu.exec(read(root, "typedmark.md"))?.[1] ?? ".typedmark";
  write(root, "typedmark.md", name === ".typedmark" ? config : config.replace(/^description: /mu, `metadata_directory: ${name}\n$&`));
  if (old !== name) renameSync(join(root, old), join(root, name));
  return root;
}

test("a collection keeps the name of its metadata directory, also when each release has another one (SCE-198)", async () => {
  const field = (version: string) => ({ [PERSON]: type("person", [version]), ".typedmark/schemas/place.md": type("place", [version]), LICENSE: "Free.\n" });
  const changes = ["{op: remove_field, note_type: person, field: email}", "{op: add_field, note_type: person, field: phone}"];
  const all = [...changes, ...changes.map((change) => change.replace("person", "place"))];
  const [old, next] = [named(release("trip", { files: field(EMAIL) }), ".typedmark"), named(release("trip", { files: field(PHONE) }, all), ".lib")];
  const other = named(release("book"), "books");
  const own = (path: string) => path.replace(".typedmark", "_types");
  const instantiation = named(await instantiated(old, { "persons/Ann.md": note("person", "Ann") }), "_types");
  add(instantiation, other);
  const addition = named(await instantiated(other), "_types");
  add(addition, old);
  for (const root of [instantiation, addition]) {
    const paths = Object.keys(snapshot(root));
    expect(paths.filter((path) => /^(?:\.typedmark|\.lib|books\/schemas)/u.test(path))).toEqual([]);
    expect(paths).toContain("_types/schemas/book.md");
    // One artifact is as the release gave it, and the person changed the other one.
    const mine = read(root, own(PERSON)).replace("description: A person.", "description: Mine.");
    expect(mine).toContain("Mine.");
    write(root, own(PERSON), mine);
    // The text of the release itself is not a change of the person, also when the addition wrote another form of it.
    write(root, "_types/schemas/place.md", read(old, ".typedmark/schemas/place.md"));
    const question = plan(root, old, next, [other]);
    expect(problems(question)).toContain(own(PERSON));
    expect(question.artifacts.map(({ path }) => path).filter((path) => /^\.(?:typedmark|lib)/u.test(path))).toEqual([]);
    expect(actions(question)).toMatchObject({ [own(PERSON)]: "conflict", "_types/schemas/place.md": "replace" });
    update(root, old, next, [other], { take: [own(PERSON)] });
    expect(data(root, "typedmark.md")).toMatchObject({ metadata_directory: "_types" });
    expect(data(root, own(PERSON)).frontmatter).toHaveProperty("phone");
    expect(data(root, "_types/schemas/place.md").frontmatter).toHaveProperty("phone");
    expect(Object.keys(snapshot(root)).filter((path) => /^(?:\.typedmark|\.lib)/u.test(path))).toEqual([]);
  }
});

test("below line 0.5, a system with another metadata directory is refused (SCE-58)", async () => {
  const [old, next] = [release("trip"), release("trip", {}, [])];
  const root = await instantiated(old);
  write(next, "typedmark.md", read(next, "typedmark.md").replace(/^description: /mu, "metadata_directory: .lib\n$&"));
  renameSync(join(next, ".typedmark"), join(next, ".lib"));
  expect(problems(plan(root, old, next, []))).toBe("SCE-58 The metadata directories differ: .typedmark, .lib");
  const book = release("book");
  write(book, "typedmark.md", read(book, "typedmark.md").replace(/^description: /mu, "metadata_directory: .lib\n$&"));
  renameSync(join(book, ".typedmark"), join(book, ".lib"));
  expect(planAddition({ collectionRoot: root, systemRoot: book, schemaDirectory }).unresolved.map(({ rule }) => rule)).toEqual(["SCE-58"]);
});

test("an update stops for a type that would file its notes in the metadata directory, and not for one that did so before (CM-548)", async () => {
  const files = { [PERSON]: type("person", [EMAIL]) };
  const field = ["{op: remove_field, note_type: person, field: email}", "{op: add_field, note_type: person, field: phone}"];
  const kit = ["{op: add_note_type, note_type: kit}", "{op: add_field, note_type: kit, field: title}"];
  const moved = ["{op: change_storage, note_type: person}"];
  const old = named(release("trip", { files }), ".typedmark");
  const next = (more: Record<string, string>, changes: string[]) => named(release("trip", { files: { ...files, ...more } }, changes), ".typedmark");
  const inFolder = async (metadata: string) => named(await instantiated(old), metadata);
  const stop = (name: string, metadata = "kits") =>
    `CM-548 The type ${name} files its notes in ${metadata}, the metadata directory of the collection; rename that directory first`;
  const root = await inFolder("kits");
  // A new type, and another folder of a type that is there, for its notes or for its archived ones.
  expect(problems(plan(root, old, next({ ".typedmark/schemas/kit.md": type("kit") }, kit), []))).toBe(stop("kit"));
  const person = (storage: string) => ({ [PERSON]: files[PERSON]!.replace(/folder_pattern: "?persons"?/u, storage) });
  expect(problems(plan(root, old, next(person("folder_pattern: Kits/more"), moved), []))).toBe(stop("person"));
  const archive = "$&, archive: {folder_pattern: kits/old, note_name_pattern: '{title}'}";
  expect(problems(plan(root, old, next(person(archive), moved), []))).toBe(stop("person"));
  // The collection has this state already, and the release changes something else of the type.
  const phone = { [PERSON]: type("person", [PHONE]) };
  update(await inFolder("persons"), old, next(phone, field), []);
  expect(problems(plan(await inFolder("persons"), old, next(person("folder_pattern: persons/more"), moved), []))).toBe(stop("person", "persons"));
  update(root, old, next(phone, field), []);
});
