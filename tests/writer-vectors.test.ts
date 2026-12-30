import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { schemasIn } from "../src/folder";
import { runWriteCases, sameFile } from "../src/writer-vectors";

// A comparison that accepts too much proves nothing, so these cases have an expected text that is wrong.
const specification = resolve(import.meta.dir, "../../TypedMarkSpecification/schema");
const schemaDirectory = join(specification, "json-schema");
const registry = schemasIn(schemaDirectory);
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
type Case = { name: string; now?: string; expected_files: Record<string, string> };
/** One case of a golden vector after a change, with the files that differ. */
async function differences(vector: string, change: (entry: Case, collection: string) => void): Promise<string[]> {
  const root = mkdtempSync(join(tmpdir(), "typedmark-writer-"));
  roots.push(root);
  cpSync(join(specification, "fixtures/golden", vector), root, { recursive: true });
  const cases = JSON.parse(readFileSync(join(root, "write-cases.json"), "utf8")) as Case[];
  const entry = cases.find(({ now, expected_files }) => now && Object.values(expected_files ?? {}).some((text) => text?.includes("updated_at")))!;
  change(entry, join(root, "collection"));
  writeFileSync(join(root, "write-cases.json"), JSON.stringify([entry]));
  const [result] = await runWriteCases(root, schemaDirectory, registry);
  return result!.differences.map((text) => text.split(":")[0]!);
}
const VECTOR = "task-item-status-valid";
const append = (line: string, expected: string) => (entry: Case, collection: string) => {
  const path = Object.keys(entry.expected_files).find((path) => entry.expected_files[path]!.includes("updated_at"))!;
  writeFileSync(join(collection, path), `${readFileSync(join(collection, path), "utf8")}\n${line}\n`);
  entry.expected_files[path] += `\n${expected}\n`;
};

test("only the instant of the write can have another form", async () => {
  expect(await differences(VECTOR, () => {})).toEqual([]);
  expect(await differences(VECTOR, append("At 2020-01-01T00:00:00Z.", "At 2020-01-01T00:00:00Z."))).toEqual([]);
  expect(await differences(VECTOR, append("At 2020-01-01T00:00:00Z.", "At 2020-01-01T00:00:00+00:00."))).toHaveLength(1);
  const written = (from: RegExp, to: string) => (entry: Case) => {
    for (const [path, text] of Object.entries(entry.expected_files)) entry.expected_files[path] = text.replace(from, to);
  };
  expect(await differences(VECTOR, written(/(updated_at: \S+?)(?:\+00:00|Z)$/mu, "$1Z"))).toEqual([]);
  expect(await differences(VECTOR, written(/updated_at: \S+$/mu, "updated_at: 2020-01-01T00:00:00Z"))).toHaveLength(1);
}, 60_000);

test("a tool can start a path from the root with a slash, and not leave one out", async () => {
  expect(await differences(VECTOR, append("[[/Days/One]]", "[[Days/One]]"))).toEqual([]);
  expect(await differences(VECTOR, append("[[Days/One]]", "[[/Days/One]]"))).toHaveLength(1);
  expect(await differences(VECTOR, append("[[/One]]", "[[One]]"))).toHaveLength(1);
}, 60_000);

test("a file that the case does not list keeps its bytes, and an artifact that it lists has another form at most (SCE-71)", () => {
  const [one, other] = ["---\nname: a\ndescription: b\n---\n", "---\n# Mine.\nname: 'a'\ndescription: b\n---\n"].map((text) => Buffer.from(text));
  const listed = { metadata: "_types", now: "2026-12-30T10:00:00+00:00" };
  for (const path of ["typedmark.md", "_types/history.md"]) {
    expect(sameFile(path, one, other, listed)).toBe(true);
    expect(sameFile(path, one, other, undefined)).toBe(false);
    expect(sameFile(path, one, Buffer.from(String(one).replace("b", "c")), listed)).toBe(false);
  }
  const [zone, offset] = ["at: 2026-12-30T10:00:00Z", "at: 2026-12-30T10:00:00+00:00"].map((text) => Buffer.from(text));
  expect([listed, undefined].map((entry) => sameFile("Note.md", zone, offset, entry))).toEqual([true, false]);
  // Bytes that are no text do not become equal as one.
  const bytes = [0xff, 0xfe].map((byte) => Buffer.from([byte]));
  expect([listed, undefined].map((entry) => sameFile("Note.md", bytes[0], bytes[1], entry))).toEqual([false, false]);
});
