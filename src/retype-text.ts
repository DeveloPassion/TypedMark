import { isAlias, isMap, isNode, isScalar, visit } from "yaml";
import { sameData } from "./canonical";
import { holdsItself } from "./cycles";
import { bodyStart, editFrontmatter, editNestedScalar, EditError, frontmatterDocument, renameFrontmatterKeys, withFrontmatter } from "./edits";
import { inexactDecimal } from "./exact-integers";
import { parseMarkdown } from "./frontmatter";
import { eolOf } from "./starter-body";
import { nestedValue } from "./writer-values";

type Data = Record<string, unknown>;

export interface NewFields {
  /** What the note stores now. */
  stored: Data;
  /** What it stores after the change, all of it. */
  next: Data;
  /** The present name of each field of `next` that keeps its text, by its new name. */
  sources: ReadonlyMap<string, string>;
  /** Fields that go to the preservation block. */
  preserved: readonly string[];
  /** Fields with a value of the caller. */
  given: Data;
  /** Values inside objects that the write completes. */
  nested: ReadonlyArray<readonly string[]>;
  order: string[];
}

/**
 * The text of the note with the fields that it stores after a re-typing. Only the lines of a field that goes,
 * that comes, or that gets another value change (ER-1 to ER-5). A field that uses an anchor of such
 * lines gets its value written out.
 */
export function withFields(content: string, { stored, next, sources, preserved, given, nested, order }: NewFields): string {
  let text = withFrontmatter(content);
  const has = (data: Data, name: string) => Object.hasOwn(data, name);
  const kept = new Map(sources);
  const used = new Set(sources.values());
  // A new value can take the lines of an old one that has its name.
  for (const name of Object.keys(next)) if (!kept.has(name) && has(stored, name) && !used.has(name)) kept.set(name, name);
  const names = new Map([...kept].map(([to, from]) => [from, to]));
  const inside = nested.filter(([name]) => kept.has(name!));
  for (const path of inside) text = editNestedScalar(text, [kept.get(path[0]!)!, ...path.slice(1)], nestedValue(next, path)) ?? text;
  const now = parseMarkdown(text).data;
  const changes: Data = Object.create(null);
  for (const name of Object.keys(now)) {
    const to = names.get(name);
    if (to === undefined) changes[name] = undefined;
    else if (!sameData(now[name], next[to])) changes[name] = next[to];
  }
  const written = new Set(preserved);
  for (const [name, value] of Object.entries(changes)) if (value !== null && typeof value === "object" && !has(given, names.get(name)!)) written.add(name);
  const anchors = usedAnchors(text);
  for (let size = -1; size !== written.size; ) {
    size = written.size;
    for (const [name, owners] of anchors)
      if (!has(changes, name) && [...owners].some((owner) => has(changes, owner))) {
        changes[name] = now[name];
        written.add(name);
      }
  }
  const document = frontmatterDocument(text);
  for (const name of written) {
    const decimal = inexactDecimal(document, name);
    if (decimal !== undefined) throw new EditError("RT-3", `${name} must be written again, and the number ${decimal} would lose digits`);
    if (holdsItself(now[name])) throw new EditError("RT-3", `${name} must be written again, and this tool cannot do that, because its value holds itself`);
  }
  if (Object.keys(changes).length) text = editFrontmatter(text, changes);
  const renamed = new Map([...names].filter(([from, to]) => from !== to));
  if (renamed.size) text = renameFrontmatterKeys(text, renamed);
  const added = Object.fromEntries(Object.entries(next).filter(([name]) => !kept.has(name)));
  if (Object.keys(added).length) text = editFrontmatter(text, added, order);
  // A key in a form that the editor does not know would stay, or be there two times.
  if (!sameData(parseMarkdown(text).data, next)) throw new EditError("ER-1", "The frontmatter has a form that this tool cannot change in place");
  return text;
}

/** For each field with an alias, the fields that have the anchors. */
function usedAnchors(text: string): Map<string, Set<string>> {
  const used = new Map<string, Set<string>>();
  const { contents } = frontmatterDocument(text);
  if (!isMap(contents)) return used;
  const anchors = new Map<string, string>();
  for (const pair of contents.items) {
    const name = isScalar(pair.key) ? String(pair.key.value) : "";
    const owners = new Set<string>();
    if (isNode(pair.value))
      visit(pair.value, (_, node) => {
        if (isAlias(node)) owners.add(anchors.get(node.source) ?? name);
        else if (isNode(node) && node.anchor) anchors.set(node.anchor, name);
      });
    used.set(name, owners);
  }
  return used;
}

const blank = (line: string) => /^[ \t\r\n]*$/u.test(line);
/** The lines of a text, each with its end. */
export const linesOf = (text: string): string[] => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];

/** The text without some lines of its body, which count from 1. The empty lines above lines that go from its end go too. */
export function withoutLines(text: string, removed: ReadonlySet<number>): string {
  if (!removed.size) return text;
  const start = bodyStart(text);
  const lines = linesOf(text.slice(start));
  const kept = lines.filter((_, index) => !removed.has(index + 1));
  const last = Math.max(...removed);
  if (lines.slice(last).every(blank) && !kept.every(blank)) while (blank(kept.at(-1)!)) kept.pop();
  return text.slice(0, start) + kept.join("");
}

/** The text with one more part at its end, behind an empty line when the body has text. The part gets the line end of the note. */
export function withPart(text: string, part: string): string {
  const eol = eolOf(text);
  const last = linesOf(text.slice(bodyStart(text))).at(-1);
  const open = /[\r\n]$/u.test(text) ? "" : eol;
  return `${text}${open}${last === undefined || blank(last) ? "" : eol}${part.replaceAll(/\r\n|\r|\n/gu, eol)}`;
}
