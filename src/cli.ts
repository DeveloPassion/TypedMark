import { resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { getCapabilities, runConformanceVector } from "./adapter";
import { checkMigrationReadiness, instantiateSystem } from "./system";
import { composeSystems, CompositionError } from "./compose";
import { sharedNotes } from "./names-on-disk";
import { followsLine02, isImplementedVersion } from "./specification-lines";
import { validatedModel } from "./validator";
import { queryCollection } from "./query";
import { readJson } from "./utf8";
import { InputError, messageOf, reasonOf } from "./errors";
import { applyRetype, planRetype } from "./retype";
import { applyCreate, planCreate } from "./create";
import { applyEdit, planEdit } from "./edits";
import { interruption, recoverFiles } from "./journal";
import { applyUpdate, planUpdate } from "./update";
import { applyUpgrade, planUpgrade } from "./upgrade";
import { planAddition } from "./add-system";
import { findingsOfEdit } from "./added-findings";
import { applySuggestions, suggestTypes } from "./suggest-types";
import { exportCollectionEffectiveSchema } from "./effective-schema";
import { presentView, renderPresentation } from "./present";
import { reportTranslations } from "./translation-report";
import { LANGUAGE_TAG } from "./translations";
import { checkedCollection, describeCollection, noteFindings, readNote, summarizeFindings } from "./read";
import type { ValidationMode } from "./types";
import { parseUntyped, parseValue } from "./exact-integers";
import type { FieldDefinition } from "./field-values";
import type { GivenValues, TypedValues } from "./writer-values";

const [command, target, ...rest] = Bun.argv.slice(2);
/** The options that take a value, in every command. */
const VALUED = new Set(
  "accept apply-set description drop edition exclude-set format from keep language map mode name note query query-version replace schemas scope set source system take to unset value"
    .split(" ")
    .map((name) => `--${name}`),
);
const FLAGS = new Set(["--only-note", "--recover", "--starters", "--summary", "--write"]);
const isOption = (argument = "") => VALUED.has(argument) || FLAGS.has(argument);
rest.forEach((argument, index) => {
  // Another option is no value. The value of a field can start with a dash, after its `=`.
  const value = rest[index + 1];
  if (VALUED.has(argument) && (!value || value.startsWith("--"))) fail(`${argument} needs a value`);
});

try {
  await main();
} catch (error) {
  // A reason in the input is an answer on one line. A defect of this tool keeps its stack.
  const reason = reasonOf(error);
  if (!reason) throw error;
  console.error(JSON.stringify(reason));
  process.exitCode = 1;
}

async function main(): Promise<void> {
  if (command === "capabilities") {
    console.log(json(getCapabilities()));
  } else if (!target || isOption(target)) {
    usage();
  } else if (command === "query") {
    const schemaDirectory = option(rest, "--schemas");
    const queryPath = option(rest, "--query");
    const queryVersion = option(rest, "--query-version");
    if (!schemaDirectory || !queryPath || !queryVersion) fail("query requires --query <descriptor.json> --query-version <exact-version> --schemas <directory>");
    console.log(
      json(queryCollection({ collectionRoot: collectionAt(target), schemaDirectory: schemasAt(schemaDirectory), queryVersion, query: readJson(queryPath) })),
    );
  } else if (command === "validate") {
    const schemaDirectory = option(rest, "--schemas");
    if (!schemaDirectory) fail("validate requires --schemas <directory>");
    const scope = option(rest, "--scope") ?? "full";
    const mode = option(rest, "--mode") ?? "instantiated_collection";
    if (!["system_definition", "instantiated_collection", "both"].includes(mode)) fail("--mode must be system_definition, instantiated_collection, or both");
    const [note, summary] = [option(rest, "--note"), rest.includes("--summary")];
    if (note && summary) fail("validate takes --note or --summary, not both");
    // A folder without typedmark.md is a finding of the report (CM-1), not an error of this command.
    const model = validatedModel({
      collectionRoot: note ? collectionAt(target) : folderAt(target),
      schemaDirectory: schemasAt(schemaDirectory),
      mode: mode as ValidationMode,
      supportedExtensions: scope === "core" ? {} : getCapabilities().extensions,
    });
    const { report, documents, config } = model;
    const answer = note ? noteFindings(model, note) : summary ? { collection: checkedCollection(report), ...summarizeFindings(report) } : report;
    console.log(json(answer));
    // Line 0.1 has no rule about notes that share a path, so this is no finding of its report. Line 0.2 has one (CM-622).
    for (const issue of followsLine02(config.specification_version) ? [] : sharedNotes(documents)) console.error(`Notice: ${issue}`);
    // A note that could not be checked does not pass.
    const good = "findings" in answer ? !answer.problem && !answer.findings.some(({ severity }) => severity === "error") : report.valid;
    process.exitCode = good ? 0 : 1;
  } else if (command === "describe") {
    // Read-only: what the collection holds, small enough to read first.
    const schemaDirectory = option(rest, "--schemas");
    const language = option(rest, "--language");
    if (!schemaDirectory || (language !== undefined && !LANGUAGE_TAG.test(language)))
      fail("describe requires <collection> --schemas <directory> [--language <tag>]");
    console.log(json(describeCollection({ collectionRoot: collectionAt(target), schemaDirectory: schemasAt(schemaDirectory) }, { language })));
  } else if (command === "read") {
    // Read-only: one note, with its links in both directions and its findings.
    const note = positional(0);
    const schemaDirectory = option(rest, "--schemas");
    if (!note || !schemaDirectory) fail("read requires <collection> <note> --schemas <directory>");
    console.log(json(readNote({ collectionRoot: collectionAt(target), schemaDirectory: schemasAt(schemaDirectory) }, note)));
  } else if (command === "run-vector") {
    const schemaDirectory = option(rest, "--schemas");
    const edition = option(rest, "--edition");
    if (!schemaDirectory) fail("run-vector requires --schemas <directory>");
    if (edition !== undefined && !isImplementedVersion(edition)) fail(`This tool does not implement edition ${edition}`);
    const result = await runConformanceVector({
      vectorDirectory: folderAt(target),
      schemaDirectory: schemasAt(schemaDirectory),
      supportedExtensions: getCapabilities().extensions,
      referenceEdition: edition,
    });
    console.log(json(result));
    process.exitCode = result.differences.length === 0 && !result.collectionChanged ? 0 : 1;
  } else if (command === "instantiate") {
    const destination = positional(0);
    const schemaDirectory = option(rest, "--schemas");
    const name = option(rest, "--name");
    if (!destination || !schemaDirectory || !name) fail("instantiate requires <system> <target> --name <collection-name> --schemas <directory>");
    const result = await instantiateSystem({
      sourceRoot: collectionAt(target),
      targetRoot: resolve(destination),
      collectionName: name,
      description: option(rest, "--description"),
      schemaDirectory: schemasAt(schemaDirectory),
    });
    console.log(json({ source: result.source, created_paths: result.createdPaths, report: result.report }));
  } else if (command === "compose") {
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
        schemaDirectory: schemasAt(schemaDirectory),
      });
      const { createdPaths, validateOffline, ...summary } = result;
      console.log(json({ ...summary, created_paths: createdPaths }));
    } catch (error) {
      if (!(error instanceof CompositionError)) throw error;
      console.error(JSON.stringify({ unresolved: error.issues }));
      process.exitCode = 1;
    }
  } else if (command === "migration-readiness") {
    const schemaDirectory = option(rest, "--schemas");
    const fromVersion = option(rest, "--from");
    if (!schemaDirectory || !fromVersion) fail("migration-readiness requires <system> --from <version> --schemas <directory>");
    const readiness = checkMigrationReadiness({ systemRoot: collectionAt(target), fromVersion, schemaDirectory: schemasAt(schemaDirectory) });
    console.log(json(readiness));
    process.exitCode = readiness.status === "ready" ? 0 : 1;
  } else if (command === "update" && rest.includes("--recover")) {
    const recovery = Object.entries(recoverFiles(folderAt(target))).filter(([, paths]) => paths.length);
    console.log(json({ recovered: true, ...Object.fromEntries(recovery) }));
  } else if (command === "update") {
    // Dry run unless --write; prints the ordered plan and exits non-zero while anything is unresolved (SCE-114, SCE-120).
    const schemaDirectory = option(rest, "--schemas");
    const from = option(rest, "--from");
    const to = option(rest, "--to");
    if (!schemaDirectory || !from || !to)
      fail(
        "update requires <collection> --from <old-system> --to <new-system> --schemas <directory> [--source <other-system>]... [--keep file]... [--take file]... [--replace file=reviewed-file]... [--drop type.field]... [--value type.field=yaml]... [--write]",
      );
    const plan = planUpdate({
      collectionRoot: collectionAt(target),
      fromRoot: collectionAt(from),
      toRoot: collectionAt(to),
      sourceRoots: all("--source").map(collectionAt),
      schemaDirectory: schemasAt(schemaDirectory),
      options: {
        keep: paths("--keep"),
        take: paths("--take"),
        drop: all("--drop"),
        replace: reviewedFiles(),
        values: fieldValues("--value"),
      },
    });
    const write = rest.includes("--write") && !plan.unresolved.length;
    if (write) applyUpdate(resolve(target), plan);
    const { files: contents, removed, state, ...summary } = plan;
    console.log(json({ ...summary, files: contents.map((file) => file.path), removed: removed.map((file) => file.path), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "add") {
    // Dry run unless --write, as for update; an interrupted write is put back with update --recover.
    const schemaDirectory = option(rest, "--schemas");
    const system = option(rest, "--system");
    if (!schemaDirectory || !system)
      fail(
        "add requires <collection> --system <system> --schemas <directory> [--starters] [--keep path]... [--take path]... [--replace file=reviewed-file]... [--apply-set property-set]... [--exclude-set property-set]... [--write]",
      );
    const plan = planAddition({
      collectionRoot: collectionAt(target),
      systemRoot: collectionAt(system),
      schemaDirectory: schemasAt(schemaDirectory),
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
    if (write) applyUpdate(resolve(target), plan);
    const { files, removed, state, ...summary } = plan;
    console.log(json({ ...summary, files: files.map((file) => file.path), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "upgrade") {
    // Dry run unless --write, as for edit; an interrupted write is put back with update --recover.
    const schemaDirectory = option(rest, "--schemas");
    if (!schemaDirectory) fail("upgrade requires <collection-or-system> --schemas <directory> [--write]");
    const plan = planUpgrade(collectionAt(target), schemasAt(schemaDirectory));
    const write = rest.includes("--write") && !plan.unresolved.length && plan.files.length > 0;
    if (write) applyUpgrade(resolve(target), plan);
    const { files, state, ...summary } = plan;
    console.log(json({ ...summary, files: files.map(({ path, versions }) => ({ path: path.normalize("NFC"), versions })), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "effective-schema") {
    // A read-only typedmark:effective-schema export; never stored in the collection (ES-9).
    const type = positional(0);
    const schemaDirectory = option(rest, "--schemas");
    if (!type || !schemaDirectory) fail("effective-schema requires <collection> <note-type> --schemas <directory>");
    console.log(json(exportCollectionEffectiveSchema({ collectionRoot: collectionAt(target), schemaDirectory: schemasAt(schemaDirectory) }, type)));
  } else if (command === "suggest-types") {
    // Advice only (#119); --write stores note_type for high-confidence suggestions that then validate.
    const schemaDirectory = option(rest, "--schemas");
    if (!schemaDirectory) fail("suggest-types requires <collection> --schemas <directory> [--write]");
    const suggestions = suggestTypes(collectionAt(target), schemasAt(schemaDirectory));
    const typed = rest.includes("--write") ? applySuggestions(resolve(target), resolve(schemaDirectory), suggestions) : [];
    console.log(json({ suggestions, applied: typed }));
  } else if (command === "view") {
    // Read-only: evaluates and arranges one saved view, as text or as the JSON presentation.
    const viewId = positional(0);
    const schemaDirectory = option(rest, "--schemas");
    const format = option(rest, "--format") ?? "text";
    const language = rest.includes("--language") ? (option(rest, "--language") ?? "") : undefined;
    if (!viewId || !schemaDirectory || !["text", "json"].includes(format) || (language !== undefined && !LANGUAGE_TAG.test(language)))
      fail("view requires <collection> <view-id> --schemas <directory> [--format text|json] [--language <tag>]");
    const presentation = presentView(collectionAt(target), schemasAt(schemaDirectory), viewId, language, (notice) => console.error(`Notice: ${notice}`));
    process.stdout.write(format === "json" ? `${JSON.stringify(presentation, null, 2)}\n` : renderPresentation(presentation));
  } else if (command === "translations") {
    // Read-only: what a translation file of this language needs.
    const schemaDirectory = option(rest, "--schemas");
    const language = option(rest, "--language");
    if (!schemaDirectory || !language || !LANGUAGE_TAG.test(language)) fail("translations requires <collection> --language <tag> --schemas <directory>");
    console.log(json(reportTranslations(collectionAt(target), schemasAt(schemaDirectory), language)));
  } else if (command === "retype") {
    // Dry run unless --write; prints the plan and exits non-zero with unresolved requirements (RT-10).
    const notePath = positional(0);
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
    const plan = planRetype(collectionAt(target), schemasAt(schemaDirectory), notePath, to, { map, values: valuesByType("--set"), accept: paths("--accept") });
    const { content, edit, ...summary } = plan;
    const write = rest.includes("--write") && !plan.unresolved.length;
    if (write) applyRetype(resolve(target), plan);
    console.log(json({ ...summary, written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "create") {
    // Dry run unless --write. `needs` says what to give in the next call (ER-34).
    const noteType = positional(0);
    const schemaDirectory = option(rest, "--schemas");
    if (!noteType || !schemaDirectory) fail("create requires <collection> <note-type> [--set field=yaml]... [--name <name>] --schemas <directory> [--write]");
    const plan = planCreate(collectionAt(target), schemasAt(schemaDirectory), { noteType, values: valuesByType("--set"), name: option(rest, "--name") });
    const write = rest.includes("--write") && !plan.unresolved.length;
    if (write) applyCreate(resolve(target), plan);
    const { edit, findings, unresolved, ...summary } = plan;
    const { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, retargeted, carried, leftBehind } = edit ?? {};
    const changes = { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, retargeted, carried, leftBehind };
    console.log(json({ ...summary, ...changes, findings, unresolved, written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "edit" || command === "rename") {
    // Dry run unless --write: the plan lists moves and link rewrites first (ER-15), and nothing is written when unresolved (ER-14).
    const notePath = positional(0);
    const schemaDirectory = option(rest, "--schemas");
    const renameTo = command === "rename" ? positional(1) : undefined;
    if (!notePath || !schemaDirectory || (command === "rename" && !renameTo))
      fail(
        `${command} requires <collection> <note-path>${command === "rename" ? " <new-path>" : " [--set field=yaml]... [--unset field]..."} --schemas <directory> [--only-note] [--write]`,
      );
    const [given, unset] = [valuesByType("--set"), Object.fromEntries(all("--unset").map((field) => [field, undefined]))];
    const set: GivenValues = (fields, only) => {
      const { values, unclear } = given(fields, only);
      return { values: { ...values, ...unset }, unclear };
    };
    const plan = planEdit(collectionAt(target), schemasAt(schemaDirectory), { path: notePath, set, renameTo, onlyNote: rest.includes("--only-note") });
    const write = rest.includes("--write") && !plan.unresolved.length;
    if (write) applyEdit(resolve(target), plan);
    // What the change makes worse. It does not stop the write: a repair can need several edits.
    const findings = findingsOfEdit(
      resolve(target),
      resolve(schemaDirectory),
      notePath,
      plan,
      [...all("--unset"), ...pairs("--set").map(([field]) => field)],
      write,
    );
    const { files, read, state, before, after, ...summary } = plan;
    console.log(json({ ...summary, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else usage();
}

function usage(): never {
  fail(
    "Usage: bun src/cli.ts capabilities | query <collection> --query <descriptor.json> --query-version <exact-version> --schemas <directory> | validate <collection> --schemas <directory> [--mode <mode>] [--scope core|full] [--note <note> | --summary] | describe <collection> --schemas <directory> [--language <tag>] | read <collection> <note> --schemas <directory> | run-vector <vector> --schemas <directory> [--edition <version>] | instantiate <system> <target> --name <name> --schemas <directory> | compose <target> --name <name> --description <text> --source <system> --source <system>... --schemas <directory> | migration-readiness <system> --from <version> --schemas <directory> | update <collection> --from <old-system> --to <new-system> [--source <other-system>]... --schemas <directory> [--write] | add <collection> --system <system> --schemas <directory> [--starters] [--write] | upgrade <collection-or-system> --schemas <directory> [--write] | retype <collection> <note-path> --to <note-type> --schemas <directory> [--accept <other-note>]... [--write] | create <collection> <note-type> [--set field=yaml]... [--name <name>] --schemas <directory> [--write] | edit <collection> <note-path> [--set field=yaml]... [--unset field]... --schemas <directory> [--only-note] [--write] | rename <collection> <note-path> <new-path> --schemas <directory> [--only-note] [--write] | view <collection> <view-id> --schemas <directory> [--format text|json] [--language <tag>] | translations <collection> --language <tag> --schemas <directory> | suggest-types <collection> --schemas <directory> [--write]",
  );
}

/** Integers of a source are exact, and JSON has no type for the large ones. */
function json(value: unknown): string {
  return JSON.stringify(value, (_, item) => (typeof item !== "bigint" ? item : Number.isSafeInteger(Number(item)) ? Number(item) : String(item)), 2);
}
/** A folder that a command reads. */
function folderAt(path: string): string {
  const folder = resolve(path);
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) throw new InputError(`There is no folder ${folder}`);
  return folder;
}
/** The folder of a collection or a system. Without its configuration, each command would say something else that is wrong (CM-1). */
function collectionAt(path: string): string {
  const folder = folderAt(path);
  if (existsSync(resolve(folder, "typedmark.md"))) return folder;
  const interrupted = interruption(folder);
  if (interrupted) throw new InputError(interrupted);
  throw new InputError(`${folder} is no collection and no system: typedmark.md is missing`, { rule_id: "CM-1" });
}
function schemasAt(path: string): string {
  const folder = folderAt(path);
  if (existsSync(resolve(folder, "typedmark.schema.json"))) return folder;
  throw new InputError(`${folder} does not have the JSON Schemas of TypedMark: typedmark.schema.json is missing`);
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
  return Object.fromEntries([...fieldTexts(name)].map(([field, text]) => [field, readValue(name, field, () => parseValue(text))]));
}
/** The same, read by the type of each field. Without the fields the plan stops, and its reason is the answer, so the texts stay as they are. */
function valuesByType(name: string): (fields: Record<string, FieldDefinition> | undefined, only?: readonly string[]) => TypedValues {
  const given = fieldTexts(name);
  return (fields, only) => {
    const texts = [...given].filter(([field]) => !only || only.includes(field));
    if (!fields) return { values: Object.fromEntries(texts), unclear: [] };
    const values: Array<[string, unknown]> = [];
    const unclear: TypedValues["unclear"] = [];
    for (const [field, text] of texts) {
      const definition = Object.hasOwn(fields, field) ? fields[field] : undefined;
      const value = readValue(name, field, () => (definition ? parseValue(text, definition) : parseUntyped(text)));
      if (value === undefined) unclear.push({ field, text });
      else values.push([field, value]);
    }
    return { values: Object.fromEntries(values), unclear };
  };
}
function fieldTexts(name: string): Map<string, string> {
  const texts = new Map<string, string>();
  for (const [field, text = ""] of pairs(name)) {
    if (texts.has(field)) fail(`${name} gives ${field} twice`);
    texts.set(field, text);
  }
  return texts;
}
function readValue(name: string, field: string, read: () => unknown): unknown {
  try {
    return read();
  } catch (error) {
    fail(`${name} ${field}: ${messageOf(error)}`);
  }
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

/** An argument by its place after the collection. An option there means that it is missing. A path can start with two dashes too. */
function positional(index: number): string | undefined {
  return isOption(rest[index]) ? undefined : rest[index];
}
function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
