import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diskFiles } from "./disk-files";
import { readCollectionModel } from "./folder";
import { addedFindings } from "./added-findings";
import { parseBodyRegions } from "./body-regions";
import { refuseDeepBody } from "./nesting";
import { EditError, type EditIssue, locate } from "./edits";
import { messageOf } from "./errors";
import { FrontmatterError, parseMarkdown } from "./frontmatter";
import { collectionState, refuseChanged, type CollectionState } from "./collection-state";
import { digest, interruption, writeFiles } from "./journal";
import { formatPaths } from "./names-on-disk";
import { compareUnicodeCodePoints } from "./order";
import { adviceFor, type RedirectedLink, redirected } from "./redirected-links";
import { readStableCollection } from "./snapshot";
import { isImplementedLine, isImplementedVersion, LATEST_VERSION, specificationLine } from "./specification-lines";
import type { ValidationMode, ValidationResult } from "./types";
import { at, type Cut, cutsIn, frontmatterCuts, UnsafeCut, withCuts } from "./yaml-cuts";

type Data = Record<string, unknown>;

export interface UpgradePlan {
  /** The version that each artifact and each embedded query gets. */
  to: string;
  /** Each file to write by its name on the disk, or `typedmark.md`, with the number of versions that change in it. */
  files: Array<{ path: string; versions: number; content: Buffer; before: string }>;
  /** The links that reach another file after the upgrade, because a line can read a name in another way (NL-18). No link is rewritten. */
  links: RedirectedLink[];
  /** The findings that the collection does not have before the upgrade. An error stops it. */
  findings: ValidationResult[];
  /** The collection as the plan read it; absent when an earlier write was interrupted. */
  state: CollectionState | undefined;
  unresolved: EditIssue[];
}

/** The folders of the metadata directory whose files are governed artifacts, with the place of an embedded query. */
const ARTIFACTS: Record<string, string[][]> = {
  schemas: [],
  "property-sets": [],
  automations: [],
  datasets: [["query"]],
  views: [["query"]],
  translations: [],
};
const VERSION = "specification_version";

/** A version of the earlier line that an upgrade raises. */
const earlier = (version: unknown) => isImplementedLine(version) && specificationLine(version) !== specificationLine(LATEST_VERSION);
/** What this tool does not know can be in an artifact of a newer version, so nothing may call it an artifact of a later line. */
function known(version: unknown): void {
  if (!isImplementedVersion(version)) throw new UnsafeCut(`${VERSION} ${version} is newer than this tool, so it cannot tell what the upgrade would change`);
}

/** The change of each earlier version at `paths` to the newest one. */
const raised = (paths: readonly string[][]) => (data: unknown) =>
  paths
    .filter((path) => earlier(at(data, path)))
    .map((path) => {
      known(at(data, path));
      return { path, value: LATEST_VERSION };
    });

/** The places of the versions of queries in the expansion markers of a note or template (RHT-247). */
function markerPlaces(path: string, text: string): Cut[] {
  if (!text.includes("typedmark:expansion") || !text.includes(VERSION)) return [];
  const bodyStart = text.length - (locate(text)?.split.body.length ?? text.length - (text.startsWith("﻿") ? 1 : 0));
  const body = text.slice(bodyStart);
  const lines: Array<{ start: number; text: string }> = [];
  for (const match of body.matchAll(/([^\r\n]*)(?:\r\n|\r|\n|$)/gu)) lines.push({ start: bodyStart + match.index, text: match[1]! });
  const query = ["source", "query", VERSION];
  refuseDeepBody(path, body);
  return parseBodyRegions(body, "expansion").starts.flatMap(({ line, descriptor }) => {
    if (at(descriptor, ["source", "kind"]) !== "query" || !earlier(at(descriptor, query))) return [];
    const marker = lines[line]!;
    const from = marker.text.indexOf("{");
    const json = marker.text.slice(from, marker.text.lastIndexOf("}") + 1);
    const places = cutsIn(json, raised([query]));
    if (!Object.is(at(JSON.parse(withCuts(json, places)), query), LATEST_VERSION)) throw new UnsafeCut("the descriptor of an expansion cannot be changed");
    return places.map(({ start, end, text }) => ({ start: marker.start + from + start, end: marker.start + from + end, text }));
  });
}

/** What the upgrade reads in a file: the versions of an artifact, those of the markers in a text, or nothing. */
function kindOf(path: string, metadata: string): { queries: string[][] } | "text" | undefined {
  if (path === "typedmark.md" || path === `${metadata}/history.md`) return { queries: [] };
  if (!path.startsWith(`${metadata}/`)) return "text";
  const [folder, ...rest] = path.slice(metadata.length + 1).split("/");
  if (folder === "templates" && rest.length) return "text";
  return rest.length === 1 && Object.hasOwn(ARTIFACTS, folder!) ? { queries: ARTIFACTS[folder!]! } : undefined;
}

/** The Markdown files below a folder, by their names on the disk. */
function markdownFiles(root: string, folder = ""): string[] {
  return readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? markdownFiles(root, `${folder}${entry.name}/`) : entry.isFile() && entry.name.endsWith(".md") ? [folder + entry.name] : [],
  );
}

/**
 * Plan the move of a collection or a system from an earlier line to the newest one. No
 * artifact changes its shape between them, so only the version values change, and every other
 * byte stays. Nothing is written here.
 */
export function planUpgrade(collectionRoot: string, schemaDirectory: string): UpgradePlan {
  const plan: UpgradePlan = { to: LATEST_VERSION, files: [], links: [], findings: [], state: undefined, unresolved: [] };
  const unresolved = (rule: string, text: string) => plan.unresolved.push({ rule, message: text });
  const interrupted = interruption(collectionRoot);
  if (interrupted) {
    unresolved("ER-14", interrupted);
    return plan;
  }
  plan.state = collectionState(diskFiles(collectionRoot));
  return readStableCollection(collectionRoot, (snapshot, { blockedPaths }) => {
    let config: Data = {};
    try {
      config = parseMarkdown(readFileSync(join(snapshot, "typedmark.md"))).data;
    } catch (error) {
      if (!(error instanceof FrontmatterError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      unresolved("CM-1", `typedmark.md cannot be read: ${messageOf(error)}`);
      return plan;
    }
    // A system is evaluated as one, and also as a collection when it has notes (CR-15).
    const mode: ValidationMode = config.version !== undefined && config.scaffold !== undefined ? "both" : "instantiated_collection";
    const model = () => readCollectionModel({ collectionRoot: snapshot, schemaDirectory, mode }, { blockedPaths });
    const metadata = (typeof config.metadata_directory === "string" ? config.metadata_directory : ".typedmark").normalize("NFC");
    // An artifact behind a link would stay in the earlier line without a word.
    for (const path of blockedPaths) unresolved("ER-14", `${path} is a link, and the upgrade changes only files of the collection itself`);
    const names = formatPaths(snapshot, metadata);
    for (const name of markdownFiles(snapshot).sort(compareUnicodeCodePoints)) {
      // The name of the format replaces the one on the disk, for a file or for the folder that holds it.
      const kind = kindOf(names.logical(name.normalize("NFC")), metadata);
      if (!kind) continue;
      const bytes = readFileSync(join(snapshot, name));
      const text = bytes.toString("utf8");
      const exact = Buffer.from(text).equals(bytes);
      try {
        if (!exact && kind !== "text") throw new UnsafeCut("it is not valid UTF-8");
        const places =
          kind === "text"
            ? markerPlaces(name.normalize("NFC"), text)
            : frontmatterCuts(text, raised([[VERSION], ...kind.queries.map((path) => [...path, VERSION])]));
        if (!places.length) continue;
        if (!exact) throw new UnsafeCut("it is not valid UTF-8");
        plan.files.push({ path: name, versions: places.length, content: Buffer.from(withCuts(text, places)), before: digest(bytes) });
      } catch (error) {
        if (!(error instanceof UnsafeCut)) throw error;
        unresolved("ER-14", `${name.normalize("NFC")} cannot be changed safely: ${error.message}`);
      }
    }
    if (!plan.files.length || plan.unresolved.length) return plan;
    const before = model();
    for (const { path, content } of plan.files) writeFileSync(join(snapshot, path), content);
    const after = model();
    plan.links = redirected(before, after);
    plan.findings = addedFindings(before.report.results, after.report.results, []);
    for (const { path, rule_id, message: text, severity, expansion } of plan.findings) {
      if (severity !== "error") continue;
      const link = expansion === undefined ? undefined : plan.links.find((link) => link.path === path && link.expansion === expansion);
      unresolved(rule_id, `${path}: ${text}${link ? adviceFor(link, "upgrade", before, after) : ""}`);
    }
    return plan;
  });
}

/** Write a plan with nothing unresolved, all or nothing (ER-14). */
export function applyUpgrade(collectionRoot: string, plan: UpgradePlan): void {
  const { state } = plan;
  if (plan.unresolved.length || !state) throw new EditError("ER-14", "The upgrade plan has unresolved issues");
  if (!plan.files.length) return;
  try {
    writeFiles(collectionRoot, {
      files: plan.files.map(({ path, content, before }) => ({ path, content, before })),
      removed: [],
      check: () => refuseChanged(state, collectionState(diskFiles(collectionRoot))),
    });
  } catch (error) {
    throw new EditError("ER-14", messageOf(error), { cause: error });
  }
}
