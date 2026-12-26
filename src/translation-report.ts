import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseMarkdown } from "./frontmatter";
import { namesOnDisk } from "./names-on-disk";
import { compareUnicodeCodePoints } from "./order";
import { SchemaRegistry } from "./schema-registry";
import { lookupTags, readTranslations, TRANSLATIONS, translator, trimmed } from "./translations";
import { readCollectionModel } from "./validator";

type Data = Record<string, any>;

export interface TranslationReport {
  language: string;
  /** Texts that the language shows as their author wrote them, with the files that have them. */
  missing: Array<{ text: string; paths: string[] }>;
  /** Entries of the artifacts for this language that match no text (TRN-12). */
  unmatched: Array<{ path: string; text: string }>;
  /** Why an artifact, or all of them, are not used. */
  problems: Array<{ path: string; rule_id: string; message: string }>;
}

/** The artifacts of a collection that a display can use, and the findings about the others. */
export function collectionTranslations(collectionRoot: string, schemaDirectory: string) {
  const model = readCollectionModel({ collectionRoot, schemaDirectory });
  if (model.configurationIssue) throw new Error(model.configurationIssue);
  const declared = typeof model.config.metadata_directory === "string" ? model.config.metadata_directory : ".typedmark";
  const metadata = namesOnDisk(collectionRoot).forms(declared, "folder")[0]!;
  // Without the declaration, no artifact is used (TRN-17).
  const read = model.report.evaluated_extensions[TRANSLATIONS]
    ? readTranslations(collectionRoot, metadata, new SchemaRegistry(schemaDirectory))
    : { artifacts: [], failures: [] };
  // The failures are those of the reading, so a category that is `off` hides none of them here.
  const problems = [
    ...read.failures.map(({ path, rule, message }) => ({ path: path.normalize("NFC"), rule_id: rule, message })),
    ...model.report.results.filter(({ extension }) => extension === TRANSLATIONS).map(({ path, rule_id, message }) => ({ path, rule_id, message })),
  ];
  return { model, metadata, artifacts: read.artifacts, problems };
}

/** What a translation file of one language still needs, and what it no longer needs. */
export function reportTranslations(collectionRoot: string, schemaDirectory: string, language: string): TranslationReport {
  const { metadata, artifacts, problems } = collectionTranslations(collectionRoot, schemaDirectory);
  const texts = translatableTexts(collectionRoot, metadata, problems);
  const find = translator(artifacts, language);
  const tags = lookupTags(language);
  const known = new Set(texts.keys());
  return {
    language,
    missing: [...texts].filter(([text]) => find(text) === undefined).map(([text, paths]) => ({ text, paths: [...paths] })),
    unmatched: artifacts
      .filter(({ locale }) => tags.includes(locale.toLowerCase()))
      .flatMap(({ path, texts: entries }) => entries.filter(({ text }) => !known.has(trimmed(text))).map(({ text }) => ({ path, text })))
      .sort((left, right) => compareUnicodeCodePoints(left.path, right.path)),
    problems,
  };
}

/** Keys whose values are data of the author's notes or of a vendor, never a text about the structure. */
const OPAQUE = new Set(["default_value", "const_value", "allowed_values", "examples", "value", "values", "scaffold", "when", "where"]);

/**
 * Every translatable text of a collection with the files that have it, in the order in
 * which they are found (TRN-10). An identifier counts where a `label` can stand and is omitted.
 */
function translatableTexts(root: string, metadata: string, problems: TranslationReport["problems"]): Map<string, Set<string>> {
  const texts = new Map<string, Set<string>>();
  let path = "";
  const add = (value: unknown) => {
    if (typeof value !== "string" || !trimmed(value)) return;
    const text = trimmed(value);
    texts.set(text, (texts.get(text) ?? new Set()).add(path));
  };
  const isMap = (value: unknown): value is Data => value !== null && typeof value === "object" && !Array.isArray(value);
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isMap(node)) return;
    for (const [key, value] of Object.entries(node)) {
      if (key.startsWith("x_") || OPAQUE.has(key)) continue;
      // The keys of these two mappings are field names, whatever word they are.
      if ((key === "frontmatter" || key === "fields") && isMap(value))
        for (const [name, definition] of Object.entries(value)) {
          add((definition as Data)?.label ?? name);
          walk(definition);
        }
      else if (key === "label" || key === "description") add(value);
      else if (key === "when_to_use" || key === "when_not_to_use") (Array.isArray(value) ? value : [value]).forEach(add);
      else {
        // A board always has the label of its other column, and with lanes that of its empty one (TRN-10).
        if (key === "board" && isMap(value)) {
          add(value.unmapped_label ?? "Other");
          if (value.lanes) add(value.lanes.empty_label ?? "None");
        }
        walk(value);
      }
    }
  };
  const read = (file: string, visit: (data: Data) => void) => {
    path = file;
    try {
      visit(parseMarkdown(readFileSync(join(root, file))).data as Data);
    } catch (error) {
      problems.push({ path, rule_id: "TRN-10", message: `Its texts cannot be read: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
  read("typedmark.md", (config) => {
    add(config.label ?? config.name);
    walk(config);
  });
  /** The key that names an artifact of each folder; automation rules have no label. */
  const folders = { schemas: "note_type", "property-sets": "property_set", datasets: "dataset", views: "view", automations: undefined };
  for (const [folder, identity] of Object.entries(folders)) {
    const directory = join(root, metadata, folder);
    if (!existsSync(directory) || !lstatSync(directory).isDirectory()) continue;
    const names = readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
      .map((entry) => entry.name)
      .sort(compareUnicodeCodePoints);
    for (const name of names)
      read(`${metadata}/${folder}/${name}`, (data) => {
        if (identity && data.label === undefined) add(basename(name, ".md"));
        walk(data);
        // A column and a calendar dimension without a label show their alias (CM-417, CM-427).
        for (const shown of [...(data.presentation?.fields ?? []), ...(data.presentation?.calendar?.dates ?? [])])
          if (shown.label === undefined) add(shown.column);
      });
  }
  return texts;
}
