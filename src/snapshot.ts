import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryFiles } from "./collection-files";
import { InputError } from "./errors";
import { parseMarkdown } from "./frontmatter";
import { CONFIGURATION, ignoresCase } from "./names-on-disk";
import { exclusionPatterns, isExcluded, isSubtreeExcluded } from "./paths";
import { isWork } from "./work-folder";

export class SnapshotChangedError extends InputError {}
export interface SnapshotInfo {
  blockedPaths: ReadonlySet<string>;
}
interface SnapshotOptions {
  includePaths?: readonly string[];
  rejectMetadataLinks?: boolean;
  /** Capture configuration, metadata and explicit inclusions, not current notes/assets. */
  artifactsOnly?: boolean;
}
interface CaptureOptions extends SnapshotOptions {
  /** Read only the Markdown files. Of each other file only the path counts for a model. */
  markdownOnly?: boolean;
}
const UNREAD = Buffer.alloc(0);
interface Capture {
  files: Map<string, Buffer>;
  blockedPaths: Set<string>;
  includedDirectories: Set<string>;
  /** Whether the disk finds a name in another case. */
  folds: boolean;
}

/**
 * One state of the files that a model reads, in memory: they were the same twice, one time after
 * the other. Two states with one fingerprint give one model.
 */
export function stableFiles(root: string, options: SnapshotOptions = {}): SnapshotInfo & { files: () => MemoryFiles; fingerprint: string } {
  const wanted = { ...options, markdownOnly: true };
  const captured = capture(root, wanted);
  const print = fingerprint(captured);
  if (fingerprint(capture(root, wanted)) !== print) throw new SnapshotChangedError("The collection changed while its snapshot was being read");
  const files = () => new MemoryFiles(captured.files, { ignoresCase: captured.folds, folders: captured.includedDirectories });
  return { files, blockedPaths: captured.blockedPaths, fingerprint: print };
}

/** The same for a reader that needs a folder: a copy in the temporary folder, with the content of each file. */
export function readStableCollection<T>(root: string, read: (snapshotRoot: string, info: SnapshotInfo) => T, options: SnapshotOptions = {}): T {
  const captured = capture(root, options);
  const before = fingerprint(captured);
  const snapshotRoot = mkdtempSync(join(tmpdir(), "typedmark-query-snapshot-"));
  try {
    for (const directory of captured.includedDirectories) mkdirSync(join(snapshotRoot, directory), { recursive: true });
    for (const [path, content] of captured.files) {
      const destination = join(snapshotRoot, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, content);
    }
    const result = read(snapshotRoot, { blockedPaths: captured.blockedPaths });
    if (fingerprint(capture(root, options)) !== before) throw new SnapshotChangedError("The collection changed while its snapshot was being read");
    return result;
  } finally {
    rmSync(snapshotRoot, { recursive: true, force: true });
  }
}

/** No operation reads a collection behind a link, so a caller can ask before it starts anything. */
export function refuseLinkedRoot(root: string): void {
  if (lstatSync(root).isSymbolicLink()) throw new SnapshotChangedError("A query collection root cannot be a symbolic link or junction");
}

function capture(root: string, options: CaptureOptions): Capture {
  refuseLinkedRoot(root);
  const files = new Map<string, Buffer>();
  const blockedPaths = new Set<string>();
  const includedDirectories = new Set<string>();
  let config: Record<string, unknown> = {};
  const configuration = join(root, "typedmark.md");
  if (existsSync(configuration) && !lstatSync(configuration).isSymbolicLink()) {
    const content = readFileSync(configuration);
    files.set("typedmark.md", content);
    try {
      config = parseMarkdown(content).data;
    } catch {
      /* The validator reports malformed configuration. */
    }
  }
  const excludes = exclusionPatterns(config.exclude_paths);
  const metadata = (typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark").normalize("NFC");
  const selections = (options.includePaths ?? []).map((path) => path.normalize("NFC"));
  const folds = ignoresCase(root);
  const visit = (directory: string, prefix = "", onlyGoverned = options.artifactsOnly === true) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!prefix && isWork(entry.name)) continue;
      // The configuration was read already, also when the folder lists it in another case.
      if (!prefix && folds && files.has("typedmark.md") && CONFIGURATION.test(entry.name)) continue;
      const path = prefix + entry.name;
      const absolute = join(directory, entry.name);
      const logicalPath = path.normalize("NFC");
      const included = selections.some((selected) => logicalPath === selected || logicalPath.startsWith(`${selected}/`));
      const leadsToSelection = selections.some((selected) => selected.startsWith(`${logicalPath}/`));
      const governed = logicalPath === "typedmark.md" || logicalPath === metadata || logicalPath.startsWith(`${metadata}/`) || included;
      if (onlyGoverned && !governed && !leadsToSelection) continue;
      if (entry.isSymbolicLink() || lstatSync(absolute).isSymbolicLink()) {
        if (governed || leadsToSelection) {
          if (options.rejectMetadataLinks) throw new SnapshotChangedError(`System import refuses symbolic link: ${path}`);
          blockedPaths.add(logicalPath);
        }
        continue;
      }
      const neededAncestor = entry.isDirectory() && leadsToSelection;
      if (onlyGoverned && !governed && !neededAncestor) continue;
      if (!governed && !neededAncestor && (entry.isDirectory() ? isSubtreeExcluded(path, excludes) : isExcluded(path, excludes))) continue;
      if (entry.isDirectory()) {
        const nested = !governed && existsSync(join(absolute, "typedmark.md"));
        if (nested && !neededAncestor) continue;
        if (included || (onlyGoverned && governed)) includedDirectories.add(path);
        // Crossing a nested collection for one explicit file does not admit siblings.
        visit(absolute, `${path}/`, onlyGoverned || nested);
      } else if (entry.isFile() && !files.has(path)) files.set(path, options.markdownOnly && !/\.md$/iu.test(path) ? UNREAD : readFileSync(absolute));
    }
  };
  visit(root);
  return { files, blockedPaths, includedDirectories, folds };
}

function fingerprint(captured: Capture): string {
  return JSON.stringify({
    folds: captured.folds,
    files: [...captured.files]
      .map(([path, content]) => [path, createHash("sha256").update(content).digest("hex")])
      .sort(([left], [right]) => (left! < right! ? -1 : left! > right! ? 1 : 0)),
    blockedPaths: [...captured.blockedPaths].sort(),
    includedDirectories: [...captured.includedDirectories].sort(),
  });
}
