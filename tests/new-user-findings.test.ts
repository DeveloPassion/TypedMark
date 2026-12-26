import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { validateFieldValue } from "../src/field-values";
import { presentView, renderPresentation } from "../src/present";
import { validateCollection } from "../src/validator";
import { schemaDirectory } from "./update-fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const NOTE = (type: string, title: string, extra = "") => `---\nnote_type: ${type}\ntitle: ${title}\n${extra}---\n`;
const schema = (type: string, folder: string, fields = "", relationships = "") =>
  `---\nspecification_version: 0.1.0\nnote_type: ${type}\ndescription: A ${type}.\nstorage:\n  folder_pattern: ${folder}\n  note_name_pattern: "{title}"\nfrontmatter:\n  title: {type: text, not_blank: true}\n${fields}${relationships}---\n`;
function collection(notes: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "typedmark-user-"));
  roots.push(root);
  const files: Record<string, string> = {
    "typedmark.md":
      "---\nspecification_version: 0.1.0\nextensions:\n  typedmark:queries: 0.1.0\n  typedmark:views: 0.1.0\nname: user\ndescription: A new user.\n---\n",
    ".typedmark/schemas/project.md": schema("project", "Projects"),
    ".typedmark/schemas/task.md": schema(
      "task",
      "Tasks",
      "  status: {type: text, default_value: todo, allowed_values: [todo, done]}\n  parent: {type: link, format: note_link, validate_exists: true, targets: [project, task], relationship_kind: belongs_to, nullable: true}\n",
      "relationships:\n  belongs_to: {allowed_note_types: {project: {}, task: {}}}\n  related_to: {allowed_note_types: {}}\n",
    ),
    ".typedmark/schemas/idea.md": schema("idea", "Ideas"),
    ".typedmark/views/tasks.md":
      "---\nspecification_version: 0.1.0\nview: tasks\ndescription: Tasks.\nquery:\n  specification_version: 0.1.0\n  note_types: [task]\n  select:\n    - {kind: field, field: title, as: title}\npresentation:\n  layout: list\n  fields:\n    - {column: title}\n---\n",
    ...notes,
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}
const findings = (root: string) =>
  validateCollection({ collectionRoot: root, schemaDirectory, mode: "instantiated_collection" }).results.map(({ rule_id, message }) => [rule_id, message]);
async function edit(root: string, ...parts: string[]) {
  const child = Bun.spawn(
    [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), ...parts.slice(0, 1), root, ...parts.slice(1), "--schemas", schemaDirectory],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [out, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, plan: JSON.parse(out) };
}

test("a value that is not allowed is named with the values that are", () => {
  const check = (value: unknown, definition: object) => validateFieldValue(value, definition as never, "UTC")?.message;
  expect(check("finished", { type: "text", allowed_values: ["todo", "done"] })).toBe('is "finished"; allowed: todo, done');
  expect(check(["a", "x"], { type: "list", items: { type: "text" }, allowed_values: ["a", "b"] })).toBe('contains "x"; allowed: a, b');
  const many = Array.from({ length: 14 }, (_, index) => `v${index}`);
  expect(check("x\ny".repeat(50), { type: "text", allowed_values: many })).toMatch(/^is "x\\ny.*…; allowed: v0, .*v11, and 2 more$/u);
});

test("a link that does not resolve, and one to another type, are named with the types of the field", () => {
  const root = collection({
    "Ideas/Bees.md": NOTE("idea", "Bees"),
    "Tasks/A.md": NOTE("task", "A", 'parent: "[[Projects/Nope]]"\n'),
    "Tasks/B.md": NOTE("task", "B", 'parent: "[[Ideas/Bees]]"\n'),
  });
  const messages = findings(root).map(([rule, message]) => `${rule} ${message}`);
  expect(messages[0]).toContain("[[Projects/Nope]] does not reach a note of type project or task");
  expect(messages[1]).toContain("[[Ideas/Bees]] reaches a note of type idea; allowed: project, task");
  expect(messages).toHaveLength(2);
});

test("an edit reports the findings that it adds, in the preview and when it writes", async () => {
  const root = collection({
    "Projects/P.md": NOTE("project", "P"),
    "Projects/photo.png": "x",
    "Tasks/A.md": NOTE("task", "A", 'parent: "[[Nope]]"\n'),
    "Tasks/B.md": NOTE("task", "B"),
  });
  const before = readFileSync(join(root, "Tasks/A.md"), "utf8");
  const wrong = await edit(root, "edit", "Tasks/A.md", "--set", "status=finished");
  // The link was broken already, so only the status is new.
  expect(wrong.plan.findings).toEqual([
    { path: "Tasks/A.md", severity: "error", rule: "FDR-198", field: "status", message: 'invalid_field_value: status is "finished"; allowed: todo, done' },
  ]);
  expect(wrong).toMatchObject({ code: 0, plan: { written: false } });
  expect(readFileSync(join(root, "Tasks/A.md"), "utf8")).toBe(before);
  const written = await edit(root, "edit", "Tasks/A.md", "--set", "status=finished", "--write");
  expect(written).toMatchObject({ code: 0, plan: { written: true } });
  expect(written.plan.findings).toHaveLength(1);
  const [repaired, renamed] = [
    await edit(root, "edit", "Tasks/A.md", "--set", "status=done", "--write"),
    await edit(root, "rename", "Tasks/B.md", "Tasks/C.md"),
  ];
  expect(repaired.plan.findings).toEqual([]);
  // The title still has the old name.
  expect(renamed.plan.findings).toMatchObject([{ path: "Tasks/B.md", rule: "NTS-146" }]);
  expect(readFileSync(join(root, "Projects/photo.png"), "utf8")).toBe("x");
});

test("a view names the notes without a type in the folders of its types", () => {
  const root = collection({
    "Tasks/A.md": NOTE("task", "A"),
    "Tasks/Call the plumber.md": "---\ntitle: Call the plumber\n---\n",
    "Tasks/Home/Plain.md": "Text.\n",
    "Ideas/Other.md": "Text.\n",
    "README.md": "Text.\n",
  });
  const presentation = presentView(root, schemaDirectory, "tasks");
  expect(presentation.untyped).toEqual(["Tasks/Call the plumber.md", "Tasks/Home/Plain.md"]);
  expect(renderPresentation(presentation)).toContain("2 notes have no type, so no view shows them: Tasks/Call the plumber.md, Tasks/Home/Plain.md");
  expect(findings(root)).toEqual([]);
  rmSync(join(root, "Tasks/Call the plumber.md"));
  expect(renderPresentation(presentView(root, schemaDirectory, "tasks"))).toContain("1 note has no type, so no view shows it: Tasks/Home/Plain.md\n");
  rmSync(join(root, "Tasks/Home/Plain.md"));
  expect(presentView(root, schemaDirectory, "tasks").untyped).toBeUndefined();
});
