import { normalize } from "./posix-path";
import type { ParsedNoteLink } from "./note-links";

/** Whether what a link reaches depends on the folder of its note. */
export const isRelative = ({ form, target }: ParsedNoteLink): boolean => (form === "wikilink" ? /^\.\.?\//u.test(target) : !target.startsWith("/"));

/**
 * Places from which relative links reach a note of the collection, for a note that has no path yet.
 * Each one is beside the note that a link names, below as many folders as the link goes up.
 */
export function startsOf(links: readonly ParsedNoteLink[], paths: readonly string[], name: string): string[] {
  const starts = links.filter(isRelative).flatMap(({ target }) => {
    const [, up, tail] = /^((?:\.\.\/)*)(.*)$/su.exec(normalize(target.normalize("NFC")))!;
    const end = `/${tail!.replace(/\.md$/u, "")}.md`;
    return paths
      .filter((path) => `/${path}`.endsWith(end))
      .map((path) => `${`/${path}`.slice(1, -end.length)}/${up!.replaceAll("..", "-")}${name}`.replace(/^\//u, ""));
  });
  return [...new Set(starts)];
}
