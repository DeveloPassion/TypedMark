import { isAlias, isNode, isScalar, parseDocument, visit, type Document, type Scalar } from "yaml";
import { digitsOf } from "./canonical";
import { isMapping, type FieldDefinition } from "./field-values";

/**
 * The data of a YAML document, with a bigint for each integer that a number would write with
 * other digits. The rest of this tool reads such an integer as a rounded number (#101).
 */
export function exactData(document: Document): unknown {
  const exact = document.clone() as Document;
  visit(exact, {
    Scalar(_, node) {
      if (typeof node.value !== "number" || !/^(?:[-+]?[0-9]+|0x[0-9a-f]+|0o[0-7]+)$/iu.test(node.source ?? "")) return;
      const integer = BigInt(node.source!);
      if (String(integer) !== String(node.value)) node.value = integer;
    },
  });
  return exact.toJS({ maxAliasCount: -1 });
}

/** Whether a decimal has digits that a number does not keep. */
const losesDigits = ({ value, source = "" }: Scalar) =>
  typeof value === "number" && /^[-+.0-9e]+$/iu.test(source) && /[.e]/iu.test(source) && digitsOf(String(value)) !== digitsOf(source);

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
  const document = parseDocument(text, YAML);
  const [error] = document.errors;
  if (error) throw new Error(error.message.split("\n")[0]!.replace(/ at line \d+, column \d+:$/u, ""));
  const decimal = inexactDecimal(document);
  if (decimal !== undefined) throw new Error(`the number ${decimal} would lose precision`);
  return exactData(document);
}

/** Only nothing, null, and a text in quotes or in a block have their YAML meaning. A comment behind one makes it a text too. */
function parseText(text: string): string | null {
  const plain = text.trim();
  if (/^(?:~|null|Null|NULL)?$/u.test(plain)) return null;
  const { contents, errors } = parseDocument(text, YAML);
  if (errors.length || !isScalar(contents) || typeof contents.value !== "string") return plain;
  const [start, end] = contents.range!;
  const marked = /^(?:"|'|[|>].*\n)/u.test(text.slice(start));
  return marked && !text.slice(0, start).trim() && !text.slice(end).trim() ? contents.value : plain;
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

/** A value as JSON, with each digit of its integers. */
export const exactJson = (value: unknown): string =>
  JSON.stringify(value, (_, item) => (typeof item === "bigint" ? `\u0000${item}` : item)).replace(/"\\u0000(-?[0-9]+)"/gu, "$1");

/** How a path, a definition, or an expression shows an integer that was read as another number. */
export const roundedForms = (integer: bigint): string[] => {
  const form = String(Number(integer));
  return [form, form.replace("e+", "e")];
};

/** Why a write of existing notes refuses the values: it would round these integers. */
export const roundingIssues = (values: Record<string, unknown> = {}): Array<{ rule: string; message: string }> =>
  Object.entries(values).flatMap(([field, value]) =>
    largeIntegers(value).map((integer) => ({
      rule: "ER-14",
      message: `${field}: ${integer} is above 2^53, and this tool would round it. Write it in the file`,
    })),
  );
