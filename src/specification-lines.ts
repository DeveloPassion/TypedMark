/**
 * The compatibility lines of the specification that this tool implements, each with
 * its highest implemented version (FND-8). Every question about a declared
 * `specification_version` goes through this module; the versions of extension
 * contracts are other versions.
 */
export const IMPLEMENTED_LINES = { "0.1": "0.1.2", "0.2": "0.2.0", "0.3": "0.3.0", "0.4": "0.4.0", "0.5": "0.5.0" } as const;
export type SpecificationLine = keyof typeof IMPLEMENTED_LINES;

/** The highest version of the newest line. A report names it when the collection declares nothing that can be used. */
export const LATEST_VERSION = IMPLEMENTED_LINES["0.5"];

export function isSpecificationVersion(version: unknown): version is string {
  return typeof version === "string" && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/u.test(version);
}

/** The implemented line of a version; undefined for another line and for what is no version (FND-12). */
export function specificationLine(version: unknown): SpecificationLine | undefined {
  if (!isSpecificationVersion(version)) return undefined;
  const line = version.slice(0, version.lastIndexOf("."));
  return Object.hasOwn(IMPLEMENTED_LINES, line) ? (line as SpecificationLine) : undefined;
}

export const isImplementedLine = (version: unknown): boolean => specificationLine(version) !== undefined;

const patch = (version: string) => BigInt(version.slice(version.lastIndexOf(".") + 1));

/** A newer version in an implemented line: evaluated as well as this tool can, and so never completely (FND-10). */
export function isBestEffortVersion(version: unknown): boolean {
  const line = specificationLine(version);
  return line !== undefined && patch(version as string) > patch(IMPLEMENTED_LINES[line]);
}

/** A version up to the highest one of its line, which is evaluated completely (FND-9). */
export const isImplementedVersion = (version: unknown): boolean => isImplementedLine(version) && !isBestEffortVersion(version);

/**
 * The version under which a declared one is evaluated (CR-25). `edition` stands for the
 * highest version of its line, and it applies when the declared one cannot be used.
 */
export function evaluatedVersion(declared: unknown, edition: string = LATEST_VERSION): string {
  const line = specificationLine(declared);
  if (line === undefined) return edition;
  if (!isBestEffortVersion(declared)) return declared as string;
  return specificationLine(edition) === line ? edition : IMPLEMENTED_LINES[line];
}

/**
 * Whether the rules of line 0.2 decide. The later lines keep these rules. The version is
 * that of the artifact, or of the note type for a note (FND-6, FND-96).
 */
export const followsLine02 = (version: unknown): boolean => ["0.2", "0.3", "0.4", "0.5"].includes(specificationLine(version) ?? "");

/** Whether the rules of line 0.4 decide, which 0.5 keeps: a storage pattern can use the `safe` format (NTS-127). */
export const followsLine04 = (version: unknown): boolean => ["0.4", "0.5"].includes(specificationLine(version) ?? "");

/**
 * Whether the rules of line 0.5 decide: a wikilink by name can have the extension `.md` (NL-18), a view can
 * make the status of an item writable (CM-626), and a collection keeps its own metadata directory (SCE-198).
 */
export const followsLine05 = (version: unknown): boolean => specificationLine(version) === "0.5";
