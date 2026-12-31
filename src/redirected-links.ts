import type { CollectionModel } from "./collection-model";
import { expansionLinksOf } from "./expansion-links";
import { admittedBy, bodyLinksOf, NoteLinkError, type ParsedNoteLink, parseNoteLink, resolveNoteLink, storedLinks } from "./note-links";

/** A link that reaches another file after a change of the collection, although nobody changes the link. */
export interface RedirectedLink {
  /** The note that holds the link, by its place before the change. */
  path: string;
  link: string;
  /** The field that stores it, or the expansion whose start marker has it. */
  field?: string;
  /** The type whose field has the link as its default value. The path is then one note that does not store the field. */
  type?: string;
  expansion?: string;
  /** The file that it reaches before the change, and the one after it by its place there; null for none. */
  before: string | null;
  after: string | null;
  /** Why it reaches none after the change, when it can mean several files. */
  problem?: string;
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
/** What moves the notes after `after`, and the collection after it. */
interface Moved {
  model: CollectionModel;
  moves: ReadonlyArray<{ from: string; to: string }>;
}
const key = ({ path, link, field, type, expansion }: Place) => JSON.stringify([path, link, field, type, expansion]);

/**
 * The links that reach another file in `after`, where each note has the place that it has in `before`. A move that
 * comes then keeps each link that it rewrites (ER-10), so `moved` can only change what a link with the same text reaches.
 */
export function redirected(before: CollectionModel, after: CollectionModel, moved?: Moved): RedirectedLink[] {
  const [old, now] = [reachedLinks(before), reachedLinks(after)];
  const next = new Map(now.map((link) => [key(link), link]));
  const known = new Set(old.map(key));
  // A field with another name has the same value.
  const renamed = new Map(now.filter((link) => link.field !== undefined && !known.has(key(link))).map((link) => [key({ ...link, field: undefined }), link]));
  const places = new Map(moved?.moves.map(({ from, to }) => [from, to]));
  const mapped = (path: string | null) => (path === null ? null : (places.get(path) ?? path));
  const last = new Map(moved ? reachedLinks(moved.model).map((link) => [key(link), link]) : []);
  const found = new Map<string, RedirectedLink>();
  for (const { file, problem, ...place } of old) {
    const same = next.get(key(place)) ?? (place.field === undefined ? undefined : renamed.get(key({ ...place, field: undefined })));
    if (!same) continue;
    const now = last.get(key({ ...same, path: mapped(same.path)! })) ?? { file: mapped(same.file), problem: same.problem };
    // The text of a problem names files, and these can have another place now.
    if (mapped(file) === now.file && (problem === undefined) === (now.problem === undefined)) continue;
    const link = { ...place, before: file, after: now.file, ...(now.problem === undefined ? {} : { problem: now.problem }) };
    // A note often has one link several times, and a default value is the same for each note of the type.
    const one = JSON.stringify(place.type === undefined ? link : { ...link, path: undefined });
    if (!found.has(one)) found.set(one, link);
  }
  return [...found.values()];
}

const THEN = { upgrade: "upgrade", update: "update", addition: "add the system" };
/** What a person does about an expansion that would show another note: the path of the note that it shows now means the same in each line. */
export function adviceFor(
  { path, link, before: file, after: now }: RedirectedLink,
  change: "upgrade" | "update" | "addition",
  before: CollectionModel,
  after: CollectionModel,
): string {
  const says = `. Its link ${link} reaches ${now ?? "no single note"} after the ${change}`;
  if (file === null) return says;
  const stem = `${file.includes("/") ? "" : "/"}${file.replace(/\.md$/u, "")}`;
  const same = [`[[${stem}]]`, `[[${stem}.md]]`].find((raw) => {
    const parsed = parseNoteLink(raw);
    return parsed && [before, after].every((model) => reachedBy(model, path, parsed).file === file);
  });
  if (!same) return `${says}, and ${file} before it`;
  // In words, because the JSON of the command would show the backslash twice.
  const hyphens = same.includes("--") ? ". In a marker, each hyphen that follows another one is written as a backslash and u002d" : "";
  return `${says}. To keep ${file}, write ${same} in its start marker, and ${THEN[change]} then${hyphens}`;
}
