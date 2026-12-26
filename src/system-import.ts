import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, posix } from "node:path";
import { linkedNotePath } from "./note-links";
import { parseMarkdownWithNodes } from "./frontmatter";
import { expandObjectDefaults, isMapping } from "./field-values";
import { markerArchived } from "./archive-markers";
import { noteFieldDefinitions, type CollectionModel, type ManagedNote } from "./collection-model";
import { materializeStarters, MaterializationError, type StarterInput } from "./materialization";
import { readStableCollection } from "./snapshot";
import { formatPaths } from "./names-on-disk";
import { checkStoragePath, titleFallback } from "./storage";
import { deriveStarter, resolveTemplate } from "./templates";
import { readCollectionModel } from "./validator";
import { plainDataViolation } from "./plain-yaml";

/** Prepare source-owned bytes and new notes before creating a destination. */
export function prepareSystem(sourceRoot: string, schemaDirectory: string) {
  const includePaths = readdirSync(sourceRoot).filter((name) => /^(?:licen[cs]es?|notices?|copying|copyright|authors|attribution)(?:$|[._-])/iu.test(name));
  return readStableCollection(
    sourceRoot,
    (root, info) => {
      const model = readCollectionModel(
        { collectionRoot: root, schemaDirectory, mode: "system_definition" },
        { diagnosticPolicy: "strict", blockedPaths: info.blockedPaths },
      );
      if (!model.report.valid || model.configurationIssue || model.associationIssue)
        throw new Error(`Source system is not conforming: ${JSON.stringify(model.report.results)}`);
      const document = parseMarkdownWithNodes(readFileSync(join(root, "typedmark.md")), { preserveBodyLineEndings: true });
      const config = document.data;
      if (!document.frontmatter || typeof config.name !== "string" || typeof config.version !== "string" || !isMapping(config.scaffold))
        throw new Error("Source is not a versioned system definition");
      const violation = plainDataViolation(document.frontmatter);
      if (violation) throw new MaterializationError("SCE-160", `System configuration uses ${violation}`);
      const declaredMetadata = typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark";
      const metadataEntry = readdirSync(root, { withFileTypes: true }).find(
        (entry) => entry.isDirectory() && entry.name.normalize("NFC") === declaredMetadata.normalize("NFC"),
      );
      const metadataDirectory = metadataEntry?.name ?? declaredMetadata;
      // A system can spell a folder of the format in another case; what it brings has the name of the format.
      const { logical } = formatPaths(root, metadataDirectory.normalize("NFC"));
      const files = new Map<string, Buffer>();
      const directories = new Set<string>();
      const capture = (path: string) => {
        const absolute = join(root, path),
          entry = lstatSync(absolute);
        if (entry.isSymbolicLink()) throw new Error(`System import refuses symbolic link: ${path}`);
        if (entry.isDirectory()) {
          directories.add(logical(path));
          for (const child of readdirSync(absolute)) capture(`${path}/${child}`);
        } else if (entry.isFile()) files.set(logical(path), readFileSync(absolute));
        else throw new Error(`System import refuses non-file artifact: ${path}`);
      };
      if (metadataEntry) capture(metadataDirectory);
      for (const path of includePaths) capture(path);
      const notes = prepareStarters(model, Array.isArray(config.scaffold.notes) ? config.scaffold.notes : [], {
        root,
        metadataDirectory,
        occupied: ["typedmark.md", ...files.keys()],
        blockedPaths: info.blockedPaths,
      });
      return {
        configuration: document.frontmatter,
        body: document.body,
        files,
        directories,
        notes,
        metadataDirectory,
        source: { name: config.name, version: config.version },
        folders: Array.isArray(config.scaffold.folders) ? (config.scaffold.folders as string[]) : [],
      };
    },
    { includePaths, rejectMetadataLinks: true, artifactsOnly: true },
  );
}

/** Materialize scaffold notes against the schemas and configuration they will live under. */
export function prepareStarters(
  model: CollectionModel,
  entries: readonly unknown[],
  input: { root: string; metadataDirectory: string; occupied: readonly string[]; blockedPaths?: ReadonlySet<string> },
) {
  const starters: StarterInput[] = [];
  const derivedBodies = new Set<string>();
  for (const entry of entries) {
    if (!isMapping(entry) || typeof entry.note_type !== "string" || typeof entry.path !== "string")
      throw new MaterializationError("SCE-15", "Malformed scaffold note");
    if (Object.hasOwn(entry, "values") && !isMapping(entry.values)) throw new MaterializationError("SCE-128", "Scaffold values must be a mapping");
    const schema = model.schemas.get(entry.note_type)!;
    const selected = resolveTemplate(
      input.root,
      input.metadataDirectory,
      entry.note_type,
      schema,
      typeof entry.from_template === "string" ? entry.from_template : undefined,
      input.blockedPaths,
    );
    if (selected.kind === "invalid") throw new MaterializationError(selected.rule, selected.message);
    const templateViolation = selected.kind === "file" ? plainDataViolation(selected.document.frontmatter) : undefined;
    if (templateViolation) throw new MaterializationError("SCE-160", `Template ${selected.path} frontmatter uses ${templateViolation}`);
    if (selected.kind === "derived") derivedBodies.add(entry.path);
    starters.push({
      noteType: entry.note_type,
      path: entry.path,
      starter: deriveStarter(schema, model.config, selected.kind === "file" ? selected.document : undefined),
      values: entry.values as Record<string, unknown> | undefined,
    });
  }
  const notes = materializeStarters(starters, model.schemas, model.config);
  const occupied = new Set(input.occupied.map((path) => path.normalize("NFC")));
  const prepared = notes.map((note) => {
    const schema = model.schemas.get(note.noteType)!,
      fields = noteFieldDefinitions(schema);
    const effective: Record<string, unknown> = Object.create(null);
    for (const [field, definition] of Object.entries(fields)) {
      const value = Object.hasOwn(note.data, field)
        ? note.data[field]
        : field === "archived" && markerArchived(model.config, note.path, note.data) !== undefined
          ? markerArchived(model.config, note.path, note.data)
          : Object.hasOwn(definition, "default_value")
            ? definition.default_value
            : field === "note_type"
              ? note.noteType
              : definition.nullable
                ? null
                : undefined;
      if (value !== undefined) effective[field] = expandObjectDefaults(value, definition);
    }
    const managed: ManagedNote = {
      path: note.path.normalize("NFC"),
      noteType: note.noteType,
      stored: note.data,
      values: effective,
      fields,
      body: note.body,
      problems: [],
    };
    return { note, schema, fields, effective, managed };
  });
  // Scaffold notes are not a collection yet: linked-note placeholders resolve among them (NTS-184).
  const managed = prepared.map((entry) => entry.managed);
  const starterModel: CollectionModel = { ...model, notes: managed, documents: managed, assets: new Set() };
  for (const { note, schema, fields, effective, managed: source } of prepared) {
    const scaffoldLink = linkedNotePath(starterModel, source);
    // The title falls back to the name part once the other values are known (NTS-192).
    if (Object.hasOwn(fields, "title") && !Object.hasOwn(note.data, "title") && !Object.hasOwn(fields.title!, "default_value"))
      effective.title = titleFallback(schema.storage, note.path, effective, fields, model.config.timezone ?? "UTC", scaffoldLink);
    if (schema.headings.require_h1_title && derivedBodies.has(note.path)) {
      if (typeof effective.title !== "string") throw new MaterializationError("RHT-52", "A required H1 needs a concrete title");
      note.body = `# ${effective.title}\n\n${note.body}`;
    }
    const storage = effective.archived === true ? (schema.storage.archive ?? schema.storage) : schema.storage;
    const resolution = checkStoragePath(storage, note.path, effective, fields, model.config.timezone ?? "UTC", scaffoldLink);
    if ("failure" in resolution) throw new MaterializationError(resolution.failure.rule, resolution.failure.message);
    if (resolution.path.normalize("NFC") !== note.path.normalize("NFC"))
      throw new MaterializationError("NTS-148", `Scaffold path ${note.path} differs from effective storage path ${resolution.path}`);
    if (occupied.has(note.path.normalize("NFC"))) throw new MaterializationError("NTS-152", `Scaffold path is occupied: ${note.path}`);
    occupied.add(note.path.normalize("NFC"));
  }
  return notes;
}
