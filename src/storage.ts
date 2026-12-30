import { Temporal } from "@js-temporal/polyfill";
import { datetimeInstant, fullPattern, oneLine, validateFieldValue, type FieldDefinition, type ValueFailure } from "./field-values";

export interface StoragePatterns {
  folder_pattern: string;
  /** Absent for a free name chosen by the note's author (NTS-181). */
  note_name_pattern?: string;
  note_name_regex?: string;
  note_name_prefix?: Affix;
  note_name_suffix?: Affix;
  /** The note sits in a folder named after its name part (NTS-198); `optional` also accepts it outside one (NTS-199). */
  note_folder?: "required" | "optional";
}
/** `optional: true` makes the affix a decoration a conforming name may omit (NTS-188). */
export interface Affix {
  pattern: string;
  optional?: boolean;
}
export interface StorageDefinition extends StoragePatterns {
  archive?: StoragePatterns;
}
type Fields = Record<string, FieldDefinition>;
type Reference = { field: string; format?: string };
type Resolution = { path: string } | { failure: ValueFailure };
type Parts = { folder: string; prefix: string; name: string; suffix: string };
const formats = new Set(["YYYY", "MM", "DD", "YYYY-MM", "YYYY-MM-DD", "Q", "WW", "GGGG"]);
const linkFormats = new Set(["name", "folder"]);
// The part before the first dot names a device, also with spaces at its end (NTS-200).
const DEVICE = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu;
/** The text as a name that every system can hold, in the steps of the safe-name table (NTS-200). */
export function safeName(text: string): string {
  const name = text
    .normalize("NFC")
    .replace(/\p{Cc}/gu, " ")
    .replaceAll(": ", " - ")
    .replace(/[:/\\|]/gu, "-")
    .replace(/[`?*"<>#^[\]]/gu, "")
    .replace(/ +/gu, " ")
    .replace(/^[ .]+|[ .]+$/gu, "")
    .normalize("NFC");
  return DEVICE.test(name) ? `_${name}` : name;
}
/** Resolves a note-link field value to the collection-relative path of a managed note (NTS-184). */
export type LinkedNotePath = (field: string, value: unknown) => string | undefined;
// Marks a folder segment left empty by `{field:folder}` for a root-level note (NTS-185).
const EMPTY_SEGMENT = "\u0000";

/** Whether a storage contract reads linked notes, so it needs the whole collection to resolve. */
export function usesLinkedNotes(storage: StorageDefinition | StoragePatterns | undefined): boolean {
  const branches = storage ? [storage, ...("archive" in storage && storage.archive ? [storage.archive] : [])] : [];
  return branches.some((branch) => patterns(branch).some((pattern) => /\{[a-z][a-z0-9_]*:(?:name|folder)\}/u.test(pattern)));
}

function reference(token: string, fields: Fields | undefined, position: number, safe: boolean): Reference | ValueFailure {
  const [field = "", format] = token.split(":");
  if (field.includes(".")) return { rule: "NTS-125", message: "Storage placeholders cannot traverse nested fields" };
  if (!/^[a-z][a-z0-9_]*(?::[^:{}]+)?(?![\s\S])/u.test(token)) return { rule: "NTS-117", message: "Invalid storage placeholder" };
  if (format === "safe" && !safe) return { rule: "NTS-127", message: "The storage format safe needs a note type of specification line 0.4 or later" };
  if (format !== undefined && !formats.has(format) && !linkFormats.has(format) && format !== "safe")
    return { rule: "NTS-127", message: `Unknown storage format ${format}` };
  if (format === "folder" && position !== 0) return { rule: "NTS-185", message: "A :folder placeholder can only appear in folder_pattern" };
  if (!fields) return { field, format };
  const definition = Object.hasOwn(fields, field) ? fields[field] : undefined;
  if (!definition) return { rule: "NTS-124", message: `Unknown storage field ${field}` };
  if (["list", "tags", "object", "any"].includes(definition.type)) return { rule: "NTS-132", message: `Storage field ${field} is not an eligible scalar` };
  const linkField = definition.type === "link" && definition.format === "note_link";
  const fits = (name: string) =>
    name === "safe" ? definition.type === "text" : linkFormats.has(name) ? linkField : ["date", "datetime"].includes(definition.type);
  if (format !== undefined && !fits(format)) {
    return { rule: "NTS-127", message: `Invalid storage format for ${field}` };
  }
  return { field, format };
}

function patterns(storage: StoragePatterns): string[] {
  return [storage.folder_pattern, storage.note_name_prefix?.pattern ?? "", storage.note_name_pattern ?? "", storage.note_name_suffix?.pattern ?? ""];
}

/** The fields that a storage contract reads. */
export const storageFields = (storage: StoragePatterns): string[] =>
  patterns(storage).flatMap((pattern) => [...pattern.matchAll(/\{([a-z][a-z0-9_]*)/gu)].map((match) => match[1]!));

// Shape checks run first. Omit fields for an abstract contribution's intrinsic
// syntax check; resolve references against each concrete schema after composition.
// Both branches are checked even when there are no notes or archived notes.
// `safe` says whether the line of the type has the safe format.
export function validateStorageDefinition(storage: StorageDefinition, fields: Fields | undefined, safe: boolean): ValueFailure[] {
  const failures: ValueFailure[] = [];
  for (const branch of [storage, ...(storage.archive ? [storage.archive] : [])]) {
    for (const [position, pattern] of patterns(branch).entries())
      for (const match of pattern.matchAll(/\{([^{}]*)\}/gu)) {
        const parsed = reference(match[1]!, fields, position, safe);
        if ("rule" in parsed) failures.push(parsed);
      }
    if (branch.note_name_regex !== undefined) {
      try {
        fullPattern(branch.note_name_regex);
      } catch {
        failures.push({ rule: "FND-31", message: "Invalid note_name_regex regular expression" });
      }
    }
  }
  return failures;
}

// Date components are ISO-calendar values, localized before extraction.
// https://tc39.es/proposal-temporal/docs/instant.html#toZonedDateTimeISO
// https://tc39.es/proposal-temporal/docs/plaindate.html#weekOfYear
export function formatted(value: string, definition: FieldDefinition, format: string, timezone: string): string {
  const date = definition.type === "datetime" ? datetimeInstant(value, timezone).toZonedDateTimeISO(timezone).toPlainDate() : Temporal.PlainDate.from(value);
  switch (format) {
    case "YYYY":
      return String(date.year).padStart(4, "0");
    case "MM":
      return String(date.month).padStart(2, "0");
    case "DD":
      return String(date.day).padStart(2, "0");
    case "YYYY-MM":
      return `${String(date.year).padStart(4, "0")}-${String(date.month).padStart(2, "0")}`;
    case "YYYY-MM-DD":
      return date.toString();
    case "Q":
      return String(Math.floor((date.month - 1) / 3) + 1);
    case "WW":
      return String(date.weekOfYear).padStart(2, "0");
    case "GGGG":
      return String(date.yearOfWeek).padStart(4, "0");
    default:
      throw new Error("Storage format was not validated");
  }
}

function resolveParts(
  storage: StoragePatterns,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): Parts | { failure: ValueFailure } {
  let failure: ValueFailure | undefined;
  const resolved = patterns(storage).map((pattern, position) =>
    pattern.replace(/\{([^{}]*)\}/gu, (_match, token: string) => {
      if (failure) return "";
      // A caller that writes first checks that the line of the type has each format.
      const parsed = reference(token, fields, position, true);
      if ("rule" in parsed) {
        failure = parsed;
        return "";
      }
      const value = Object.hasOwn(values, parsed.field) ? values[parsed.field] : undefined;
      if (value === undefined || value === null) {
        failure = { rule: "NTS-130", message: `Storage field ${parsed.field} has no concrete non-null value` };
        return "";
      }
      const definition = fields[parsed.field]!;
      if (parsed.format && linkFormats.has(parsed.format)) {
        // The linked note's current path, not its expected one, so resolution never recurses (NTS-184).
        const path = linked?.(parsed.field, value);
        if (!path) {
          failure = { rule: "NTS-186", message: `Storage field ${parsed.field} does not resolve to a managed note: ${oneLine(String(value))}` };
          return "";
        }
        const slash = path.lastIndexOf("/");
        if (parsed.format === "name") return path.slice(slash + 1).replace(/\.md$/u, "");
        return slash < 0 ? EMPTY_SEGMENT : path.slice(0, slash);
      }
      if (!["string", "number", "bigint", "boolean"].includes(typeof value)) {
        failure = { rule: "NTS-129", message: `Storage field ${parsed.field} has no scalar value` };
        return "";
      }
      if (parsed.format === "safe") {
        const name = safeName(String(value));
        if (!name) failure = { rule: "NTS-201", message: `Nothing is left of ${parsed.field} in a safe name` };
        return name;
      }
      if (parsed.format && validateFieldValue(value, { type: definition.type }, timezone)) {
        failure = { rule: "NTS-128", message: `Cannot extract date components from ${parsed.field}` };
        return "";
      }
      let text: string;
      try {
        text = parsed.format ? formatted(String(value), definition, parsed.format, timezone) : String(value);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        failure = { rule: "NTS-128", message: `Cannot extract date components for ${parsed.field} in the collection timezone` };
        return "";
      }
      if (/[/\\\p{Cc}]/u.test(text) || text === "." || text === "..") {
        failure = { rule: "NTS-133", message: `Storage field ${parsed.field} contains an unsafe path value` };
        return "";
      }
      return text;
    }),
  );
  if (failure) return { failure };
  const [rawFolder = "", prefix = "", name = "", suffix = ""] = resolved;
  const folder = rawFolder.includes(EMPTY_SEGMENT)
    ? rawFolder
        .split("/")
        .filter((segment) => segment !== EMPTY_SEGMENT)
        .join("/")
    : rawFolder;
  return { folder, prefix, name, suffix };
}

/**
 * Which optional affixes a path carries, and whether it sits in an optional note
 * folder; required affixes and folders always apply (NTS-113, NTS-188, NTS-199).
 */
export interface AffixPresence {
  prefix: boolean;
  suffix: boolean;
  folder?: boolean;
}
const omitted: AffixPresence = { prefix: false, suffix: false };

/** Whether the contract puts this note in a note folder: always when required, as carried when optional. */
function foldered(storage: StoragePatterns, present: AffixPresence): boolean {
  return storage.note_folder === "required" || (storage.note_folder === "optional" && present.folder === true);
}

/** Whether a path sits in a folder named after the given name part (NTS-198). */
export function inNoteFolder(path: string, name: string): boolean {
  const segments = path.normalize("NFC").split("/");
  return segments.length > 1 && segments[segments.length - 2] === name.normalize("NFC");
}

// An optional affix absent from the name contributes nothing to it (NTS-113).
function applied(storage: StoragePatterns, parts: Parts, present: AffixPresence): Parts {
  return {
    ...parts,
    prefix: storage.note_name_prefix?.optional === true && !present.prefix ? "" : parts.prefix,
    suffix: storage.note_name_suffix?.optional === true && !present.suffix ? "" : parts.suffix,
  };
}

/**
 * Resolve the conforming path. A free-name contract (no `note_name_pattern`)
 * takes its name part from `freeName`, which the caller supplies (NTS-150).
 * Optional affixes are left out unless `present` asks for them (NTS-190).
 */
export function resolveStoragePath(
  storage: StoragePatterns,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  freeName?: string,
  linked?: LinkedNotePath,
  present: AffixPresence = omitted,
): Resolution {
  const parts = resolveParts(storage, values, fields, timezone, linked);
  return "failure" in parts ? parts : assemble(storage, applied(storage, parts, present), freeName, foldered(storage, present));
}

/**
 * The path that a note gets when a writer files it again under this contract. Its name part stays
 * (NTS-183), and so do an optional affix and an optional note folder (NTS-191).
 */
export function refiledPath(
  storage: StoragePatterns,
  path: string,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): Resolution {
  const part = namePart(storage, path, values, fields, timezone, linked);
  return resolveStoragePath(storage, values, fields, timezone, part.name, linked, { ...part, folder: inNoteFolder(path, part.name) });
}

/**
 * Check an existing note path against its storage contract. The name part is
 * the basename between the affixes it carries (NTS-192); an optional affix is
 * expected exactly when the note carries it (NTS-189). A path outside the
 * resolved folder or required affixes is a mismatch, reported by comparing paths.
 */
export function checkStoragePath(
  storage: StoragePatterns,
  path: string,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): Resolution {
  const resolved = resolveParts(storage, values, fields, timezone, linked);
  if ("failure" in resolved) return resolved;
  const part = namePart(storage, path, values, fields, timezone, linked);
  const parts = applied(storage, resolved, part);
  const actual = path.normalize("NFC"),
    slash = actual.lastIndexOf("/");
  const folder = slash < 0 ? "" : actual.slice(0, slash);
  const base = parts.folder.normalize("NFC");
  // An optional note folder is present exactly when the parent is the resolved folder plus the name part (NTS-199).
  const name = storage.note_name_pattern === undefined ? part.name : parts.name.normalize("NFC");
  const inFolder = storage.note_folder !== undefined && folder === `${base ? `${base}/` : ""}${name}`;
  const own = foldered(storage, { ...part, folder: inFolder });
  if (storage.note_name_pattern !== undefined) return assemble(storage, parts, undefined, own);
  // Only the note folder is off: the expected path is exact (NTS-198).
  const placed = folder === base || inFolder;
  if (!actual.endsWith(".md") || !placed || (parts.prefix && !part.prefix) || (parts.suffix && !part.suffix)) {
    const noteFolder = storage.note_folder === "required" ? "<free name>/" : "";
    return { path: `${base ? `${base}/` : ""}${noteFolder}${parts.prefix}<free name>${parts.suffix}.md` };
  }
  return assemble(storage, parts, part.name, own);
}

function assemble(storage: StoragePatterns, parts: Parts, freeName?: string, own = false): Resolution {
  const { folder, prefix, suffix } = parts;
  let name = parts.name;
  if (storage.note_name_pattern === undefined) {
    if (!freeName) return { failure: { rule: "NTS-181", message: "A free note name must be non-empty" } };
    if (storage.note_name_regex !== undefined) {
      let matcher: RegExp;
      try {
        matcher = fullPattern(storage.note_name_regex);
      } catch {
        return { failure: { rule: "FND-31", message: "Invalid note_name_regex regular expression" } };
      }
      if (!matcher.test(freeName.normalize("NFC"))) {
        return { failure: { rule: "NTS-182", message: `Free note name ${freeName} does not match note_name_regex` } };
      }
    }
    name = freeName;
  }
  const basename = `${prefix}${name}${suffix}`.normalize("NFC");
  if (!basename || basename.startsWith("."))
    return { failure: { rule: "NTS-134", message: "Resolved note basename must be non-empty and must not begin with a dot" } };
  // The note folder takes the name part, without the affixes (NTS-198).
  const noteFolder = own ? name.normalize("NFC") : "";
  if (own && (!noteFolder || noteFolder.startsWith(".")))
    return { failure: { rule: "NTS-134", message: "A note folder name must be non-empty and must not begin with a dot" } };
  const container = [folder, noteFolder].filter(Boolean).join("/");
  const path = `${container ? `${container}/` : ""}${basename}.md`.normalize("NFC");
  if (/[\\\p{Cc}]/u.test(path) || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return { failure: { rule: "NTS-180", message: "Resolved note path contains unsafe characters or segments" } };
  }
  return { path };
}

/** A note's name part and which affixes it carried (NTS-192). */
export interface NamePart extends AffixPresence {
  name: string;
}

// The resolved text of one affix, or undefined when it cannot be resolved (NTS-193).
function resolvedAffix(
  storage: StoragePatterns,
  key: "note_name_prefix" | "note_name_suffix",
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): string | undefined {
  const affix = storage[key];
  if (!affix) return "";
  const parts = resolveParts({ folder_pattern: "", [key]: affix }, values, fields, timezone, linked);
  if ("failure" in parts) return undefined;
  return (key === "note_name_prefix" ? parts.prefix : parts.suffix).normalize("NFC");
}

/**
 * The basename without `.md` and the resolved affixes it carries (NTS-192):
 * overlapping affixes and unresolvable ones are kept (NTS-193), and an optional
 * affix is removed only when text remains (NTS-189).
 */
export function namePart(
  storage: StoragePatterns | undefined,
  path: string,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): NamePart {
  const basename = (path.normalize("NFC").split("/").pop() ?? "").replace(/\.md$/u, "");
  if (!storage) return { name: basename, ...omitted };
  const prefix = resolvedAffix(storage, "note_name_prefix", values, fields, timezone, linked) ?? "",
    suffix = resolvedAffix(storage, "note_name_suffix", values, fields, timezone, linked) ?? "";
  let cutPrefix = prefix !== "" && basename.startsWith(prefix),
    cutSuffix = suffix !== "" && basename.endsWith(suffix);
  if (cutPrefix && cutSuffix && prefix.length + suffix.length > basename.length) cutPrefix = cutSuffix = false;
  const left = () => basename.length - (cutPrefix ? prefix.length : 0) - (cutSuffix ? suffix.length : 0);
  if (cutSuffix && storage.note_name_suffix?.optional === true && left() === 0) cutSuffix = false;
  if (cutPrefix && storage.note_name_prefix?.optional === true && left() === 0) cutPrefix = false;
  return {
    name: basename.slice(cutPrefix ? prefix.length : 0, basename.length - (cutSuffix ? suffix.length : 0)),
    prefix: cutPrefix,
    suffix: cutSuffix,
  };
}

/**
 * The Core `title` absence fallback: the name part under the storage contract
 * the note's archived state selects, resolving affixes without the title (NTS-192, NTS-193).
 */
export function titleFallback(
  storage: StorageDefinition | undefined,
  path: string,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): string {
  const { title: _title, ...others } = values;
  const branch = values.archived === true && storage?.archive ? storage.archive : storage;
  return namePart(branch, path, others, fields, timezone, linked).name;
}

/**
 * The name part a writer keeps when moving a note to a free-name contract
 * (NTS-183): the basename between the source contract's affixes it carries.
 */
export function currentNamePart(
  storage: StoragePatterns | undefined,
  path: string,
  values: Record<string, unknown>,
  fields: Fields,
  timezone: string,
  linked?: LinkedNotePath,
): string {
  return namePart(storage, path, values, fields, timezone, linked).name;
}
