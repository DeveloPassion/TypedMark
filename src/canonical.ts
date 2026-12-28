import { isDeepStrictEqual } from "node:util";
import { isAlias, isMap, isScalar, isSeq, type Document } from "yaml";
import { InputError } from "./errors";
import { parseMarkdownWithNodes } from "./frontmatter";
import { compareUnicodeCodePoints } from "./order";

export type Data = Record<string, any>;
export const isData = (value: unknown): value is Data => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * How a mapping orders its keys (SCE-79 to SCE-82): field definitions keep the
 * order of their fields at every level, everything else is sorted.
 */
type Shape = "schema" | "definitions" | "definition" | "sorted";
const childShape = (shape: Shape, key: string): Shape => {
  if (shape === "schema") return key === "frontmatter" ? "definitions" : "sorted";
  if (shape === "definitions") return "definition";
  if (shape === "definition") return key === "fields" ? "definitions" : key === "items" ? "definition" : "sorted";
  return "sorted";
};

/** The significant digits of a decimal, without its exponent. */
export const digitsOf = (number: string) =>
  number
    .replace(/[eE].*$/u, "")
    .replace(/[^0-9]/gu, "")
    .replace(/^0+|0+$/gu, "");

/** Frontmatter as plain values: aliases expanded, integers exact, explicit tags refused (SCE-77, SCE-85). */
export function plainData(document: Document | null): Data {
  const open = new Set<unknown>();
  const convert = (node: unknown): unknown => {
    if (isAlias(node)) return convert(node.resolve(document!));
    if (isScalar(node)) {
      if (node.tag) throw new InputError(`explicit tag ${node.tag}`);
      const digits = typeof node.value === "number" && /^([-+]?)([0-9]+|0x[0-9a-fA-F]+|0o[0-7]+)$/u.exec(node.source ?? "");
      if (digits) return digits[1] === "-" ? -BigInt(digits[2]!) : BigInt(digits[2]!);
      if (typeof node.value === "number" && Number(node.value) === 0) return 0;
      if (typeof node.value === "number" && !/^[-+]?\.(?:inf|nan)$/iu.test(node.source ?? "") && digitsOf(String(node.value)) !== digitsOf(node.source ?? ""))
        throw new InputError(`the number ${node.source}, which would lose precision`);
      return node.value;
    }
    if (!isMap(node) && !isSeq(node)) return null;
    if (node.tag) throw new InputError(`explicit tag ${node.tag}`);
    if (open.has(node)) throw new InputError("an alias that contains itself");
    open.add(node);
    let result: unknown;
    if (isSeq(node)) result = node.items.map(convert);
    else {
      const mapping: Data = Object.create(null);
      for (const pair of node.items) {
        const key = convert(pair.key);
        if (typeof key !== "string") throw new InputError("a non-string mapping key");
        mapping[key] = convert(pair.value);
      }
      result = mapping;
    }
    open.delete(node);
    return result;
  };
  return document?.contents ? (convert(document.contents) as Data) : Object.create(null);
}

/** Characters that need an escape (SCE-169). */
const ESCAPED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/u;
/** Plain text that the Core schema reads as another type, or that ends or splits a plain scalar. */
const AMBIGUOUS =
  /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$|^\.\.\.$|^\.\.\. |^ | $|:(?: |$)| #/u;

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "number")
    return Number.isNaN(value) ? ".nan" : Number.isFinite(value) ? String(value === 0 ? 0 : value).replace("e+", "e") : value > 0 ? ".inf" : "-.inf";
  const text = String(value);
  if (!text.isWellFormed()) throw new InputError("an unpaired surrogate");
  if (text && !/^[-?:,[\]{}#&*!|>'"%@`]/u.test(text) && !ESCAPED.test(text) && !AMBIGUOUS.test(text)) return text;
  return JSON.stringify(text).replace(
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function lines(value: Data | unknown[], shape: Shape): string[] {
  const nested = (child: unknown, prefix: string, childOf: Shape, inline: boolean): string[] => {
    if (!isData(child) && !Array.isArray(child)) return [`${prefix} ${scalar(child)}`];
    // Block style has no empty collection.
    if (!Object.keys(child).length) return [`${prefix} ${Array.isArray(child) ? "[]" : "{}"}`];
    const inner = lines(child, childOf).map((line) => `  ${line}`);
    return inline ? [`${prefix} ${inner[0]!.slice(2)}`, ...inner.slice(1)] : [prefix, ...inner];
  };
  if (Array.isArray(value)) return value.flatMap((item) => nested(item, "-", shape, true));
  const keys = Object.keys(value);
  if (shape !== "definitions") keys.sort(compareUnicodeCodePoints);
  return keys.flatMap((key) => nested(value[key], `${scalar(key)}:`, childShape(shape, key), false));
}

/** Canonical serialization of a governed artifact (SCE-74 to SCE-89, SCE-138 to SCE-140). */
export function canonicalArtifact(data: Data | undefined, body: string, kind: "schema" | "other" = "other"): string {
  const text = body
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+(?=\n|$)/gu, "")
    .replace(/\n+$/u, "");
  const frontmatter = data
    ? `---\n${lines(data, kind === "schema" ? "schema" : "sorted")
        .map((line) => `${line}\n`)
        .join("")}---\n`
    : "";
  const result = frontmatter + (text || !data ? `${text}\n` : "");
  // Trimmed text can become a delimiter, so prove that the file still says the same.
  const written = readArtifact(Buffer.from(result));
  if (!data !== !written.data || !isDeepStrictEqual(comparable(written.data), comparable(data)))
    throw new InputError("text that changes its meaning when written");
  return result;
}
export const sameData = (left: unknown, right: unknown): boolean => isDeepStrictEqual(comparable(left), comparable(right));
/** One representation per number, whatever its spelling was; undefined and null write the same. A value that holds itself does so here too. */
function comparable(value: unknown, known = new Map<unknown, unknown>()): unknown {
  if (known.has(value)) return known.get(value);
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    known.set(value, items);
    for (const item of value) items.push(comparable(item, known));
    return items;
  }
  if (isData(value)) {
    // Not a Map: the comparison of Maps that hold themselves does not end. Without a prototype, `__proto__` is a key.
    const entries: Data = Object.create(null);
    known.set(value, entries);
    for (const key of Object.keys(value)) entries[key] = comparable(value[key], known);
    return entries;
  }
  // A number without a fraction or an exponent is written and read back as an integer (SCE-86).
  return typeof value === "number" && /^-?[0-9]+$/u.test(String(value)) ? BigInt(String(value)) : (value ?? null);
}

/** Read a governed artifact for canonical writing. */
export function readArtifact(content: Buffer): { data: Data | undefined; body: string } {
  const document = parseMarkdownWithNodes(content, { preserveBodyLineEndings: true });
  return { data: document.hasFrontmatter ? plainData(document.frontmatter) : undefined, body: document.body };
}
