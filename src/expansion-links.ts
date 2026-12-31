import { lineStart, parseBodyRegions } from "./body-regions";
import { equalParts } from "./cycles";
import { parseJson } from "./exact-reading";
import { markdownBlockSources } from "./markdown-block-sources";
import { ofBody } from "./note-cache";
import { inspectBodyLinks } from "./note-links";

/** The link in the `note` key of a `note_field` source, with the place of its start marker in the body. */
export interface ExpansionLink {
  raw: string;
  start: number;
  /** The start marker without its line end. */
  marker: string;
  descriptor: Descriptor;
}
type Descriptor = { source: { kind: "note_field"; note: string } };

/** The links of the expansions in a body, of each mode. A marker in a code block is none (ER-49). */
export const expansionLinksOf = ofBody(expansionLinks);
function expansionLinks(body: string): ExpansionLink[] {
  return parseBodyRegions(body, "expansion").starts.flatMap(({ line, descriptor }) => {
    const { source } = (descriptor ?? {}) as { source?: { kind?: unknown; note?: unknown } | null };
    if (source?.kind !== "note_field" || typeof source.note !== "string") return [];
    const start = lineStart(body, line);
    return [{ raw: source.note, start, marker: /[^\r\n]*/uy.exec(body.slice(start))![0], descriptor: descriptor as Descriptor }];
  });
}

/**
 * A text that starts an expansion for the eye. It is no marker in a list item, in a quote, or with two hyphens beside each
 * other (RHT-97, RHT-175), and none behind the box of a task item or in a cell of a table.
 */
const START = /(?:^ {0,3}|^\[[^\]\n]\][ \t]+|\|[ \t]*)<!-- typedmark:expansion (\{.*?\}) -->(?=[ \t]*(?:\||$))/gmu;
/**
 * The links in the markers of a body that no writer changes (ER-49): those in the text of `render.item`, and the link of
 * a `note_field` source in a text that is no marker, although it looks like one. An example in a code block is none.
 */
export const keptExpansionLinksOf = ofBody((body: string): string[] => {
  if (!body.includes("typedmark:expansion")) return [];
  const { starts } = parseBodyRegions(body, "expansion");
  const markers = new Set(starts.map(({ line }) => lineStart(body, line)));
  const texts = (descriptor: unknown): string[] => {
    const item = (descriptor as { render?: { item?: unknown } | null } | null)?.render?.item;
    return typeof item === "string" ? inspectBodyLinks(item).links.map(({ raw }) => raw) : [];
  };
  const others = markdownBlockSources(body).flatMap(({ text, offsets }) =>
    [...text.matchAll(START)].flatMap(({ 0: found, 1: json, index }) => {
      const start = offsets[index + found.indexOf("<!--")]!;
      // A cell of a table has a backslash before each `|` of its text, which JSON does not know. A marker below a list item can have the spaces of that item before it.
      if (markers.has(Math.max(body.lastIndexOf("\n", start), body.lastIndexOf("\r", start)) + 1)) return [];
      try {
        const descriptor = parseJson(found.startsWith("|") ? json!.replaceAll("\\|", "|") : json!) as Descriptor | null;
        const note = descriptor?.source?.kind === "note_field" ? descriptor.source.note : undefined;
        return [...(typeof note === "string" ? [note] : []), ...texts(descriptor)];
      } catch {
        return [];
      }
    }),
  );
  return [...starts.flatMap(({ descriptor }) => texts(descriptor)), ...others];
});

const STRING = /"(?:[^"\\]|\\.)*"/gu;
/** One character of a JSON string, in the form that its author gave it. */
const CHARACTER = /\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\.|./gsu;

/** The start marker with another link, and the rest as its author wrote it. Undefined when the marker would say something else too. */
export function withExpansionLink({ raw, marker, descriptor }: ExpansionLink, next: string): string | undefined {
  const wanted = { ...descriptor, source: { ...descriptor.source, note: next } };
  for (const { 0: text, index } of marker.matchAll(STRING)) {
    if (JSON.parse(text) !== raw) continue;
    const changed = marker.slice(0, index) + withText(text, next) + marker.slice(index + text.length);
    // Another key can have the same text, so the marker is read again.
    const [own] = expansionLinks(changed);
    if (own && equalParts(own.descriptor, wanted)) return changed;
  }
  return undefined;
}

/** A JSON string with another text. Each character at its start and its end that stays keeps its form. */
function withText(string: string, text: string): string {
  const old = string.slice(1, -1).match(CHARACTER) ?? [];
  const next = [...text];
  const stays = (one: number, other: number) =>
    one >= 0 && other >= 0 && one < old.length && other < next.length && JSON.parse(`"${old[one]}"`) === next[other];
  let head = 0;
  while (stays(head, head)) head++;
  let tail = 0;
  while (Math.min(old.length, next.length) - tail > head && stays(old.length - tail - 1, next.length - tail - 1)) tail++;
  const middle = next.slice(head, next.length - tail).map((character) => JSON.stringify(character).slice(1, -1));
  const parts = [...old.slice(0, head), ...middle, ...old.slice(old.length - tail)];
  // A comment ends at `-->`, so a marker cannot have two hyphens beside each other (RHT-175).
  return `"${parts.map((part, index) => (part === "-" && parts[index - 1] === "-" ? "\\u002d" : part)).join("")}"`;
}
