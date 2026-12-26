import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, parseDocument, type Document } from "yaml";
import { addedFindings } from "./added-findings";
import { parseBodyRegions } from "./body-regions";
import { EditError, type EditIssue, locate } from "./edits";
import { FrontmatterError, parseMarkdown } from "./frontmatter";
import { digest, interruption, message, writeFiles } from "./journal";
import { compareUnicodeCodePoints } from "./order";
import { readStableCollection } from "./snapshot";
import { isImplementedLine, isImplementedVersion, LATEST_VERSION, specificationLine } from "./specification-lines";
import type { ValidationMode, ValidationResult } from "./types";
import { readCollectionModel } from "./validator";

type Data = Record<string, unknown>;

export interface UpgradePlan {
  /** The version that each artifact and each embedded query gets. */
  to: string;
  /** Each file to write by its name on the disk, or `typedmark.md`, with the number of versions that change in it. */
  files: Array<{ path: string; versions: number; content: Buffer; before: string }>;
  /** The findings that the collection does not have before the upgrade. An error stops it. */
  findings: ValidationResult[];
  unresolved: EditIssue[];
}

/** The folders of the metadata directory whose files are governed artifacts, with the place of an embedded query. */
const ARTIFACTS: Record<string, string[][]> = {
  schemas: [],
  "property-sets": [],
  automations: [],
  datasets: [["query"]],
  views: [["query"]],
  translations: [],
};
const VERSION = "specification_version";

/** A version of the earlier line that an upgrade raises. */
const earlier = (version: unknown) => isImplementedLine(version) && specificationLine(version) !== specificationLine(LATEST_VERSION);
const at = (data: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((value, key) => (value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Data)[key] : undefined), data);

class Unsafe extends Error {}
/** What this tool does not know can be in an artifact of a newer version, so nothing may call it an artifact of a later line. */
function known(version: unknown): void {
  if (!isImplementedVersion(version)) throw new Unsafe(`${VERSION} ${version} is newer than this tool, so it cannot tell what the upgrade would change`);
}

/** Where the text of a version is in its document. Undefined for an alias: its anchor can change instead. */
function placeOf(document: Document, path: readonly string[], source: string): { start: number; end: number } | undefined {
  let node: unknown = document.contents;
  for (const key of path) node = isMap(node) ? node.get(key, true) : undefined;
  if (!isScalar(node) || !node.range) return undefined;
  const [start, end] = node.range;
  const text = source.slice(start, end);
  const quote = /^["']/u.test(text) ? 1 : 0;
  if (text.slice(quote, text.length - quote) !== node.value) throw new Unsafe(`${path.join(".")} is written in a form that this tool does not change`);
  return { start: start + quote, end: end - quote };
}

const read = (source: string): { document: Document; data: unknown } => {
  const document = parseDocument(source, { version: "1.2", schema: "core", intAsBigInt: true });
  if (document.errors.length) throw new Unsafe(document.errors[0]!.message.split("\n")[0]!);
  return { document, data: document.toJS({ maxAliasCount: -1 }) };
};

/** The places of the earlier versions at `paths`, after a proof that a change there changes nothing else. */
function versionsIn(source: string, paths: readonly string[][]): Array<{ start: number; end: number }> {
  const { document, data } = read(source);
  const raised = paths.filter((path) => earlier(at(data, path)));
  for (const path of raised) known(at(data, path));
  const places = new Map<number, { start: number; end: number }>();
  for (const path of raised) {
    const place = placeOf(document, path, source);
    if (place) places.set(place.start, place);
  }
  const sorted = [...places.values()].sort((left, right) => left.start - right.start);
  const expected = structuredClone(data);
  for (const path of raised) (at(expected, path.slice(0, -1)) as Data)[path.at(-1)!] = LATEST_VERSION;
  // Two names of one YAML node are one object here, as they are in the text.
  if (!isDeepStrictEqual(read(replaced(source, sorted)).data, expected)) throw new Unsafe(`${VERSION} cannot change without another value`);
  return sorted;
}

const replaced = (text: string, places: ReadonlyArray<{ start: number; end: number }>) =>
  places.reduceRight((result, { start, end }) => result.slice(0, start) + LATEST_VERSION + result.slice(end), text);

/** From a place in lines that are joined with `\n` to the place in the file, whose lines can end in another way. */
const located = (lines: readonly string[], starts: readonly number[]) => (offset: number) => {
  let line = 0;
  let left = offset;
  while (left > lines[line]!.length) left -= lines[line++]!.length + 1;
  return starts[line]! + left;
};

/** The places of the versions in the frontmatter of a governed artifact. */
function artifactPlaces(text: string, queries: readonly string[][]): Array<{ start: number; end: number }> {
  const block = locate(text);
  if (!block) return [];
  const { split, lines } = block;
  const first = split.bom.length + 3 + split.eol.length;
  const starts = lines.map((_, index) => (index ? split.bom.length + lines[index - 1]!.end : first));
  const texts = lines.map((line) => line.text);
  const place = located(texts, starts);
  return versionsIn(texts.map((line) => `${line}\n`).join(""), [[VERSION], ...queries.map((path) => [...path, VERSION])]).map(({ start, end }) => ({
    start: place(start),
    end: place(start) + (end - start),
  }));
}

/** The places of the versions of queries in the expansion markers of a note or template (RHT-247). */
function markerPlaces(text: string): Array<{ start: number; end: number }> {
  if (!text.includes("typedmark:expansion") || !text.includes(VERSION)) return [];
  const bodyStart = text.length - (locate(text)?.split.body.length ?? text.length - (text.startsWith("﻿") ? 1 : 0));
  const body = text.slice(bodyStart);
  const lines: Array<{ start: number; text: string }> = [];
  for (const match of body.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) lines.push({ start: bodyStart + match.index, text: match[1]! });
  const query = ["source", "query", VERSION];
  return parseBodyRegions(body, "expansion").starts.flatMap(({ line, descriptor }) => {
    if (at(descriptor, ["source", "kind"]) !== "query" || !earlier(at(descriptor, query))) return [];
    const marker = lines[line]!;
    const from = marker.text.indexOf("{");
    const json = marker.text.slice(from, marker.text.lastIndexOf("}") + 1);
    const places = versionsIn(json, [query]);
    if (!isDeepStrictEqual(at(JSON.parse(replaced(json, places)), query), LATEST_VERSION)) throw new Unsafe("the descriptor of an expansion cannot be changed");
    return places.map(({ start, end }) => ({ start: marker.start + from + start, end: marker.start + from + end }));
  });
}

/**
 * The files and folders that the format names, by their names on the disk. A disk that
 * ignores case finds `schemas` in a folder `Schemas`, and so does the validator. On any
 * other disk, that folder is not one of the format.
 */
function namesOfFormat(root: string, metadata: string): Map<string, string> {
  const folder = readdirSync(root).find((name) => name.normalize("NFC") === metadata) ?? metadata;
  const names = [...Object.keys(ARTIFACTS), "templates", "history.md"].map((name) => [folder, name] as const);
  return new Map(
    [["", "typedmark.md"] as const, ...names].flatMap(([parent, name]) => {
      if (!existsSync(join(root, parent, name))) return [];
      const present = readdirSync(join(root, parent));
      const found = present.includes(name) ? name : present.find((other) => other.toLowerCase() === name);
      const prefix = parent && `${metadata}/`;
      return found === undefined ? [] : [[`${prefix}${found}`, `${prefix}${name}`] as const];
    }),
  );
}

/** What the upgrade reads in a file: the versions of an artifact, those of the markers in a text, or nothing. */
function kindOf(path: string, metadata: string): { queries: string[][] } | "text" | undefined {
  if (path === "typedmark.md" || path === `${metadata}/history.md`) return { queries: [] };
  if (!path.startsWith(`${metadata}/`)) return "text";
  const [folder, ...rest] = path.slice(metadata.length + 1).split("/");
  if (folder === "templates" && rest.length) return "text";
  return rest.length === 1 && Object.hasOwn(ARTIFACTS, folder!) ? { queries: ARTIFACTS[folder!]! } : undefined;
}

/** The Markdown files below a folder, by their names on the disk. */
function markdownFiles(root: string, folder = ""): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? markdownFiles(root, `${folder}${entry.name}/`) : entry.isFile() && entry.name.endsWith(".md") ? [folder + entry.name] : [],
  );
}

/**
 * Plan the move of a collection or a system from line 0.1 or 0.2 to the newest line. No
 * artifact changes its shape between them, so only the version values change, and every other
 * byte stays. Nothing is written here.
 */
export function planUpgrade(collectionRoot: string, schemaDirectory: string): UpgradePlan {
  const plan: UpgradePlan = { to: LATEST_VERSION, files: [], findings: [], unresolved: [] };
  const unresolved = (rule: string, text: string) => plan.unresolved.push({ rule, message: text });
  const interrupted = interruption(collectionRoot);
  if (interrupted) {
    unresolved("ER-14", interrupted);
    return plan;
  }
  return readStableCollection(collectionRoot, (snapshot, { blockedPaths }) => {
    let config: Data = {};
    try {
      config = parseMarkdown(readFileSync(join(snapshot, "typedmark.md"))).data;
    } catch (error) {
      if (!(error instanceof FrontmatterError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      unresolved("CM-1", `typedmark.md cannot be read: ${message(error)}`);
      return plan;
    }
    // A system is evaluated as one, and also as a collection when it has notes (CR-15).
    const mode: ValidationMode = config.version !== undefined && config.scaffold !== undefined ? "both" : "instantiated_collection";
    const model = () => readCollectionModel({ collectionRoot: snapshot, schemaDirectory, mode }, { blockedPaths });
    const metadata = (typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark").normalize("NFC");
    // An artifact behind a link would stay in the earlier line without a word.
    for (const path of blockedPaths) unresolved("ER-14", `${path} is a link, and the upgrade changes only files of the collection itself`);
    const names = namesOfFormat(snapshot, metadata);
    for (const name of markdownFiles(snapshot).sort(compareUnicodeCodePoints)) {
      // The name of the format replaces the one on the disk, for a file or for the folder that holds it.
      const kind = kindOf(
        name.normalize("NFC").replace(/^(?:[^/]+\/)?[^/]+/u, (start) => names.get(start) ?? start),
        metadata,
      );
      if (!kind) continue;
      const bytes = readFileSync(join(snapshot, name));
      const text = bytes.toString("utf8");
      const exact = Buffer.from(text).equals(bytes);
      try {
        if (!exact && kind !== "text") throw new Unsafe("it is not valid UTF-8");
        const places = kind === "text" ? markerPlaces(text) : artifactPlaces(text, kind.queries);
        if (!places.length) continue;
        if (!exact) throw new Unsafe("it is not valid UTF-8");
        plan.files.push({ path: name, versions: places.length, content: Buffer.from(replaced(text, places)), before: digest(bytes) });
      } catch (error) {
        if (!(error instanceof Unsafe)) throw error;
        unresolved("ER-14", `${name.normalize("NFC")} cannot be changed safely: ${error.message}`);
      }
    }
    if (!plan.files.length || plan.unresolved.length) return plan;
    const before = model().report;
    for (const { path, content } of plan.files) writeFileSync(join(snapshot, path), content);
    plan.findings = addedFindings(before.results, model().report.results, []);
    for (const { path, rule_id, message: text, severity } of plan.findings) if (severity === "error") unresolved(rule_id, `${path}: ${text}`);
    return plan;
  });
}

/** Write a plan with nothing unresolved, all or nothing (ER-14). */
export function applyUpgrade(collectionRoot: string, plan: UpgradePlan): void {
  if (plan.unresolved.length) throw new EditError("ER-14", "The upgrade plan has unresolved issues");
  if (!plan.files.length) return;
  try {
    writeFiles(collectionRoot, { files: plan.files.map(({ path, content, before }) => ({ path, content, before })), removed: [] });
  } catch (error) {
    throw new EditError("ER-14", message(error), { cause: error });
  }
}
