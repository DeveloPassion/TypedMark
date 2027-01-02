import { type Document, isMap, isScalar, isSeq, parseDocument } from "yaml";
import { equalValues } from "./cycles";
import { locate } from "./edits";
import { deepYaml } from "./nesting";
import { YAML } from "./yaml-options";

/*
 * Changes of single keys and values in a YAML text. Only the text of the key or value changes, so that comments,
 * quotes, order and line endings stay. What cannot change alone is refused, and nothing is written in another form.
 */

type Path = readonly (string | number)[];
/** A new text for the value at a path, or a new name for its last key. Each path is the one before all changes. */
export type YamlChange = { path: Path; value: string } | { path: Path; key: string };
/** A part of a text, and what stands there after the change. */
export interface Cut {
  start: number;
  end: number;
  text: string;
}
/** The reason why a text cannot change safely. */
export class UnsafeCut extends Error {}

type Data = Record<string | number, unknown>;
export const at = (data: unknown, path: Path): unknown =>
  path.reduce<unknown>((value, key) => (value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Data)[key] : undefined), data);

/** Where the text of a key or a value is in its document. Undefined for an alias: its anchor can change instead. */
function placeOf(document: Document, { path, ...change }: YamlChange, source: string): { start: number; end: number } | undefined {
  const inside = (node: unknown, key: string | number) => (isMap(node) || isSeq(node) ? node.get(key, true) : undefined);
  const parent = path.slice(0, -1).reduce<unknown>(inside, document.contents);
  const last = path.at(-1)!;
  const named = isMap(parent) ? parent.items.find(({ key }) => isScalar(key) && key.value === last)?.key : undefined;
  const node = "key" in change ? named : inside(parent, last);
  if (!isScalar(node) || !node.range) return undefined;
  const [start, end] = node.range;
  const text = source.slice(start, end);
  const quote = /^["']/u.test(text) ? 1 : 0;
  if (text.slice(quote, text.length - quote) !== node.value) throw new UnsafeCut(`${path.join(".")} is written in a form that this tool does not change`);
  return { start: start + quote, end: end - quote };
}

const read = (source: string): { document: Document; data: unknown } => {
  const deep = deepYaml(source);
  if (deep) throw new UnsafeCut(deep);
  const document = parseDocument(source, { ...YAML, intAsBigInt: true });
  if (document.errors.length) throw new UnsafeCut(document.errors[0]!.message.split("\n")[0]!);
  return { document, data: document.toJS({ maxAliasCount: -1 }) };
};

/** The data after the changes. Two names of one YAML node are one object here, as they are in the text. */
function changed(data: unknown, changes: readonly YamlChange[]): unknown {
  const result = structuredClone(data);
  const names = new Map<Data, Map<string, string>>();
  // Each path counts before the changes, so its object is looked up before a key changes.
  const places = changes.map((change) => ({ change, holder: at(result, change.path.slice(0, -1)) as Data, last: change.path.at(-1)! }));
  for (const { change, holder, last } of places)
    if ("value" in change) holder[last] = change.value;
    else names.set(holder, (names.get(holder) ?? new Map()).set(String(last), change.key));
  for (const [holder, renamed] of names) {
    const entries = Object.entries(holder);
    for (const [name] of entries) delete holder[name];
    for (const [name, value] of entries)
      Object.defineProperty(holder, renamed.get(name) ?? name, { value, enumerable: true, configurable: true, writable: true });
  }
  return result;
}

/**
 * The cuts that make the changes in a YAML text, in their order there, after a proof that they change nothing else:
 * the new text is read again. `changesOf` gets the data of the text.
 */
export function cutsIn(source: string, changesOf: (data: unknown) => readonly YamlChange[]): Cut[] {
  const { document, data } = read(source);
  const changes = changesOf(data);
  const names = () => [...new Set(changes.map(({ path }) => path.at(-1)))].join(", ");
  const missing = changes.find(({ path }) => at(data, path) === undefined);
  if (missing) throw new UnsafeCut(`${missing.path.join(".")} is not there`);
  const cuts = new Map<number, Cut>();
  for (const change of changes) {
    const place = placeOf(document, change, source);
    if (place) cuts.set(place.start, { ...place, text: "key" in change ? change.key : change.value });
  }
  const sorted = [...cuts.values()].sort((left, right) => left.start - right.start);
  if (!equalValues(read(withCuts(source, sorted)).data, changed(data, changes))) throw new UnsafeCut(`${names()} cannot change without another value`);
  return sorted;
}

/** A text after its cuts, which are in their order in the text. */
export const withCuts = (text: string, cuts: readonly Cut[]): string =>
  cuts.reduceRight((result, { start, end, text: next }) => result.slice(0, start) + next + result.slice(end), text);

/** From a place in lines that are joined with `\n` to the place in the file, whose lines can end in another way. */
const located = (lines: readonly string[], starts: readonly number[]) => (offset: number) => {
  let line = 0;
  let left = offset;
  while (left > lines[line]!.length) left -= lines[line++]!.length + 1;
  return starts[line]! + left;
};

/** The same cuts for the frontmatter of a file, as places in the whole text. A file without frontmatter has none. */
export function frontmatterCuts(text: string, changesOf: (data: unknown) => readonly YamlChange[]): Cut[] {
  const block = locate(text);
  if (!block) return [];
  const { split, lines } = block;
  const first = split.bom.length + 3 + split.eol.length;
  const starts = lines.map((_, index) => (index ? split.bom.length + lines[index - 1]!.end : first));
  const texts = lines.map((line) => line.text);
  const place = located(texts, starts);
  return cutsIn(texts.map((line) => `${line}\n`).join(""), changesOf).map(({ start, end, text: next }) => ({
    start: place(start),
    end: place(start) + (end - start),
    text: next,
  }));
}
