import { isMap, isScalar } from "yaml";
import { parseMarkdownWithNodes } from "./frontmatter";
import { compareReleaseVersions } from "./history";

/*
 * What `compose`, `add`, and `update` know about `specification_version`: which of
 * two versions is newer, and whether two files differ in nothing else. Whether this
 * tool implements a version is a question for the validator, not for this module.
 */

export const newerVersion = (left: string, right: string): boolean => compareReleaseVersions(left, right) > 0;
/** The version of a collection that several sources make together (SCE-67). */
export const highestVersion = (versions: readonly string[]): string => versions.reduce((high, version) => (newerVersion(version, high) ? version : high));

/** Whether line 0.2 decides, for a composition by the version of its target, for an operation by that of its history (FND-97). */
export const followsLine02 = (version: string): boolean => !newerVersion("0.2.0", version);

/** A checkout can change line endings; that is not a change. */
export const sameText = (left: Buffer, right: Buffer): boolean => {
  const lines = (content: Buffer) => content.toString("latin1").replace(/\r\n/gu, "\n");
  return left.equals(right) || lines(left) === lines(right);
};

const VERSION = /^\d+\.\d+\.\d+$/u;
const EXPANSION = /^ {0,3}<!-- typedmark:expansion \{.*\} -->\s*$/u;
const QUERY_VERSION = /("specification_version"\s*:\s*")(\d+\.\d+\.\d+)(?=")/gu;

/** A file with each declared version changed: its own, that of its query, and those of the queries in its content expansions. */
function mapVersions(content: Buffer, change: (version: string) => string): Buffer {
  if (!content.includes("specification_version")) return content;
  let nodes: ReturnType<typeof parseMarkdownWithNodes>;
  try {
    nodes = parseMarkdownWithNodes(content);
  } catch {
    // What cannot be read has no version, and only the same bytes are the same content.
    return content;
  }
  // Lines and their endings, in turn.
  const parts = content.toString("utf8").split(/(\r\n|\r|\n)/u);
  const root = nodes.frontmatter?.contents;
  const query = isMap(root) ? root.get("query", true) : undefined;
  const yaml = nodes.frontmatter ? parts.filter((_, index) => index % 2 === 0).slice(1) : [];
  const scalars = [root, query].flatMap((map) => {
    const node = isMap(map) ? map.get("specification_version", true) : undefined;
    return isScalar(node) && node.range && VERSION.test(String(node.value)) ? [{ start: node.range[0], end: node.range[1], value: String(node.value) }] : [];
  });
  // From the last to the first, so the earlier offsets stay right in flow style.
  for (const { start, end, value } of scalars.sort((left, right) => right.start - left.start)) {
    let line = 0;
    let offset = start;
    while (offset > yaml[line]!.length) offset -= yaml[line++]!.length + 1;
    const text = parts[2 * (line + 1)]!;
    parts[2 * (line + 1)] = text.slice(0, offset) + change(value) + text.slice(offset + end - start);
  }
  for (let index = 0; index < parts.length; index += 2)
    if (EXPANSION.test(parts[index]!)) parts[index] = parts[index]!.replace(QUERY_VERSION, (_, key: string, value: string) => key + change(value));
  return Buffer.from(parts.join(""));
}

/** The version that a file declares: its own, or in a template that of its first query. */
export function declaredVersion(content: Buffer): string | undefined {
  let first: string | undefined;
  mapVersions(content, (version) => {
    first ??= version;
    return version;
  });
  if (first === undefined) return undefined;
  const own = parseMarkdownWithNodes(content).data.specification_version;
  return typeof own === "string" && VERSION.test(own) ? own : first;
}
export const atVersion = (content: Buffer, version: string): Buffer => mapVersions(content, () => version);
/** The text of a file apart from the versions it declares. */
export const withoutVersion = (content: Buffer): Buffer => atVersion(content, "0.0.0");
/** Whether two governed files say the same, each under the version it declares. */
export const sameButVersion = (left: Buffer, right: Buffer): boolean => sameText(left, right) || sameText(withoutVersion(left), withoutVersion(right));
