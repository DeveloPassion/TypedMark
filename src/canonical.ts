import { isAlias, isMap, isScalar, isSeq, type Document } from "yaml";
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

/** Frontmatter as plain values: aliases expanded, integers exact, explicit tags refused (SCE-77, SCE-85). */
export function plainData(document: Document | null): Data {
  const open = new Set<unknown>();
  const convert = (node: unknown): unknown => {
    if (isAlias(node)) return convert(node.resolve(document!));
    if (isScalar(node)) {
      if (node.tag) throw new Error(`explicit tag ${node.tag}`);
      const digits = typeof node.value === "number" && /^([-+]?)([0-9]+|0x[0-9a-fA-F]+|0o[0-7]+)$/u.exec(node.source ?? "");
      if (digits) return digits[1] === "-" ? -BigInt(digits[2]!) : BigInt(digits[2]!);
      return node.value;
    }
    if (!isMap(node) && !isSeq(node)) return null;
    if (node.tag) throw new Error(`explicit tag ${node.tag}`);
    if (open.has(node)) throw new Error("an alias that contains itself");
    open.add(node);
    let result: unknown;
    if (isSeq(node)) result = node.items.map(convert);
    else {
      const mapping: Data = Object.create(null);
      for (const pair of node.items) {
        const key = convert(pair.key);
        if (typeof key !== "string") throw new Error("a non-string mapping key");
        mapping[key] = convert(pair.value);
      }
      result = mapping;
    }
    open.delete(node);
    return result;
  };
  return document?.contents ? (convert(document.contents) as Data) : Object.create(null);
}

const ESCAPED = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u;
/** Plain text that the Core schema reads as another type, or that ends or splits a plain scalar. */
const AMBIGUOUS =
  /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE|[-+]?[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN)|\.\.\.)$|^\s|\s$|:(?:\s|$)|\s#/u;

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (typeof value === "number") return Number.isNaN(value) ? ".nan" : Number.isFinite(value) ? String(value === 0 ? 0 : value) : value > 0 ? ".inf" : "-.inf";
  const text = String(value);
  if (text && !/^[-?:,[\]{}#&*!|>'"%@`]/u.test(text) && !ESCAPED.test(text) && !AMBIGUOUS.test(text)) return text;
  return JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029\ufeff]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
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
  return frontmatter + (text || !data ? `${text}\n` : "");
}

/** Read a governed artifact for canonical writing. */
export function readArtifact(content: Buffer): { data: Data | undefined; body: string } {
  const document = parseMarkdownWithNodes(content, { preserveBodyLineEndings: true });
  return { data: document.hasFrontmatter ? plainData(document.frontmatter) : undefined, body: document.body };
}
