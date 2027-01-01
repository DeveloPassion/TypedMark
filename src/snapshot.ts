import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { byName, type FolderState, MemoryFiles } from "./collection-files";
import { InputError } from "./errors";
import { diskFiles } from "./disk-files";
import { CONFIGURATION, ignoresCase, isCollection } from "./names";
import { isWork } from "./paths";
import { removeTemporary } from "./removal";
import { scopeOf } from "./scope";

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
export function stableFiles(root: string, options: SnapshotOptions = {}): FolderState {
  const wanted = { ...options, markdownOnly: true };
  const captured = capture(root, wanted);
  const print = fingerprint(captured);
  if (fingerprint(capture(root, wanted)) !== print) throw new SnapshotChangedError("The collection changed while its snapshot was being read");
  const files = () => {
    const memory = new MemoryFiles(captured.files, { ignoresCase: captured.folds });
    for (const folder of captured.includedDirectories) memory.mark(folder, "folder");
    return memory;
  };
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
    removeTemporary(snapshotRoot);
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
  const configuration = join(root, "typedmark.md");
  if (existsSync(configuration) && !lstatSync(configuration).isSymbolicLink()) files.set("typedmark.md", readFileSync(configuration));
  const scope = scopeOf(files.get("typedmark.md"));
  const selections = (options.includePaths ?? []).map((path) => path.normalize("NFC"));
  const folds = ignoresCase(diskFiles(root));
  const visit = (directory: string, prefix = "", onlyGoverned = options.artifactsOnly === true) => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort(byName)) {
      if (!prefix && isWork(entry.name)) continue;
      // The configuration was read already, also when the folder lists it in another case.
      if (!prefix && folds && files.has("typedmark.md") && CONFIGURATION.test(entry.name)) continue;
      const path = prefix + entry.name;
      const absolute = join(directory, entry.name);
      const logicalPath = path.normalize("NFC");
      const included = selections.some((selected) => logicalPath === selected || logicalPath.startsWith(`${selected}/`));
      const leadsToSelection = selections.some((selected) => selected.startsWith(`${logicalPath}/`));
      const governed = scope.governs(path) || included;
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
      if (!included && !neededAncestor && scope.excludes(path, entry.isDirectory() ? "folder" : "file")) continue;
      if (entry.isDirectory()) {
        const nested = !governed && isCollection(diskFiles(absolute), "");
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
