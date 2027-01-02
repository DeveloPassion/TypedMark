import { expect } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { validateCollection } from "../src/folder";
import { getCapabilities } from "../src/adapter";
import { planAddition } from "../src/add-system";
import { parseMarkdown } from "../src/frontmatter";
import { applyUpdate, planUpdate, type UpdateOptions } from "../src/update";
import { composed, instantiated, line02, LISTING, listing, propertySet, raise, release, REUSE, system, test02, type } from "./compose-fixture";
import { read, schemaDirectory, snapshot, write } from "./update-fixture";

const test = test02;
const [EMAIL, PHONE] = ["email: {type: text, nullable: true}", "phone: {type: text, nullable: true}"];
const [PERSON, TEMPLATE] = [".typedmark/schemas/person.md", ".typedmark/templates/person.md"];
const data = (root: string, path: string) => parseMarkdown(read(root, path)).data as Record<string, any>;
const note = (noteType: string, title: string, extra = "") => `---\nnote_type: ${noteType}\ntitle: ${title}\n${extra}---\nText.\n`;
const plan = (collectionRoot: string, fromRoot: string, toRoot: string, sourceRoots: string[] = [], options?: UpdateOptions) =>
  planUpdate({ collectionRoot, fromRoot, toRoot, sourceRoots, schemaDirectory, options });
const problems = (result: ReturnType<typeof plan>) => result.unresolved.map(({ rule, message }) => `${rule} ${message}`).join("\n");
const actions = (result: ReturnType<typeof plan>) => Object.fromEntries(result.artifacts.map(({ path, action }) => [path, action]));
function update(...input: Parameters<typeof plan>) {
  const result = plan(...input);
  expect(problems(result)).toBe("");
  applyUpdate(input[0], result);
  const { results } = validateCollection({
    collectionRoot: input[0],
    schemaDirectory,
    mode: "instantiated_collection",
    supportedExtensions: getCapabilities().extensions,
  });
  expect(results.filter(({ severity }) => severity === "error")).toEqual([]);
  return result;
}

// Templates of replaced schemas (SCE-188 to SCE-190, SCE-195).

const person = (field: string, template?: string) => ({ [PERSON]: type("person", [field]), ...(template ? { [TEMPLATE]: template } : {}) });
const added = (field: string) => `{op: add_field, note_type: person, field: ${field}}`;
const templated = "{op: change_template, note_type: person}";
/** `second` brings the schema of `first`, and its next release another one. */
const pair = () => ({
  first: line02(release("first", { files: person(EMAIL, "First\n") })),
  second: line02(release("second", { files: person(EMAIL) })),
  next: line02(release("second", { files: { [PERSON]: type("person", [EMAIL, PHONE]) } }, [added("phone")])),
});
/** The histories of these fixtures start with the title only. */
const withEmail = (...roots: string[]) => {
  for (const root of roots)
    write(
      root,
      ".typedmark/history.md",
      read(root, ".typedmark/history.md").replace("{op: add_field, note_type: person, field: title}\n", `$&      - ${added("email")}\n`),
    );
};

test("a release that replaces a schema takes the template of the other source along, and the plan says so (SCE-188, SCE-189)", async () => {
  const { first, second, next } = pair();
  withEmail(first, second, next);
  const root = await composed([first, second]);
  const result = update(root, second, next, [first]);
  expect(actions(result)).toMatchObject({ [PERSON]: "replace", [TEMPLATE]: "remove" });
  expect(result.left_out_templates).toEqual([{ path: TEMPLATE, note_type: "person", sources: ["first"], replaced_by: "second" }]);
  expect(existsSync(join(root, TEMPLATE))).toBe(false);
});

test("a template that the user changed waits for a choice, and stays when the schema stays (SCE-112, SCE-188)", async () => {
  const { first, second, next } = pair();
  withEmail(first, second, next);
  const root = await composed([first, second], { [TEMPLATE]: "My own words\n" });
  const before = snapshot(root);
  expect(problems(plan(root, second, next, [first]))).toContain(`${TEMPLATE}: The collection changed it and the release removed it; choose --keep or --take`);
  expect(snapshot(root)).toEqual(before);
  const kept = plan(root, second, next, [first], { keep: [TEMPLATE] });
  expect(problems(kept)).toBe("");
  expect(kept.left_out_templates).toMatchObject([{ path: TEMPLATE, kept: true }]);
  // The collection keeps its own schema, so the template of that schema stays too, changed or not.
  for (const template of ["My own words\n", "First\n"]) {
    write(root, TEMPLATE, template);
    write(root, PERSON, before[PERSON]!.replace("A person.", "Somebody."));
    const local = plan(root, second, next, [first], { keep: [PERSON] });
    expect(problems(local)).toBe("");
    expect(actions(local)).not.toHaveProperty([TEMPLATE]);
    expect(local.removed).toEqual([]);
  }
});

test("a template goes only with a choice when the schema in the collection does not change (SCE-188)", async () => {
  const [first, second] = [release("first", { files: person(EMAIL, "First\n") }), release("second", { files: person(EMAIL) })].map((root) => line02(root));
  const next = line02(release("first", { files: { [PERSON]: type("person", [EMAIL, PHONE]), [TEMPLATE]: "Newer\n" } }, [added("phone"), templated]));
  withEmail(first!, second!, next);
  const root = await composed([first!, second!]);
  expect(problems(plan(root, first!, next, [second!]))).toContain(
    `${TEMPLATE}: The composition leaves it out, because second has another schema for person; choose --keep or --take`,
  );
  update(root, first!, next, [second!], { keep: [TEMPLATE] });
  expect(read(root, TEMPLATE)).toBe("First\n");
});

test("a template that is left out before and after an update neither returns nor goes (SCE-188)", async () => {
  const [first, second] = [release("first", { files: person(EMAIL, "First\n") }), release("second", { files: person(PHONE) })].map((root) => line02(root));
  const next = line02(release("second", { files: { ...person(PHONE), LICENSE: "Free\n" } }, []));
  for (const file of [undefined, "First\n", "Mine\n"]) {
    const root = await composed([first!, second!], file ? { [TEMPLATE]: file } : {});
    const result = update(root, second!, next, [first!]);
    expect(actions(result)).not.toHaveProperty([TEMPLATE]);
    expect(existsSync(join(root, TEMPLATE)) ? read(root, TEMPLATE) : undefined).toBe(file);
  }
});

test("a collection that kept the schema of a source follows the template of that source", async () => {
  const [first, second] = [release("first", { files: person(EMAIL, "First\n") }), release("second", { files: person(PHONE) })].map((root) => line02(root));
  const next = line02(release("first", { files: person(EMAIL, "Newer\n") }, [templated]));
  const root = await instantiated(first!);
  const joined = planAddition({ collectionRoot: root, systemRoot: second!, schemaDirectory, options: { keep: [PERSON] } });
  expect(joined.unresolved).toEqual([]);
  applyUpdate(root, joined);
  expect(actions(update(root, first!, next, [second!]))).toMatchObject({ [TEMPLATE]: "replace" });
  expect(read(root, TEMPLATE)).toBe("Newer\n");
});

test("a template of the other source returns with its schema, unless the collection keeps its own (SCE-188)", async () => {
  const [first, second] = [release("first", { files: person(EMAIL, "First\n") }), release("second", { files: person(PHONE) })].map((root) => line02(root));
  const gone = release("second", { files: person(PHONE) }, ["{op: remove_note_type, note_type: person}"]);
  const next = line02(gone);
  rmSync(join(next, PERSON));
  const make = () => composed([first!, second!]);
  const taken = await make();
  expect(actions(update(taken, second!, next, [first!], { take: [PERSON] }))).toMatchObject({ [PERSON]: "replace", [TEMPLATE]: "add" });
  const kept = await make();
  const apart = update(kept, second!, next, [first!], { keep: [PERSON] });
  expect(apart.left_out_templates).toEqual([{ path: TEMPLATE, note_type: "person", sources: ["first"], replaced_by: "the collection" }]);
  expect(existsSync(join(kept, TEMPLATE))).toBe(false);
  // The user can still ask for it.
  const asked = await make();
  update(asked, second!, next, [first!], { keep: [PERSON], take: [TEMPLATE] });
  expect(read(asked, TEMPLATE)).toBe("First\n");
});

test("a new template does not join a schema of the collection without a word (SCE-188, SCE-195)", async () => {
  const from = line02(release("first"));
  const to = line02(release("first", { files: person(EMAIL, "Hello\n") }, ["{op: add_note_type, note_type: person}", added("title"), added("email")]));
  const own = { [PERSON]: raise(type("person", [PHONE])) };
  const root = await instantiated(from, own);
  const result = update(root, from, to, [], { keep: [PERSON] });
  expect(result.left_out_templates).toEqual([{ path: TEMPLATE, note_type: "person", sources: ["first"], replaced_by: "the collection" }]);
  expect(read(root, PERSON)).toBe(own[PERSON]!);
  expect(existsSync(join(root, TEMPLATE))).toBe(false);
  const asked = await instantiated(from, own);
  update(asked, from, to, [], { keep: [PERSON], take: [TEMPLATE] });
  expect(read(asked, TEMPLATE)).toBe("Hello\n");
});

test("a source that brought the schema first does not add its template to that of the collection either (SCE-188)", async () => {
  const [first, second] = [line02(release("first")), line02(release("second", { files: person(EMAIL) }))];
  const next = line02(release("second", { files: person(EMAIL, "Hello\n") }, [templated]));
  const newer = line02(release("second", { files: person(EMAIL, "Newer\n") }, [templated]));
  write(newer, "typedmark.md", read(newer, "typedmark.md").replace("1.1.0", "1.2.0"));
  write(
    newer,
    ".typedmark/history.md",
    read(next, ".typedmark/history.md").replace(/---\n$/u, `  - version: 1.2.0\n    changes:\n      - ${templated}\n---\n`),
  );
  const own = raise(type("person", [PHONE]));
  const make = async () => {
    const root = await instantiated(first, { [PERSON]: own });
    const joined = planAddition({ collectionRoot: root, systemRoot: second, schemaDirectory, options: { keep: [PERSON] } });
    expect(joined.unresolved).toEqual([]);
    applyUpdate(root, joined);
    return root;
  };
  const left = [{ path: TEMPLATE, note_type: "person", sources: ["second"], replaced_by: "the collection" }];
  const root = await make();
  expect(update(root, second, next, [first]).left_out_templates).toEqual(left);
  expect(existsSync(join(root, TEMPLATE))).toBe(false);
  // The next change of the template is no conflict with a file that the collection never had.
  expect(update(root, next, newer, [first]).left_out_templates).toEqual(left);
  expect([existsSync(join(root, TEMPLATE)), read(root, PERSON)]).toEqual([false, own]);
  const asked = await make();
  update(asked, second, next, [first], { take: [TEMPLATE] });
  expect(read(asked, TEMPLATE)).toBe("Hello\n");
});

// Versions of the specification (FND-7, SCE-67, SCE-196, SCE-197).

const VIEWS = '"typedmark:queries": 0.1.0, "typedmark:views": 0.1.0, ';
const view = (name: string, direction = "asc") =>
  `---\nspecification_version: 0.1.0\nview: ${name}\ndescription: All.\nquery:\n  specification_version: 0.1.0\n  note_types: [first]\n  select: [{kind: field, field: title, as: title}]\n  order_by: [{column: title, direction: ${direction}}]\npresentation: {layout: table, fields: [{column: title}]}\n---\n`;
const viewed = (changes?: string[], more: Record<string, string> = {}, fields: string[] = []) => {
  const root = release(
    "first",
    {
      extensions: VIEWS + REUSE,
      files: {
        ".typedmark/views/all.md": view("all"),
        ".typedmark/schemas/first.md": type("first", fields),
        ".typedmark/property-sets/late.md": propertySet("late", PHONE),
        ...more,
      },
    },
    changes,
  );
  write(
    root,
    ".typedmark/history.md",
    read(root, ".typedmark/history.md").replace("{op: add_note_type, note_type: first}\n", "$&      - {op: add_view, view: all}\n"),
  );
  return root;
};

test("a release of line 0.2 updates a collection that stays in 0.1, or that moved before (SCE-196)", async () => {
  const from = viewed();
  const to = line02(viewed(["{op: add_field, note_type: first, field: email}"], {}, [EMAIL]));
  const make = () => instantiated(from, { "firsts/A.md": note("first", "A") });
  const [behind, ahead] = [await make(), line02(await make())];
  const first = update(behind, from, to);
  // Nothing says that the user changed something.
  expect(Object.values(actions(first)).every((action) => action === "replace")).toBe(true);
  expect(first.warnings.join()).toContain(
    "The release declares specification version 0.2.0, and typedmark.md keeps 0.1.0; the upgrade command raises the collection",
  );
  expect(data(behind, "typedmark.md").specification_version).toBe("0.1.0");
  expect(data(behind, ".typedmark/views/all.md").query.specification_version).toBe("0.2.0");
  const second = update(ahead, from, to);
  expect(actions(second)).toEqual({ ".typedmark/history.md": "replace", ".typedmark/schemas/first.md": "replace" });
  expect(second.warnings).toEqual([]);
  for (const path of [".typedmark/schemas/first.md", ".typedmark/views/all.md", ".typedmark/property-sets/late.md", "firsts/A.md"])
    expect(read(ahead, path)).toBe(read(behind, path));
  expect(read(ahead, ".typedmark/schemas/first.md")).toBe(read(to, ".typedmark/schemas/first.md"));
});

test("a collection of line 0.2 follows releases that stay in 0.1, and no version goes back (SCE-196)", async () => {
  const from = viewed();
  const to = viewed(["{op: change_view, view: all}", "{op: add_view, view: more}"], {
    ".typedmark/views/all.md": view("all", "desc"),
    ".typedmark/views/more.md": view("more"),
  });
  const root = line02(await instantiated(from));
  const result = update(root, from, to);
  expect(actions(result)).toEqual({ ".typedmark/history.md": "replace", ".typedmark/views/all.md": "replace", ".typedmark/views/more.md": "add" });
  for (const name of ["all", "more"]) expect(read(root, `.typedmark/views/${name}.md`)).toBe(raise(read(to, `.typedmark/views/${name}.md`)));
  // A reviewed file does not go back either (SCE-197).
  const reviewed = line02(await instantiated(from));
  const path = ".typedmark/views/all.md";
  update(reviewed, from, to, [], { replace: { [path]: Buffer.from(view("all", "desc")) } });
  expect(read(reviewed, path)).toBe(raise(view("all", "desc")));
  // In a composed collection of both lines, a new file keeps the line of its source.
  const other = line02(release("other"));
  const mixed = await composed([from, other]);
  update(mixed, from, to, [other]);
  expect(data(mixed, ".typedmark/views/more.md").specification_version).toBe("0.1.0");
});

test("a schema that comes from another source is never lowered, and its template follows (SCE-197, RHT-247)", async () => {
  const gone = "{op: remove_note_type, note_type: person}";
  for (const template of [undefined, listing("person")]) {
    const first = release("first", { extensions: LISTING, files: person(EMAIL, template) });
    const make = (changes?: string[]) => release("second", { extensions: LISTING, files: person(PHONE) }, changes);
    const [second, next] = [line02(make()), line02(make([gone]))];
    rmSync(join(next, PERSON));
    const mixed = await composed([first, second]);
    const raised = line02(await composed([first, second]));
    for (const [root, version] of [
      [mixed, "0.1.0"],
      [raised, "0.2.0"],
    ] as const) {
      expect(data(root, ".typedmark/schemas/first.md").specification_version).toBe(version);
      update(root, second, next, [first], { take: [PERSON] });
      expect(data(root, PERSON)).toMatchObject({ specification_version: "0.2.0", frontmatter: { email: {} } });
      if (template) expect(read(root, TEMPLATE)).toBe(raise(template));
    }
  }
});

test("a file that the user changed is compared without its version, and keeps it (SCE-196)", async () => {
  const from = viewed();
  const path = ".typedmark/schemas/first.md";
  const onlyVersion = line02(viewed([]));
  const changed = line02(viewed(["{op: add_field, note_type: first, field: email}"], {}, [EMAIL]));
  const own = type("first").replace("A first.", "Mine.");
  for (const [text, moved] of [
    [own, false],
    [raise(own), true],
  ] as const) {
    const root = await instantiated(from);
    if (moved) line02(root);
    write(root, path, text);
    const quiet = plan(root, from, onlyVersion);
    expect(problems(quiet)).toBe("");
    expect(actions(quiet)[path]).toBe("keep");
    expect(problems(plan(root, from, changed))).toContain(`${path}: Both the collection and the release changed it`);
    update(root, from, changed, [], { keep: [path] });
    expect(read(root, path)).toBe(text);
  }
});

test("queries inside notes and templates move with the collection, and the plan names that step (RHT-247)", async () => {
  const extensions = `${VIEWS}"typedmark:expansion": 0.1.0, "typedmark:expressions": 0.1.0, `;
  const query = { specification_version: "0.1.0", note_types: ["first"], select: [{ kind: "path", as: "path" }], order_by: [{ column: "path" }] };
  const descriptor = { id: "all", mode: "manual", state: "materialized", source: { kind: "query", query, column: "path" }, render: { item: "- ${value}" } };
  const text = (content: string) =>
    `<!-- typedmark:expansion ${JSON.stringify({ ...descriptor, state: content ? "materialized" : "pending" })} -->\n${content}<!-- /typedmark:expansion -->\n`;
  const files = { ".typedmark/templates/first.md": text("") };
  const from = release("first", { extensions, files });
  const to = line02(
    release("first", { extensions, files: { ...files, ".typedmark/schemas/first.md": type("first", [EMAIL]) } }, [
      "{op: add_field, note_type: first, field: email}",
    ]),
  );
  const root = await instantiated(from, { "firsts/A.md": note("first", "A").replace("Text.\n", text("- firsts/A.md\n")) });
  const early = plan(root, from, to);
  expect(problems(early)).toContain("RHT-247 firsts/A.md");
  expect(early.warnings.join()).toContain(
    "the upgrade command raises the collection, before this update or after it, and first when an open point comes from the difference",
  );
  update(line02(root), from, to);
  expect(read(root, "firsts/A.md")).toContain('"specification_version":"0.2.0"');
  expect(data(root, "firsts/A.md")).toHaveProperty("email", null);
});

// Operations on abstract types (ME-50 to ME-52).

const DUE = "due: {type: date, nullable: true}";
interface Shape {
  fields?: string[];
  extra?: string;
  abstract?: boolean;
}
const TASK: Shape = { extra: "extends: dated\n" };
const DATED: Shape = { abstract: true, fields: ["title: {type: text, not_blank: true}", DUE], extra: "storage: {folder_pattern: notes}\n" };
/** A release with these types; `history` holds the changes after the first one. */
function typed(
  first: Record<string, Shape>,
  second?: { types: Record<string, Shape>; changes: string[]; files?: Record<string, string> },
  files: Record<string, string> = {},
) {
  const document = (name: string, { fields = [], extra = "", abstract }: Shape) =>
    `---\nspecification_version: 0.1.0\nnote_type: ${name}\n${abstract ? "abstract: true\n" : ""}description: A ${name}.\n${extra}frontmatter:${fields.length ? `\n${fields.map((field) => `  ${field}\n`).join("")}` : " {}\n"}---\n`;
  const base = Object.entries(first).flatMap(([name, { fields = [] }]) => [
    `{op: add_note_type, note_type: ${name}}`,
    ...fields.map((field) => `{op: add_field, note_type: ${name}, field: ${field.split(":")[0]}}`),
  ]);
  const entry = (version: string, list: string[]) => `  - version: ${version}\n    changes:\n${list.map((op) => `      - ${op}\n`).join("")}`;
  const { types, changes } = second ?? { types: {}, changes: [] };
  const root = system("base", {
    extensions: REUSE,
    files: {
      ".typedmark/schemas/base.md": null,
      ...Object.fromEntries(Object.entries({ ...first, ...types }).map(([name, shape]) => [`.typedmark/schemas/${name}.md`, document(name, shape)])),
      ".typedmark/history.md": `---\nspecification_version: 0.1.0\nhistory:\n${entry("1.0.0", base)}${second ? entry("1.1.0", changes) : ""}---\n`,
      ...files,
      ...second?.files,
    },
  });
  if (second) write(root, "typedmark.md", read(root, "typedmark.md").replace("version: 1.0.0", "version: 1.1.0"));
  return root;
}
const FIRST = { dated: DATED, task: TASK, meeting: { ...TASK, fields: ["due: {type: date, nullable: true, description: Own.}"] } };
const TITLE = DATED.fields![0]!;
const DAY = "due: 2026-12-24 # morning\n";
const NOTES = { "notes/T.md": note("task", "T", DAY), "notes/M.md": note("meeting", "M", DAY) };
/** Update a collection of FIRST in line 0.2. */
const migrate = async (types: Record<string, Shape>, changes: string[], options?: UpdateOptions, notes: Record<string, string> = NOTES) => {
  const [from, to] = [line02(typed(FIRST)), line02(typed(FIRST, { types, changes }))];
  const root = await instantiated(from, notes);
  return { root, from, to, result: plan(root, from, to, [], options), apply: () => update(root, from, to, [], options) };
};
const dated = (...fields: string[]) => ({ dated: { ...DATED, fields: [TITLE, ...fields] } });

test("a rename on an abstract type renames the key in each type that inherits the field, and nowhere else (ME-50)", async () => {
  const { root, apply } = await migrate(dated("deadline: {type: date, nullable: true}"), ["{op: rename_field, note_type: dated, from: due, to: deadline}"]);
  expect(apply().operations.map(({ notes }) => notes)).toEqual([1]);
  expect(read(root, "notes/T.md")).toBe(NOTES["notes/T.md"].replace("due:", "deadline:"));
  expect(read(root, "notes/M.md")).toBe(NOTES["notes/M.md"]);
});

test("a removal on an abstract type asks for the values, by the concrete or the abstract name (ME-15, ME-50)", async () => {
  const changes = ["{op: remove_field, note_type: dated, field: due}"];
  const { result } = await migrate(dated(), changes);
  expect(problems(result)).toBe(
    "ME-4 notes/T.md: 1.1.0 removes due, which holds a value; use --drop task.due to delete the value, or --drop dated.due for every type that inherits it",
  );
  for (const name of ["task.due", "dated.due"]) {
    const { root, apply } = await migrate(dated(), changes, { drop: [name] });
    apply();
    expect(read(root, "notes/T.md")).toBe(note("task", "T"));
    expect(read(root, "notes/M.md")).toBe(NOTES["notes/M.md"]);
  }
  expect(problems((await migrate(dated(), changes, { drop: ["meeting.due"] })).result)).toContain("--drop task.due");
  expect(problems((await migrate(dated(), changes, { drop: ["dated.nope"] })).result)).toContain("dated.nope names no field");
});

test("every --drop that a plan advises is accepted, also for a field between two operations (ME-50, SCE-113)", async () => {
  // The name `lead` is in neither release.
  const changes = ["{op: rename_field, note_type: dated, from: due, to: lead}", "{op: remove_field, note_type: dated, field: lead}"];
  const { result } = await migrate(dated(), changes);
  const advised = [...problems(result).matchAll(/--drop (\S+?),? /gu)].map((match) => match[1]!);
  expect(advised).toEqual(["task.lead", "dated.lead"]);
  for (const name of advised) {
    const { root, apply } = await migrate(dated(), changes, { drop: [name] });
    apply();
    expect(read(root, "notes/T.md")).toBe(note("task", "T"));
  }
  expect(problems((await migrate(dated(), changes, { drop: ["task.nope"] })).result)).toContain("task.nope names no field");
  // Removed and added again in one abstract type, it is another field (ME-52).
  const own = ["{op: remove_field, note_type: dated, field: due}", "{op: add_field, note_type: dated, field: due}"];
  const added = await migrate(dated("due: {type: integer, nullable: true}"), own, { drop: ["dated.due"] });
  added.apply();
  expect(data(added.root, "notes/T.md")).toHaveProperty("due", null);
});

test("a field that is added to an abstract type reaches the types that take it from there (ME-3, ME-51)", async () => {
  const meeting = { ...FIRST.meeting, fields: [...FIRST.meeting.fields, "place: {type: text, nullable: true}"] };
  const add = "{op: add_field, note_type: dated, field: place}";
  const filled = await migrate(dated(DUE, "place: {type: text, default_value: desk}"), [add]);
  filled.apply();
  expect(["T", "M"].map((name) => data(filled.root, `notes/${name}.md`).place)).toEqual(["desk", "desk"]);
  const types = { ...dated(DUE, "place: {type: text}"), meeting };
  const changes = [add, "{op: add_field, note_type: meeting, field: place}"];
  expect(problems((await migrate(types, changes)).result)).toBe(
    "MN-306 notes/T.md: place needs a value; use --value task.place=<yaml>, or --value dated.place=<yaml> for every type that inherits it",
  );
  const supplied = await migrate(types, changes, { values: { "dated.place": "hall" } });
  supplied.apply();
  expect(["T", "M"].map((name) => data(supplied.root, `notes/${name}.md`).place)).toEqual(["hall", null]);
});

test("a changed or retyped field of an abstract type is checked in each note that inherits it (ME-7, ME-17)", async () => {
  const retype = "{op: retype_field, note_type: dated, field: due, from_type: date, to_type: checkbox}";
  const wrong = await migrate(dated("due: {type: checkbox, nullable: true}"), [retype]);
  expect(problems(wrong.result)).toContain("ME-17 notes/T.md: due cannot change from date to checkbox");
  expect(problems(wrong.result)).not.toContain("notes/M.md");
  const dropped = await migrate(dated("due: {type: checkbox, nullable: true}"), [retype], { drop: ["dated.due"] });
  dropped.apply();
  expect(["T", "M"].map((name) => typeof data(dropped.root, `notes/${name}.md`).due)).toEqual(["object", "string"]);
  const required = dated("due: {type: date}");
  const change = ["{op: change_field, note_type: dated, field: due}"];
  const empty = { ...NOTES, "notes/T.md": note("task", "T", "due: null\n") };
  expect(problems((await migrate(required, change, undefined, empty)).result)).toContain(
    "due no longer accepts null; use --value task.due=<yaml>, or --value dated.due=<yaml>",
  );
  const settled = await migrate(required, change, { values: { "dated.due": "2027-01-01" } }, empty);
  settled.apply();
  expect(data(settled.root, "notes/T.md").due).toBe("2027-01-01");
});

test("a field that moves from an abstract type down to a concrete one keeps its values (ME-52)", async () => {
  const [remove, add] = ["{op: remove_field, note_type: dated, field: due}", "{op: add_field, note_type: task, field: due}"];
  const notes = { ...NOTES, "notes/Empty.md": note("task", "Empty") };
  for (const changes of [
    [remove, add],
    [add, remove],
  ]) {
    const { root, apply } = await migrate(
      { ...dated(), task: { ...TASK, fields: ["due: {type: date, default_value: '2020-01-01'}"] } },
      changes,
      undefined,
      notes,
    );
    apply();
    expect(read(root, "notes/T.md")).toBe(NOTES["notes/T.md"]);
    if (changes[0] === remove) expect(read(root, "notes/Empty.md")).toBe(notes["notes/Empty.md"]);
  }
});

test("a field that moves from a concrete type up to an abstract one keeps its values (ME-52)", async () => {
  const due = "due: {type: date, nullable: true}";
  const first = { dated: { ...DATED, fields: [TITLE] }, task: { ...TASK, fields: [due] }, meeting: TASK };
  const [remove, add] = ["{op: remove_field, note_type: task, field: due}", "{op: add_field, note_type: dated, field: due}"];
  const notes = { "notes/T.md": note("task", "T", DAY), "notes/M.md": note("meeting", "M"), "notes/Empty.md": note("task", "Empty") };
  const from = line02(typed(first));
  const up = { dated: { ...DATED, fields: [TITLE, due] }, task: TASK };
  for (const changes of [
    [remove, add],
    [add, remove],
  ]) {
    const root = await instantiated(from, notes);
    update(root, from, line02(typed(first, { types: up, changes })));
    expect(read(root, "notes/T.md")).toBe(notes["notes/T.md"]);
    expect(read(root, "notes/Empty.md")).toBe(notes["notes/Empty.md"]);
    // A type that did not have the field gets it.
    expect(data(root, "notes/M.md")).toHaveProperty("due", null);
  }
  // Removed and added again in one type, it is another field.
  const again = line02(typed(first, { types: { task: { ...TASK, fields: [due] } }, changes: [remove, "{op: add_field, note_type: task, field: due}"] }));
  const root = await instantiated(from, notes);
  expect(problems(plan(root, from, again))).toContain("ME-4 notes/T.md: 1.1.0 removes due, which holds a value");
  // A value that the new definition does not take is not kept without a word.
  const typedUp = { ...up, dated: { ...DATED, fields: [TITLE, "due: {type: integer, nullable: true}"] } };
  expect(problems(plan(root, from, line02(typed(first, { types: typedUp, changes: [remove, add] }))))).toContain("ME-17 notes/T.md");
});

test("a field that becomes required without a default names the option that gives it a value (MN-98, MN-306)", async () => {
  const [optional, required] = ["rank: {type: integer, nullable: true}", "rank: {type: integer}"];
  const own = { dated: DATED, task: { ...TASK, fields: [optional] } };
  const inherited = { dated: { ...DATED, fields: [...DATED.fields!, optional] }, task: TASK };
  const up = { dated: { ...DATED, fields: [...DATED.fields!, required] }, task: TASK };
  const change = (name: string) => [`{op: change_field, note_type: ${name}, field: rank}`];
  const every = ", or --value dated.rank=<yaml> for every type that inherits it";
  for (const [first, types, changes, more] of [
    [own, { task: { ...TASK, fields: [required] } }, change("task"), ""],
    [inherited, up, change("dated"), every],
    [own, up, ["{op: add_field, note_type: dated, field: rank}", "{op: remove_field, note_type: task, field: rank}"], every],
  ] as Array<[Record<string, Shape>, Record<string, Shape>, string[], string]>) {
    const [from, to] = [line02(typed(first)), line02(typed(first, { types, changes }))];
    const root = await instantiated(from, { "notes/T.md": note("task", "T") });
    expect(problems(plan(root, from, to))).toBe(`MN-98 notes/T.md: rank has no conforming effective value; use --value task.rank=<yaml>${more}`);
    for (const name of more ? ["task.rank", "dated.rank"] : ["task.rank"]) expect(problems(plan(root, from, to, [], { values: { [name]: 3 } }))).toBe("");
    update(root, from, to, [], { values: { "task.rank": 3 } });
    expect(data(root, "notes/T.md")).toHaveProperty("rank", 3);
  }
});

test("a field that another field replaces by name never mixes the values (ME-5, ME-52)", async () => {
  const first = { ...FIRST, task: { ...TASK, fields: ["end: {type: date, nullable: true}"] } };
  const from = line02(typed(first));
  const to = line02(
    typed(first, {
      types: { ...dated(), task: { ...TASK, fields: [DUE] } },
      changes: ["{op: remove_field, note_type: dated, field: due}", "{op: rename_field, note_type: task, from: end, to: due}"],
    }),
  );
  const root = await instantiated(from, { "notes/T.md": note("task", "T", "due: 2026-01-01\nend: 2026-02-02\n") });
  expect(problems(plan(root, from, to))).toContain("removes due, which holds a value");
  update(root, from, to, [], { drop: ["dated.due"] });
  expect(read(root, "notes/T.md")).toBe(note("task", "T", "due: 2026-02-02\n"));
});

test("blocks of an abstract type move and check the notes that inherit them (ME-9, ME-11, ME-51)", async () => {
  // The middle type declares no storage before the release.
  const first = {
    root: { abstract: true, fields: [TITLE], extra: "storage: {folder_pattern: notes}\n" },
    dated: { abstract: true, extra: "extends: root\n" },
    task: TASK,
    own: { extra: "extends: dated\nstorage: {folder_pattern: own}\n" },
  };
  const next = (extra: string, ...ops: string[]) =>
    line02(typed(first, { types: { dated: { ...first.dated, extra: `extends: root\n${extra}` } }, changes: ops.map((op) => `{op: ${op}, note_type: dated}`) }));
  const from = line02(typed(first));
  const make = () =>
    instantiated(from, { "notes/T.md": note("task", "T").replace("Text", "[[O]]"), "own/O.md": note("own", "O").replace("Text", "[[notes/T]]") });
  const root = await make();
  const moved = update(root, from, next("storage: {folder_pattern: dated}\n", "change_storage"));
  expect(moved.moves).toEqual([{ from: "notes/T.md", to: "dated/T.md" }]);
  expect(read(root, "own/O.md")).toContain("[[dated/T]]");
  const headings = plan(await make(), from, next("headings: {required_h2: [Goal]}\n", "change_headings"));
  expect(headings.operations).toHaveLength(1);
  expect(problems(headings)).toContain("notes/T.md");
  expect(problems(plan(await make(), from, next("headings: {required_h2: [Goal]}\n", "change_storage")))).toContain(
    "no change_headings operation records the change to headings of dated",
  );
  const files = { ".typedmark/templates/dated.md": "Hello\n" };
  const template = line02(
    typed(first, {
      types: { dated: { ...first.dated, extra: "extends: root\ntemplate: {file: dated.md}\n" } },
      changes: ["{op: change_template, note_type: dated}"],
      files,
    }),
  );
  const quiet = await make();
  expect(
    update(quiet, from, template)
      .files.map(({ path }) => path)
      .sort(),
  ).toEqual([".typedmark/history.md", ".typedmark/schemas/dated.md", ".typedmark/templates/dated.md", "typedmark.md"].sort());
});

test("what the collection declares itself, or keeps, does not follow an operation on an abstract type (SCE-116)", async () => {
  const changes = ["{op: rename_field, note_type: dated, from: due, to: deadline}"];
  const next = dated("deadline: {type: date, nullable: true}");
  const [from, to] = [line02(typed(FIRST)), line02(typed(FIRST, { types: next, changes }))];
  const path = ".typedmark/schemas/task.md";
  // The user declared the field in the concrete type.
  const own = await instantiated(from, NOTES);
  write(own, path, read(own, path).replace("frontmatter: {}\n", `frontmatter:\n  ${DUE}\n`));
  update(own, from, to);
  expect(read(own, "notes/T.md")).toBe(NOTES["notes/T.md"]);
  // The user keeps a changed abstract schema.
  const kept = await instantiated(from, NOTES);
  const abstract = ".typedmark/schemas/dated.md";
  write(kept, abstract, read(kept, abstract).replace("A dated.", "Mine."));
  update(kept, from, to, [], { keep: [abstract] });
  expect(read(kept, "notes/T.md")).toBe(NOTES["notes/T.md"]);
  // A type of the user inherits the field like every other one.
  const local = await instantiated(from, {
    ...NOTES,
    ".typedmark/schemas/call.md": read(from, path).replaceAll("task", "call"),
    "notes/C.md": note("call", "C", DAY),
  });
  update(local, from, to);
  expect(data(local, "notes/C.md")).toHaveProperty("deadline", "2026-12-24");
});

test("an operation finds the declaring type at its own moment, through several layers (ME-51)", async () => {
  const first = {
    root: { abstract: true, fields: [TITLE, DUE], extra: "storage: {folder_pattern: notes}\n" },
    dated: { abstract: true, extra: "extends: root\n" },
    task: { ...TASK, fields: [DUE] },
    call: { extra: "extends: dated\nproperty_sets: [timed]\n" },
    plain: TASK,
  };
  const files = { ".typedmark/property-sets/timed.md": propertySet("timed", DUE) };
  const from = line02(typed(first, undefined, files));
  // The concrete declaration goes first, so the task inherits the field when the rename comes.
  const to = line02(
    typed(
      first,
      {
        types: { root: { ...first.root, fields: [TITLE, "deadline: {type: date, nullable: true}"] }, task: TASK },
        changes: ["{op: remove_field, note_type: task, field: due}", "{op: rename_field, note_type: root, from: due, to: deadline}"],
      },
      files,
    ),
  );
  const root = await instantiated(from, { "notes/P.md": note("plain", "P", DAY), "notes/C.md": note("call", "C", DAY), "notes/T.md": note("task", "T") });
  update(root, from, to);
  expect(read(root, "notes/P.md")).toContain("deadline: 2026-12-24 # morning\n");
  // An opt-in property set replaces what the ancestors declare.
  expect(read(root, "notes/C.md")).toBe(note("call", "C", DAY));
});

test("the property sets count as they are after the update, and the ones of a contract that goes still count (ME-51, SCE-113)", async () => {
  const first = { dated: DATED, call: TASK };
  const rename = "{op: rename_field, note_type: dated, from: due, to: deadline}";
  const notes = { "notes/C.md": note("call", "C", DAY) };
  // The person gives the set another content with this update, so only the new model knows that it replaces `due`.
  const files = { ".typedmark/property-sets/timed.md": propertySet("timed", PHONE) };
  const types = { dated: { ...DATED, fields: [TITLE, "deadline: {type: date, nullable: true}"] }, call: { extra: "extends: dated\nproperty_sets: [timed]\n" } };
  const from = line02(typed(first, undefined, files));
  const to = line02(typed(first, { types, changes: ["{op: change_note_type, note_type: call}", rename] }, files));
  const reviewed = { replace: { ".typedmark/property-sets/timed.md": Buffer.from(raise(propertySet("timed", DUE))) } };
  const root = await instantiated(from, notes);
  update(root, from, to, [], reviewed);
  expect(read(root, "notes/C.md")).toBe(notes["notes/C.md"]);

  // The release needs no Reuse any more, so the new model has no sets. Before, the one of the person replaced `due`.
  const old = line02(typed(first));
  const gone = ["{op: change_collection}", "{op: change_note_type, note_type: call}", "{op: change_storage, note_type: call}"];
  const taken = ["{op: remove_note_type, note_type: dated}", "{op: add_field, note_type: call, field: title}", "{op: add_field, note_type: call, field: due}"];
  const next = line02(
    typed(first, { types: { call: { fields: [TITLE, DUE], extra: "storage: {folder_pattern: notes}\n" } }, changes: [rename, ...gone, ...taken] }),
  );
  write(next, "typedmark.md", read(next, "typedmark.md").replace(REUSE, ""));
  rmSync(join(next, ".typedmark/schemas/dated.md"));
  const mine = await instantiated(old, { ...notes, ".typedmark/property-sets/timed.md": raise(propertySet("timed", DUE)) });
  const own = ".typedmark/schemas/call.md";
  write(mine, own, read(mine, own).replace("extends: dated\n", "extends: dated\nproperty_sets: [timed]\n"));
  const text = problems(plan(mine, old, next, [], { take: [own] }));
  expect(text).toContain("typedmark:reuse");
  expect(text).not.toContain("notes/C.md");
});

test("an answer for every type is offered for a field of an ancestor, not for one of a property set (MN-99)", async () => {
  const files = { ".typedmark/property-sets/timed.md": propertySet("timed", "due: {type: date}") };
  const first = { dated: { ...DATED, fields: [TITLE, DUE, EMAIL] }, call: TASK };
  const types = { dated: { ...DATED, fields: [TITLE, DUE, "email: {type: text}"] }, call: { extra: "extends: dated\nproperty_sets: [timed]\n" } };
  const changes = ["{op: change_note_type, note_type: call}", "{op: change_field, note_type: dated, field: email}"];
  const [from, to] = [line02(typed(first, undefined, files)), line02(typed(first, { types, changes }, files))];
  const root = await instantiated(from, { "notes/C.md": note("call", "C", "due: null\nemail: null\n") });
  expect(
    problems(plan(root, from, to))
      .split("\n")
      .sort(),
  ).toEqual([
    "MN-99 notes/C.md: due no longer accepts null; use --value call.due=<yaml>",
    "MN-99 notes/C.md: email no longer accepts null; use --value call.email=<yaml>, or --value dated.email=<yaml> for every type that inherits it",
  ]);
});

test("a history of line 0.1 does not reach inherited fields, and names the way out (FND-97)", async () => {
  const changes = ["{op: rename_field, note_type: dated, from: due, to: deadline}"];
  const [from, to] = [typed(FIRST), typed(FIRST, { types: dated("deadline: {type: date, nullable: true}"), changes })];
  const root = line02(await instantiated(from, NOTES));
  const text = problems(plan(root, from, to));
  expect(text).toContain("ME-15 notes/T.md: due is no longer declared for task, and no operation on task explains it");
  expect(text).toContain(
    "FND-97 The history of base declares specification version 0.1.0, under which rename_field on the abstract type dated changes no note; raise the new release to 0.5.0",
  );
  update(root, from, line02(to));
  expect(data(root, "notes/T.md")).toHaveProperty("deadline", "2026-12-24");
});
