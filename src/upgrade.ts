import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, isScalar, parseDocument, type Document } from "yaml";
import { diskFiles } from "./disk-files";
import { readCollectionModel } from "./folder";
import { addedFindings } from "./added-findings";
import { parseBodyRegions } from "./body-regions";
import { deepYaml, refuseDeepBody } from "./nesting";
import { EditError, type EditIssue, locate } from "./edits";
import { messageOf } from "./errors";
import { FrontmatterError, parseMarkdown } from "./frontmatter";
import { collectionState, refuseChanged, type CollectionState } from "./collection-state";
import type { CollectionModel } from "./collection-model";
import { expansionLinksOf } from "./expansion-links";
import { digest, interruption, writeFiles } from "./journal";
import { formatPaths } from "./names-on-disk";
import { admittedBy, bodyLinksOf, NoteLinkError, type ParsedNoteLink, parseNoteLink, resolveNoteLink, storedLinks } from "./note-links";
import { compareUnicodeCodePoints } from "./order";
import { readStableCollection } from "./snapshot";
import { isImplementedLine, isImplementedVersion, LATEST_VERSION, specificationLine } from "./specification-lines";
import type { ValidationMode, ValidationResult } from "./types";
import { YAML } from "./yaml-options";

type Data = Record<string, unknown>;

export interface UpgradePlan {
  /** The version that each artifact and each embedded query gets. */
  to: string;
  /** Each file to write by its name on the disk, or `typedmark.md`, with the number of versions that change in it. */
  files: Array<{ path: string; versions: number; content: Buffer; before: string }>;
  /** The links that reach another file after the upgrade, because a line can read a name in another way (NL-18). No link is rewritten. */
  links: RedirectedLink[];
  /** The findings that the collection does not have before the upgrade. An error stops it. */
  findings: ValidationResult[];
  /** The collection as the plan read it; absent when an earlier write was interrupted. */
  state: CollectionState | undefined;
  unresolved: EditIssue[];
}

export interface RedirectedLink {
  /** The note that holds the link. */
  path: string;
  link: string;
  /** The field that stores it, or the expansion whose start marker has it. */
  field?: string;
  /** The type whose field has the link as its default value. The path is then one note that does not store the field. */
  type?: string;
  expansion?: string;
  /** The file that it reaches before the upgrade and after it; null for none. */
  before: string | null;
  after: string | null;
  /** Why it reaches none after the upgrade, when it can mean several files. */
  problem?: string;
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
  const deep = deepYaml(source);
  if (deep) throw new Unsafe(deep);
  const document = parseDocument(source, { ...YAML, intAsBigInt: true });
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
function markerPlaces(path: string, text: string): Array<{ start: number; end: number }> {
  if (!text.includes("typedmark:expansion") || !text.includes(VERSION)) return [];
  const bodyStart = text.length - (locate(text)?.split.body.length ?? text.length - (text.startsWith("﻿") ? 1 : 0));
  const body = text.slice(bodyStart);
  const lines: Array<{ start: number; text: string }> = [];
  for (const match of body.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) lines.push({ start: bodyStart + match.index, text: match[1]! });
  const query = ["source", "query", VERSION];
  refuseDeepBody(path, body);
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

type Place = Pick<RedirectedLink, "path" | "link" | "field" | "type" | "expansion">;
/** Every link of the notes with what it reaches. */
function reachedLinks(model: CollectionModel): Array<Place & { file: string | null; problem?: string }> {
  const managed = new Map(model.notes.map((note) => [note.path, note]));
  return model.documents.flatMap((document) => {
    const { path, body } = document;
    const reach = (link: ParsedNoteLink, place: Pick<Place, "field" | "type" | "expansion">, targets?: string[]) => ({
      path,
      link: link.raw,
      ...place,
      ...reachedBy(model, path, link, targets),
    });
    const fields = storedLinks(document.stored, managed.get(path)?.fields).map(({ link, field, targets }) => reach(link, { field }, targets));
    const note = managed.get(path);
    // A default value is not stored, so it resolves without the targets of its field (FDR-163).
    const defaults = Object.entries(note?.fields ?? {}).flatMap(([field, definition]) =>
      definition.default_value === undefined || Object.hasOwn(document.stored, field)
        ? []
        : storedLinks({ [field]: definition.default_value }).map((found) => reach(found.link, { field: found.field, type: note!.noteType })),
    );
    const markers = (body.includes("typedmark:expansion") ? expansionLinksOf(document) : []).flatMap(({ raw, descriptor }) => {
      const link = parseNoteLink(raw);
      return link ? [reach(link, { expansion: String((descriptor as { id?: unknown }).id) })] : [];
    });
    return [...fields, ...defaults, ...markers, ...(body.includes("[") ? bodyLinksOf(document).links.map((link) => reach(link, {})) : [])];
  });
}
function reachedBy(model: CollectionModel, source: string, link: ParsedNoteLink, targets?: string[]): { file: string | null; problem?: string } {
  if (!link.target) return { file: null };
  try {
    const found = resolveNoteLink(link, source, model, admittedBy(model, targets));
    return { file: found.kind === "unresolved" ? null : found.path };
  } catch (error) {
    if (!(error instanceof NoteLinkError)) throw error;
    return { file: null, problem: error.message };
  }
}
function redirected(before: CollectionModel, after: CollectionModel): RedirectedLink[] {
  const key = ({ path, link, field, type, expansion }: Place) => JSON.stringify([path, link, field, type, expansion]);
  const next = new Map(reachedLinks(after).map((link) => [key(link), link]));
  const found = new Map<string, RedirectedLink>();
  for (const { file, problem: known, ...place } of reachedLinks(before)) {
    const now = next.get(key(place));
    if (!now || (file === now.file && known === now.problem)) continue;
    const link = { ...place, before: file, after: now.file, ...(now.problem === undefined ? {} : { problem: now.problem }) };
    // A note often has one link several times, and a default value is the same for each note of the type.
    const same = JSON.stringify(place.type === undefined ? link : { ...link, path: undefined });
    if (!found.has(same)) found.set(same, link);
  }
  return [...found.values()];
}

/** What a person does about an expansion that would show another note: the path of the note that it shows now means the same in each line. */
function adviceFor({ path, link, before: file, after: now }: RedirectedLink, before: CollectionModel, after: CollectionModel): string {
  const says = `. Its link ${link} reaches ${now ?? "no single note"} after the upgrade`;
  if (file === null) return says;
  const stem = `${file.includes("/") ? "" : "/"}${file.replace(/\.md$/u, "")}`;
  const same = [`[[${stem}]]`, `[[${stem}.md]]`].find((raw) => {
    const parsed = parseNoteLink(raw);
    return parsed && [before, after].every((model) => reachedBy(model, path, parsed).file === file);
  });
  if (!same) return `${says}, and ${file} before it`;
  // In words, because the JSON of the command would show the backslash twice.
  const hyphens = same.includes("--") ? ". In a marker, each hyphen that follows another one is written as a backslash and u002d" : "";
  return `${says}. To keep ${file}, write ${same} in its start marker, and upgrade then${hyphens}`;
}

/**
 * Plan the move of a collection or a system from an earlier line to the newest one. No
 * artifact changes its shape between them, so only the version values change, and every other
 * byte stays. Nothing is written here.
 */
export function planUpgrade(collectionRoot: string, schemaDirectory: string): UpgradePlan {
  const plan: UpgradePlan = { to: LATEST_VERSION, files: [], links: [], findings: [], state: undefined, unresolved: [] };
  const unresolved = (rule: string, text: string) => plan.unresolved.push({ rule, message: text });
  const interrupted = interruption(collectionRoot);
  if (interrupted) {
    unresolved("ER-14", interrupted);
    return plan;
  }
  plan.state = collectionState(diskFiles(collectionRoot));
  return readStableCollection(collectionRoot, (snapshot, { blockedPaths }) => {
    let config: Data = {};
    try {
      config = parseMarkdown(readFileSync(join(snapshot, "typedmark.md"))).data;
    } catch (error) {
      if (!(error instanceof FrontmatterError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      unresolved("CM-1", `typedmark.md cannot be read: ${messageOf(error)}`);
      return plan;
    }
    // A system is evaluated as one, and also as a collection when it has notes (CR-15).
    const mode: ValidationMode = config.version !== undefined && config.scaffold !== undefined ? "both" : "instantiated_collection";
    const model = () => readCollectionModel({ collectionRoot: snapshot, schemaDirectory, mode }, { blockedPaths });
    const metadata = (typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark").normalize("NFC");
    // An artifact behind a link would stay in the earlier line without a word.
    for (const path of blockedPaths) unresolved("ER-14", `${path} is a link, and the upgrade changes only files of the collection itself`);
    const names = formatPaths(snapshot, metadata);
    for (const name of markdownFiles(snapshot).sort(compareUnicodeCodePoints)) {
      // The name of the format replaces the one on the disk, for a file or for the folder that holds it.
      const kind = kindOf(names.logical(name.normalize("NFC")), metadata);
      if (!kind) continue;
      const bytes = readFileSync(join(snapshot, name));
      const text = bytes.toString("utf8");
      const exact = Buffer.from(text).equals(bytes);
      try {
        if (!exact && kind !== "text") throw new Unsafe("it is not valid UTF-8");
        const places = kind === "text" ? markerPlaces(name.normalize("NFC"), text) : artifactPlaces(text, kind.queries);
        if (!places.length) continue;
        if (!exact) throw new Unsafe("it is not valid UTF-8");
        plan.files.push({ path: name, versions: places.length, content: Buffer.from(replaced(text, places)), before: digest(bytes) });
      } catch (error) {
        if (!(error instanceof Unsafe)) throw error;
        unresolved("ER-14", `${name.normalize("NFC")} cannot be changed safely: ${error.message}`);
      }
    }
    if (!plan.files.length || plan.unresolved.length) return plan;
    const before = model();
    for (const { path, content } of plan.files) writeFileSync(join(snapshot, path), content);
    const after = model();
    plan.links = redirected(before, after);
    plan.findings = addedFindings(before.report.results, after.report.results, []);
    for (const { path, rule_id, message: text, severity, expansion } of plan.findings) {
      if (severity !== "error") continue;
      const link = expansion === undefined ? undefined : plan.links.find((link) => link.path === path && link.expansion === expansion);
      unresolved(rule_id, `${path}: ${text}${link ? adviceFor(link, before, after) : ""}`);
    }
    return plan;
  });
}

/** Write a plan with nothing unresolved, all or nothing (ER-14). */
export function applyUpgrade(collectionRoot: string, plan: UpgradePlan): void {
  const { state } = plan;
  if (plan.unresolved.length || !state) throw new EditError("ER-14", "The upgrade plan has unresolved issues");
  if (!plan.files.length) return;
  try {
    writeFiles(collectionRoot, {
      files: plan.files.map(({ path, content, before }) => ({ path, content, before })),
      removed: [],
      check: () => refuseChanged(state, collectionState(diskFiles(collectionRoot))),
    });
  } catch (error) {
    throw new EditError("ER-14", messageOf(error), { cause: error });
  }
}
