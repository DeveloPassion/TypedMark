import { basename } from "./posix-path";
import type { CollectionFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import { frontmatterFailureRule, parseMarkdown } from "./frontmatter";
import { compareUnicodeCodePoints } from "./order";
import type { SchemaRegistry } from "./schema-registry";
import { isImplementedLine, isImplementedVersion, isSpecificationVersion } from "./specification-lines";

/*
 * The texts of `typedmark:translations`: which artifacts can be used, and which text a
 * language gets. Display only: nothing here reaches validation or a stored value (TRN-13).
 */

export const TRANSLATIONS = "typedmark:translations";
/** The form of a `locale`, and of a requested language (TRN-5). */
export const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*(?![\s\S])/u;

export interface Translation {
  path: string;
  translation: string;
  locale: string;
  texts: Array<{ text: string; translation: string }>;
}
export interface TranslationFailure {
  code: "invalid_translation" | "unsupported_specification_version";
  path: string;
  rule: string;
  message: string;
}

/** Why a display does not use an artifact. */
export interface TranslationProblem {
  path: string;
  rule_id: string;
  message: string;
}

/** A text without the white space at its ends: the Unicode property, which is not the set of `String.trim` (TRN-11). */
export const trimmed = (text: string): string => text.replace(/^\p{White_Space}+|(?<!\p{White_Space})\p{White_Space}+$/gu, "");
const filled = (value: unknown): value is string => typeof value === "string" && trimmed(value) !== "";

/** The rule that a finding of the JSON Schema is about, by the key in question. */
const RULES: Record<string, string> = { translation: "TRN-4", description: "TRN-4", locale: "TRN-5", texts: "TRN-6" };

/** The artifacts of a collection that can be used (TRN-17), and why the others cannot. */
export function readTranslations(
  files: CollectionFiles,
  metadataDirectory: string,
  registry: SchemaRegistry,
): { artifacts: Translation[]; failures: TranslationFailure[]; incomplete: boolean } {
  const artifacts: Translation[] = [];
  const failures: TranslationFailure[] = [];
  let incomplete = false;
  const directory = `${metadataDirectory}/translations`;
  const entries = files.kind(directory) === "folder" ? files.list(directory) : [];
  for (const entry of entries) {
    if (entry.kind !== "file" || !entry.name.endsWith(".md")) continue;
    const path = `${directory}/${entry.name}`;
    const found: TranslationFailure[] = [];
    const fail = (rule: string, message: string) => void found.push({ code: "invalid_translation", path, rule, message });
    try {
      const parsed = parseMarkdown(files.read(path));
      const data = parsed.data as Record<string, any>;
      const version = data.specification_version;
      if (isSpecificationVersion(version) && !isImplementedVersion(version)) incomplete = true;
      if (isSpecificationVersion(version) && !isImplementedLine(version)) {
        failures.push({ code: "unsupported_specification_version", path, rule: "FND-92", message: `Unsupported artifact version ${version}` });
        continue;
      }
      if (!parsed.hasFrontmatter) fail("TRN-3", "Artifact requires frontmatter");
      else {
        const messages = new Map<string, string[]>();
        const report = (rule: string, message: string) => void messages.set(rule, [...(messages.get(rule) ?? []), message]);
        for (const { instancePath, keyword, message, params } of registry.validate("translation.schema.json", data)) {
          // The pattern `\S` has another white space than TRN-11, so the strings of the entries are checked below.
          if (keyword === "pattern" && instancePath.startsWith("/texts/")) continue;
          const key = params.additionalProperty ?? "";
          report(RULES[instancePath.split("/")[1] ?? ""] ?? "TRN-3", `${instancePath || "/"} ${message}${key && ` (${key})`}`);
        }
        const seen = new Set<string>();
        const repeated = new Set<string>();
        for (const [index, entry] of (Array.isArray(data.texts) ? data.texts : []).entries()) {
          const blank = ["text", "translation"].filter((key) => typeof entry?.[key] === "string" && !filled(entry[key]));
          for (const key of blank) report("TRN-6", `/texts/${index}/${key} has only white space`);
          // An entry that breaks TRN-6 is not compared (TRN-20).
          if (!filled(entry?.text) || !filled(entry?.translation) || Object.keys(entry).length !== 2) continue;
          const text = trimmed(entry.text);
          (seen.has(text) ? repeated : seen).add(text);
        }
        for (const [rule, texts] of messages) fail(rule, texts.join("; "));
        const artifact = data as Omit<Translation, "path">;
        if (typeof artifact.translation === "string" && artifact.translation !== basename(entry.name, ".md"))
          fail("TRN-2", `The basename must equal translation "${artifact.translation}"`);
        for (const text of repeated) fail("TRN-7", `Two entries have the text ${JSON.stringify(text)}`);
        if (!found.length) artifacts.push({ path, translation: artifact.translation, locale: artifact.locale, texts: artifact.texts });
      }
    } catch (error) {
      fail(frontmatterFailureRule(error, "TRN-9"), error instanceof Error ? error.message : String(error));
    }
    failures.push(...found);
  }
  return { artifacts, failures, incomplete };
}

/** The artifacts of a collection that a display can use, and the findings about the others. */
export function usableTranslations(model: CollectionModel): { artifacts: Translation[]; problems: TranslationProblem[] } {
  // Without the declaration, no artifact is used (TRN-17).
  const read = model.translations ?? { artifacts: [], failures: [] };
  // The failures are those of the reading, so a category that is `off` hides none of them here.
  const problems = [
    ...read.failures.map(({ path, rule, message }) => ({ path: path.normalize("NFC"), rule_id: rule, message })),
    ...model.report.results.filter(({ extension }) => extension === TRANSLATIONS).map(({ path, rule_id, message }) => ({ path, rule_id, message })),
  ];
  return { artifacts: read.artifacts, problems };
}

/** The requested tag and each shorter one, by the lookup of RFC 4647 section 3.4, in lower case (TRN-14). */
export function lookupTags(requested: string): string[] {
  const subtags = requested.toLowerCase().split("-");
  const tags: string[] = [];
  while (subtags.length) {
    tags.push(subtags.join("-"));
    subtags.pop();
    // A single character only introduces what follows it, so it does not stay at the end.
    while (subtags.at(-1)?.length === 1) subtags.pop();
  }
  return tags;
}

/** The translation of a text in a language; undefined when the author's text stays (TRN-11, TRN-14 to TRN-16). */
export function translator(artifacts: readonly Translation[], language: string | undefined): (text: string) => string | undefined {
  const ordered = [...artifacts].sort((left, right) => compareUnicodeCodePoints(left.translation, right.translation));
  const found = new Map<string, string>();
  // The nearest tag and the first artifact of a tag come first, so nothing replaces what is there.
  for (const tag of language === undefined ? [] : lookupTags(language))
    for (const artifact of ordered)
      if (artifact.locale.toLowerCase() === tag)
        for (const { text, translation } of artifact.texts) if (!found.has(trimmed(text))) found.set(trimmed(text), translation);
  return (text) => found.get(trimmed(text));
}
