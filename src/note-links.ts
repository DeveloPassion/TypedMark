import { Lexer, Marked, type Token, type TokenizerExtension } from "marked";
import { basename, dirname, join, normalize } from "./posix-path";
import type { CollectionModel, ManagedNote } from "./collection-model";
import { oneLine, type FieldDefinition } from "./field-values";
import { matchesNoteType, type SchemaIssue } from "./reuse";
import { markdownBlockSources, type MarkdownBlockSource } from "./markdown-block-sources";
import { markdownLinkDestination } from "./markdown-link-destination";
import { hasUriScheme, isUriReference } from "./uri-syntax";
import { ofBody } from "./note-cache";
import { createNoteLinkLexer, type NoteLinkLexer } from "./markdown-inline-lexer";
import { followsLine05 } from "./specification-lines";
import { RELATIONSHIP_KINDS, type RelationshipKind } from "./types";

export interface ParsedNoteLink {
  /** Exact input supplied to parseNoteLink, not rendered Markdown. */
  raw: string;
  form: "wikilink" | "markdown";
  target: string;
  /** Authored fragment spelling; use interpretNoteLinkAnchor for its meaning. */
  anchor?: string;
  /** Authored label content, including any inline Markdown or escapes. */
  displayText?: string;
  embed: boolean;
}
export interface ExtractedNoteLink extends ParsedNoteLink {
  /** Exact physical body span; UTF-16 offsets, with an exclusive end. */
  source: { start: number; end: number; raw: string };
}
export class NoteLinkError extends Error {
  field?: string;
  /** The relationship that the link could be, when the schema of its target cannot be resolved. */
  relationship?: { kind: RelationshipKind; type: string };
  constructor(
    readonly rule_id: string,
    message: string,
    readonly schemaIssue?: SchemaIssue,
  ) {
    super(`${rule_id}: ${message}`);
  }
}
type NoteLinkInspection = { kind: "parsed"; link: ParsedNoteLink } | { kind: "invalid"; error: NoteLinkError } | { kind: "ignored" };

export function parseNoteLink(raw: string): ParsedNoteLink | undefined {
  const inspected = inspectNoteLink(raw);
  return inspected.kind === "parsed" ? inspected.link : undefined;
}

/**
 * Interpret a parsed anchor without changing its authored spelling or resolving it.
 * Markdown escapes/entities and UTF-8 percent escapes each decode once; wikilinks
 * stay literal. Block values omit the leading caret. Missing anchors return undefined.
 * @throws NoteLinkError (NL-6 for invalid fragment syntax; NL-11 for non-UTF-8 bytes).
 */
export function interpretNoteLinkAnchor(link: Pick<ParsedNoteLink, "form" | "anchor">): { kind: "heading" | "block"; value: string } | undefined {
  if (link.anchor === undefined) return undefined;
  let value = link.anchor;
  if (link.form === "markdown") {
    const encoded = markdownLinkDestination(link.anchor).uri;
    // Check RFC fragment characters before percent decoding. Only the leading
    // TypedMark block marker is exempt; encoded punctuation remains data.
    // https://www.rfc-editor.org/rfc/rfc3986#section-3.5
    const fragment = encoded.startsWith("^") ? encoded.slice(1) : encoded;
    if (!isUriReference(`#${fragment}`)) {
      throw new NoteLinkError("NL-6", "Markdown anchor requires RFC 3986 percent encoding");
    }
    value = decodeMarkdownComponent(encoded, "anchor");
  }
  return value.startsWith("^") ? { kind: "block", value: value.slice(1) } : { kind: "heading", value };
}

function decodeMarkdownComponent(value: string, component: "target" | "anchor"): string {
  // NL-11 decodes internal Unicode targets/anchors as UTF-8; URI fields are separate.
  // decodeURIComponent performs one strict UTF-8 pass and leaves '+' literal.
  // https://tc39.es/ecma262/#sec-decodeuricomponent-encodeduricomponent
  try {
    return decodeURIComponent(value);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    const rule = /%(?![0-9A-Fa-f]{2})/u.test(value) ? "NL-6" : "NL-11";
    throw new NoteLinkError(rule, `Markdown ${component} contains malformed or non-UTF-8 percent encoding`);
  }
}

function inspectNoteLink(raw: string): NoteLinkInspection {
  const wiki = /^(!?)\[\[([^\]\r\n]+)\]\](?![\s\S])/u.exec(raw);
  if (wiki) {
    const inner = wiki[2]!,
      pipe = inner.indexOf("|");
    // In a table, `\|` separates the display text, because `|` ends the cell. Obsidian reads it so in each place, and `NL-8` asks for one way.
    const written = pipe < 0 ? inner : inner.slice(0, inner[pipe - 1] === "\\" ? pipe - 1 : pipe);
    // Obsidian leaves out the spaces around it. A name of spaces only stays, because no name at all is a link to the note itself.
    const destination = written.trim() || written;
    const hash = destination.indexOf("#");
    return {
      kind: "parsed",
      link: {
        raw,
        form: "wikilink",
        target: hash < 0 ? destination : destination.slice(0, hash),
        embed: wiki[1] === "!",
        ...(hash < 0 ? {} : { anchor: destination.slice(hash + 1) }),
        ...(pipe < 0 ? {} : { displayText: inner.slice(pipe + 1) }),
      },
    };
  }
  const tokens = createNoteLinkLexer().inlineTokens(raw);
  if (tokens.length !== 1 || !["link", "image"].includes(tokens[0]!.type) || tokens[0]!.raw !== raw) return { kind: "ignored" };
  const token = tokens[0]!;
  // CommonMark autolinks are external URI/email forms, not inline note links.
  if (raw.startsWith("<")) return { kind: "ignored" };
  // Marked's text/href remove some escapes. Preserve lexical components from
  // the same pinned grammar only after its tokenizer accepts the entire input.
  // https://github.com/markedjs/marked/blob/v18.0.5/src/Tokenizer.ts
  const source = Lexer.rules.inline.normal.link.exec(raw);
  if (!source || source[0] !== raw || source[1] === undefined || source[2] === undefined) {
    throw new Error("Marked's accepted link no longer matches its source-capture contract");
  }
  const destination = source[2].trim();
  const authored = destination.startsWith("<") ? destination.slice(1, -1) : destination;
  const parsed = markdownLinkDestination(authored);
  if (hasUriScheme(parsed.uri)) return { kind: "ignored" };
  // Check the interpreted URI, including its fragment, before decoding the
  // target. A decoded %25 is literal data, not another escape to validate.
  // https://www.rfc-editor.org/rfc/rfc3986#section-2.1
  if (/%(?![0-9A-Fa-f]{2})/u.test(parsed.uri)) {
    return { kind: "invalid", error: new NoteLinkError("NL-6", "Markdown destination contains a malformed percent escape") };
  }
  // Fragment interpretation remains separate; target spelling is checked
  // before decoding so encoded delimiters stay data during URI parsing.
  if (!isUriReference(parsed.target)) {
    return {
      kind: "invalid",
      error: new NoteLinkError("NL-6", "Markdown target must use valid RFC 3986 URI-reference syntax; encode reserved or non-ASCII filename characters"),
    };
  }
  try {
    const link: ParsedNoteLink = {
      raw,
      form: "markdown",
      target: decodeMarkdownComponent(parsed.target, "target"),
      embed: token.type === "image",
      displayText: source[1],
      ...(parsed.anchor === undefined ? {} : { anchor: parsed.anchor }),
    };
    interpretNoteLinkAnchor(link);
    return { kind: "parsed", link };
  } catch (error) {
    if (!(error instanceof NoteLinkError)) throw error;
    return { kind: "invalid", error };
  }
}

const wikilinks: TokenizerExtension = {
  name: "typedmarkWikilink",
  level: "inline",
  // Marked's text rule already stops at '['/'!'; a start callback would
  // repeatedly scan a long remaining suffix before every plain-text token.
  tokenizer(source) {
    const raw = (this.lexer as NoteLinkLexer).wikilink(source);
    return raw === undefined ? undefined : { type: "typedmarkWikilink", raw };
  },
};
const markdown = new Marked({ gfm: false });
markdown.use({ extensions: [wikilinks] });

// Inspect HTML-contained prose without replacing source characters or letting
// HTML tags hide its links. Custom inline tokens run before the built-in tag rule.
// https://marked.js.org/using_pro#extensions
const htmlContent = new Marked({ gfm: false });
htmlContent.use({
  extensions: [
    wikilinks,
    {
      name: "typedmarkLiteralHtmlOpen",
      level: "inline",
      tokenizer(source) {
        if (!source.startsWith("<")) return;
        // This lexer only extracts links. Consume literal HTML prose in one chunk,
        // stopping before link/embed starts, escapes or code spans, rather than
        // making every tag delimiter re-enter Marked's full inline-rule pipeline.
        const boundary = source.search(/[\\`\[]|!\[/u);
        return { type: "typedmarkLiteralHtmlOpen", raw: boundary < 0 ? source : source.slice(0, boundary) };
      },
    },
  ],
});

export interface BodyLinkInspection {
  links: ExtractedNoteLink[];
  failures: Array<{ raw: string; source: ExtractedNoteLink["source"]; error: NoteLinkError }>;
}

/** Convenience view of accepted links; validators use inspectBodyLinks. */
export function extractBodyLinks(body: string): ExtractedNoteLink[] {
  return inspectBodyLinks(body).links;
}

/** Retains recognized invalid destinations with the same physical source map. */
export function inspectBodyLinks(body: string): BodyLinkInspection {
  const inspected: BodyLinkInspection = { links: [], failures: [] };
  const collect = (input: MarkdownBlockSource, parser: Marked, parsedTokens?: Token[]): void => {
    const frame = withoutMarkerLines(input);
    if (!frame.text.includes("[")) return;
    const tokens = parsedTokens && frame === input ? parsedTokens : inlineLexer(parser).inlineTokens(frame.text);
    let offset = 0;
    for (const token of tokens) {
      const end = offset + token.raw.length;
      if (frame.text.slice(offset, end) !== token.raw) throw new Error("Marked inline source coverage changed");
      if (["typedmarkWikilink", "link", "image"].includes(token.type)) {
        const candidate = inspectNoteLink(token.raw);
        if (candidate.kind !== "ignored") {
          const start = frame.offsets[offset],
            last = frame.offsets[end - 1];
          if (start === undefined || last === undefined || start < 0 || last < start || body[start] !== token.raw[0] || body[last] !== token.raw.at(-1)) {
            throw new Error("Body link source span is unavailable");
          }
          const source = { start, end: last + 1, raw: body.slice(start, last + 1) };
          if (candidate.kind === "parsed") inspected.links.push({ ...candidate.link, source });
          else inspected.failures.push({ raw: token.raw, source, error: candidate.error });
        }
        if (token.type !== "typedmarkWikilink") {
          const label = Lexer.rules.inline.normal.link.exec(token.raw);
          if (label?.[0] === token.raw) {
            const begin = offset + (token.raw.startsWith("!") ? 2 : 1);
            // Re-lex authored labels: Marked's child text removes bracket
            // escapes and would turn escaped label text into phantom links.
            const children = "text" in token && token.text === label[1] && "tokens" in token && Array.isArray(token.tokens) ? token.tokens : undefined;
            collect(sliceSource(frame, begin, begin + label[1]!.length), parser, children);
          }
        }
      } else if (token.type === "html" && token.raw.includes("<")) {
        collect(sliceSource(frame, offset, end), htmlContent);
      }
      offset = end;
    }
    if (offset !== frame.text.length) throw new Error("Marked inline source coverage is incomplete");
  };
  for (const block of markdownBlockSources(body)) collect(block, block.kind === "html" ? htmlContent : markdown);
  return inspected;
}

function sliceSource(frame: MarkdownBlockSource, start: number, end: number): MarkdownBlockSource {
  return { kind: frame.kind, text: frame.text.slice(start, end), offsets: frame.offsets.slice(start, end) };
}

function withoutMarkerLines(frame: MarkdownBlockSource): MarkdownBlockSource {
  if (!frame.text.includes("<!-- typedmark:") && !frame.text.includes("<!-- /typedmark:")) return frame;
  const text: string[] = [],
    offsets: number[] = [];
  let start = 0;
  let removed = false;
  for (const line of frame.text.split("\n")) {
    const end = Math.min(frame.text.length, start + line.length + 1);
    if (!/^ {0,3}<!-- (?:typedmark:(?:expansion|template-region) \{.*\}|\/typedmark:(?:expansion|template-region)) -->(?![\s\S])/u.test(line)) {
      text.push(frame.text.slice(start, end));
      for (let index = start; index < end; index++) offsets.push(frame.offsets[index]!);
    } else removed = true;
    start = end;
  }
  return removed ? { kind: frame.kind, text: text.join(""), offsets } : frame;
}

function inlineLexer(parser: Marked): Lexer {
  return createNoteLinkLexer(parser.defaults.extensions);
}

export type Resolution =
  | {
      kind: "note" | "asset";
      path: string;
      /** The link has the complete file name of the note, such as `[[Hub.md]]` (NL-18). */
      byFileName?: true;
    }
  | { kind: "unresolved" };

// Lookups by path, name, id and alias, built once per model instead of scanning every note for every link.
interface LinkIndex {
  size: string;
  paths: Set<string>;
  managed: Map<string, ManagedNote>;
  documentNames: Map<string, string[]>;
  noteNames: Map<string, ManagedNote[]>;
  ids: Map<string, ManagedNote[]>;
  aliases: Map<string, ManagedNote[]>;
  assetNames: Map<string, string[]>;
}
const linkIndexes = new WeakMap<CollectionModel, LinkIndex>();
function linkIndex(model: CollectionModel): LinkIndex {
  const size = `${model.documents.length}/${model.notes.length}/${model.assets.size}`;
  const cached = linkIndexes.get(model);
  if (cached?.size === size) return cached;
  const push = <T>(map: Map<string, T[]>, key: string, value: T) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };
  const index: LinkIndex = {
    size,
    paths: new Set(),
    managed: new Map(),
    documentNames: new Map(),
    noteNames: new Map(),
    ids: new Map(),
    aliases: new Map(),
    assetNames: new Map(),
  };
  for (const document of model.documents) {
    index.paths.add(document.path);
    push(index.documentNames, basename(document.path, ".md"), document.path);
  }
  for (const note of model.notes) {
    index.managed.set(note.path, note);
    push(index.noteNames, basename(note.path, ".md"), note);
    if (typeof note.stored.id === "string") push(index.ids, note.stored.id.normalize("NFC"), note);
    if (Array.isArray(note.stored.aliases)) {
      const aliases = new Set(
        note.stored.aliases.filter((alias: unknown): alias is string => typeof alias === "string").map((alias) => alias.normalize("NFC")),
      );
      for (const alias of aliases) push(index.aliases, alias, note);
    }
  }
  for (const asset of model.assets) push(index.assetNames, basename(asset), asset);
  linkIndexes.set(model, index);
  return index;
}

/** The notes with an id, or else a name, or else a file name, or else an alias: the passes of a wikilink (NL-18), without a note that the link starts from. */
export function notesNamed(model: CollectionModel, name: string): string[] {
  const index = linkIndex(model);
  const key = name.normalize("NFC");
  const [ids, aliases] = [index.ids, index.aliases].map((notes) => (notes.get(key) ?? []).map((note) => note.path));
  return [ids!, index.documentNames.get(key) ?? [], index.documentNames.get(withoutExtension(key) ?? "") ?? [], aliases!].find((paths) => paths.length) ?? [];
}

const withoutExtension = (name: string): string | undefined => (name.endsWith(".md") ? name.slice(0, -".md".length) : undefined);
/** Whether a link in a note can have the file name of another one. The type of the note has the version, and a note without a type that of the collection (FND-96). */
function readsFileNames(model: CollectionModel, source: string): boolean {
  const note = linkIndex(model).managed.get(source);
  return followsLine05((note ? model.schemas.get(note.noteType) : model.config)?.specification_version);
}

/** Whether a link holds a name, which is looked up, and not a path. */
export const isNamed = (link: Pick<ParsedNoteLink, "form" | "target">) => link.form === "wikilink" && !link.target.includes("/");
export function resolveNoteLink(
  link: Pick<ParsedNoteLink, "form" | "target" | "embed">,
  source: string,
  model: CollectionModel,
  targets?: (note: ManagedNote) => boolean,
): Resolution {
  const target = link.target.normalize("NFC");
  if (!isNamed(link)) {
    const rootRelative = target.startsWith("/") || (link.form === "wikilink" && !target.startsWith("./") && !target.startsWith("../"));
    const path = normalize(rootRelative ? target.replace(/^\//, "") : join(dirname(source), target));
    if (path === ".." || path.startsWith("../") || path.startsWith("/"))
      throw new NoteLinkError("NL-16", `Link escapes the selected collection root: ${oneLine(link.target)}`);
    if (!path.endsWith(".md") && model.assets.has(path)) return { kind: "asset", path };
    const notePath = path.endsWith(".md") ? path : `${path}.md`;
    return linkIndex(model).paths.has(notePath) ? { kind: "note", path: notePath } : { kind: "unresolved" };
  }
  const index = linkIndex(model);
  const managed = (notes: ManagedNote[] = []) => (targets ? notes.filter(targets) : notes);
  const ids = managed(index.ids.get(target));
  if (ids.length > 1) throw new NoteLinkError("NL-19", `Ambiguous note id: ${oneLine(link.target)}`);
  if (ids.length === 1) return { kind: "note", path: ids[0]!.path };
  const choose = (paths: string[], kind: "note" | "asset"): { kind: "note" | "asset"; path: string } | undefined => {
    if (!paths.length) return undefined;
    const local = paths.filter((path) => dirname(path) === dirname(source));
    const candidates = local.length ? local : paths;
    const depth = Math.min(...candidates.map((path) => path.split("/").length));
    const closest = candidates.filter((path) => path.split("/").length === depth);
    if (closest.length !== 1) throw new NoteLinkError("NL-19", `Ambiguous note or asset name: ${oneLine(link.target)}`);
    return { kind, path: closest[0]! };
  };
  const named = (name: string) => (targets ? managed(index.noteNames.get(name)).map((note) => note.path) : (index.documentNames.get(name) ?? []));
  const byName = choose(named(target), "note");
  if (byName) return byName;
  const stem = withoutExtension(target);
  const byFileName = stem !== undefined && readsFileNames(model, source) ? choose(named(stem), "note") : undefined;
  if (byFileName) return { ...byFileName, byFileName: true };
  const aliases = managed(index.aliases.get(target));
  return (
    choose(
      aliases.map((note) => note.path),
      "note",
    ) ??
    (target.includes(".") ? choose(index.assetNames.get(target) ?? [], "asset") : undefined) ?? { kind: "unresolved" }
  );
}

/** The links in the body of a note that was read. The answer is kept, so nobody may change it. */
export const bodyLinksOf = ofBody(inspectBodyLinks);

export interface RelationshipGraph {
  targets: Map<string, Record<RelationshipKind, Set<string>>>;
  /** Resolved non-deleted managed targets per relationship-bearing field, for inverse checks. */
  fieldTargets: Map<string, Map<string, Set<string>>>;
  failures: Map<string, NoteLinkError[]>;
}
/** Whether a note of a type whose schema cannot be resolved may satisfy one of the types: its ancestors are then not certain. */
export const mayMatch = (model: CollectionModel, actual: string, types: string[]) =>
  types.some((type) => matchesNoteType(model.schemas, actual, type) || model.schemas.get(type)?.abstract === true);

export function buildRelationshipGraph(model: CollectionModel, matchesType: (actual: string, requested: string) => boolean): RelationshipGraph {
  const graph: RelationshipGraph = { targets: new Map(), fieldTargets: new Map(), failures: new Map() };
  const managed = new Map(model.notes.map((note) => [note.path, note]));
  for (const note of model.notes) {
    const edges = Object.fromEntries(RELATIONSHIP_KINDS.map((kind) => [kind, new Set<string>()])) as Record<RelationshipKind, Set<string>>;
    graph.targets.set(note.path, edges);
    const fieldEdges = new Map<string, Set<string>>();
    graph.fieldTargets.set(note.path, fieldEdges);
    const issue = model.schemaIssues?.get(note.noteType);
    if (issue) {
      graph.failures.set(note.path, [new NoteLinkError("CM-308", issue.message, issue)]);
      continue;
    }
    const schema = model.schemas.get(note.noteType)!;
    const record = (link: ParsedNoteLink, kind?: RelationshipKind, targets?: string[], validateExists = false, field = false, fieldName?: string) => {
      const allowed = targets ? (candidate: ManagedNote) => targets.some((type) => matchesType(candidate.noteType, type)) : undefined;
      const resolved = resolveNoteLink(link, note.path, model, allowed);
      if (resolved.kind === "unresolved") {
        if (validateExists)
          throw new NoteLinkError("FDR-153", `${oneLine(link.raw)} does not reach a note${targets ? ` of type ${targets.join(" or ")}` : ""}`);
        return;
      }
      if (resolved.kind === "asset") {
        if (field) throw new NoteLinkError("NL-33", "A note-link field cannot target an asset");
        return;
      }
      const target = managed.get(resolved.path);
      const targetIssue = target && model.schemaIssues?.get(target.noteType);
      if (targetIssue) {
        // A type that the note does not declare gives no relationship (RHT-27).
        const possible = !!kind && mayMatch(model, target.noteType, Object.keys(schema.relationships?.[kind]?.allowed_note_types ?? {}));
        throw Object.assign(new NoteLinkError("CM-308", targetIssue.message, targetIssue), possible ? { relationship: { kind, type: target.noteType } } : {});
      }
      if (allowed && (!target || !allowed(target))) {
        const reached = target ? `a note of type ${target.noteType}` : "a note without a type";
        throw new NoteLinkError("FDR-160", `${oneLine(link.raw)} reaches ${reached}; allowed: ${targets!.join(", ")}`);
      }
      if (!target || !kind || target.values.deleted === true) return;
      if (fieldName) fieldEdges.set(fieldName, (fieldEdges.get(fieldName) ?? new Set()).add(target.path));
      const declarations = Object.keys(schema.relationships?.[kind]?.allowed_note_types ?? {});
      if (declarations.some((type) => matchesType(target.noteType, type))) edges[kind].add(target.path);
    };
    const recordFailure = (error: NoteLinkError, field?: string) => {
      // An error about a body is kept with that body, and it has no field.
      if (field !== undefined) error.field = field;
      const failures = graph.failures.get(note.path) ?? [];
      failures.push(error);
      graph.failures.set(note.path, failures);
    };
    const attempt = (action: () => void, field?: string) => {
      try {
        action();
      } catch (error) {
        if (!(error instanceof NoteLinkError)) throw error;
        recordFailure(error, field);
      }
    };
    const visit = (definition: FieldDefinition, value: unknown, stored: unknown, present: boolean, field: string, kind?: RelationshipKind): void => {
      if (value == null) return;
      if (definition.type === "list") {
        if (!Array.isArray(value) || !definition.items) return;
        const storedItems = present && Array.isArray(stored) ? stored : undefined;
        value.forEach((entry, index) => {
          const itemPresent = storedItems !== undefined && Object.hasOwn(storedItems, index);
          visit(definition.items!, entry, itemPresent ? storedItems[index] : undefined, itemPresent, field, kind);
        });
        return;
      }
      if (definition.type === "object") {
        if (typeof value !== "object" || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) return;
        const effective = value as Record<string, unknown>;
        const physical = present && stored !== null && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, unknown>) : undefined;
        for (const [name, child] of Object.entries(definition.fields ?? {})) {
          const childPresent = physical !== undefined && Object.hasOwn(physical, name);
          // FDR-151/160 depend on stored leaves, not a stored parent or defaults.
          // Nested fields never inherit a top-level relationship contribution.
          visit(
            child,
            Object.hasOwn(effective, name) ? effective[name] : undefined,
            childPresent ? physical[name] : undefined,
            childPresent,
            `${field}.${name}`,
          );
        }
        return;
      }
      if (definition.type !== "link" || definition.format !== "note_link") return;
      attempt(() => {
        // A value of another type is a finding of the field (FDR-19).
        if (typeof value !== "string") return;
        const candidate = inspectNoteLink(value);
        if (candidate?.kind === "invalid") throw candidate.error;
        if (candidate?.kind !== "parsed" || candidate.link.embed) throw new NoteLinkError("NL-7", "A note-link field stores one non-embed internal link");
        record(candidate.link, kind, present ? definition.targets : undefined, present && definition.validate_exists, true, kind ? field : undefined);
      }, field);
    };
    for (const [name, definition] of Object.entries(note.fields)) {
      const present = Object.hasOwn(note.stored, name);
      visit(
        definition,
        Object.hasOwn(note.values, name) ? note.values[name] : undefined,
        present ? note.stored[name] : undefined,
        present,
        name,
        definition.relationship_kind,
      );
    }
    const body = bodyLinksOf(note);
    for (const failure of body.failures) recordFailure(failure.error);
    for (const link of body.links) attempt(() => record(link, "related_to"));
  }
  return graph;
}

/** What a link in a field reads from its note: the definitions, and which values are stored. */
export type LinkingNote = Pick<ManagedNote, "path" | "stored" | "fields">;

/** The notes that a field with `targets` admits; undefined without `targets`. */
export const admittedBy = (model: CollectionModel, targets: string[] | undefined) =>
  targets && ((note: ManagedNote) => targets.some((type) => matchesNoteType(model.schemas, note.noteType, type)));

/**
 * Resolve a note-link field value to the current path of a managed note, for
 * `{field:name}` and `{field:folder}` storage placeholders (NTS-184, NTS-186).
 * A name stored in a field with `targets` reaches a note of an admitted type;
 * a default value is not stored, so it resolves without them (FDR-163).
 */
export function linkedNotePath(model: CollectionModel, source: LinkingNote) {
  return (field: string, value: unknown): string | undefined => {
    const link = typeof value === "string" ? parseNoteLink(value) : undefined;
    if (!link) return undefined;
    const targets = Object.hasOwn(source.stored, field) && Object.hasOwn(source.fields, field) ? source.fields[field]!.targets : undefined;
    try {
      const resolution = resolveNoteLink(link, source.path, model, admittedBy(model, targets));
      return resolution.kind === "note" && linkIndex(model).managed.has(resolution.path) ? resolution.path : undefined;
    } catch {
      return undefined;
    }
  };
}

/** A link with the `targets` of the field that stores it. */
export interface FieldLink {
  link: ParsedNoteLink;
  targets?: string[];
}

/** Every link stored in the frontmatter of a note, with the `targets` of its field, and the path of that field without positions in a list. */
export function storedLinks(stored: Record<string, unknown>, fields: Record<string, FieldDefinition> = {}): Array<FieldLink & { field: string }> {
  // A value can hold itself, behind an alias. Its links are found once.
  const open = new Set<unknown>();
  const visit = (value: unknown, field: string, definition?: FieldDefinition): Array<FieldLink & { field: string }> => {
    if (typeof value === "string") {
      const link = parseNoteLink(value);
      return link ? [{ link, field, targets: definition?.targets }] : [];
    }
    if (value === null || typeof value !== "object" || open.has(value)) return [];
    open.add(value);
    const links = Array.isArray(value)
      ? value.flatMap((item) => visit(item, field, definition?.items))
      : Object.entries(value).flatMap(([key, child]) => visit(child, `${field}.${key}`, own(definition?.fields, key)));
    open.delete(value);
    return links;
  };
  const own = (definitions: Record<string, FieldDefinition> | undefined, key: string) =>
    definitions && Object.hasOwn(definitions, key) ? definitions[key] : undefined;
  return Object.entries(stored).flatMap(([key, value]) => visit(value, key, own(fields, key)));
}

/** Stored links that reach another note once the definitions of their note change. */
export function redirectedLinks(before: CollectionModel, old: LinkingNote, after: CollectionModel, next: LinkingNote) {
  const reached = (model: CollectionModel, path: string, { link, targets }: FieldLink): string | undefined => {
    try {
      const resolution = resolveNoteLink(link, path, model, admittedBy(model, targets));
      return resolution.kind === "note" ? resolution.path : undefined;
    } catch {
      return undefined;
    }
  };
  const known = new Map<string, Set<string>>();
  for (const entry of storedLinks(old.stored, old.fields)) {
    const path = reached(before, old.path, entry);
    if (path !== undefined) known.set(entry.link.target, (known.get(entry.link.target) ?? new Set()).add(path));
  }
  return storedLinks(next.stored, next.fields).flatMap((entry) => {
    const [from, to] = [known.get(entry.link.target), reached(after, next.path, entry)];
    return from && to !== undefined && !from.has(to) ? [{ target: entry.link.target, from: [...from][0]!, to }] : [];
  });
}
