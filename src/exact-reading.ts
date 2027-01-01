import { visit, type Document, type Scalar } from "yaml";

/** What an integer is in this tool: a number up to 2^53, where a number has each integer, and a bigint above it. */
export type Integer = number | bigint;

export const integerOf = (integer: bigint): Integer => (Number.isSafeInteger(Number(integer)) ? Number(integer) : integer);

/** The integer that a decimal text such as `1.5e3` is, or undefined when it has a fraction. */
function integerIn(source: string): bigint | undefined {
  const parts = /^([-+]?)(\d*)\.?(\d*)(?:e([-+]?\d+))?$/iu.exec(source);
  if (!parts) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = parts;
  const all = whole + fraction;
  let end = all.length;
  while (all[end - 1] === "0") end--;
  const digits = all.slice(0, end);
  const zeros = Number(exponent) + whole.length - digits.length;
  if (zeros < 0) return digits ? undefined : 0n;
  const integer = BigInt(digits + "0".repeat(digits ? zeros : 0));
  return sign === "-" ? -integer : integer;
}

/**
 * An integer value with each digit. A decimal above 2^53, such as `1e23`, is a number, and stands for its shortest
 * text, which is the one that this tool writes. The binary value behind it has digits that nobody wrote.
 */
export const digitsOfInteger = (value: Integer): bigint =>
  typeof value === "bigint" ? value : Number.isSafeInteger(value) ? BigInt(value) : integerIn(String(value))!;

/** Whether a text can have an integer above 2^53. Most texts have none, and then they are read only once. */
const mayHoldLarge = (text: string): boolean => /(?:\d\.?){16}|0x[\da-f]{14}|0o[0-7]{18}/iu.test(text);

/** The integer that a text stands for when a number has no place for it. An integer with a fraction or an exponent, such as `9007199254740993.0`, counts only when a number changes its digits. */
function largeOf(source: string, value: number): bigint | undefined {
  if (/^(?:[-+]?[0-9]+|0x[0-9a-f]+|0o[0-7]+)$/iu.test(source)) {
    const integer = BigInt(source);
    return typeof integerOf(integer) === "bigint" ? integer : undefined;
  }
  // Without this limit, a short text such as 1e999999999 would become a very long integer.
  if (!Number.isInteger(value) || Number.isSafeInteger(value)) return undefined;
  const integer = integerIn(source);
  return integer === undefined || integer === digitsOfInteger(value) ? undefined : integer;
}

/** The integer of a YAML scalar when it is above 2^53. */
export const largeInteger = ({ value, source = "" }: Scalar): bigint | undefined => (typeof value === "number" ? largeOf(source, value) : undefined);

/** Gives each large integer of a YAML document as a bigint, also where the document is written again. */
export function withExactIntegers(document: Document): Document {
  visit(document, {
    Scalar(_, node) {
      const integer = largeInteger(node);
      if (integer !== undefined) node.value = integer;
    },
  });
  return document;
}

/** The data of a YAML document with each digit of its integers. The document itself does not change. */
export const exactData = (document: Document): unknown => withExactIntegers(document.clone() as Document).toJS({ maxAliasCount: -1 });

/** The data of the frontmatter that `text` has. The first reading also refuses a document whose aliases grow too much. */
export function dataOf(document: Document, text: string): unknown {
  const data: unknown = document.toJS();
  return mayHoldLarge(text) ? exactData(document) : data;
}

/** A valid JSON text with a letter before each string, and each large integer as a string with another letter. */
function markedJson(text: string): string {
  const parts: string[] = [];
  const numbers = (part: string) =>
    part.replace(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/giu, (token) => {
      const integer = largeOf(token, Number(token));
      return integer === undefined ? token : `"n${integer}"`;
    });
  // Not one regular expression for all of it: that one lost a part of a string with a million escapes.
  let at = 0;
  for (let start = text.indexOf('"'); start >= 0; start = text.indexOf('"', at)) {
    let end = start + 1;
    while (text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
    parts.push(numbers(text.slice(at, start)), '"s', text.slice(start + 1, end + 1));
    at = end + 1;
  }
  parts.push(numbers(text.slice(at)));
  return parts.join("");
}

/** The data of a JSON text with each digit of its integers. It throws as JSON.parse does. */
export function parseJson(text: string): unknown {
  const data: unknown = JSON.parse(text);
  if (!mayHoldLarge(text)) return data;
  const marked = markedJson(text);
  const root: unknown[] = [];
  // Without a recursion, because the depth of a file has no limit here.
  const pending: Array<{ from: object; to: object }> = [{ from: [JSON.parse(marked)], to: root }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { from, to } = next;
    for (const [key, child] of Object.entries(from)) {
      let value: unknown = child;
      if (typeof child === "string") value = child.startsWith("n") ? BigInt(child.slice(1)) : child.slice(1);
      else if (child !== null && typeof child === "object") pending.push({ from: child, to: (value = Array.isArray(child) ? [] : {}) as object });
      // A key such as `__proto__` stays a key.
      Object.defineProperty(to, Array.isArray(from) ? key : key.slice(1), { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return root[0];
}

/** A value as JSON, with each digit of its integers. */
export function exactJson(value: unknown, indent?: number): string {
  let large = false;
  const write = (mark: string) => JSON.stringify(value, (_, item) => (typeof item === "bigint" ? ((large = true), `${mark}${item}`) : item), indent);
  const plain = write("");
  if (!large) return plain;
  // A mark that no text of the value has.
  const length = 1 + (plain.match(/#+/gu) ?? []).reduce((most, run) => Math.max(most, run.length), 0);
  // The mark is not in the pattern, because Node refuses a pattern with some hundred thousand characters.
  return write("#".repeat(length)).replace(/"(#+)(-?[0-9]+)"/gu, (text, mark: string, digits: string) => (mark.length === length ? digits : text));
}
