import { afterEach, expect, spyOn, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { applyEdit } from "../src/folder-writes";
import { schemasIn, readingOf } from "../src/folder";
import { planAddition } from "../src/add-system";
import { composeSystems } from "../src/compose";
import { planEdit } from "../src/edits";
import { InputError, JsonError, messageOf, reasonOf } from "../src/errors";
import { recoverFiles, WORK, writeFiles } from "../src/journal";
import { checkMigrationReadiness } from "../src/system";
import { planUpdate } from "../src/update";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const system = resolve(import.meta.dir, "../../TypedMarkSystemsMarketplace/systems/action-management");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function folder(files: Record<string, string> = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-errors-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    fs.mkdirSync(join(root, path, ".."), { recursive: true });
    fs.writeFileSync(join(root, path), content);
  }
  return root;
}
const defect = () => {
  throw new TypeError("a defect");
};
const collection = () =>
  folder({
    "typedmark.md": "---\nspecification_version: 0.4.0\nname: errors\ndescription: Errors.\n---\n",
    ".typedmark/schemas/t.md":
      "---\nspecification_version: 0.4.0\ndescription: T.\nstorage: { folder_pattern: N }\nfrontmatter: { s: { type: text, nullable: true } }\n---\n",
    "N/A.md": "---\nnote_type: t\n---\n",
  });

test("only a reason in the input is an answer; a defect of this tool is not", () => {
  expect(reasonOf(new InputError("No", { rule_id: "CM-1" }))).toEqual({ rule_id: "CM-1", message: "No" });
  expect(messageOf(new JsonError("No"))).toBe("No");
  expect(() => fs.readFileSync(join(folder(), "nope"))).toThrow("ENOENT");
  for (const error of [new TypeError("x"), new SyntaxError("x"), new RangeError("x"), new Error("x"), "x"]) {
    expect(reasonOf(error)).toBeUndefined();
    expect(() => messageOf(error)).toThrow();
  }
});

test("a defect in the check of the schemas stays a defect in each command that reads a system", async () => {
  const root = collection();
  const target = join(folder(), "new");
  const spy = spyOn(Ajv2020.prototype, "addSchema").mockImplementation(defect);
  try {
    expect(() => schemasIn(schemaDirectory)).toThrow(TypeError);
    expect(() => planAddition({ collectionRoot: root, systemRoot: system, schemaDirectory })).toThrow(TypeError);
    expect(() => planUpdate({ collectionRoot: root, fromRoot: system, toRoot: system, schemaDirectory })).toThrow(TypeError);
    expect(() => checkMigrationReadiness({ systemRoot: system, fromVersion: "0.1.0", schemaDirectory })).toThrow(TypeError);
    const composed = { sourceRoots: [system, `${system}/../meeting-management`], targetRoot: target, collectionName: "x", description: "x", schemaDirectory };
    expect((async () => composeSystems(composed))()).rejects.toThrow(TypeError);
  } finally {
    spy.mockRestore();
  }
});

test.each([
  "null",
  '{"$id":"https://x.test/a.schema.json","type":42}',
  '{"$id":"https://x.test/a.schema.json","$ref":"gone.json"}',
  '{"$id":"https://x.test/a.schema.json","pattern":"["}',
])("a JSON Schema that cannot be used is a reason in the input: %s", (content) => {
  const root = folder({ "a.schema.json": content });
  expect(() => schemasIn(root)).toThrow(InputError);
});

test("a defect before a write stays a defect, and a failure of the disk is a reason", () => {
  const root = collection();
  const spy = spyOn(fs, "mkdirSync").mockImplementation(defect);
  const change = { files: [{ path: "N/A.md", content: Buffer.from("new"), before: undefined }], removed: [] };
  try {
    expect(() => writeFiles(root, change)).toThrow(TypeError);
  } finally {
    spy.mockRestore();
  }
  fs.mkdirSync(join(root, WORK));
  expect(() => writeFiles(root, change)).toThrow(InputError);
});

test("a defect in the middle of a write puts the old files back and stays a defect", () => {
  const root = collection();
  const first = fs.readFileSync(join(root, "N/A.md"), "utf8");
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { s: "new" }, renameTo: "N/B.md" });
  expect(plan.unresolved).toEqual([]);
  const rename = fs.renameSync;
  let placed = false;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (placed || !String(to).endsWith("B.md")) return rename(from, to);
    placed = true;
    rename(from, to);
    return defect();
  });
  try {
    expect(() => applyEdit(root, plan)).toThrow(TypeError);
  } finally {
    spy.mockRestore();
  }
  expect(placed).toBe(true);
  expect(fs.readdirSync(join(root, "N"))).toEqual(["A.md"]);
  expect(fs.readFileSync(join(root, "N/A.md"), "utf8")).toBe(first);
  expect(fs.existsSync(join(root, WORK))).toBe(false);
  // The same plan can be written afterwards.
  applyEdit(root, plan);
  expect(fs.readdirSync(join(root, "N"))).toEqual(["B.md"]);
});

test("a defect during a recovery lets the rest of it run, and stays a defect", () => {
  const root = collection();
  fs.writeFileSync(join(root, "N/B.md"), "---\nnote_type: t\n---\n[[A]]\n");
  const paths = ["N/A.md", "N/B.md"];
  const old = paths.map((path) => fs.readFileSync(join(root, path), "utf8"));
  const plan = planEdit(readingOf(root, schemaDirectory), { path: "N/A.md", set: { s: "new" }, renameTo: "N/Z.md" });
  const rename = fs.renameSync;
  // The write stops at its last step, and then the first file that goes back fails too.
  let back = false;
  const spies = [
    spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO", syscall: "rm" });
    }),
    spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (/\.(?:old|gone)$/u.test(String(from)) && !back) {
        back = true;
        defect();
      }
      rename(from, to);
    }),
  ];
  let thrown: unknown;
  try {
    applyEdit(root, plan);
  } catch (error) {
    thrown = error;
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  expect(back).toBe(true);
  expect(thrown).toBeInstanceOf(Error);
  expect(reasonOf(thrown)).toBeUndefined();
  expect(String(thrown)).toContain("update --recover");
  // One file is back already, and the next recovery brings the other one.
  expect(paths.filter((path, index) => fs.existsSync(join(root, path)) && fs.readFileSync(join(root, path), "utf8") === old[index])).toHaveLength(1);
  recoverFiles(root);
  expect(paths.map((path) => fs.readFileSync(join(root, path), "utf8"))).toEqual(old);
  expect(fs.readdirSync(join(root, "N")).sort()).toEqual(["A.md", "B.md"]);
});
