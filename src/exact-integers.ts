import { parseDocument, visit, type Document } from "yaml";
import { digitsOf } from "./canonical";
import { isMapping } from "./field-values";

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
  return exact.toJS();
}

/** The value of a field as a caller types it: YAML 1.2 of the Core schema. A number keeps all of its digits, or the text is refused. */
export function parseValue(text: string): unknown {
  const document = parseDocument(text, { version: "1.2", schema: "core" });
  const [error] = document.errors;
  if (error) throw new Error(error.message.split("\n")[0]!.replace(/ at line \d+, column \d+:$/u, ""));
  visit(document, {
    Scalar(_, { value, source = "" }) {
      const decimal = typeof value === "number" && /^[-+.0-9e]+$/iu.test(source) && /[.e]/iu.test(source);
      if (decimal && digitsOf(String(value)) !== digitsOf(source)) throw new Error(`the number ${source} would lose precision`);
    },
  });
  return exactData(document);
}

/** The integers of a value that this tool reads as another number. */
export function largeIntegers(value: unknown): bigint[] {
  if (typeof value === "bigint") return String(Number(value)) === String(value) ? [] : [value];
  return value !== null && typeof value === "object" ? Object.values(value).flatMap(largeIntegers) : [];
}

/** Whether a value that this tool read has an integer that can have other digits in the file. */
export const maybeRounded = (value: unknown): boolean =>
  typeof value === "number"
    ? Number.isInteger(value) && !Number.isSafeInteger(value) && !String(value).includes("e")
    : value !== null && typeof value === "object" && Object.values(value).some(maybeRounded);

/** The value as this tool reads it from a note. */
export function asRead(value: unknown): unknown {
  if (typeof value === "bigint") return Number(value);
  if (Array.isArray(value)) return value.map(asRead);
  return isMapping(value) ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, asRead(child)])) : value;
}

/** How a text shows an integer that was read as another number: as YAML or a path, and as an expansion. */
export const roundedForms = (integer: bigint): string[] =>
  [String(Number(integer)), String(BigInt(Number(integer)))].filter((form) => form !== String(integer));

/** Why a write of existing notes refuses the values: it would round these integers. */
export const roundingIssues = (values: Record<string, unknown> = {}): Array<{ rule: string; message: string }> =>
  Object.entries(values).flatMap(([field, value]) =>
    largeIntegers(value).map((integer) => ({
      rule: "ER-14",
      message: `${field}: ${integer} is above 2^53, and this tool would round it. Write it in the file`,
    })),
  );
