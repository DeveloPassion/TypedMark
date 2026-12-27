import { isDeepStrictEqual } from "node:util";
import { parseBodyRegions } from "./body-regions";
import type { CollectionModel, ExpansionState } from "./collection-model";
import { digest } from "./journal";
import { parseNoteLink, resolveNoteLink } from "./note-links";

export interface ExpansionReport {
  /** Expansions that got their current text, per written note (ER-47). */
  refreshed: Array<{ path: string; expansions: string[] }>;
  /** Expansions that this change can make stale and that have no text to compare, or none that can be written. */
  notEvaluated: Array<{ path: string; expansion: string; reason: string }>;
  /** Links in `note_field` descriptors that reach another note after the change, or nothing. The descriptor stays as it is (RHT-106, RHT-107). */
  retargeted: Retargeted[];
}
export interface Retargeted {
  /** The note with the expansion, by its path after the change. */
  path: string;
  expansion: string;
  /** The note that the link reached, by its path before the change. */
  from: string;
  /** The note that it reaches after the change. */
  to: string | null;
}
interface RefreshInput {
  /** The expansions before the change, by the paths that the notes have there. */
  before: readonly ExpansionState[];
  /** From a path after the change to the one before it. */
  origin(path: string): string;
  /** The notes that the change writes, by their new paths. */
  files: ReadonlyMap<string, string>;
  /** Notes with a change that these files do not show. */
  changed: readonly string[];
  /** The text of another note, as it is on the disk. */
  text(path: string): string;
  /** Where the body of a text starts. */
  bodyStart(text: string): number;
  /** The collection with these texts. */
  read(files: ReadonlyMap<string, string>): CollectionModel;
  /** A note that the change creates: each expansion of it gets its text, also a pending one (RHT-151). */
  created?: string;
}
export interface Refresh extends Omit<ExpansionReport, "retargeted"> {
  /** The new text of each note with a refreshed expansion. */
  files: Map<string, string>;
  /** The collection after the change. */
  after: CollectionModel;
  /** The pending expansions of the created note that have no text. A note cannot be written with them (RHT-162). */
  unfilled: Array<{ expansion: string; rule: string; message: string }>;
}

/**
 * An expansion can read what another one shows, or its own text, so a chain needs a round for each
 * of its links. A text that grows without an end must stop somewhere: each round reads the collection.
 */
const ROUNDS = 100;
const LONGEST = 1_000_000;

const idOf = (descriptor: unknown) => (descriptor as { id?: unknown }).id;

/**
 * The body with another text in one expansion, in the line endings of its markers (ER-44).
 * A pending expansion becomes a materialized one, or loses its markers (RHT-148, RHT-149).
 * Undefined when the markers of the body would not be read as before.
 */
export function withRegion(body: string, id: string, text: string): string | undefined {
  const { regions } = parseBodyRegions(body, "expansion");
  const region = regions.find(({ descriptor }) => idOf(descriptor) === id);
  if (!region) return undefined;
  const lines = [...body.matchAll(/([^\r\n]*)(\r\n|\r|\n|$)/gu)].map((match) => ({ text: match[1]!, end: match[2]! }));
  const { end } = lines[region.line]!;
  const { mode, state } = region.descriptor as { mode: string; state: string };
  const eject = state === "pending" && mode === "once_and_eject";
  const first = lines[region.line]!.text;
  const shown = text === "" ? [] : text.split("\n").map((line) => ({ text: line, end }));
  const marker = { text: state === "pending" ? materialized(first, region.descriptor as object) : first, end };
  const next = [...lines.slice(0, region.line), ...(eject ? shown : [marker, ...shown, lines[region.endLine]!]), ...lines.slice(region.endLine + 1)]
    .map((line) => line.text + line.end)
    .join("");
  // The text can hold a code fence, or a marker of its own.
  const after = parseBodyRegions(next, "expansion");
  const others = (list: typeof regions) => list.filter((other) => idOf(other.descriptor) !== id).map((other) => [other.descriptor, other.region]);
  const own = after.regions.filter(({ descriptor }) => idOf(descriptor) === id).map((other) => other.region);
  return !after.failures.length && isDeepStrictEqual(others(after.regions), others(regions)) && isDeepStrictEqual(own, eject ? [] : [text]) ? next : undefined;
}

/** The start marker with its state changed, and the rest of the descriptor as its author wrote it (RHT-107). */
function materialized(line: string, descriptor: object): string {
  const [start, end] = [line.indexOf("{"), line.lastIndexOf("}") + 1];
  const wanted = { ...descriptor, state: "materialized" };
  const json = line.slice(start, end).replace(/("state"\s*:\s*)"pending"/u, '$1"materialized"');
  return line.slice(0, start) + (isDeepStrictEqual(JSON.parse(json), wanted) ? json : JSON.stringify(wanted)) + line.slice(end);
}

/** The note that the link in a `note_field` descriptor reaches. */
function reachedNote(note: unknown, path: string, model: CollectionModel): string | undefined {
  const link = typeof note === "string" ? parseNoteLink(note) : undefined;
  try {
    const reached = link && resolveNoteLink(link, path, model);
    return reached?.kind === "note" ? reached.path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The `note_field` links that do not keep their note. No rule lets a writer change the descriptor
 * (TypedMarkSpecification#228), so the plan names them. `target` gives the new path of a note.
 */
export function retargetedLinks(before: CollectionModel, after: CollectionModel, target: (path: string) => string): Retargeted[] {
  const found = (before.expansions ?? []).flatMap(({ path, expansion, source: { kind, note } }) => {
    const from = kind === "note_field" ? reachedNote(note, path, before) : undefined;
    if (from === undefined) return [];
    const to = reachedNote(note, target(path), after) ?? null;
    return to === target(from) ? [] : [{ path: target(path), expansion, from, to }];
  });
  return found.sort((one, other) => (one.path < other.path ? -1 : 1));
}

/**
 * Give each `auto` expansion that a change makes stale its current text (ER-47). One text can
 * change what another expansion shows, so the collection is read again until all are current.
 * An expansion that was stale before the change stays as it is.
 */
export function refreshExpansions(input: RefreshInput): Refresh {
  const { created, files } = input;
  const key = (path: string, id: string) => JSON.stringify([path, id]);
  const earlier = new Map(input.before.map((state) => [key(state.path, state.expansion), state]));
  const known = (state: ExpansionState) => (state.path === created ? undefined : earlier.get(key(input.origin(state.path), state.expansion)));
  const follows = (state: ExpansionState) => state.path === created || state.mode === "auto";
  const sources = new Map<string, string>();
  const source = (path: string) => {
    if (!sources.has(path)) sources.set(path, files.get(path) ?? input.text(path));
    return sources.get(path)!;
  };
  /** The texts to write, per note and expansion. They always go into the text that the change alone gives. */
  const texts = new Map<string, Map<string, string>>();
  /** All texts after each round. When they come back, the expansions that still change are in a loop. */
  const seen = new Set<string>();
  const written = (path: string): string | undefined => {
    const text = source(path);
    const start = input.bodyStart(text);
    let body: string | undefined = text.slice(start);
    for (const [id, own] of texts.get(path) ?? []) body = body === undefined ? undefined : withRegion(body, id, own);
    return body === undefined ? undefined : text.slice(0, start) + body;
  };
  const rounds = new Map<string, number>();
  const given = new Map<string, { path: string; expansion: string; rule: string; message: string }>();
  const give = ({ path, expansion }: ExpansionState, rule: string, message: string) => {
    given.set(key(path, expansion), { path, expansion, rule, message });
    texts.get(path)?.delete(expansion);
    seen.clear();
  };
  const endless = "its text changes what its own source reads, and";
  /** The text of a note whose markers the new texts break. They go in one by one, to find the one that does. */
  const withoutBreaking = (path: string, stale: readonly ExpansionState[]): string => {
    const fresh = stale.filter((state) => state.path === path && !given.has(key(path, state.expansion)));
    for (const { expansion } of fresh) texts.get(path)!.delete(expansion);
    for (const state of fresh) {
      texts.get(path)!.set(state.expansion, state.expected!);
      if (written(path) === undefined) give(state, "RHT-109", "its text would change how the markers of the note are read");
    }
    return written(path)!;
  };
  const result = new Map<string, string>();
  let after: CollectionModel;
  for (;;) {
    after = input.read(new Map([...files, ...result]));
    const stale = (after.expansions ?? []).filter((state) => {
      return state.stale && follows(state) && known(state)?.stale !== true && !given.has(key(state.path, state.expansion));
    });
    if (!stale.length) break;
    const count = (state: ExpansionState) => rounds.get(key(state.path, state.expansion)) ?? 0;
    for (const state of stale) {
      const round = count(state) + 1;
      rounds.set(key(state.path, state.expansion), round);
      const { length } = state.expected!;
      if (round > ROUNDS) give(state, "RHT-153", `${endless} still changes after ${ROUNDS} rounds`);
      else if (round > 2 && length > LONGEST) give(state, "RHT-153", `${endless} grows to ${length} characters in ${round} rounds`);
      else texts.set(state.path, (texts.get(state.path) ?? new Map<string, string>()).set(state.expansion, state.expected!));
    }
    const all = digest(Buffer.from(JSON.stringify([...texts].map(([path, own]) => [path, [...own]]))));
    if (seen.has(all)) {
      // What only shows the loop has changed less often, and can settle when the loop is gone.
      const most = Math.max(...stale.map(count));
      for (const state of stale) if (count(state) === most) give(state, "RHT-153", `${endless} comes back to an earlier text`);
    } else seen.add(all);
    for (const path of new Set(stale.map((state) => state.path))) {
      const text = written(path) ?? withoutBreaking(path, stale);
      if (text === source(path)) result.delete(path);
      else result.set(path, text);
    }
  }
  const refreshed = [...result.keys()].filter((path) => path !== created).map((path) => ({ path, expansions: [...texts.get(path)!.keys()].sort() }));

  const touched = new Set([...files.keys(), ...result.keys(), ...input.changed]);
  /** Whether the source of an expansion can read what the change writes. */
  const reads = ({ path, source: { kind, note } }: ExpansionState): boolean => {
    if (!["self_field", "file", "note_field"].includes(kind) || touched.has(path)) return true;
    const reached = kind === "note_field" ? reachedNote(note, path, after) : undefined;
    return reached !== undefined && touched.has(reached);
  };
  const unread = (after.expansions ?? []).flatMap((state) => {
    if (!state.failure || !follows(state)) return [];
    // An expansion that breaks a rule has its own finding, and only a new one comes from this change.
    const matters = state.path === created || (state.failure.unavailable ? reads(state) : known(state)?.expected !== undefined);
    const { path, expansion, pending } = state;
    return matters ? [{ path, expansion, pending, rule: state.failure.rule, message: state.failure.message }] : [];
  });
  const left = [...[...given.values()].map((entry) => ({ ...entry, pending: true })), ...unread];
  return {
    refreshed: refreshed.sort((one, other) => (one.path < other.path ? -1 : 1)),
    notEvaluated: left.map(({ path, expansion, message }) => ({ path, expansion, reason: message })),
    files: result,
    after,
    unfilled: left.filter(({ path, pending }) => path === created && pending).map(({ expansion, rule, message }) => ({ expansion, rule, message })),
  };
}
