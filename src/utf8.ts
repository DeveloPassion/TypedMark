import { readFileSync } from "node:fs";
import { InputError, JsonError } from "./errors";
import { parseJson } from "./exact-reading";
import { deepJson } from "./nesting";

/** Decode file bytes without replacement or BOM removal.
 * The caller owns syntax/BOM policy; malformed encoding is an operational error.
 * `source` identifies the input in that error without including its contents.
 */
export function decodeUtf8(bytes: Uint8Array, source: string): string {
  try {
    // https://nodejs.org/api/util.html#new-textdecoderencoding-options
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) throw new InputError(`${source}: input is not valid UTF-8`);
    throw error;
  }
}

/** The data of a JSON file. The error of a file that is not JSON names the file. */
export function readJson(path: string): unknown {
  const text = decodeUtf8(readFileSync(path), path);
  let data: unknown;
  try {
    data = parseJson(text);
  } catch (error) {
    throw new JsonError(`${path} is not valid JSON: ${String(error)}`, { cause: error });
  }
  const deep = deepJson(data);
  if (deep) throw new InputError(`${path} cannot be read: ${deep}`);
  return data;
}
