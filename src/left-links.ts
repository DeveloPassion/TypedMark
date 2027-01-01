import { isScalar, parseDocument, visit } from "yaml";
import { lineStart, parseBodyRegions } from "./body-regions";
import { textOf } from "./bytes";
import type { CollectionFiles } from "./collection-files";
import type { CollectionModel, CollectionNote, ManagedNote } from "./collection-model";
import { digestOfText } from "./digest";
import type { EditPlan } from "./edits";
import type { ExpansionLink } from "./expansion-links";
import {
  admittedBy,
  type BodyLinkInspection,
  inspectBodyLinks,
  NoteLinkError,
  type ParsedNoteLink,
  parseNoteLink,
  resolveNoteLink,
  storedLinks,
} from "./note-links";
import { dirname, join } from "./posix-path";
import type { ValidationResult } from "./types";
import { linksOf } from "./writer-values";
import { YAML } from "./yaml-options";

/** A link whose note goes away. It stays as its author wrote it (ER-36). */
export interface LeftLink {
  /** The note that holds the link, by its place before the deletion. */
  path: string;
  link: string;
  /** The field that stores it. */
  field?: string;
  /** The type whose field has the link as its default value. `path` is then one note that does not store the field. */
  type?: string;
  /** The line in the file as it is now, from 1, for a link in the body, in a marker, or in frontmatter that cannot be read. */
  line?: number;
  /** The expansion whose start marker has the link. */
  expansion?: string;
  /** What the link reaches after the deletion, by its place there; null for nothing. */
  after: string | null;
  /** Why it reaches nothing then, when it can mean several files. */
  problem?: string;
}
export interface LeftLinks {
  /** Each link to the note that stays (ER-37). */
  links: LeftLink[];
  /** Links that reached nothing, because their name stood for several files, and that reach one without the deleted note. Nobody has to accept them. */
  nowReach: LeftLink[];
  /** The name of the list: the text of the note, the links, the files that stay in its folder, and the files that name it. Absent when nothing stays. */
  accept?: string;
}
/** A link with the expansion whose text has it. That text can be made again in the same write. */
export type LinkInRegion = LeftLink & { region?: string };

type Found = Pick<LeftLink, "after" | "problem">;
/** What a link reaches. A name that no note of an admitted type has still opens another note for a reader that does not know the field. */
function find(model: CollectionModel, source: string, link: ParsedNoteLink, targets?: string[]): Found {
  try {
    let found = resolveNoteLink(link, source, model, admittedBy(model, targets));
    if (targets && found.kind === "unresolved") found = resolveNoteLink(link, source, model);
    return { after: found.kind === "unresolved" ? null : found.path };
  } catch (error) {
    if (!(error instanceof NoteLinkError)) throw error;
    return { after: null, problem: error.message };
  }
}

/**
 * Whether a link that the format does not resolve opens the note in a program such as Obsidian. Such a program ignores the case of letters, takes the
 * end of a path for the whole one, and knows the aliases of a note without a type. A link that can mean several files is not one of these.
 */
export type OpensByName = (link: ParsedNoteLink, source: string) => boolean;
export function openedByName(model: CollectionModel, gone: string): OpensByName {
  const spelled = (text: string) => text.trim().normalize("NFC").toLowerCase();
  const own = spelled(gone).replace(/\.md$/u, "");
  const given: unknown = (model.notes.find(({ path }) => path === gone) ?? model.documents.find(({ path }) => path === gone))?.stored.aliases;
  const aliases = new Set((Array.isArray(given) ? given : [given]).flatMap((alias) => (typeof alias === "string" ? [spelled(alias)] : [])));
  return (link, source) => {
    const target = spelled(link.target);
    const path = target.replace(/\.md$/u, "").replace(/^\/+/u, "");
    const isNamed = (link.form === "wikilink" && aliases.has(target)) || `/${own}`.endsWith(`/${path}`) || join(spelled(dirname(source)), path) === own;
    if (!path || !isNamed) return false;
    const { after, problem } = find(model, source, link);
    return after === null && problem === undefined;
  };
}

interface Source {
  model: CollectionModel;
  after: CollectionModel;
  /** The note that goes away. */
  gone: string;
  note: CollectionNote;
  /** The place of the note after the change. */
  place: string;
  managed?: ManagedNote;
  /** The fields that the change writes, with their new values. */
  changes: Record<string, unknown>;
  /** The lines of frontmatter that cannot be read. */
  front: readonly string[];
  body: string;
  /** The text above the body. */
  above: string;
  links: BodyLinkInspection["links"];
  markers: readonly ExpansionLink[];
  opens: OpensByName;
}
const linesIn = (text: string): number => text.match(/\r\n|\r|\n/gu)?.length ?? 0;

/**
 * The links behind the colon of a definition such as `[^1]: [[Note]]`. CommonMark keeps no text of it, so no reader of links sees it,
 * but it is text of the body outside code (NL-34), and Obsidian opens it.
 */
const inDefinitions = (body: string, known: BodyLinkInspection["links"]): BodyLinkInspection["links"] => {
  const plain = body.replace(/^((?:[ \t>*+-]|\d{1,9}[.)])*\[(?:\\.|[^\]\\\r\n])+\]):/gmu, "$1 ");
  if (plain === body) return [];
  const starts = new Set(known.map(({ source }) => source.start));
  return inspectBodyLinks(plain).links.filter(({ source }) => !starts.has(source.start));
};

/** The links of one note that reach the note which goes away, and those that reach a file only without it. `byName` is set when it has a link that only another program opens. */
export function leftLinks(source: Source): { links: LinkInRegion[]; byName: boolean } {
  const { model, after, gone, note, place, managed, changes, front, body, above, links, markers, opens } = source;
  const { path } = note;
  let byName = false;
  const look = (link: ParsedNoteLink, at: Omit<LinkInRegion, "path" | "link" | "after" | "problem">, targets?: string[]): LinkInRegion[] => {
    if (!link.target) return [];
    byName ||= opens(link, path);
    const before = find(model, path, link, targets).after;
    if (before !== null && before !== gone) return [];
    const found = find(after, place, link, targets);
    return before === gone || found.after !== null ? [{ path, link: link.raw, ...at, ...found, ...(before === gone ? {} : { region: NEW }) }] : [];
  };
  const stored = { ...note.stored, ...changes };
  const fields = storedLinks(stored, managed?.fields).flatMap(({ link, field, targets }) => look(link, { field }, targets));
  // A default value is not stored, so it resolves without the targets of its field (FDR-163).
  const defaults = Object.entries(managed?.fields ?? {}).flatMap(([field, definition]) =>
    definition.default_value === undefined || Object.hasOwn(stored, field)
      ? []
      : storedLinks({ [field]: definition.default_value }).flatMap((found) => look(found.link, { field: found.field, type: managed!.noteType })),
  );
  const unread = front.flatMap((text, index) => inspectBodyLinks(text.trim()).links.flatMap((link) => look(link, { line: index + 2 })));
  const first = linesIn(above) + 1;
  const lineOf = (offset: number) => first + linesIn(body.slice(0, offset));
  const inMarkers = markers.flatMap(({ raw, start, descriptor }) => {
    const link = parseNoteLink(raw);
    return link ? look(link, { line: lineOf(start), expansion: String((descriptor as { id?: unknown }).id) }) : [];
  });
  const found = [...links, ...inDefinitions(body, links)].flatMap(({ source, ...link }) => look(link, { line: source.start }));
  const regions = found.length
    ? parseBodyRegions(body, "expansion").regions.map((region) => ({ ...region, id: (region.descriptor as { id?: unknown } | null)?.id }))
    : [];
  const inBody = found.map((link) => {
    const region = regions.find(({ line, endLine }) => lineStart(body, line) < link.line! && link.line! < lineStart(body, endLine))?.id;
    return { ...link, line: lineOf(link.line!), ...(link.region === undefined && typeof region === "string" ? { region } : {}) };
  });
  return { links: [...fields, ...defaults, ...unread, ...inMarkers, ...inBody], byName };
}
/** The mark of a link that reached nothing before. No expansion has this id. */
const NEW = "";

const order = ({ path, line = 0, field = "", type = "", link }: LeftLink) => [path, String(line).padStart(9, "0"), field, type, link].join("\0");
/** The list that a caller accepts, without the links in a text that the plan makes again, and with its name. */
export function listOf(
  gone: string,
  found: readonly LinkInRegion[],
  plan: Pick<EditPlan, "files" | "moves" | "read" | "refreshed" | "leftBehind" | "notRewritten">,
): LeftLinks {
  const places = new Map(plan.moves.map(({ from, to }) => [from, to]));
  const refreshed = new Set(plan.refreshed.flatMap(({ path, expansions }) => expansions.map((id) => JSON.stringify([path, id]))));
  /** Whether the link is gone with the old text of an expansion. The new text can have it again. */
  const isGone = ({ path, link, region }: LinkInRegion): boolean => {
    const place = places.get(path) ?? path;
    if (!region || !refreshed.has(JSON.stringify([place, region]))) return false;
    const text = plan.files.find((file) => file.path === place)!.content;
    const now = parseBodyRegions(text, "expansion").regions.find(({ descriptor }) => (descriptor as { id?: unknown } | null)?.id === region);
    return now !== undefined && !now.region.includes(link);
  };
  const defaults = new Set<string>();
  const kept = found
    .filter((link) => !isGone(link))
    .sort((one, other) => (order(one) < order(other) ? -1 : 1))
    .filter(({ path: _, ...link }) => {
      // The default value is the same for each note of the type.
      if (link.type === undefined) return true;
      const key = JSON.stringify(link);
      return !defaults.has(key) && defaults.add(key);
    });
  const plain = ({ region: _, ...link }: LinkInRegion): LeftLink => link;
  const links = kept.filter(({ region }) => region !== NEW).map(plain);
  const { leftBehind, notRewritten } = plan;
  return {
    links,
    nowReach: kept.filter(({ region }) => region === NEW).map(plain),
    ...(links.length || leftBehind.length || notRewritten.length
      ? { accept: digestOfText(JSON.stringify([gone, plan.read.get(gone), links, leftBehind, notRewritten])).slice(0, 16) }
      : {}),
  };
}

/** Whether a finding says only that a link on the list does not reach its note any more (ER-39). A missing relationship or a lost place is more than that. */
export function isAbout({ path, code, rule_id, field, expansion }: ValidationResult, link: LeftLink): boolean {
  if (path !== link.path || link.type !== undefined) return false;
  if (code === "invalid_expansion") return link.expansion !== undefined && expansion === link.expansion;
  return link.expansion === undefined && (code === "invalid_note_link" || rule_id === "FDR-160") && field === link.field;
}

/** The files of the metadata directory that name the note by a link or by its path: a template, a type, a view, or an automation. No rule is about such a name. */
export function artifactsNaming(files: CollectionFiles, model: CollectionModel, after: CollectionModel, gone: string, opens: OpensByName): string[] {
  const metadata = typeof model.config.metadata_directory === "string" ? model.config.metadata_directory : ".typedmark";
  const own = files.list("").find(({ name, kind }) => kind === "folder" && name.normalize("NFC") === metadata.normalize("NFC"))?.name;
  const visit = (folder: string): string[] =>
    files.list(folder).flatMap(({ name, kind }) => {
      const path = `${folder}/${name}`;
      if (kind === "folder") return visit(path);
      return kind === "file" && name.endsWith(".md") && names(textOf(files.read(path)), path) ? [path.normalize("NFC")] : [];
    });
  const reaches = (link: ParsedNoteLink, path: string) => find(model, path, link).after === gone && find(after, path, link).after !== gone;
  const names = (text: string, path: string) =>
    hasPath(text, gone) ||
    (text.includes("[") &&
      linksOf(text).some((raw) => {
        const link = parseNoteLink(raw);
        if (!link?.target) return false;
        // A template writes a relative link for the folder of its notes, and that one is not known here.
        const fromNote = { ...link, target: link.target.replace(/^(?:\.\.?\/)+/u, "") };
        return reaches(link, path) || opens(link, path) || (fromNote.target !== link.target && !!fromNote.target && opens(fromNote, path));
      }));
  return own === undefined ? [] : visit(own);
}

/** Whether a file has the path of the note as a value, as a view does that asks for it: `value: Tasks/A.md` in its frontmatter, or the same in JSON. */
function hasPath(given: string, path: string): boolean {
  const text = given.normalize("NFC");
  if (text.includes(JSON.stringify(path))) return true;
  const front = /^\uFEFF?---(?:\r\n|\r|\n)([\s\S]*?)^(?:---|\.\.\.)[ \t]*$/mu.exec(text)?.[1];
  if (front === undefined) return false;
  let found = false;
  visit(parseDocument(front, YAML), (_, node) => {
    if (!isScalar(node) || typeof node.value !== "string" || node.value.normalize("NFC") !== path) return undefined;
    found = true;
    return visit.BREAK;
  });
  return found;
}
