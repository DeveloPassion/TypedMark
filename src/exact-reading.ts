import { visit, type Document, type Scalar } from "yaml";

/** What an integer is in this tool: a number up to 2^53, where a number has each integer, and a bigint above it. */
export type Integer = number | bigint;

export const integerOf = (integer: bigint): Integer => (Number.isSafeInteger(Number(integer)) ? Number(integer) : integer);

/** Whether a text can have an integer above 2^53. Most texts have none, and then they are read only once. */
const mayHoldLarge = (text: string): boolean => /\d{16}|0x[\da-f]{14}|0o[0-7]{18}/iu.test(text);

/** The integer of a YAML scalar when it is above 2^53. */
export function largeInteger({ value, source = "" }: Scalar): bigint | undefined {
  if (typeof value !== "number") return undefined;
  if (!/^(?:[-+]?[0-9]+|0x[0-9a-f]+|0o[0-7]+)$/iu.test(source)) return undefined;
  const integer = BigInt(source);
  return typeof integerOf(integer) === "bigint" ? integer : undefined;
}

/** The data of a YAML document with each digit of its integers. The document stays as it is. */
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

/** The data of the frontmatter that `text` has. The first reading also refuses a document whose aliases grow too much. */
export function dataOf(document: Document, text: string): unknown {
  const data: unknown = document.toJS();
  return mayHoldLarge(text) ? exactData(document) : data;
}

/** The data of a JSON text with each digit of its integers. It throws as JSON.parse does. */
export function parseJson(text: string): unknown {
  const data: unknown = JSON.parse(text);
  if (!mayHoldLarge(text)) return data;
  // The text is valid, so each token is a string, a number, or a sign. A letter before each string tells it apart from an integer.
  const marked = text.replace(/"(?:[^"\\]+|\\.)*"|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/gu, (token) => {
    if (token.startsWith('"')) return `"s${token.slice(1)}`;
    return /^-?\d+$/u.test(token) && typeof integerOf(BigInt(token)) === "bigint" ? `"n${token}"` : token;
  });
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
export const exactJson = (value: unknown): string =>
  JSON.stringify(value, (_, item) => (typeof item === "bigint" ? `\u0000${item}` : item)).replace(/"\\u0000(-?[0-9]+)"/gu, "$1");
