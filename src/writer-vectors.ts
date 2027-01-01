import { isUtf8 } from "node:buffer";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { planAddition } from "./add-system";
import { canonicalArtifact } from "./canonical";
import { composeSystems } from "./compose";
import { planCreate } from "./create";
import { digest } from "./digest";
import { planEdit } from "./edits";
import { InputError, messageOf } from "./errors";
import { readingOf } from "./folder";
import { applyCreate, applyEdit } from "./folder-writes";
import { FrontmatterError, parseMarkdown } from "./frontmatter";
import { planItemStatus } from "./item-status";
import { NoteCache } from "./note-cache";
import { removeTemporary } from "./removal";
import type { SchemaRegistry } from "./schema-registry";
import { applyUpdate, planUpdate } from "./update";
import { readJson } from "./utf8";

export interface WriteCaseResult {
  name: string;
  status: "passed" | "failed";
  differences: string[];
  /** Why nothing was written, when that is what the case expects. */
  refusal?: string;
}
type Operation =
  | { kind: "rename_note"; path: string; to: string }
  | { kind: "create_note"; note_type: string; values: Record<string, unknown> }
  | { kind: "set_item"; path: string; line: number; status?: string; checked?: boolean }
  | { kind: "update_system"; from: string; to: string }
  | { kind: "add_system"; system: string }
  | { kind: "compose_systems"; systems: string[] };
interface WriteCase {
  name: string;
  now?: string;
  changed_after_read?: Record<string, string | null>;
  operation: Operation;
  expected_files?: Record<string, string | null>;
  expected_refusal?: string;
}
type Files = Record<string, Buffer>;

/** Do each writer case of a vector on its own copy of the collection, and compare all files. */
export async function runWriteCases(vectorDirectory: string, schemaDirectory: string, registry: SchemaRegistry): Promise<WriteCaseResult[]> {
  const path = join(vectorDirectory, "write-cases.json");
  if (!existsSync(path)) return [];
  const input: unknown = readJson(path);
  const errors = registry.validate("conformance-write.schema.json", input);
  if (errors.length) throw new InputError(`Invalid writer cases: ${errors.map((error) => error.message).join("; ")}`);
  const cases = input as WriteCase[];
  if (new Set(cases.map(({ name }) => name)).size !== cases.length) throw new InputError("Duplicate writer case names");
  const results: WriteCaseResult[] = [];
  for (const entry of cases) {
    const temporary = mkdtempSync(join(tmpdir(), "typedmark-write-"));
    try {
      results.push(await runCase(entry, vectorDirectory, join(temporary, "collection"), schemaDirectory, registry));
    } finally {
      removeTemporary(temporary);
    }
  }
  return results;
}

async function runCase(entry: WriteCase, vectorDirectory: string, root: string, schemaDirectory: string, registry: SchemaRegistry): Promise<WriteCaseResult> {
  await cp(join(vectorDirectory, "collection"), root, { recursive: true });
  const { operation } = entry;
  // What a view or a person had before the other change.
  const read = operation.kind === "set_item" ? digest(readFileSync(join(root, operation.path))) : "";
  for (const [path, text] of Object.entries(entry.changed_after_read ?? {})) {
    if (text === null) unlinkSync(join(root, path));
    else put(root, path, text);
  }
  const before = tree(root);
  let refusal: string | undefined;
  try {
    refusal = await perform(operation, read, entry.now, vectorDirectory, root, schemaDirectory, registry);
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    refusal = messageOf(error);
  }
  const after = tree(root);
  const refuses = entry.expected_refusal !== undefined;
  // From before the operation, because a tool can leave a file that nobody can read. Only `rename-metadata` changes the name, and no case does that.
  const metadata = String(readable(before["typedmark.md"])?.data.metadata_directory ?? ".typedmark");
  const differences = fileDifferences(entry, before, after, metadata);
  if (refuses && refusal === undefined) differences.push(`Expected a refusal with ${entry.expected_refusal}`);
  if (!refuses && refusal !== undefined) differences.push(`Refused: ${refusal}`);
  return { name: entry.name, status: differences.length ? "failed" : "passed", differences, ...(refusal === undefined ? {} : { refusal }) };
}

/** The reason when the operation writes nothing because it may not. */
async function perform(
  operation: Operation,
  read: string,
  now: string | undefined,
  vectorDirectory: string,
  collectionRoot: string,
  schemaDirectory: string,
  registry: SchemaRegistry,
): Promise<string | undefined> {
  const system = (name: string) => join(vectorDirectory, "systems", name);
  const runtime = now === undefined ? undefined : { instant: () => now, uuid: () => crypto.randomUUID() };
  const reading = () => readingOf(collectionRoot, schemaDirectory, { registry, notes: new NoteCache() });
  const written = <T extends { unresolved: Array<{ rule: string; message: string }> }>(plan: T, apply: (root: string, plan: T) => void) => {
    if (plan.unresolved.length) return plan.unresolved.map(({ rule, message }) => `${rule}: ${message}`).join("; ");
    apply(collectionRoot, plan);
    return undefined;
  };
  switch (operation.kind) {
    case "rename_note":
      return written(planEdit(reading(), { path: operation.path, renameTo: operation.to, runtime }), applyEdit);
    case "create_note":
      return written(planCreate(reading(), { noteType: operation.note_type, values: operation.values, runtime }), applyCreate);
    case "set_item": {
      const { kind: _kind, ...item } = operation;
      return written(planItemStatus(reading(), { ...item, digest: read, runtime }), applyEdit);
    }
    case "update_system":
      return written(planUpdate({ collectionRoot, fromRoot: system(operation.from), toRoot: system(operation.to), schemaDirectory }), applyUpdate);
    case "add_system":
      return written(planAddition({ collectionRoot, systemRoot: system(operation.system), schemaDirectory }), applyUpdate);
    case "compose_systems": {
      const targetRoot = join(dirname(collectionRoot), "composed");
      await composeSystems({ sourceRoots: operation.systems.map(system), targetRoot, collectionName: "composed", description: "Composed.", schemaDirectory });
      return undefined;
    }
  }
}

function put(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

function tree(root: string, folder = ""): Files {
  return Object.assign(
    {},
    ...readdirSync(join(root, folder), { withFileTypes: true }).map((entry) => {
      const path = folder + entry.name;
      return entry.isDirectory() ? tree(root, `${path}/`) : { [path]: readFileSync(join(root, path)) };
    }),
  );
}

const withChanges = (files: Files, changes: Record<string, string | null>): Files =>
  Object.fromEntries(
    Object.entries({ ...files, ...changes }).flatMap(([path, content]) =>
      content === null ? [] : [[path, typeof content === "string" ? Buffer.from(content) : content] as const],
    ),
  );
const shown = (content: Buffer | undefined): string => JSON.stringify(content?.toString("utf8") ?? null);

/** The files that are not as the case says, from all files before the operation and after it. */
export function fileDifferences(
  { expected_files: listed = {}, now }: Pick<WriteCase, "expected_files" | "now">,
  before: Files,
  after: Files,
  metadata: string,
): string[] {
  const expected = withChanges(before, listed);
  // A note that moves has its old text at another path.
  const gone = Object.keys(before).filter((path) => !after[path]);
  const old = (path: string) => (before[path] ? [path] : gone).map((name) => before[name]!.toString("utf8")).join("\n");
  const same = (path: string) => {
    const [one, other] = [expected[path], after[path]];
    if (!one || !other) return one === other;
    return one.equals(other) || (Object.hasOwn(listed, path) && sameFile(path, one, other, metadata, old(path), now));
  };
  return [...new Set([...Object.keys(expected), ...Object.keys(after)])]
    .sort()
    .filter((path) => !same(path))
    .map((path) => `${path}: expected ${shown(expected[path])}, received ${shown(after[path])}`);
}

/** A listed file with other bytes: a governed artifact can say the same (SCE-71), and a note can differ in the two choices of a tool. */
function sameFile(path: string, expected: Buffer, received: Buffer, metadata: string, old: string, now: string | undefined): boolean {
  if (!isUtf8(received)) return false;
  if (path !== "typedmark.md" && !path.startsWith(`${metadata}/`)) return alike(expected.toString("utf8"), received.toString("utf8"), old, now);
  // The files of a license keep their content (SCE-191, SCE-194). The tool makes only the record of its source.
  const license = path.startsWith(`${metadata}/licenses/`) ? path.slice(`${metadata}/licenses/`.length) : undefined;
  if (license !== undefined && !/^(?:@[^/]+\/)?[^/]+\/source\.md$/u.test(license)) return false;
  const [one, other] = [readable(expected), readable(received)];
  return one !== undefined && other !== undefined && canonicalArtifact(one.data, one.body) === canonicalArtifact(other.data, other.body);
}
/** Undefined for a file whose frontmatter nobody can read. That is a failed case, and no reason to stop the other ones. */
function readable(content: Buffer | undefined): ReturnType<typeof parseMarkdown> | undefined {
  try {
    return content && parseMarkdown(content);
  } catch (error) {
    if (error instanceof FrontmatterError) return undefined;
    throw error;
  }
}

/** The places where a tool has a choice: an instant, and the start of a wikilink up to the end of its target. */
const CHOICE = /(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)|!?\[\[[^\]|#\n]*)/gu;
/** Whether two texts differ only in the form of the instant of the write, and in a `/` that the tool puts before a path from the root, each where the operation wrote. */
function alike(expected: string, received: string, old: string, now: string | undefined): boolean {
  const [wanted, got] = [expected, received].map((text) => text.split(CHOICE));
  if (wanted!.length !== got!.length) return false;
  const times = (parts: readonly string[], part: string) => parts.filter((other) => other === part).length;
  const [before, others] = [old.split(CHOICE), new Map<string, number>()];
  for (const [index, part] of wanted!.entries()) {
    if (part === got![index]) continue;
    if (index % 2 === 0 || !isChoice(part, got![index]!, now)) return false;
    others.set(part, (others.get(part) ?? 0) + 1);
  }
  // What the file had before and still has is not from the operation, so it keeps its form.
  return [...others].every(([part, count]) => count <= times(wanted!, part) - times(before, part));
}
function isChoice(wanted: string, got: string, now: string | undefined): boolean {
  const [, start, path] = /^(!?\[\[[ \t]*)(?!\.{0,2}\/)([^/]+\/.*)$/u.exec(wanted) ?? [];
  if (path !== undefined) return got === `${start}/${path}`;
  return now !== undefined && [wanted, got].every((instant) => sameInstant(instant, now));
}
/** JavaScript reads milliseconds only, so the digits of the fraction are compared as text. */
const sameInstant = (one: string, other: string): boolean => {
  const [left, right] = [one, other].map((instant) => /\.(\d+)/u.exec(instant)?.[1]!.replace(/0+$/u, "") ?? "");
  return Date.parse(one) === Date.parse(other) && left === right;
};
