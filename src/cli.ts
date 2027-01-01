import { viewInFolder } from "./folder-view";
import { readingOf, validatedModel } from "./folder";
import { applyCreate, applyEdit, applyRepair, applyRetype, applySuggestions } from "./folder-writes";
import { exactJson } from "./exact-reading";
import { withoutCycles } from "./cycles";
import { resolve } from "node:path";
import { existsSync, readFileSync, statSync } from "node:fs";
import { informationOf, parseCall, UsageError, type Call } from "./cli-options";
import { getCapabilities, runConformanceVector } from "./adapter";
import { checkMigrationReadiness, instantiateSystem } from "./system";
import { composeSystems, CompositionError } from "./compose";
import { diskFiles } from "./disk-files";
import { isCollection, sharedNotes } from "./names";
import { followsLine02, isImplementedVersion } from "./specification-lines";
import { queryCollection } from "./query";
import { decodeUtf8, readJson } from "./utf8";
import { InputError, messageOf, reasonOf } from "./errors";
import { planRetype } from "./retype";
import { planCapture } from "./capture";
import { planCreate } from "./create";
import { planDeletion } from "./deletion";
import { diffOf } from "./diff";
import { planEdit } from "./edits";
import { itemDefinition, type GivenItems } from "./list-items";
import { planMetadataDirectory } from "./metadata-directory";
import { planRepair } from "./repair";
import { recoverFolder } from "./folder-recovery";
import { interruption } from "./journal";
import { applyUpdate, planUpdate } from "./update";
import { applyUpgrade, planUpgrade } from "./upgrade";
import { planAddition } from "./add-system";
import { applyAdoption, planAdoption } from "./adopt";
import { findingsOfEdit } from "./added-findings";
import { planSuggestions, suggestTypes } from "./suggest-types";
import { exportEffectiveSchema } from "./effective-schema";
import { planItemStatus } from "./item-status";
import { type Move, planMove } from "./moves";
import { planRefresh } from "./plan-refresh";
import { renderPresentation, viewAnswer } from "./present";
import { SCHEMAS } from "./program";
import { reportTranslations } from "./translation-report";
import { LANGUAGE_TAG } from "./translations";
import { checkedCollection, describeCollection, noteFindings, readNote, summarizeFindings } from "./read";
import type { ValidationMode } from "./types";
import { answerJson, parseUntyped, parseValue, withColumnsAsText } from "./exact-integers";
import type { FieldDefinition } from "./field-values";
import type { GivenValues, TypedValues } from "./writer-values";
import { serveMcp } from "./mcp/server";

const given = process.argv.slice(2);
const information = informationOf(given);
if (information !== undefined) {
  // The end of the process waits for a reader that is slow.
  await new Promise((resolve) => process.stdout.write(`${information}\n`, resolve));
  process.exit();
}
const call = parsed();
const { command, has, option, needed, all } = call;
/** The options that say where a row goes, each with those that can stand beside it. */
const PLACES: Record<string, string[]> = {
  "--column": ["--lane", "--before", "--after", "--first", "--last"],
  "--under": ["--from"],
  "--root": ["--from"],
  "--day": ["--dimension"],
  "--backlog": ["--dimension"],
  "--shift": [],
  "--start": [],
  "--end": [],
};
/** The folder of the call, and what stands after it. */
const [target, first, second] = call.places as [string, string, string];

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
  } else if (command === "query") {
    const result = queryCollection({
      collectionRoot: collectionAt(target),
      schemaDirectory: schemas(),
      queryVersion: needed("--query-version"),
      query: readJson(needed("--query")),
    });
    console.log(json(withColumnsAsText(result, result.rows)));
  } else if (command === "validate") {
    const scope = option("--scope") ?? "full";
    const mode = option("--mode") ?? "instantiated_collection";
    const [note, summary] = [option("--note"), has("--summary")];
    if (note && summary) fail("validate takes --note or --summary, not both");
    // A folder without typedmark.md is a finding of the report (CM-1), not an error of this command.
    const model = validatedModel({
      collectionRoot: note ? collectionAt(target) : folderAt(target),
      schemaDirectory: schemas(),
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
    const options = { language: languageTag() };
    console.log(json(describeCollection(validatedModel({ collectionRoot: collectionAt(target), schemaDirectory: schemas() }), options)));
  } else if (command === "read") {
    // Read-only: one note, with its links in both directions and its findings.
    console.log(json(readNote(validatedModel({ collectionRoot: collectionAt(target), schemaDirectory: schemas() }), first)));
  } else if (command === "mcp") {
    // A server for an MCP client. It ends when the client closes standard input.
    await serveMcp({ collectionRoot: collectionAt(target), schemaDirectory: schemas(), writes: has("--write") });
  } else if (command === "run-vector") {
    const edition = option("--edition");
    if (edition !== undefined && !isImplementedVersion(edition)) fail(`This tool does not implement edition ${edition}`);
    const result = await runConformanceVector({
      vectorDirectory: folderAt(target),
      schemaDirectory: schemas(),
      supportedExtensions: getCapabilities().extensions,
      referenceEdition: edition,
    });
    console.log(json(result));
    process.exitCode = result.differences.length === 0 && !result.collectionChanged ? 0 : 1;
  } else if (command === "instantiate") {
    const result = await instantiateSystem({
      sourceRoot: collectionAt(target),
      targetRoot: resolve(first),
      collectionName: needed("--name"),
      description: option("--description"),
      schemaDirectory: schemas(),
    });
    console.log(json({ source: result.source, created_paths: result.createdPaths, report: result.report }));
  } else if (command === "compose") {
    const sources = all("--source").map((source) => resolve(source));
    if (sources.length < 2) fail("compose requires two or more systems, each with its own --source");
    try {
      const result = await composeSystems({
        sourceRoots: sources,
        targetRoot: resolve(target),
        collectionName: needed("--name"),
        description: needed("--description"),
        schemaDirectory: schemas(),
      });
      const { createdPaths, validateOffline, ...summary } = result;
      console.log(json({ ...summary, created_paths: createdPaths }));
    } catch (error) {
      if (!(error instanceof CompositionError)) throw error;
      console.error(JSON.stringify({ unresolved: error.issues }));
      process.exitCode = 1;
    }
  } else if (command === "migration-readiness") {
    const readiness = checkMigrationReadiness({ systemRoot: collectionAt(target), fromVersion: needed("--from"), schemaDirectory: schemas() });
    console.log(json(readiness));
    process.exitCode = readiness.status === "ready" ? 0 : 1;
  } else if (command === "update" && has("--recover")) {
    const { complete, ...recovery } = await recoverFolder(folderAt(target));
    const named = Object.entries(recovery).filter(([, paths]) => paths.length);
    console.log(json({ recovered: !complete, ...(complete ? { complete } : {}), ...Object.fromEntries(named) }));
  } else if (command === "update") {
    // Dry run unless --write; prints the ordered plan and exits non-zero while anything is unresolved (SCE-114, SCE-120).
    const plan = planUpdate({
      collectionRoot: collectionAt(target),
      fromRoot: collectionAt(needed("--from")),
      toRoot: collectionAt(needed("--to")),
      sourceRoots: all("--source").map(collectionAt),
      schemaDirectory: schemas(),
      options: {
        keep: paths("--keep"),
        take: paths("--take"),
        drop: all("--drop"),
        replace: reviewedFiles(),
        values: fieldValues("--value"),
      },
    });
    const write = has("--write") && !plan.unresolved.length;
    if (write) applyUpdate(resolve(target), plan);
    const { files: contents, removed, state, ...summary } = plan;
    console.log(json({ ...summary, files: contents.map((file) => file.path), removed: removed.map((file) => file.path), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "adopt") {
    // Dry run unless --write. Only new files are written, so what the notes do not meet yet does not stop it.
    const plan = await planAdoption({
      folder: folderAt(target),
      systemRoots: all("--system").map(collectionAt),
      collectionName: needed("--name"),
      description: needed("--description"),
      schemaDirectory: schemas(),
      starters: has("--starters"),
    });
    const write = has("--write") && !plan.unresolved.length;
    if (write) applyAdoption(resolve(target), plan);
    const { files, removed, state, ...summary } = plan;
    console.log(json({ ...summary, files: files.map((file) => file.path), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "add") {
    // Dry run unless --write, as for update; an interrupted write is put back with update --recover.
    const plan = planAddition({
      collectionRoot: collectionAt(target),
      systemRoot: collectionAt(needed("--system")),
      schemaDirectory: schemas(),
      options: {
        keep: paths("--keep"),
        take: paths("--take"),
        replace: reviewedFiles(),
        applySets: all("--apply-set"),
        excludeSets: all("--exclude-set"),
        starters: has("--starters"),
      },
    });
    const write = has("--write") && !plan.unresolved.length;
    if (write) applyUpdate(resolve(target), plan);
    const { files, removed, state, ...summary } = plan;
    console.log(json({ ...summary, files: files.map((file) => file.path), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "upgrade") {
    // Dry run unless --write, as for edit; an interrupted write is put back with update --recover.
    const plan = planUpgrade(collectionAt(target), schemas());
    const write = has("--write") && !plan.unresolved.length && plan.files.length > 0;
    if (write) applyUpgrade(resolve(target), plan);
    console.log(
      json({ ...plan, state: undefined, files: plan.files.map(({ path, versions }) => ({ path: path.normalize("NFC"), versions })), written: write }),
    );
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "effective-schema") {
    // A read-only typedmark:effective-schema export; never stored in the collection (ES-9).
    // Its contract has a number for a limit, so also a large integer is one here.
    console.log(
      exactJson(withoutCycles(exportEffectiveSchema(validatedModel({ collectionRoot: collectionAt(target), schemaDirectory: schemas() }), first)), 2),
    );
  } else if (command === "suggest-types") {
    // Advice only (#119); --write stores note_type for high-confidence suggestions that then validate.
    const reading = readingOf(collectionAt(target), schemas());
    const suggestions = suggestTypes(reading);
    const written = has("--write") ? applySuggestions(resolve(target), planSuggestions(reading, suggestions)) : { applied: [] };
    console.log(json({ suggestions, ...written }));
  } else if (command === "view") {
    // Read-only: evaluates and arranges one saved view, as text or as the JSON presentation.
    const language = languageTag();
    const presentation = viewInFolder(collectionAt(target), schemas(), first, language, (notice) => console.error(`Notice: ${notice}`));
    // Not with `process.stdout`: on Linux, Bun then cuts an answer that a pipe does not take at once.
    console.log(option("--format") === "json" ? json(viewAnswer(presentation)) : renderPresentation(presentation).replace(/\n$/u, ""));
  } else if (command === "translations") {
    // Read-only: what a translation file of this language needs.
    const language = languageTag()!;
    console.log(json(reportTranslations(collectionAt(target), schemas(), language)));
  } else if (command === "retype") {
    // Dry run unless --write; prints the plan and exits non-zero with unresolved requirements (RT-10).
    const map: Record<string, string> = {};
    for (const [source, field] of pairs("--map")) {
      if (!field) fail(`--map ${source} needs a target: --map source=target`);
      if (Object.hasOwn(map, source)) fail(`--map gives ${source} twice`);
      map[source] = field;
    }
    const plan = planRetype(readingOf(collectionAt(target), schemas()), first, needed("--to"), {
      map,
      values: valuesByType("--set"),
      accept: paths("--accept"),
    });
    const { content, edit, ...summary } = plan;
    // A note that has all that its type asks for is no change.
    const write = has("--write") && !plan.unresolved.length && plan.edit!.files.length > 0;
    if (write) applyRetype(resolve(target), plan);
    console.log(json({ ...summary, written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "create") {
    // Dry run unless --write. `needs` says what to give in the next call (ER-34).
    const plan = planCreate(readingOf(collectionAt(target), schemas()), { noteType: first, values: valuesByType("--set"), name: option("--name") });
    const write = has("--write") && !plan.unresolved.length;
    if (write) applyCreate(resolve(target), plan);
    const { edit, findings, unresolved, ...summary } = plan;
    const { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, carried, leftBehind } = edit ?? {};
    const changes = { moves, rewrites, inverse, completed, notCompleted, notRewritten, refreshed, notEvaluated, carried, leftBehind };
    console.log(json({ ...summary, ...changes, findings, unresolved, written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "edit" || command === "rename") {
    // Dry run unless --write: the plan lists moves and link rewrites first (ER-15), and nothing is written when unresolved (ER-14).
    const [given, unset] = [valuesByType("--set"), Object.fromEntries(all("--unset").map((field) => [field, undefined]))];
    const set: GivenValues = (fields, only) => {
      const { values, unclear } = given(fields, only);
      return { values: { ...values, ...unset }, unclear };
    };
    const reading = readingOf(collectionAt(target), schemas());
    const [add, remove] = [itemsByType("--add"), itemsByType("--remove")];
    const items: GivenItems = (fields, only) => ({ add: add(fields, only), remove: remove(fields, only) });
    const changesItems = all("--add").length + all("--remove").length > 0;
    const plan = planEdit(reading, { path: first, set, ...(changesItems ? { items } : {}), renameTo: second, onlyNote: has("--only-note") });
    const write = has("--write") && !plan.unresolved.length;
    if (write) applyEdit(resolve(target), plan);
    // What the change makes worse. It does not stop the write: a repair can need several edits.
    const findings = findingsOfEdit(
      reading,
      first,
      plan,
      [...all("--unset"), ...["--set", "--add", "--remove"].flatMap((name) => pairs(name).map(([field]) => field))],
      write,
    );
    const { files, read, state, before, after, ...summary } = plan;
    console.log(json({ ...summary, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "set-item") {
    // Dry run unless --write. The digest and the line come from `view` or `read`, and say which item is meant (ITM-21).
    const [checked, line] = [option("--checked"), Number(needed("--line"))];
    if (!Number.isSafeInteger(line) || line < 1) fail("--line must be the number of a line, from 1");
    const [status, reading] = [option("--status"), readingOf(collectionAt(target), schemas())];
    if (status === undefined && checked === undefined) fail("Say what the item gets: --checked true, --checked false, or --status with one character");
    if (status !== undefined && checked !== undefined) fail("Give --status or --checked, and not both");
    const plan = planItemStatus(reading, {
      path: first,
      digest: needed("--digest"),
      line,
      status,
      checked: checked === undefined ? undefined : checked === "true",
    });
    const write = has("--write") && !plan.unresolved.length && plan.files.length > 0;
    // Before the write, because it compares with the files as they are.
    const diff = plan.unresolved.length ? [] : diffOf(reading, plan, first);
    if (write) applyEdit(resolve(target), plan);
    const { files, read, state, before, after, ...summary } = plan;
    console.log(json({ ...summary, files: plan.unresolved.length ? [] : files.map(({ path }) => path), diff, written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "capture") {
    // Dry run unless --write. Without --heading, the type of the note names the place (RHT-303).
    const [text, file] = [option("--text"), option("--file")];
    if (text === undefined && file === undefined) fail("Give --text with the text, or --file with a file that has it");
    if (text !== undefined && file !== undefined) fail("Give --text or --file, and not both");
    if (has("--add-heading") && option("--heading") === undefined) fail("--add-heading needs --heading with the text of the new heading");
    const reading = readingOf(collectionAt(target), schemas());
    const plan = planCapture(reading, {
      path: first,
      // Some editors put a byte-order mark in front of a text, and it is no part of it.
      text: text ?? decodeUtf8(readFileSync(resolve(file!)), file!).replace(/^\uFEFF/u, ""),
      heading: option("--heading"),
      addHeading: has("--add-heading"),
      digest: option("--digest"),
    });
    const write = has("--write") && !plan.unresolved.length;
    // Both before the write, because they compare with the files as they are.
    const diff = plan.unresolved.length ? [] : diffOf(reading, plan, first);
    const findings = findingsOfEdit(reading, first, plan);
    if (write) applyEdit(resolve(target), plan);
    const { files, read, state, before, after, ...summary } = plan;
    console.log(json({ ...summary, files: files.map(({ path }) => path), diff, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "delete") {
    // Dry run unless --write. `left.accept` names the list of links and files that stay, and the next call gives it back (ER-38).
    const reading = readingOf(collectionAt(target), schemas());
    const plan = planDeletion(reading, { path: first, digest: option("--digest"), accept: option("--accept") });
    const write = has("--write") && !plan.unresolved.length;
    // Both before the write, because they compare with the files as they are.
    const diff = plan.unresolved.length ? [] : diffOf(reading, plan, first);
    const findings = findingsOfEdit(reading, first, plan);
    if (write) applyEdit(resolve(target), plan);
    const { files, read, state, before, after, ...summary } = plan;
    console.log(json({ ...summary, files: files.map(({ path }) => path), diff, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "move") {
    // Dry run unless --write. The digest comes from `view --format json`, and says that the row is the one that the caller saw.
    const [reading, path] = [readingOf(collectionAt(target), schemas()), second!];
    const plan = planMove(reading, { view: first, path, digest: needed("--digest"), move: moveOf() });
    const write = has("--write") && !plan.unresolved.length && plan.files.length > 0;
    // Both before the write, because they compare with the files as they are.
    const diff = plan.unresolved.length ? [] : diffOf(reading, plan, plan.undo?.path ?? path);
    const findings = findingsOfEdit(reading, path, plan, Object.keys(plan.undo?.set ?? {}));
    if (write) applyEdit(resolve(target), plan);
    const { files, read, state, before, after, undo, ...summary } = plan;
    console.log(json({ ...summary, files: files.map((file) => file.path), diff, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "refresh") {
    // Dry run unless --write. The difference shows the text between the markers that goes away.
    const reading = readingOf(collectionAt(target), schemas());
    const plan = planRefresh(reading, { path: option("--note"), expansion: option("--expansion") });
    const write = has("--write") && !plan.unresolved.length && plan.files.length > 0;
    // Before the write, because it compares with the files as they are. Without a limit: a text of a person that goes away is never left out.
    const diff = plan.unresolved.length ? [] : diffOf(reading, plan, plan.files[0]?.path ?? "", Number.POSITIVE_INFINITY);
    const findings = findingsOfEdit(reading, "", plan);
    if (write) applyEdit(resolve(target), plan);
    const { files, read, state, before, after, ...summary } = plan;
    console.log(json({ ...summary, files: files.map(({ path }) => path), diff, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "rename-metadata") {
    // Dry run unless --write. The folder and the value in typedmark.md change in one write.
    const plan = planMetadataDirectory(readingOf(collectionAt(target), schemas()), first);
    const write = has("--write") && !plan.unresolved.length;
    if (write) applyEdit(resolve(target), plan);
    const { from, to, notRewritten, unresolved } = plan;
    console.log(json({ from, to, notRewritten, unresolved, written: write }));
    process.exitCode = plan.unresolved.length ? 1 : 0;
  } else if (command === "repair") {
    // Dry run unless --write. It applies the fixes that validate shows, all in one write (CR-113).
    const reading = readingOf(collectionAt(target), schemas());
    const plan = planRepair(reading, {
      note: option("--note"),
      type: option("--type"),
      rules: all("--rule"),
      field: option("--field"),
      tag: option("--tag"),
      skip: paths("--skip"),
    });
    const { edit, ...fixes } = plan;
    const write = has("--write") && !edit.unresolved.length && edit.files.length > 0;
    if (write) applyRepair(resolve(target), plan);
    const findings = findingsOfEdit(reading, "", edit);
    const { files, read, state, before, after, ...summary } = edit;
    console.log(json({ ...fixes, ...summary, ...(findings ? { findings } : {}), written: write }));
    process.exitCode = edit.unresolved.length ? 1 : 0;
  }
}

/** The arguments of the call. A wrong one ends the program before anything is read. */
function parsed(): Call {
  try {
    return parseCall(given);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return fail(error.message);
  }
}
function moveOf(): Move {
  const [place, other] = Object.keys(PLACES).filter(has);
  if (!place || other) return fail(`Say where the row goes with one of ${Object.keys(PLACES).join(", ")}`);
  const beside = [...new Set(Object.values(PLACES).flat())].find((name) => has(name) && !PLACES[place]!.includes(name));
  if (beside) return fail(`${beside} does not go with ${place}`);
  const [from, dimension] = [option("--from") ?? null, option("--dimension")];
  switch (place) {
    case "--column": {
      if (has("--first") && has("--after")) return fail("Give --first or --after, and not both");
      if (has("--last") && has("--before")) return fail("Give --last or --before, and not both");
      const [before, after] = [has("--last") ? null : option("--before"), has("--first") ? null : option("--after")];
      return { to: "column", value: option("--column"), lane: option("--lane"), before, after };
    }
    case "--under":
      return { to: "parent", from, under: option("--under")! };
    case "--root":
      return { to: "parent", from, under: null };
    case "--day":
      return { to: "day", dimension: dimension ?? fail("--day needs --dimension, the date column of the calendar"), day: option("--day")! };
    case "--backlog":
      return dimension === undefined ? { to: "backlog" } : { to: "day", dimension, day: null };
    case "--shift": {
      const days = option("--shift")!;
      if (!/^[+-]?\d+$/u.test(days) || !Number.isSafeInteger(Number(days))) return fail("--shift needs a whole number of days, such as 7 or -7");
      return { to: "span", days: Number(days) };
    }
    default:
      return { to: place === "--start" ? "start" : "end", day: option(place)! };
  }
}
function languageTag(): string | undefined {
  const language = option("--language");
  if (language !== undefined && !LANGUAGE_TAG.test(language)) fail("--language must be a language tag, such as fr or fr-BE");
  return language;
}

/** Integers of a source are exact, and JSON has no type for the large ones. A value that holds itself has no end in JSON. */
function json(value: unknown): string {
  return answerJson(value, 2);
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
  if (isCollection(diskFiles(folder), "")) return folder;
  const interrupted = interruption(folder);
  if (interrupted) throw new InputError(interrupted);
  const hint = path === target && !["instantiate", "migration-readiness"].includes(command) ? ". The command adopt makes a folder of notes a collection" : "";
  throw new InputError(`${folder} is no collection and no system: typedmark.md is missing${hint}`, { rule_id: "CM-1" });
}
function schemas(): string {
  const own = option("--schemas");
  const folder = own === undefined ? SCHEMAS : folderAt(own);
  if (existsSync(resolve(folder, "typedmark.schema.json"))) return folder;
  throw new InputError(`${folder} does not have the JSON Schemas of TypedMark: typedmark.schema.json is missing`);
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
/** The items that `field=item` options give, each read as an item of its field. A field that is no list keeps the texts, and the plan refuses it. */
function itemsByType(name: string): (fields: Record<string, FieldDefinition>, only?: readonly string[]) => Record<string, unknown[]> {
  const given = pairs(name).map(([field, text]) => (text === undefined ? fail(`${name} ${field} needs an item: ${name} ${field}=<item>`) : { field, text }));
  return (fields, only) => {
    const items: Record<string, unknown[]> = {};
    for (const { field, text } of given) {
      if (only && !only.includes(field)) continue;
      const definition = itemDefinition(Object.hasOwn(fields, field) ? fields[field] : undefined);
      const item = definition ? readValue(name, field, () => parseValue(text, definition)) : text;
      items[field] = [...(Object.hasOwn(items, field) ? items[field]! : []), item];
    }
    return items;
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

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}
