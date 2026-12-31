import { addedFindings } from "./added-findings";
import { bytesOf, textOf } from "./bytes";
import type { PlannedWrite } from "./change";
import { byName, type CollectionFiles } from "./collection-files";
import { type CollectionModel, configurationIssues } from "./collection-model";
import { collectionState, withNotesOf } from "./collection-state";
import { digest } from "./digest";
import { editFrontmatter, editNestedScalar, type EditIssue, type EditPlan, hasComment } from "./edits";
import { messageOf, reasonOf } from "./errors";
import { folderObstacle, isSameName, namesOf, type Recased, vaultName } from "./names";
import { parseNoteLink } from "./note-links";
import { isWork, WINDOWS_NAME } from "./paths";
import { dirname, join } from "./posix-path";
import { modelOf, type Reading } from "./reading";
import { scopeOf } from "./scope";
import type { StorageDefinition } from "./storage";
import { linksOf, literals, textsOf } from "./writer-values";

const CONFIGURATION = "typedmark.md";
const KEY = "metadata_directory";
const DEFAULT = ".typedmark";
/** The keys that come before this one in the table of the format. */
const ORDER = ["specification_version", "extensions", "name", "description", "label", "keywords", KEY];
/** Folders of other programs. Each one takes such a folder for its own as soon as it is there. */
const FOREIGN = [".git", ".obsidian", ".trash"];

/** Another name for the metadata directory. `changeOf` and `applyEdit` take it as each other plan. */
export interface MetadataPlan extends Omit<PlannedWrite, "unresolved">, Pick<EditPlan, "notRewritten" | "unresolved"> {
  /** The name now, as the root of the collection lists it. */
  from: string;
  to: string;
}

/**
 * Plan another name for the metadata directory: the folder gets it with everything in it, and typedmark.md says it.
 * No link reaches a file in the directory for the format, so none is rewritten (ER-11). `notRewritten` names each file that
 * names the directory by its old path.
 */
export function planMetadataDirectory(reading: Reading, name: string): MetadataPlan {
  const { files } = reading;
  const to = name.normalize("NFC");
  // Before the model, so that a change during the reading is one after the plan.
  const seen = collectionState(files, { notes: false });
  const model = modelOf(reading);
  const old = scopeOf(files.exists(CONFIGURATION) ? contentOf(files, CONFIGURATION) : undefined).metadata;
  const from = namesOf(files).forms(old, "folder")[0]!;
  const plan: MetadataPlan = { from, to, notRewritten: [], files: [], moves: [], removed: [], carried: [], read: new Map(), state: seen, unresolved: [] };
  const refuse = (rule: string, message: string) => void plan.unresolved.push({ rule, message });

  if (reading.interrupted) refuse("ER-14", reading.interrupted);
  // The model only says that it cannot find the directory.
  const missing = folderObstacle(files, { from, to: from });
  for (const { rule, message } of configurationIssues(model, "ER-14")) refuse(rule, missing && rule === "FND-76" ? missing : message);
  if (plan.unresolved.length) return plan;
  plan.state = withNotesOf(seen, model);
  const reason = whyNot(files, model, { from, to });
  if (reason) refuse(reason.rule, reason.message);
  if (reason) return plan;

  const folders = [{ from, to }];
  const bytes = files.read(CONFIGURATION, true);
  let content: string;
  try {
    content = withName(textOf(bytes), to);
  } catch (error) {
    refuse("ER-14", `${CONFIGURATION} cannot be changed: ${messageOf(error)}`);
    return plan;
  }
  const after = modelOf({ ...reading, files: renamed(files, folders[0]!, bytesOf(content)) });
  const before = model.report.results.map((result) => ({ ...result, path: moved(result.path, old, to) }));
  const [added] = addedFindings(before, after.report.results, []);
  if (added) refuse("ER-14", `${added.path} would have a new problem: ${added.message}`);
  if (added) return plan;
  plan.folders = folders;
  plan.files.push({ path: CONFIGURATION, content });
  plan.read.set(CONFIGURATION, digest(bytes));
  plan.notRewritten = oldNames(reading, model, from, to);
  return plan;
}

const moved = (path: string, from: string, to: string) => (path === from || path.startsWith(`${from}/`) ? to + path.slice(from.length) : path);

/** Why the directory cannot have this name. */
function whyNot(files: CollectionFiles, { config, schemas }: CollectionModel, { from, to }: Recased): EditIssue | undefined {
  const no = (rule: string, reason: string) => ({ rule, message: `The metadata directory cannot be named ${JSON.stringify(to)}: ${reason}` });
  if (["", ".", ".."].includes(to) || /[/\\\p{Cc}]/u.test(to)) return no("CM-537", "it must be one name, without a separator");
  // The collection can go to another system, so the name has to be possible on each one.
  if (WINDOWS_NAME.test(to)) return no("ER-14", "Windows does not keep this name");
  if (to !== vaultName(to)) return no("ER-14", "Obsidian writes a normal space for a no-break space");
  if (isWork(to.toLowerCase()) || FOREIGN.some((other) => isSameName(other, to))) return no("ER-14", "another program or a write uses this folder");
  if (to === from.normalize("NFC")) return no("ER-14", "it has this name already");
  if (typeof config.assets_directory === "string" && isSameName(config.assets_directory, to)) return no("CM-32", "it is the assets_directory");
  const obstacle = folderObstacle(files, { from, to });
  if (obstacle) return no("ER-14", obstacle);
  // No note can be in the directory, so such a type could file no note any more.
  const [type] = typesFiledIn(to, schemas);
  if (type !== undefined) return no("CM-548", `the type ${type} files its notes there`);
  return undefined;
}

type Schemas = Iterable<readonly [type: string, schema: { storage?: unknown } | undefined]>;
/** The types that file their notes, or their archived ones, in the metadata directory, where no note can be (CM-548). With `before`, only those that did not have this folder there. */
export function typesFiledIn(metadata: string, schemas: Schemas, before: Schemas = []): string[] {
  const inside = (schema: { storage?: unknown } | undefined): string[] => {
    const storage = schema?.storage as StorageDefinition | undefined;
    return [storage?.folder_pattern, storage?.archive?.folder_pattern].filter(
      (folder): folder is string => typeof folder === "string" && isSameName(folder.split("/")[0]!, metadata),
    );
  };
  const known = new Map(before);
  return [...schemas].flatMap(([type, schema]) => {
    const old = inside(known.get(type));
    return inside(schema).some((folder) => !old.includes(folder)) ? [type] : [];
  });
}
/** Why an update or an addition of a system stops for such a type. */
export const filedInMetadata = (type: string, metadata: string): string =>
  `The type ${type} files its notes in ${metadata}, the metadata directory of the collection; rename that directory first`;

/** typedmark.md with another name, and each other byte as it was. */
function withName(text: string, to: string): string {
  // The default needs no key, as in a new collection. A key with a comment stays, because the comment would go with it.
  if (to === DEFAULT && !hasComment(text, KEY)) return editFrontmatter(text, { [KEY]: undefined });
  return editNestedScalar(text, [KEY], to) ?? editFrontmatter(text, { [KEY]: to }, ORDER);
}

/** The files after the change, for the model of it. */
function renamed(files: CollectionFiles, { from, to }: Recased, configuration: Uint8Array): CollectionFiles {
  const old = (path: string) => moved(path, to, from);
  return {
    exists: (path) => files.exists(old(path)),
    kind: (path) => files.kind(old(path)),
    list: (folder) => {
      const entries = files.list(old(folder));
      return folder ? entries : entries.map(({ name, kind }) => ({ name: name === from ? to : name, kind })).sort(byName);
    },
    read: (path, patient) => (path === CONFIGURATION ? configuration : files.read(old(path), patient)),
  };
}

/** What a file has. Undefined when nobody may read it, because such a file is left as it is. */
function contentOf(files: CollectionFiles, path: string): Uint8Array | undefined {
  try {
    return files.read(path);
  } catch (error) {
    // Files in memory have to say what is in a canvas.
    if (!reasonOf(error) || (error as { code?: string }).code === "ENODATA") throw error;
    return undefined;
  }
}

/** The files that name the directory by its old path, with the path that each one has after the change. */
function oldNames({ files, folder: root }: Reading, model: CollectionModel, from: string, to: string): string[] {
  const spelled = (value: string) => value.normalize("NFC").toLowerCase();
  const old = spelled(from);
  const above = `/${spelled(root.replaceAll("\\", "/")).replace(/^\/+|\/+$/gu, "")}/`;
  /** Whether a path from the root of the collection, or from above it in a larger vault, goes into the directory. */
  const inside = (value: string, whole = false): boolean => {
    const path = spelled(value);
    const at = (rest: string) => rest.startsWith(`${old}/`) || (whole && rest === old);
    if (at(path)) return true;
    for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1))
      if (at(path.slice(end + 1)) && above.endsWith(`/${path.slice(0, end + 1)}`)) return true;
    return false;
  };
  const linked = (source: string, raw: string): boolean => {
    const link = parseNoteLink(raw);
    // A link inside the directory needs its name only when it goes out and in again.
    if (!link || !spelled(link.target).split("/").includes(old)) return false;
    if (link.form === "wikilink" && !link.target.includes("/")) return false;
    const fromRoot = link.target.startsWith("/") || (link.form === "wikilink" && !/^\.\.?\//u.test(link.target));
    return inside(fromRoot ? link.target.replace(/^\//u, "") : join(dirname(source), link.target), true);
  };
  const names = (path: string, text: string): boolean => {
    const isBase = /\.base$/iu.test(path);
    const texts = isBase || /\.canvas$/iu.test(path) ? textsOf(path, text) : [];
    return (
      texts.some((value) => inside(value) || (isBase && literals(value).some((literal) => inside(literal.value, true)))) ||
      (texts.length ? texts : [text]).some((value) => linksOf(value).some((raw) => linked(path, raw)))
    );
  };
  const disk = namesOf(files);
  const governed = filesIn(files, from);
  const others = [...new Set([...model.documents.map(({ path }) => path), ...model.assets])].flatMap((path) => disk.forms(path));
  const found = [...others, ...governed].filter((path) => {
    if (!/\.(?:md|canvas|base)$/iu.test(path)) return false;
    const content = contentOf(files, path);
    const text = content && textOf(content);
    // Most files do not have the name, also not in the letters of a URL, and to look for links takes time.
    return !!text && (spelled(text).includes(old) || text.includes("%")) && names(path.normalize("NFC"), text);
  });
  const { assets_directory: assets } = model.config;
  if (typeof assets === "string" && inside(assets)) found.push(CONFIGURATION);
  return found.map((path) => moved(path, from, to).normalize("NFC")).sort();
}

function filesIn(files: CollectionFiles, folder: string): string[] {
  try {
    return files.list(folder).flatMap(({ name, kind }) => {
      const path = `${folder}/${name}`;
      return kind === "folder" ? filesIn(files, path) : kind === "file" ? [path] : [];
    });
  } catch (error) {
    if (!reasonOf(error)) throw error;
    return [];
  }
}
