import { afterEach, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { schemasIn } from "../src/folder";
import { fileDifferences, runWriteCases } from "../src/writer-vectors";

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
const NOW = "2026-12-30T10:00:00+00:00";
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

/** Whether a tool may leave a listed file with another text than the case has. */
const accepted = (wanted: string, received: string | Buffer, { before = "", path = "Note.md", now = NOW } = {}) =>
  fileDifferences({ expected_files: { [path]: wanted }, now }, { [path]: Buffer.from(before) }, { [path]: Buffer.from(received) }, "_types").length === 0;

test("a tool can start a path from the root with a slash where it wrote the link, and not leave one out", async () => {
  const pairs = {
    "[[Hubs/A]]": "[[/Hubs/A]]",
    "[[ Hubs/A |x]]": "[[ /Hubs/A |x]]",
  };
  for (const [wanted, received] of Object.entries(pairs)) {
    expect([wanted, accepted(wanted, received)]).toEqual([wanted, true]);
    expect([wanted, accepted(received, wanted)]).toEqual([wanted, false]);
    // The file had this link already.
    expect([wanted, accepted(wanted, received, { before: wanted })]).toEqual([wanted, false]);
    expect([wanted, accepted(`${wanted} ${wanted}`, `${received} ${received}`, { before: `${wanted} [[Hubs/Old]]` })]).toEqual([wanted, false]);
  }
  for (const other of ["../Hubs/A", "./Hubs/A", "/Hubs/A", "A", "A|b/c"]) expect([other, accepted(`[[${other}]]`, `[[/${other}]]`)]).toEqual([other, false]);
  // The old text of a note that moves is at its old path.
  const moved = (old: string) =>
    fileDifferences({ expected_files: { "A.md": null, "B.md": "[[Hubs/A]]" } }, { "A.md": Buffer.from(old) }, { "B.md": Buffer.from("[[/Hubs/A]]") }, "_types");
  expect([moved("[[Hubs/Old]]").length, moved("[[Hubs/A]]").length]).toEqual([0, 1]);
});

test("an instant is the one of the write by its value, and only where the tool wrote it", () => {
  const forms = { "2026-12-30T10:00:00Z": true, "2026-12-30T11:00:00.000+01:00": true, "2026-12-30T10:00:00.000000001Z": false, "2026-12-30T10:00:01Z": false };
  for (const [form, same] of Object.entries(forms)) expect([form, accepted(`at: ${NOW}`, `at: ${form}`)]).toEqual([form, same]);
  expect(accepted(`at: ${NOW}`, "at: 2026-12-30T10:00:00Z", { before: `at: ${NOW}` })).toBe(false);
  expect(accepted(`at: ${NOW}`, "at: \0")).toBe(false);
});

test("the files of a license keep their bytes, and the record of their source is the tool's own (SCE-191, SCE-194)", () => {
  const [wanted, received] = ["---\nname: a\n---\n", "---\nname: 'a'\n---\n"];
  for (const path of ["a/LICENSE", "a/LICENSES/source.md", "@b/a/NOTICE.md"])
    expect([path, accepted(wanted, received, { path: `_types/licenses/${path}` })]).toEqual([path, false]);
  for (const path of ["a/source.md", "@b/a/source.md"]) expect([path, accepted(wanted, received, { path: `_types/licenses/${path}` })]).toEqual([path, true]);
});

test("a file that nobody can read fails its case and does not stop the other ones", async () => {
  for (const path of ["typedmark.md", "_types/schemas/a.md"]) expect(accepted("---\na: 1\n---\n", "---\na: [\n---\n", { path })).toBe(false);
  const broken = await differences(VECTOR, (entry) => Object.assign(entry, { changed_after_read: { "typedmark.md": "---\na: [\n---\n" } }));
  expect(broken).toContain("Refused");
});

test("a file that the case does not list keeps its bytes, and an artifact that it lists has another form at most (SCE-71)", () => {
  /** Whether a tool may leave a file with one text, when the case lists the other one, and when it lists nothing and the file had it. */
  const accepts = (path: string, wanted: string, received: string | Buffer) => {
    const after = { [path]: Buffer.from(received) };
    const unlisted = fileDifferences({ now: NOW }, { [path]: Buffer.from(wanted) }, after, "_types").length === 0;
    return [accepted(wanted, received, { path }), unlisted];
  };
  const artifact = "---\nname: a\ndescription: b\n---\n";
  for (const path of ["typedmark.md", "_types/history.md"]) {
    expect(accepts(path, artifact, artifact)).toEqual([true, true]);
    expect(accepts(path, artifact, "---\n# Mine.\nname: 'a'\ndescription: b\n---\n")).toEqual([true, false]);
    expect(accepts(path, artifact, artifact.replace("b", "c"))).toEqual([false, false]);
  }
  expect(accepts("Note.md", `at: ${NOW}`, "at: 2026-12-30T10:00:00Z")).toEqual([true, false]);
  // Bytes that are no text do not become equal as one.
  expect(accepts("Note.md", "\ufffd", Buffer.from([0xff]))).toEqual([false, false]);
});
