import { parseMarkdown } from "./frontmatter";
import { exclusionPatterns, isExcluded, isSubtreeExcluded } from "./paths";

/** Which files below the root belong to a collection, for a program that walks its folders. Nested collections and links are for the reader of the files. */
export interface Scope {
  /** The normalized name of the metadata directory, in the root. */
  readonly metadata: string;
  /** Whether a path is typedmark.md, the metadata directory, or something in it. No pattern leaves these out. */
  governs(path: string): boolean;
  /** Whether a file is left out, or a folder with everything in it. */
  excludes(path: string, kind: "file" | "folder"): boolean;
}

/** The scope that the content of typedmark.md gives. For a content that cannot be read, it is the one without any setting. */
export function scopeOf(configuration?: Uint8Array): Scope {
  let config: Record<string, unknown> = {};
  try {
    if (configuration) config = parseMarkdown(configuration).data;
  } catch {
    // The model reports it, and nothing is written then.
  }
  const patterns = exclusionPatterns(config.exclude_paths);
  const metadata = (typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark").normalize("NFC");
  const governs = (path: string) => {
    const own = path.normalize("NFC");
    return own === "typedmark.md" || own === metadata || own.startsWith(`${metadata}/`);
  };
  return {
    metadata,
    governs,
    excludes: (path, kind) => !governs(path) && (kind === "folder" ? isSubtreeExcluded(path, patterns) : isExcluded(path, patterns)),
  };
}
