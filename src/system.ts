import { mkdir, mkdtemp, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { stringify } from "yaml";
import { InputError, reasonOf } from "./errors";
import { exactJson } from "./exact-reading";
import { getCapabilities } from "./adapter";
import { parseMarkdown } from "./frontmatter";
import type { ValidationReport } from "./types";
import { readCollectionModel, validateCollection } from "./validator";
import { readStableCollection } from "./snapshot";
import { prepareSystem } from "./system-import";
import { instantiateConfiguration } from "./system-configuration";

export interface InstantiateSystemInput {
  sourceRoot: string;
  targetRoot: string;
  collectionName: string;
  description?: string;
  schemaDirectory: string;
}

export interface InstantiationResult {
  source: { name: string; version: string };
  createdPaths: string[];
  report: ValidationReport;
  validateOffline(): ValidationReport;
}

// "ready" is limited to a validated target with no requested version change;
// this command cannot certify target-collection impact or apply an update.
export type MigrationReadiness = { status: "ready"; reasons: [] } | { status: "manual_resolution_required"; reasons: string[] };

export async function instantiateSystem(input: InstantiateSystemInput): Promise<InstantiationResult> {
  const sourceRoot = resolve(input.sourceRoot);
  const targetRoot = resolve(input.targetRoot);
  checkTarget(targetRoot, [sourceRoot]);
  const prepared = prepareSystem(sourceRoot, input.schemaDirectory);
  const configuration = instantiateConfiguration(prepared.configuration, {
    name: input.collectionName,
    description: input.description,
    source: prepared.source,
  });
  const published = await publishCollection(targetRoot, input.schemaDirectory, {
    ...prepared,
    configuration: `---\n${configuration}---\n${prepared.body}`,
    notes: () => prepared.notes,
  });
  return { source: prepared.source, ...published };
}

/** Refuse an existing target, and one that shares files with a source. */
export function checkTarget(targetRoot: string, sourceRoots: readonly string[]): void {
  const existing = lstatSync(targetRoot, { throwIfNoEntry: false });
  const hint = existing?.isDirectory() ? ". This makes a new folder; the command adopt makes a folder of notes a collection" : "";
  if (existing) throw new InputError(`Target already exists: ${targetRoot}${hint}`);
  let existingParent = dirname(targetRoot);
  while (!existsSync(existingParent)) {
    if (dirname(existingParent) === existingParent) throw new InputError(`There is no ${existingParent}`);
    existingParent = dirname(existingParent);
  }
  const physicalTarget = resolve(realpathSync(existingParent), relative(existingParent, targetRoot));
  for (const sourceRoot of sourceRoots) {
    const targetFromSource = relative(realpathSync(sourceRoot), physicalTarget);
    if (
      !targetFromSource ||
      (targetFromSource !== ".." && !targetFromSource.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) && !isAbsolute(targetFromSource))
    ) {
      throw new InputError("The import target must be outside the source system");
    }
  }
}

/** The staged collection breaks a rule; other failures are about the disk. */
export class NonconformingError extends InputError {}

export interface CollectionContents {
  directories: Iterable<string>;
  files: ReadonlyMap<string, Buffer>;
  /** The whole `typedmark.md`. */
  configuration: string;
  folders: readonly string[];
  /** Called once the governed files are staged. */
  notes(stagingRoot: string): Array<{ path: string; noteType: string; data: Record<string, unknown>; body: string }>;
}

/** Stage a new collection beside its target, validate it, and publish it whole or not at all. */
export async function publishCollection(
  targetRoot: string,
  schemaDirectory: string,
  contents: CollectionContents,
): Promise<Omit<InstantiationResult, "source">> {
  const capabilities = getCapabilities().extensions;
  const parent = dirname(targetRoot);
  // Deepest first. Only these may be removed after a failure.
  const created: string[] = [];
  for (let folder = parent; !existsSync(folder); folder = dirname(folder)) created.push(folder);
  let stagingRoot: string | undefined;
  try {
    await mkdir(parent, { recursive: true });
    stagingRoot = await mkdtemp(join(parent, ".typedmark-instantiate-"));
    for (const path of contents.directories) await mkdir(safeTarget(stagingRoot, path), { recursive: true });
    for (const [path, bytes] of contents.files) {
      await mkdir(dirname(safeTarget(stagingRoot, path)), { recursive: true });
      await writeFile(safeTarget(stagingRoot, path), bytes, { flag: "wx" });
    }
    await writeFile(join(stagingRoot, "typedmark.md"), contents.configuration, { flag: "wx" });

    const createdPaths = ["typedmark.md"];
    for (const folder of contents.folders) {
      const destination = safeTarget(stagingRoot, folder);
      await mkdir(destination, { recursive: true });
      createdPaths.push(`${normalized(folder)}/`);
    }
    const notes = contents.notes(stagingRoot);
    for (const note of notes) {
      const destination = safeTarget(stagingRoot, note.path);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, serializeMarkdown(note.data, note.body), { flag: "wx" });
      createdPaths.push(normalized(relative(stagingRoot, destination)));
    }

    const target = readStableCollection(stagingRoot, (root, info) =>
      readCollectionModel(
        { collectionRoot: root, schemaDirectory, mode: "instantiated_collection", supportedExtensions: capabilities },
        { diagnosticPolicy: "strict", blockedPaths: info.blockedPaths },
      ),
    );
    const report = target.report;
    if (!report.valid) throw new NonconformingError(`Instantiated collection is not conforming: ${exactJson(report.results)}`);
    for (const note of notes)
      if (!target.notes.some((actual) => actual.path === note.path.normalize("NFC") && actual.noteType === note.noteType))
        throw new NonconformingError(`MN-120: Scaffold note ${note.path} is not managed as ${note.noteType}`);
    if (lstatSync(targetRoot, { throwIfNoEntry: false })) throw new InputError(`Target already exists: ${targetRoot}`);
    await rename(stagingRoot, targetRoot);
    return {
      createdPaths: createdPaths.sort(),
      report,
      validateOffline: () =>
        validateCollection({ collectionRoot: targetRoot, schemaDirectory, mode: "instantiated_collection", supportedExtensions: capabilities }),
    };
  } catch (error) {
    if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true });
    // Parent folders made for this target go too, unless something else moved in.
    for (const folder of created) {
      if (!existsSync(folder)) continue;
      if (readdirSync(folder).length) break;
      await rmdir(folder);
    }
    throw error;
  }
}

export function checkMigrationReadiness(input: { systemRoot: string; fromVersion: string; schemaDirectory: string }): MigrationReadiness {
  try {
    return readStableCollection(
      resolve(input.systemRoot),
      (root, info): MigrationReadiness => {
        const model = readCollectionModel(
          { collectionRoot: root, schemaDirectory: input.schemaDirectory, mode: "system_definition" },
          { diagnosticPolicy: "strict", blockedPaths: info.blockedPaths },
        );
        if (!model.report.valid || model.report.evaluation !== "complete" || model.configurationIssue || model.associationIssue)
          return {
            status: "manual_resolution_required",
            reasons: ["The target system cannot be fully validated under the supported contracts."],
          };
        const config = model.config;
        const targetVersion = String(config.version ?? "");
        if (targetVersion === input.fromVersion) return { status: "ready", reasons: [] };
        const declaredMetadata = safeMetadataDirectory(config.metadata_directory).normalize("NFC");
        const metadataDirectory =
          readdirSync(root, { withFileTypes: true }).find((entry) => entry.isDirectory() && entry.name.normalize("NFC") === declaredMetadata)?.name ??
          declaredMetadata;
        const historyPath = join(root, metadataDirectory, "history.md");
        if (!existsSync(historyPath))
          return {
            status: "manual_resolution_required",
            reasons: [`The target system has no history.md for classifying the ${input.fromVersion} to ${targetVersion} update.`],
          };
        const history = parseMarkdown(readFileSync(historyPath)).data;
        const entries = Array.isArray(history.history) ? history.history : [];
        if (!entries.some((entry) => entry.version === input.fromVersion))
          return {
            status: "manual_resolution_required",
            reasons: ["The target system history is incomplete for this update."],
          };
        // History is necessary evidence, not target-aware impact analysis. This
        // bounded adapter cannot approve an actual migration from versions alone.
        return {
          status: "manual_resolution_required",
          reasons: ["The impact depends on the target collection; plan the update with the update command."],
        };
      },
      { artifactsOnly: true, rejectMetadataLinks: true },
    );
  } catch (error) {
    if (!reasonOf(error)) throw error;
    return { status: "manual_resolution_required", reasons: ["The target system could not be read as a stable, interpretable snapshot."] };
  }
}

export function serializeMarkdown(frontmatter: Record<string, unknown>, body: string): string {
  // Keep all content; quoted multiline strings also preserve all-space lines
  // that the library's block-scalar serializer otherwise drops.
  return `---\n${stringify(frontmatter, { lineWidth: 0, blockQuote: false })}---\n${body}`;
}

function safeTarget(root: string, requestedPath: string): string {
  const target = resolve(root, requestedPath);
  const relativePath = relative(resolve(root), target);
  if (relativePath === ".." || relativePath.startsWith(`..\\`) || relativePath.startsWith("../") || isAbsolute(relativePath))
    throw new InputError(`Path escapes target root: ${requestedPath}`);
  return target;
}

function normalized(path: string): string {
  return path.replaceAll("\\", "/");
}

function safeMetadataDirectory(value: unknown): string {
  return typeof value === "string" && value !== "." && value !== ".." && /^[^/\\]+$/.test(value) ? value : ".typedmark";
}
