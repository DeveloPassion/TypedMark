import { isAlias, isNode, isScalar, parseDocument, visit, type Document, type Scalar } from "yaml";
import { digitsOf } from "./canonical";
import { equalValues, holdsItself, withoutCycles } from "./cycles";
import { InputError } from "./errors";
import { isMapping, type FieldDefinition } from "./field-values";
import { deepYaml } from "./nesting";

/**
 * The data of a YAML document, with a bigint for each integer that a number would write with
 * other digits. The rest of this tool reads such an integer as a rounded number (#101).
 */
export function exactData(document: Document): unknown {
  const exact = document.clone() as Document;
  visit(exact, {
    Scalar(_, node) {
      const integer = largeInteger(node);
      if (integer !== undefined) node.value = integer;
    },
  });
  return exact.toJS({ maxAliasCount: -1 });
}

/** The integer of a scalar when a number would write it with other digits. */
function largeInteger({ value, source = "" }: Scalar): bigint | undefined {
  if (typeof value !== "number" || !/^(?:[-+]?[0-9]+|0x[0-9a-f]+|0o[0-7]+)$/iu.test(source)) return undefined;
  const integer = BigInt(source);
  return String(integer) === String(value) ? undefined : integer;
}

/** Whether a decimal has digits that a number does not keep. */
const losesDigits = ({ value, source = "" }: Scalar) =>
  typeof value === "number" && /^[-+.0-9e]+$/iu.test(source) && /[.e]/iu.test(source) && digitsOf(String(value)) !== digitsOf(source);

/** Whether a text can have a number that this tool reads with other digits: a long one, or a large exponent. */
export const mayLoseDigits = (text: string): boolean => /(?:\d\.?){16}|0x[\da-f]{14}|\de[-+]?\d{3}/iu.test(text);

/** The data of a YAML document, with a text for each number that this tool reads with other digits. */
export function digitTexts(document: Document): unknown {
  const exact = document.clone() as Document;
  visit(exact, {
    Scalar(_, node) {
      const integer = largeInteger(node);
      if (integer !== undefined) node.value = String(integer);
      else if (losesDigits(node)) node.value = node.source;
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

/** The integers of a value that this tool reads as another number. */
export function largeIntegers(value: unknown): bigint[] {
  if (typeof value === "bigint") return String(Number(value)) === String(value) ? [] : [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(largeIntegers) : [];
}

/** The value as this tool reads it from a note. */
export function asRead(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(asRead);
  return isMapping(value) ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, asRead(child)])) : value;
}

/**
 * A value that this tool read from a note and changed, with the digits that its integers have in
 * the note. `source` is the exact value there. Undefined when one of them has no place any more.
 */
export function withDigits(value: unknown, source: unknown): { value: unknown } | undefined {
  const given = largeIntegers(source);
  if (!given.length) return { value };
  const restore = (part: unknown, from: unknown): unknown => {
    if (typeof from === "bigint") return Object.is(part, Number(from)) ? from : part;
    if (Array.isArray(part) && Array.isArray(from)) {
      // A list that got or lost an item: the others are found by what they are.
      const same = part.length === from.length;
      const left = from.map((item) => [JSON.stringify(asRead(item)), item] as const);
      const take = (item: unknown) => {
        const index = left.findIndex(([text]) => text === JSON.stringify(item));
        return index < 0 ? undefined : left.splice(index, 1)[0]![1];
      };
      return part.map((item, index) => restore(item, same ? from[index] : take(item)));
    }
    if (!isMapping(part) || !isMapping(from)) return part;
    return Object.fromEntries(Object.entries(part).map(([key, child]) => [key, restore(child, Object.hasOwn(from, key) ? from[key] : undefined)]));
  };
  const restored = restore(value, source);
  return largeIntegers(restored).length === given.length ? { value: restored } : undefined;
}

/** An answer as JSON. JSON has no type for a large integer, so one that a number would write with other digits is text. A value that holds itself has no end there. */
export const answerJson = (value: unknown, indent?: number): string =>
  JSON.stringify(
    withoutCycles(value),
    (_, item) => (typeof item !== "bigint" ? item : Number.isSafeInteger(Number(item)) ? Number(item) : String(item)),
    indent,
  );

/** A value as JSON, with each digit of its integers. */
export const exactJson = (value: unknown): string =>
  JSON.stringify(value, (_, item) => (typeof item === "bigint" ? `\u0000${item}` : item)).replace(/"\\u0000(-?[0-9]+)"/gu, "$1");

/** How a path, a definition, or an expression shows an integer that was read as another number. */
export const roundedForms = (integer: bigint): string[] => {
  const form = String(Number(integer));
  return [form, form.replace("e+", "e")];
};
