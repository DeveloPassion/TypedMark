import { isMap, parseDocument, stringify, type Document } from "yaml";
import { InputError } from "./errors";
import { dataOf } from "./exact-reading";
import { deepYaml } from "./nesting";
import { YAML } from "./yaml-options";

export interface MarkdownDocument {
  data: Record<string, unknown>;
  body: string;
  hasFrontmatter: boolean;
}

export class FrontmatterError extends InputError {
  constructor(
    message: string,
    readonly body = "",
    readonly rule?: string,
  ) {
    super(message, { rule_id: rule });
  }
}

export function frontmatterFailureRule(error: unknown, fallback: string): string {
  return error instanceof FrontmatterError ? (error.rule ?? fallback) : fallback;
}

// Filesystem consumers pass bytes so invalid UTF-8 cannot be silently replaced
// before parsing. String callers supply already-decoded text.
export function parseMarkdown(source: string | Uint8Array, options: { preserveBodyLineEndings?: boolean } = {}): MarkdownDocument {
  const { frontmatter, ...document } = parseMarkdownWithNodes(source, options);
  return document;
}

/** Retain the YAML graph for writers; the ordinary reader's return shape is unchanged. */
export function parseMarkdownWithNodes(
  source: string | Uint8Array,
  options: { preserveBodyLineEndings?: boolean } = {},
): MarkdownDocument & { frontmatter: Document | null } {
  let decoded: string;
  // Retain the decoded BOM here so the grammar below consumes it exactly once.
  // https://nodejs.org/api/util.html#new-textdecoderencoding-options
  try {
    decoded = typeof source === "string" ? source : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(source);
  } catch (error) {
    if (error instanceof TypeError) throw new FrontmatterError("Markdown is not valid UTF-8", "", "FND-28");
    throw error;
  }
  const normalized = decoded.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r\n?|\n/);
  if (lines[0] !== "---") {
    return { data: {}, body: normalized, hasFrontmatter: false, frontmatter: null };
  }

  const end = lines.findIndex((line, index) => index > 0 && (line === "---" || line === "..."));
  if (end < 0) return { data: {}, body: normalized, hasFrontmatter: false, frontmatter: null };
  let body = lines.slice(end + 1).join("\n");
  if (options.preserveBodyLineEndings) {
    const endings = /\r\n|\r|\n/g;
    let found = true;
    for (let line = 0; line <= end; line++)
      if (!endings.exec(normalized)) {
        found = false;
        break;
      }
    body = found ? normalized.slice(endings.lastIndex) : "";
  }

  let value: unknown;
  let document: Document;
  try {
    // A version directive must not override FND-25's Core scalar resolution.
    // Explicit tags retain the ordinary Core-reader behavior, including aliases.
    // https://eemeli.org/yaml/#schema-options
    // The newline before the closing delimiter still belongs to YAML content;
    // dropping it changes a final keep-chomp scalar (FND-25/FND-33/FND-36).
    const yaml = lines.slice(1, end).join("\n") + (end > 1 ? "\n" : "");
    const deep = deepYaml(yaml);
    if (deep) throw new Error(deep);
    document = parseDocument(yaml, {
      ...YAML,
      resolveKnownTags: true,
      merge: false,
      uniqueKeys: true,
    });
    if (document.errors.length > 0) throw new Error(document.errors.map((error) => error.message).join("; "));
    // An empty document has no content node; an explicit null is a scalar.
    // https://eemeli.org/yaml/#parsing-documents
    if (document.contents !== null && !isMap(document.contents)) throw new Error("frontmatter must be a mapping");
    value = document.contents === null ? {} : dataOf(document, yaml);
  } catch (error) {
    throw new FrontmatterError(error instanceof Error ? error.message : String(error), body);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value) || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new FrontmatterError("frontmatter must be a mapping", body);
  }
  return {
    data: (value ?? {}) as Record<string, unknown>,
    body,
    hasFrontmatter: true,
    frontmatter: document,
  };
}

export function serializeMarkdown(frontmatter: Record<string, unknown>, body: string): string {
  // Keep all content; quoted multiline strings also preserve all-space lines
  // that the library's block-scalar serializer otherwise drops.
  return `---\n${stringify(frontmatter, { lineWidth: 0, blockQuote: false })}---\n${body}`;
}
