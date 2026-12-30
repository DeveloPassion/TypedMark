import { isUtf8 } from "node:buffer";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { parseMarkdown } from "./frontmatter";
import { planItemStatus } from "./item-status";
import { NoteCache } from "./note-cache";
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
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  return results;
}

async function runCase(entry: WriteCase, vectorDirectory: string, root: string, schemaDirectory: string, registry: SchemaRegistry): Promise<WriteCaseResult> {
  cpSync(join(vectorDirectory, "collection"), root, { recursive: true });
  const { operation } = entry;
  // What a view or a person had before the other change.
  const read = operation.kind === "set_item" ? digest(readFileSync(join(root, operation.path))) : "";
  for (const [path, text] of Object.entries(entry.changed_after_read ?? {})) {
    if (text === null) rmSync(join(root, path));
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
  const metadata = String(parseMarkdown(readFileSync(join(root, "typedmark.md"))).data.metadata_directory ?? ".typedmark");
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
  return [...new Set([...Object.keys(expected), ...Object.keys(after)])]
    .sort()
    .filter((path) => !sameFile(path, expected[path], after[path], Object.hasOwn(listed, path) ? { metadata, now } : undefined))
    .map((path) => `${path}: expected ${shown(expected[path])}, received ${shown(after[path])}`);
}

/** A file keeps its bytes, unless the case lists it. Of those, a governed artifact says the same (SCE-71), and a note can differ in the two choices of a tool. */
function sameFile(path: string, expected: Buffer | undefined, received: Buffer | undefined, listed: { metadata: string; now?: string } | undefined): boolean {
  if (!expected || !received) return expected === received;
  if (expected.equals(received)) return true;
  if (!listed || !isUtf8(received)) return false;
  if (path !== "typedmark.md" && !path.startsWith(`${listed.metadata}/`)) return alike(expected.toString("utf8"), received.toString("utf8"), listed.now);
  const [one, other] = [expected, received].map((bytes) => {
    const { data, body } = parseMarkdown(bytes);
    return canonicalArtifact(data, body);
  });
  return one === other;
}

const INSTANT = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)/gu;
/** The start of a wikilink, with the `/` that a path from the root can have. */
const WIKILINK = /!?\[\[(\/?)[^\]|#]*/gu;
/** Whether two texts differ only in the form of the instant of the write, and in a `/` that the tool puts before a path from the root. */
function alike(expected: string, received: string, now: string | undefined): boolean {
  const instant = now === undefined ? Number.NaN : Date.parse(now);
  const [one, other] = [expected, received].map((text) => text.replace(INSTANT, (found) => (Date.parse(found) === instant ? "\0" : found)));
  const slashes = [one!, other!].map((text) => [...text.matchAll(WIKILINK)].map((match) => match[1] !== ""));
  if (slashes[0]!.some((slash, index) => slash && !slashes[1]![index])) return false;
  const plain = (text: string) => text.replace(/(!?\[\[)\/(?=[^\]|#]*\/)/gu, "$1");
  return plain(one!) === plain(other!);
}
