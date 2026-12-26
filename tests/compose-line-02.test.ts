import { expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type AddOptions, planAddition } from "../src/add-system";
import { composeSystems, CompositionError } from "../src/compose";
import { parseMarkdown } from "../src/frontmatter";
import { applyUpdate } from "../src/update";
import { composed, folder, instantiated, line02, LISTING, listing, raise, REUSE, system, test02, type, type Options } from "./compose-fixture";
import { read, schemaDirectory, snapshot, write } from "./update-fixture";

const test = test02;
const [EMAIL, PHONE] = ["email: {type: text, nullable: true}", "phone: {type: text, nullable: true}"];
const [PERSON, TEMPLATE] = [".typedmark/schemas/person.md", ".typedmark/templates/person.md"];
const new_ = (name: string, options?: Options) => line02(system(name, options));
const person = (field: string, template?: string) => ({ [PERSON]: type("person", [field]), ...(template ? { [TEMPLATE]: template } : {}) });
const data = (root: string, path: string) => parseMarkdown(read(root, path)).data as Record<string, any>;
const compose = async (...sourceRoots: string[]) => {
  const root = join(folder(), "mine");
  return { root, ...(await composeSystems({ sourceRoots, targetRoot: root, collectionName: "mine", description: "Mine.", schemaDirectory })) };
};
const refused = async (...sources: string[]) => {
  const error = await compose(...sources).then(
    () => undefined,
    (failure: unknown) => failure,
  );
  expect(error).toBeInstanceOf(CompositionError);
  return (error as CompositionError).message;
};
const plan = (collectionRoot: string, systemRoot: string, options?: AddOptions) => planAddition({ collectionRoot, systemRoot, schemaDirectory, options });
const problems = (result: ReturnType<typeof plan>) => result.unresolved.map(({ rule, message }) => `${rule} ${message}`).join("\n");

test("the template of a schema that does not win stays out, and the report names it (SCE-188, SCE-189)", async () => {
  const first = new_("first", { files: person(EMAIL, "First\n") });
  const result = await compose(first, new_("second", { files: person(PHONE) }));
  expect(result.left_out_templates).toEqual([{ path: TEMPLATE, note_type: "person", sources: ["first"], replaced_by: "second" }]);
  expect(existsSync(join(result.root, TEMPLATE))).toBe(false);
  expect(data(result.root, "typedmark.md").specification_version).toBe("0.2.0");
  // The final winner decides, so a source that brings the first schema again keeps the template.
  const back = await compose(first, new_("second", { files: person(PHONE) }), new_("third", { files: person(EMAIL) }));
  expect(back.left_out_templates).toEqual([]);
  expect(read(back.root, TEMPLATE)).toBe("First\n");
  // The version alone makes no other schema.
  const older = await compose(system("older", { files: person(EMAIL) }), first, system("last", { files: person(EMAIL) }));
  expect(older.left_out_templates).toEqual([]);
  const both = await compose(first, new_("second", { files: person(PHONE, "Second\n") }));
  expect(read(both.root, TEMPLATE)).toBe("Second\n");
  expect(both.left_out_templates[0]!.sources).toEqual(["first"]);
});

test("a schema or starter note that names a template that is left out stops, and so does an unrelated template (SCE-190, SCE-195)", async () => {
  const other = new_("second", { files: person(PHONE) });
  const naming = { ".typedmark/schemas/friend.md": type("friend", [], "template: {file: person.md}\n") };
  expect(await refused(new_("first", { files: { ...person(EMAIL, "First\n"), ...naming } }), other)).toContain(
    `SCE-190 The type friend names the template ${TEMPLATE} of first, which is left out, because second has another schema for person`,
  );
  const scaffold = "{notes: [{path: persons/Ann.md, note_type: person, from_template: person.md, values: {title: Ann}}]}";
  expect(await refused(new_("first", { scaffold, files: person(EMAIL, "First\n") }), other)).toContain("SCE-190 The starter note persons/Ann.md names");
  expect(await refused(new_("first", { scaffold, files: person(EMAIL, "First\n") }), new_("second", { files: person(PHONE, "Second\n") }))).toContain(
    "SCE-195 The starter note persons/Ann.md comes from first",
  );
  // Without from_template, a starter note takes that of its type, whoever wrote it.
  const plain = "{notes: [{path: persons/Ann.md, note_type: person, values: {title: Ann}}]}";
  const started = await compose(new_("first", { scaffold: plain, files: person(EMAIL, "First\n") }), new_("second", { files: person(PHONE, "Second\n") }));
  expect(read(started.root, "persons/Ann.md")).toContain("Second");
  const stray = new_("stray", { files: { [TEMPLATE]: "Stray\n" } });
  expect(await refused(new_("first", { files: person(EMAIL) }), stray)).toContain("SCE-195 The type person comes from first, but its template");
});

test("a type takes the template of the abstract type that names it, from the source of that one (SCE-195)", async () => {
  const base = (text: string, own: string) => ({
    ".typedmark/schemas/base.md": type("base", [], `abstract: true\ntemplate: {file: base.md}\nx_of: ${text}\n`).replace("bases", "notes"),
    ".typedmark/templates/base.md": `${text}\n`,
    [`.typedmark/schemas/${own}.md`]: raise(`---\nspecification_version: 0.1.0\nnote_type: ${own}\nextends: base\ndescription: Own.\nfrontmatter: {}\n---\n`),
  });
  const result = await compose(
    new_("first", { extensions: REUSE, files: base("One", "task") }),
    new_("second", { extensions: REUSE, files: base("One", "bug") }),
  );
  expect(read(result.root, ".typedmark/templates/base.md")).toBe("One\n");
  const [a, b] = [base("One", "task"), base("Two", "bug")];
  for (const files of [a, b]) files[".typedmark/schemas/base.md"] = files[".typedmark/schemas/base.md"]!.replace(/x_of: .*\n/u, "");
  b[".typedmark/schemas/base.md"] = b[".typedmark/schemas/base.md"]!.replace("A base.", "Another base.");
  const other = await compose(new_("first", { extensions: REUSE, files: a }), new_("second", { extensions: REUSE, files: b }));
  expect(read(other.root, ".typedmark/templates/base.md")).toBe("Two\n");
  expect(other.left_out_templates).toHaveLength(1);
});

test("sources of both lines compose, and a pair that needs one version names the source to raise (FND-7, SCE-67)", async () => {
  const [old, next] = [system("old"), new_("next")];
  const result = await compose(next, old);
  expect(data(result.root, "typedmark.md").specification_version).toBe("0.2.0");
  expect(data(result.root, ".typedmark/schemas/old.md").specification_version).toBe("0.1.0");
  expect(result.settings).toContainEqual({ setting: "specification_version", value: "0.2.0", declared_by: ["next"] });
  const query = "  note_types: [first]\n  select: [{kind: field, field: title, as: title}]\n  order_by: [{column: title}]\n";
  const extensions = '"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0, ';
  const dataset = `---\nspecification_version: 0.1.0\ndataset: all\ndescription: All.\nrow_identity: title\nquery:\n  specification_version: 0.1.0\n${query}---\n`;
  const shared = { ".typedmark/schemas/first.md": type("first"), ".typedmark/datasets/all.md": dataset };
  const view = {
    ".typedmark/views/list.md":
      "---\nspecification_version: 0.1.0\nview: list\ndescription: List.\ndataset: all\npresentation: {layout: table, fields: [{column: title}]}\n---\n",
  };
  const [first, second] = [new_("first", { extensions, files: { ...shared, ...view } }), system("second", { extensions, files: shared })];
  // The older dataset wins, and a view and its dataset need one version (CM-521).
  const text = await refused(first, second);
  expect(text).toContain("CM-521");
  expect(text).toContain(
    "FND-7 The sources declare different specification versions: first 0.2.0, second 0.1.0; when a point above comes from that, raise second to 0.2.0 first",
  );
  expect((await compose(first, line02(second))).report.valid).toBe(true);
});

test("a system of another line joins a collection, whose own version stays (SCE-67, SCE-196)", async () => {
  const shared = { [PERSON]: type("person", [EMAIL]) };
  for (const [first, next, version] of [
    [system("first", { files: shared }), new_("next", { files: shared }), "0.1.0"],
    [new_("first", { files: shared }), system("next", { files: shared }), "0.2.0"],
  ] as const) {
    const root = await instantiated(first);
    const before = read(root, PERSON);
    const result = plan(root, next);
    expect(problems(result)).toBe("");
    expect(result.artifacts).toContainEqual({ path: PERSON, action: "identical" });
    // The user can still ask for the version of the system.
    expect(plan(root, next, { take: [PERSON] }).artifacts).toContainEqual({ path: PERSON, action: "replace" });
    applyUpdate(root, result);
    expect(read(root, PERSON)).toBe(before);
    expect(data(root, "typedmark.md").specification_version).toBe(version);
  }
});

test("the template of a system stays out when the collection keeps its own schema, and the plan says so (SCE-188, SCE-195)", async () => {
  const [first, next] = [new_("first", { files: person(EMAIL) }), new_("next", { files: person(PHONE, "Next\n") })];
  const root = await instantiated(first);
  const result = plan(root, next, { keep: [PERSON] });
  expect(problems(result)).toBe("");
  expect(result.left_out_templates).toEqual([{ path: TEMPLATE, note_type: "person", sources: ["next"], replaced_by: "the collection" }]);
  expect(result.artifacts.filter(({ path }) => path === TEMPLATE)).toEqual([]);
  applyUpdate(root, result);
  expect(existsSync(join(root, TEMPLATE))).toBe(false);
  // The user can take it all the same, and a type of the system that names it needs that choice.
  const taken = plan(await instantiated(first), next, { keep: [PERSON], take: [TEMPLATE] });
  expect(problems(taken)).toBe("");
  expect(taken.artifacts).toContainEqual({ path: TEMPLATE, action: "add" });
  const friend = { ".typedmark/schemas/friend.md": type("friend", [], "template: {file: person.md}\n") };
  const naming = new_("next", { files: { ...person(PHONE, "Next\n"), ...friend } });
  expect(problems(plan(await instantiated(first), naming, { keep: [PERSON] }))).toContain("SCE-190 The type friend names the template");
  // The template of the system comes with the schema of the system.
  expect(plan(await instantiated(first), next, { take: [PERSON] }).artifacts).toContainEqual({ path: TEMPLATE, action: "add" });
});

test("a name that a template of another source still has is no reason to stop (SCE-190)", async () => {
  const friend = { ".typedmark/schemas/friend.md": type("friend", [], "template: {file: person.md}\n") };
  const second = new_("second", { files: { ...person(PHONE, "Second\n"), ...friend } });
  const { root, left_out_templates } = await compose(new_("first", { files: person(EMAIL, "First\n") }), second);
  expect(left_out_templates).toMatchObject([{ sources: ["first"], replaced_by: "second" }]);
  expect(read(root, TEMPLATE)).toBe("Second\n");
});

test("a template that differs in the version of its queries comes with the schema of its type (RHT-247)", async () => {
  const next = new_("next", { extensions: LISTING, files: person(EMAIL, listing("person")) });
  // The collection has the template without a schema of that type.
  const alone = async () => {
    const root = await instantiated(system("first", { extensions: LISTING }));
    write(root, TEMPLATE, listing("person"));
    return root;
  };
  const root = await alone();
  const result = plan(root, next);
  expect(problems(result)).toBe("");
  expect(result.artifacts.filter(({ path }) => path === TEMPLATE)).toEqual([{ path: TEMPLATE, action: "replace" }]);
  applyUpdate(root, result);
  expect(read(root, TEMPLATE)).toBe(raise(listing("person")));
  const kept = plan(await alone(), next, { keep: [TEMPLATE] });
  expect(kept.artifacts).toContainEqual({ path: TEMPLATE, action: "keep" });
  expect(problems(kept)).toContain("RHT-247");
  expect(problems(kept)).not.toContain("SCE-113");
  // A schema that stays keeps its template, and the choice of the schema covers the template.
  const both = await instantiated(system("first", { extensions: LISTING, files: person(EMAIL, listing("person")) }));
  expect(plan(both, next).artifacts).toContainEqual({ path: TEMPLATE, action: "identical" });
  const taken = plan(both, next, { take: [PERSON] });
  expect(problems(taken)).toBe("");
  applyUpdate(both, taken);
  expect(read(both, PERSON)).toContain("specification_version: 0.2.0");
  expect(read(both, TEMPLATE)).toBe(read(next, TEMPLATE));
});

test("a template that arrives for a schema that stays gets its version, or the plan names the upgrade (RHT-247)", async () => {
  const shared = (template?: string) => ({ extensions: LISTING, files: person(EMAIL, template) });
  const raised = await instantiated(new_("first", shared()));
  for (const options of [undefined, { take: [TEMPLATE] }]) {
    const result = plan(raised, system("next", shared(listing("person"))), options);
    expect(problems(result)).toBe("");
    expect(result.artifacts).toContainEqual({ path: TEMPLATE, action: "add" });
    expect(result.files.find(({ path }) => path === TEMPLATE)?.content.toString()).toBe(raise(listing("person")));
  }
  const behind = await instantiated(system("first", shared()));
  const next = new_("next", shared(listing("person")));
  expect(problems(plan(behind, next))).toBe(
    `RHT-247 ${TEMPLATE}: its queries declare specification version 0.2.0, and the type person stays at 0.1.0; raise the collection with the upgrade command first`,
  );
  line02(behind);
  const result = plan(behind, next);
  expect(problems(result)).toBe("");
  applyUpdate(behind, result);
  expect(read(behind, TEMPLATE)).toBe(raise(listing("person")));
});

test("a system that replaces a schema never removes the template of the collection without a choice (SCE-188)", async () => {
  const root = await instantiated(new_("first", { files: person(EMAIL, "First\n") }));
  write(root, TEMPLATE, "My own words\n");
  const next = new_("next", { files: person(PHONE) });
  const before = snapshot(root);
  const open = plan(root, next, { take: [PERSON] });
  expect(problems(open)).toBe(
    `SCE-188 ${TEMPLATE}: next replaces the schema of person and brings no template; choose --take to leave this one out, or --keep to use it with the new schema`,
  );
  expect(snapshot(root)).toEqual(before);
  const keep = plan(root, next, { take: [PERSON], keep: [TEMPLATE] });
  expect(problems(keep)).toBe("");
  expect(keep.left_out_templates).toEqual([]);
  expect(keep.removed).toEqual([]);
  // Without the new schema there is nothing to choose.
  expect(problems(plan(root, next, { keep: [PERSON] }))).toBe("");
  const take = plan(root, next, { take: [PERSON, TEMPLATE] });
  expect(problems(take)).toBe("");
  expect(take.artifacts).toContainEqual({ path: TEMPLATE, action: "remove" });
  expect(take.left_out_templates).toEqual([{ path: TEMPLATE, note_type: "person", sources: ["the collection"], replaced_by: "next" }]);
  applyUpdate(root, take);
  expect(existsSync(join(root, TEMPLATE))).toBe(false);
  // A second run is an update, not another addition.
  expect(problems(plan(root, next))).toContain("CM-130");
  const naming = await composed([
    new_("first", { files: { ...person(EMAIL, "First\n"), ".typedmark/schemas/friend.md": type("friend", [], "template: {file: person.md}\n") } }),
    new_("other"),
  ]);
  expect(problems(plan(naming, next, { take: [PERSON, TEMPLATE] }))).toContain("SCE-190 The type friend names the template");
});
