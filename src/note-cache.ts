import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { digest } from "./digest";
import { digitTexts, mayLoseDigits } from "./exact-integers";
import { FrontmatterError, parseMarkdown, parseMarkdownWithNodes, type MarkdownDocument } from "./frontmatter";
import { refuseDeepBody } from "./nesting";

/** What the text of a note says by itself, whatever its path, its type, and the other notes are. */
export type NoteText = { digest: string } & (
  | { document: MarkdownDocument; bodyLine: number; exact?: Record<string, unknown>; error?: undefined }
  | { error: unknown; document?: undefined }
);

/** Read the text of a note. It throws only for a body that no rule can be checked on, and `path` names that note. */
export function readNoteText(path: string, bytes: Uint8Array): NoteText {
  const own = digest(bytes);
  let document: MarkdownDocument;
  let bodyLine: number;
  let exact: Record<string, unknown> | undefined;
  try {
    document = parseMarkdown(bytes, { preserveBodyLineEndings: true });
    // The body is the file's tail, so its first line follows every line before it (ITM-10).
    const lines = (text: string) => text.split(/\r\n|\r|\n/u).length;
    const text = new TextDecoder().decode(bytes);
    bodyLine = lines(text) - lines(document.body) + 1;
    if (document.hasFrontmatter && mayLoseDigits(text.slice(0, text.length - document.body.length)))
      exact = digitTexts(parseMarkdownWithNodes(bytes).frontmatter!) as Record<string, unknown>;
  } catch (error) {
    if (error instanceof FrontmatterError) refuseDeepBody(path, error.body);
    return { digest: own, error };
  }
  refuseDeepBody(path, document.body);
  return { digest: own, document, bodyLine, ...(exact ? { exact } : {}) };
}

/**
 * The work on each note that a later reading of the same collection does not have to do again. Each
 * answer is kept with everything that it was made from, the bytes of the note and a key of the
 * rest, so an answer of the cache is the one of a fresh reading. Who gets one must not change it.
 */
export class NoteCache {
  readonly #notes = new Map<string, { text: NoteText; checked?: { key: string; answer: unknown } }>();

  /** The text of the note with this name on the disk. */
  text(name: string, bytes: Uint8Array): NoteText {
    const known = this.#notes.get(name);
    if (known && known.text.digest === digest(bytes)) return known.text;
    const text = readNoteText(name.normalize("NFC"), bytes);
    this.#notes.set(name, { text });
    return text;
  }

  /** What `check` says about a note. `key` stands for everything besides the name and `text` that it reads; without one, nothing is kept. */
  checked<T>(name: string, text: NoteText, key: string | undefined, check: () => T): T {
    const known = this.#notes.get(name);
    if (known?.text === text && key !== undefined && known.checked?.key === key) return known.checked.answer as T;
    const answer = check();
    if (known?.text === text && key !== undefined) known.checked = { key, answer };
    return answer;
  }

  /** Forget every note but these. */
  keep(names: Iterable<string>): void {
    const kept = new Set(names);
    for (const name of this.#notes.keys()) if (!kept.has(name)) this.#notes.delete(name);
  }
}

/** A key for values from YAML, which can hold themselves, maps, and large integers. Undefined for one that has no such form. */
export function keyOf(value: unknown): string | undefined {
  try {
    return createHash("sha256").update(serialize(value)).digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * A function of a body that keeps its answer as long as the frontmatter that was read with the body
 * lives. Several parts of a reading ask the same, and with a cache also the next reading.
 */
export function ofBody<T>(find: (body: string) => T): (note: { stored: object; body: string }) => T {
  const known = new WeakMap<object, { body: string; answer: T }>();
  return ({ stored, body }) => {
    const kept = known.get(stored);
    if (kept?.body === body) return kept.answer;
    const answer = find(body);
    known.set(stored, { body, answer });
    return answer;
  };
}
