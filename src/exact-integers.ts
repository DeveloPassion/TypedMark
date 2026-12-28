import { isAlias, isNode, isScalar, parseDocument, visit, type Document, type Scalar } from "yaml";
import { digitsOf } from "./canonical";
import { equalValues, holdsItself, withoutCycles } from "./cycles";
import { InputError } from "./errors";
import { exactData, largeInteger } from "./exact-reading";
import { isMapping, type FieldDefinition } from "./field-values";
import { deepYaml } from "./nesting";

/** An integer in JSON, which has no type for a large one: a text when a number would write it with other digits. */
export const inJson = (integer: bigint): number | string => (String(Number(integer)) === String(integer) ? Number(integer) : String(integer));

/** Whether a decimal has digits that this tool does not keep. An integer such as `9007199254740993.0` keeps them as a bigint. */
const losesDigits = (scalar: Scalar) => changesDigits(scalar) && largeInteger(scalar) === undefined;
const changesDigits = ({ value, source = "" }: Scalar) =>
  typeof value === "number" && /^[-+.0-9e]+$/iu.test(source) && /[.e]/iu.test(source) && digitsOf(String(value)) !== digitsOf(source);

/** Whether a text can have a number that this tool reads with other digits: a long one, or a large exponent. */
export const mayLoseDigits = (text: string): boolean => /(?:\d\.?){16}|0x[\da-f]{14}|\de[-+]?\d{3}/iu.test(text);

/** The data of a YAML document, with a text for each number that this tool reads with other digits. */
export function digitTexts(document: Document): unknown {
  const exact = document.clone() as Document;
  visit(exact, {
    Scalar(_, node) {
      if (losesDigits(node)) {
        node.value = node.source;
        return;
      }
      const integer = largeInteger(node);
      if (integer !== undefined) node.value = inJson(integer);
    },
  });
  return exact.toJS({ maxAliasCount: -1 });
}

/** A value that this tool completed, with the parts that did not change as `texts` has them. `read` is the value before that. */
export function withTexts(value: unknown, read: unknown, texts: unknown): unknown {
  if (equalValues(value, read)) return texts;
  if (Array.isArray(value) && Array.isArray(read) && Array.isArray(texts)) return value.map((item, index) => withTexts(item, read[index], texts[index]));
  if (!isMapping(value) || !isMapping(read) || !isMapping(texts)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, Object.hasOwn(read, key) ? withTexts(item, read[key], texts[key]) : item]));
}

/** The first decimal of a document, or of one key of it, that this tool cannot write with each of its digits. */
export function inexactDecimal(document: Document, key?: string): string | undefined {
  const node = key === undefined ? document.contents : document.get(key, true);
  const seen = new Set<unknown>();
  let found: string | undefined;
  const look = (part: unknown): void => {
    if (!isNode(part) || seen.has(part)) return;
    seen.add(part);
    visit(part, {
      Alias: (_, alias) => look(alias.resolve(document)),
      Scalar: (_, scalar) => void (losesDigits(scalar) && (found ??= scalar.source)),
    });
  };
  look(isAlias(node) ? node.resolve(document) : node);
  return found;
}

const YAML = { version: "1.2", schema: "core" } as const;

/**
 * The value of a field as a caller types it: YAML 1.2 of the Core schema. A number keeps all of
 * its digits, or the text is refused. A field for text or for a link takes the characters as
 * they are, because there a colon, a bracket, or a `#` is part of the text (#107).
 */
export function parseValue(text: string, definition?: FieldDefinition): unknown {
  if (definition?.type === "text" || definition?.type === "link") return parseText(text);
  const deep = deepYaml(text, 1);
  if (deep) throw new InputError(deep);
  const document = parseDocument(text, YAML);
  const [error] = document.errors;
  if (error) throw new InputError(error.message.split("\n")[0]!.replace(/ at line \d+, column \d+:$/u, ""));
  visit(document, {
    Alias(_, alias) {
      if (!alias.resolve(document)) throw new InputError(`Unresolved alias (the anchor must be set before the alias): ${alias.source}`);
    },
  });
  const decimal = inexactDecimal(document);
  if (decimal !== undefined) throw new InputError(`the number ${decimal} would lose precision`);
  const value = exactData(document);
  if (holdsItself(value)) throw new InputError("the value holds itself, and this tool cannot write that");
  return value;
}

/**
 * The value of a field whose type is not known: the one that the characters give both as a text
 * and as YAML. Undefined when the two differ, because then only the type tells which one is meant.
 * A text that is no YAML is refused, as for each other field.
 */
export function parseUntyped(text: string): string | null | undefined {
  const value = parseText(text);
  return parseValue(text) === value ? value : undefined;
}

/** The text without the white space around it that YAML removes. A no-break space is a character of the text. */
const trimmed = (text: string) => text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/gu, "");

/** Only nothing, null, and a text in quotes or in a block have their YAML meaning. A comment behind one makes it a text too. */
function parseText(text: string): string | null {
  const plain = trimmed(text);
  if (/^(?:~|null|Null|NULL)?$/u.test(plain)) return null;
  const { contents, errors } = parseDocument(text, YAML);
  if (errors.length || !isScalar(contents) || typeof contents.value !== "string") return plain;
  const [start, end] = contents.range!;
  const marked = /^(?:"|'|[|>].*\n)/u.test(text.slice(start));
  return marked && !trimmed(text.slice(0, start)) && !trimmed(text.slice(end)) ? contents.value : plain;
}

/** The names of the columns where `inJson` gives a text for a number in one of the rows, each once and in the order of the columns. */
export function columnsAsText(rows: ReadonlyArray<Record<string, unknown>>): string[] {
  const asText = (value: unknown): boolean =>
    typeof value === "bigint" ? typeof inJson(value) === "string" : value !== null && typeof value === "object" && Object.values(value).some(asText);
  const found = new Set(rows.flatMap((row) => Object.keys(row).filter((column) => asText(withoutCycles(row[column])))));
  return [...new Set(rows.flatMap((row) => Object.keys(row)))].filter((column) => found.has(column));
}
/** An answer with the columns that have a text for a number, because such a text looks the same as a text of the file. */
export function withColumnsAsText<T extends object>(answer: T, rows: ReadonlyArray<Record<string, unknown>>): T & { numbers_as_text?: string[] } {
  const columns = columnsAsText(rows);
  return columns.length ? { ...answer, numbers_as_text: columns } : answer;
}

/** An answer as JSON, with `inJson` for a large integer. A value that holds itself has no end there. */
export const answerJson = (value: unknown, indent?: number): string =>
  JSON.stringify(withoutCycles(value), (_, item) => (typeof item === "bigint" ? inJson(item) : item), indent);
