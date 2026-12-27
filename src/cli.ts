import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import { getCapabilities, runConformanceVector } from "./adapter";
import { checkMigrationReadiness, instantiateSystem } from "./system";
import { composeSystems, CompositionError } from "./compose";
import { sharedNotes } from "./names-on-disk";
import { followsLine02 } from "./specification-lines";
import { validatedModel } from "./validator";
import { queryCollection, QueryError } from "./query";
import { decodeUtf8 } from "./utf8";
import { applyRetype, planRetype } from "./retype";
import { applyCreate, planCreate } from "./create";
import { applyEdit, EditError, planEdit } from "./edits";
import { recoverFiles } from "./journal";
import { applyUpdate, planUpdate } from "./update";
import { applyUpgrade, planUpgrade } from "./upgrade";
import { planAddition } from "./add-system";
import { findingsOfEdit } from "./added-findings";
import { applySuggestions, suggestTypes } from "./suggest-types";
import { EffectiveSchemaError, exportCollectionEffectiveSchema } from "./effective-schema";
import { presentView, renderPresentation, ViewPresentationError } from "./present";
import { reportTranslations } from "./translation-report";
import { LANGUAGE_TAG } from "./translations";
import { parseValue } from "./exact-integers";
import type { FieldDefinition } from "./field-values";
import type { GivenValues } from "./writer-values";

const [command, target, ...rest] = Bun.argv.slice(2);
/** The options that take a value, in every command. */
const VALUED = new Set(
  "accept apply-set description drop edition exclude-set format from keep language map mode name query query-version replace schemas scope set source system take to unset value"
    .split(" ")
    .map((name) => `--${name}`),
);
rest.forEach((argument, index) => {
  // Another option is no value. The value of a field can start with a dash, after its `=`.
  const value = rest[index + 1];
  if (VALUED.has(argument) && (!value || value.startsWith("--"))) fail(`${argument} needs a value`);
});

if (command === "capabilities") {
  console.log(json(getCapabilities()));
} else if (command === "query" && target) {
  const schemaDirectory = option(rest, "--schemas");
  const queryPath = option(rest, "--query");
  const queryVersion = option(rest, "--query-version");
  if (!schemaDirectory || !queryPath || !queryVersion) fail("query requires --query <descriptor.json> --query-version <exact-version> --schemas <directory>");
  try {
    const result = queryCollection({
      collectionRoot: resolve(target),
      schemaDirectory: resolve(schemaDirectory),
      queryVersion,
      query: JSON.parse(decodeUtf8(readFileSync(queryPath), queryPath)),
    });
    console.log(json(result));
  } catch (error) {
    if (!(error instanceof QueryError)) throw error;
    console.error(JSON.stringify({ rule_id: error.rule_id, message: error.message }));
    process.exitCode = 1;
  }
} else if (command === "validate" && target) {
  const schemaDirectory = option(rest, "--schemas");
  if (!schemaDirectory) fail("validate requires --schemas <directory>");
  const scope = option(rest, "--scope") ?? "full";
  const { report, documents, config } = validatedModel({
    collectionRoot: resolve(target),
    schemaDirectory: resolve(schemaDirectory),
    mode: (option(rest, "--mode") as "system_definition" | "instantiated_collection" | "both" | undefined) ?? "instantiated_collection",
    supportedExtensions: scope === "core" ? {} : getCapabilities().extensions,
  });
  console.log(json(report));
  // Line 0.1 has no rule about notes that share a path, so this is no finding of its report. Line 0.2 has one (CM-622).
  for (const issue of followsLine02(config.specification_version) ? [] : sharedNotes(documents)) console.error(`Notice: ${issue}`);
  process.exitCode = report.valid ? 0 : 1;
} else if (command === "run-vector" && target) {
  const schemaDirectory = option(rest, "--schemas");
  if (!schemaDirectory) fail("run-vector requires --schemas <directory>");
  const result = await runConformanceVector({
    vectorDirectory: resolve(target),
    schemaDirectory: resolve(schemaDirectory),
    supportedExtensions: getCapabilities().extensions,
    referenceEdition: option(rest, "--edition"),
  });
  console.log(json(result));
  process.exitCode = result.differences.length === 0 && !result.collectionChanged ? 0 : 1;
} else if (command === "instantiate" && target) {
  const destination = rest[0];
  const schemaDirectory = option(rest, "--schemas");
  const name = option(rest, "--name");
  if (!destination || !schemaDirectory || !name) fail("instantiate requires <system> <target> --name <collection-name> --schemas <directory>");
  const result = await instantiateSystem({
    sourceRoot: resolve(target),
    targetRoot: resolve(destination),
    collectionName: name,
    description: option(rest, "--description"),
    schemaDirectory: resolve(schemaDirectory),
  });
  console.log(json({ source: result.source, created_paths: result.createdPaths, report: result.report }));
} else if (command === "compose" && target) {
  const schemaDirectory = option(rest, "--schemas");
  const name = option(rest, "--name");
  const description = option(rest, "--description");
  const sources = rest.flatMap((argument, index) => (argument === "--source" && rest[index + 1] ? [resolve(rest[index + 1]!)] : []));
  if (!schemaDirectory || !name || !description || sources.length < 2)
    fail("compose requires <target> --name <collection-name> --description <text> --source <system> --source <system>... --schemas <directory>");
  try {
    const result = await composeSystems({
      sourceRoots: sources,
      targetRoot: resolve(target),
      collectionName: name,
      description,
      schemaDirectory: resolve(schemaDirectory),
    });
    const { createdPaths, validateOffline, ...summary } = result;
    console.log(json({ ...summary, created_paths: createdPaths }));
  } catch (error) {
    if (!(error instanceof CompositionError)) throw error;
    console.error(JSON.stringify({ unresolved: error.issues }));
    process.exitCode = 1;
  }
} else if (command === "migration-readiness" && target) {
  const schemaDirectory = option(rest, "--schemas");
  const fromVersion = option(rest, "--from");
  if (!schemaDirectory || !fromVersion) fail("migration-readiness requires <system> --from <version> --schemas <directory>");
  const readiness = checkMigrationReadiness({ systemRoot: resolve(target), fromVersion, schemaDirectory: resolve(schemaDirectory) });
  console.log(json(readiness));
  process.exitCode = readiness.status === "ready" ? 0 : 1;
} else if (command === "update" && target && rest.includes("--recover")) {
  const recovery = Object.entries(applied(() => recoverFiles(resolve(target)))).filter(([, paths]) => paths.length);
  console.log(json({ recovered: true, ...Object.fromEntries(recovery) }));
} else if (command === "update" && target) {
  // Dry run unless --write; prints the ordered plan and exits non-zero while anything is unresolved (SCE-114, SCE-120).
  const schemaDirectory = option(rest, "--schemas");
  const from = option(rest, "--from");
  const to = option(rest, "--to");
  if (!schemaDirectory || !from || !to)
    fail(
      "update requires <collection> --from <old-system> --to <new-system> --schemas <directory> [--source <other-system>]... [--keep file]... [--take file]... [--replace file=reviewed-file]... [--drop type.field]... [--value type.field=yaml]... [--write]",
    );
  const plan = planUpdate({
    collectionRoot: resolve(target),
    fromRoot: resolve(from),
    toRoot: resolve(to),
    sourceRoots: all("--source").map((root) => resolve(root)),
    schemaDirectory: resolve(schemaDirectory),
    options: {
      keep: paths("--keep"),
      take: paths("--take"),
      drop: all("--drop"),
      replace: reviewedFiles(),
      values: fieldValues("--value"),
    },
  });
  const write = rest.includes("--write") && !plan.unresolved.length;
  if (write) applied(() => applyUpdate(resolve(target), plan));
  const { files: contents, removed, ...summary } = plan;
  console.log(json({ ...summary, files: contents.map((file) => file.path), removed: removed.map((file) => file.path), written: write }));
  process.exitCode = plan.unresolved.length ? 1 : 0;
} else if (command === "add" && target) {
  // Dry run unless --write, as for update; an interrupted write is put back with update --recover.
  const schemaDirectory = option(rest, "--schemas");
  const system = option(rest, "--system");
  if (!schemaDirectory || !system)
    fail(
      "add requires <collection> --system <system> --schemas <directory> [--starters] [--keep path]... [--take path]... [--replace file=reviewed-file]... [--apply-set property-set]... [--exclude-set property-set]... [--write]",
    );
  const plan = planAddition({
    collectionRoot: resolve(target),
    systemRoot: resolve(system),
    schemaDirectory: resolve(schemaDirectory),
    options: {
      keep: paths("--keep"),
      take: paths("--take"),
      replace: reviewedFiles(),
      applySets: all("--apply-set"),
      excludeSets: all("--exclude-set"),
      starters: rest.includes("--starters"),
    },
  });
  const write = rest.includes("--write") && !plan.unresolved.length;
  if (write) applied(() => applyUpdate(resolve(target), plan));
  const { files, removed, ...summary } = plan;
  console.log(json({ ...summary, files: files.map((file) => file.path), written: write }));
  process.exitCode = plan.unresolved.length ? 1 : 0;
} else if (command === "upgrade" && target) {
  // Dry run unless --write, as for edit; an interrupted write is put back with update --recover.
  const schemaDirectory = option(rest, "--schemas");
  if (!schemaDirectory) fail("upgrade requires <collection-or-system> --schemas <directory> [--write]");
  const plan = applied(() => planUpgrade(resolve(target), resolve(schemaDirectory)));
  const write = rest.includes("--write") && !plan.unresolved.length && plan.files.length > 0;
  if (write) applied(() => applyUpgrade(resolve(target), plan));
  console.log(json({ ...plan, files: plan.files.map(({ path, versions }) => ({ path: path.normalize("NFC"), versions })), written: write }));
  process.exitCode = plan.unresolved.length ? 1 : 0;
} else if (command === "effective-schema" && target) {
  // A read-only typedmark:effective-schema export; never stored in the collection (ES-9).
  const type = rest[0];
  const schemaDirectory = option(rest, "--schemas");
  if (!type || !schemaDirectory) fail("effective-schema requires <collection> <note-type> --schemas <directory>");
  try {
    console.log(json(exportCollectionEffectiveSchema({ collectionRoot: resolve(target), schemaDirectory: resolve(schemaDirectory) }, type)));
  } catch (error) {
    if (!(error instanceof EffectiveSchemaError)) throw error;
    fail(error.message);
  }
} else if (command === "suggest-types" && target) {
  // Advice only (#119); --write stores note_type for high-confidence suggestions that then validate.
  const schemaDirectory = option(rest, "--schemas");
  if (!schemaDirectory) fail("suggest-types requires <collection> --schemas <directory> [--write]");
  const suggestions = suggestTypes(resolve(target), resolve(schemaDirectory));
  const typed = rest.includes("--write") ? applied(() => applySuggestions(resolve(target), resolve(schemaDirectory), suggestions)) : [];
  console.log(json({ suggestions, applied: typed }));
} else if (command === "view" && target) {
  // Read-only: evaluates and arranges one saved view, as text or as the JSON presentation.
  const viewId = rest[0];
  const schemaDirectory = option(rest, "--schemas");
  const format = option(rest, "--format") ?? "text";
  const language = rest.includes("--language") ? (option(rest, "--language") ?? "") : undefined;
  if (!viewId || !schemaDirectory || !["text", "json"].includes(format) || (language !== undefined && !LANGUAGE_TAG.test(language)))
    fail("view requires <collection> <view-id> --schemas <directory> [--format text|json] [--language <tag>]");
  try {
    const presentation = presentView(resolve(target), resolve(schemaDirectory), viewId, language, (notice) => console.error(`Notice: ${notice}`));
    process.stdout.write(
      format === "json"
        ? `${JSON.stringify(presentation, null, 2)}
`
        : renderPresentation(presentation),
    );
  } catch (error) {
    if (!(error instanceof ViewPresentationError)) throw error;
    console.error(JSON.stringify({ rule_id: error.rule_id, message: error.message }));
    process.exitCode = 1;
  }
} else if (command === "translations" && target) {
  // Read-only: what a translation file of this language needs.
  const schemaDirectory = option(rest, "--schemas");
  const language = option(rest, "--language");
  if (!schemaDirectory || !language || !LANGUAGE_TAG.test(language)) fail("translations requires <collection> --language <tag> --schemas <directory>");
  console.log(json(applied(() => reportTranslations(resolve(target), resolve(schemaDirectory), language))));
} else if (command === "retype" && target) {
  // Dry run unless --write; prints the plan and exits non-zero with unresolved requirements (RT-10).
  const notePath = rest[0];
  const schemaDirectory = option(rest, "--schemas");
  const to = option(rest, "--to");
  if (!notePath || !schemaDirectory || !to)
    fail(
      "retype requires <collection> <note-path> --to <note-type> --schemas <directory> [--map source=target]... [--set field=yaml]... [--accept other-note]... [--write]",
    );
  const map: Record<string, string> = {};
  for (const [source, field] of pairs("--map")) {
    if (!field) fail(`--map ${source} needs a target: --map source=target`);
    if (Object.hasOwn(map, source)) fail(`--map gives ${source} twice`);
    map[source] = field;
  }
  const plan = planRetype(resolve(target), resolve(schemaDirectory), notePath, to, { map, values: valuesByType("--set"), accept: paths("--accept") });
  const { content, edit, ...summary } = plan;
  const write = rest.includes("--write") && !plan.unresolved.length;
  if (write) applied(() => applyRetype(resolve(target), plan));
  console.log(json({ ...summary, written: write }));
  process.exitCode = plan.unresolved.length ? 1 : 0;
} else if (command === "create" && target) {
  // Dry run unless --write. `needs` says what to give in the next call (ER-34).
  const noteType = rest[0];
  const schemaDirectory = option(rest, "--schemas");
  if (!noteType || noteType.startsWith("--") || !schemaDirectory)
    fail("create requires <collection> <note-type> [--set field=yaml]... [--name <name>] --schemas <directory> [--write]");
  const plan = planCreate(resolve(target), resolve(schemaDirectory), { noteType, values: valuesByType("--set"), name: option(rest, "--name") });
  const write = rest.includes("--write") && !plan.unresolved.length;
  if (write) applied(() => applyCreate(resolve(target), plan));
  const { edit, findings, unresolved, ...summary } = plan;
  const { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, retargeted, carried, leftBehind } = edit ?? {};
  const changes = { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, retargeted, carried, leftBehind };
  console.log(json({ ...summary, ...changes, findings, unresolved, written: write }));
  process.exitCode = plan.unresolved.length ? 1 : 0;
} else if ((command === "edit" || command === "rename") && target) {
  // Dry run unless --write: the plan lists moves and link rewrites first (ER-15), and nothing is written when unresolved (ER-14).
  const notePath = rest[0];
  const schemaDirectory = option(rest, "--schemas");
  const renameTo = command === "rename" ? rest[1] : undefined;
  if (!notePath || !schemaDirectory || (command === "rename" && !renameTo))
    fail(
      `${command} requires <collection> <note-path>${command === "rename" ? " <new-path>" : " [--set field=yaml]... [--unset field]..."} --schemas <directory> [--only-note] [--write]`,
    );
  const [given, unset] = [valuesByType("--set"), Object.fromEntries(all("--unset").map((field) => [field, undefined]))];
  const set: GivenValues = (fields) => ({ ...given(fields), ...unset });
  const plan = planEdit(resolve(target), resolve(schemaDirectory), { path: notePath, set, renameTo, onlyNote: rest.includes("--only-note") });
  const write = rest.includes("--write") && !plan.unresolved.length;
  if (write) applied(() => applyEdit(resolve(target), plan));
  // What the change makes worse. It does not stop the write: a repair can need several edits.
  const findings = findingsOfEdit(
    resolve(target),
    resolve(schemaDirectory),
    notePath,
    plan,
    [...all("--unset"), ...pairs("--set").map(([field]) => field)],
    write,
  );
  const { files, read, before, after, ...summary } = plan;
  console.log(json({ ...summary, ...(findings ? { findings } : {}), written: write }));
  process.exitCode = plan.unresolved.length ? 1 : 0;
} else {
  fail(
    "Usage: bun src/cli.ts capabilities | query <collection> --query <descriptor.json> --query-version <exact-version> --schemas <directory> | validate <collection> --schemas <directory> [--mode <mode>] [--scope core|full] | run-vector <vector> --schemas <directory> [--edition <version>] | instantiate <system> <target> --name <name> --schemas <directory> | compose <target> --name <name> --description <text> --source <system> --source <system>... --schemas <directory> | migration-readiness <system> --from <version> --schemas <directory> | update <collection> --from <old-system> --to <new-system> [--source <other-system>]... --schemas <directory> [--write] | add <collection> --system <system> --schemas <directory> [--starters] [--write] | upgrade <collection-or-system> --schemas <directory> [--write] | retype <collection> <note-path> --to <note-type> --schemas <directory> [--accept <other-note>]... [--write] | create <collection> <note-type> [--set field=yaml]... [--name <name>] --schemas <directory> [--write] | edit <collection> <note-path> [--set field=yaml]... [--unset field]... --schemas <directory> [--only-note] [--write] | rename <collection> <note-path> <new-path> --schemas <directory> [--only-note] [--write] | view <collection> <view-id> --schemas <directory> [--format text|json] [--language <tag>] | translations <collection> --language <tag> --schemas <directory> | suggest-types <collection> --schemas <directory> [--write]",
  );
}

/** Integers of a source are exact, and JSON has no type for the large ones. */
function json(value: unknown): string {
  return JSON.stringify(value, (_, item) => (typeof item !== "bigint" ? item : Number.isSafeInteger(Number(item)) ? Number(item) : String(item)), 2);
}
/** Run a write. One that stops is a result with a reason, not a crash of this tool. */
function applied<T>(write: () => T): T {
  try {
    return write();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    console.error(JSON.stringify({ ...(error instanceof EditError ? { rule_id: error.rule_id } : {}), message: error.message }));
    process.exit(1);
  }
}
/** Every value of an option that can be given more than once. */
function all(name: string): string[] {
  return rest.flatMap((argument, index) => (argument === name && rest[index + 1] ? [rest[index + 1]!] : []));
}
function pairs(name: string): Array<[string, string | undefined]> {
  return all(name).map((pair) => pair.split(/=(.*)/su) as [string, string | undefined]);
}
/** The YAML values that `field=yaml` options give, each field once. */
function fieldValues(name: string): Record<string, unknown> {
  return valuesByType(name)({});
}
/** The same, read by the type of each field. Without the fields the plan stops, and its reason is the answer, so the texts stay as they are. */
function valuesByType(name: string): (fields: Record<string, FieldDefinition> | undefined) => Record<string, unknown> {
  const texts = new Map<string, string>();
  for (const [field, text = ""] of pairs(name)) {
    if (texts.has(field)) fail(`${name} gives ${field} twice`);
    texts.set(field, text);
  }
  const read = (field: string, text: string, fields: Record<string, FieldDefinition>) => {
    try {
      return parseValue(text, Object.hasOwn(fields, field) ? fields[field] : undefined);
    } catch (error) {
      fail(`${name} ${field}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  return (fields) => Object.fromEntries([...texts].map(([field, text]) => [field, fields ? read(field, text, fields) : text]));
}
/** Paths in a plan use forward slashes on every system. */
function paths(name: string): string[] {
  return all(name).map((path) => path.replaceAll("\\", "/"));
}
function reviewedFiles(): Record<string, Buffer> {
  const reviewed = pairs("--replace");
  if (reviewed.some(([, file]) => !file)) fail("--replace requires <file>=<reviewed-file>");
  return Object.fromEntries(reviewed.map(([path, file]) => [path.replaceAll("\\", "/"), readFileSync(resolve(file!))]));
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
