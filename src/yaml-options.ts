import { type DocumentOptions, type ParseOptions, Schema, type ScalarTag, type SchemaOptions } from "yaml";

const DIGITS = new Map(Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", (digit, value) => [digit, value]));
DIGITS.set("-", 62).set("_", 63);

/** The bytes of a value with the tag `!!binary`, in the form that `Buffer` gives them in JSON and as the key of a mapping. */
class Bytes extends Uint8Array {
  toJSON() {
    return { type: "Buffer", data: [...this] };
  }
  override toString() {
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(this);
  }
}

/** Base64 as Node reads it: up to the first `=`, and without the characters that are no digit. The function of a browser refuses those. */
function bytesOf(text: string): Uint8Array {
  const bytes: number[] = [];
  let bits = 0;
  let held = 0;
  for (const character of text.split("=", 1)[0]!) {
    const value = DIGITS.get(character);
    if (value === undefined) continue;
    held = ((held << 6) | value) & 0xfff;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    bytes.push((held >> bits) & 0xff);
  }
  return Bytes.from(bytes);
}

const known = new Schema({ schema: "yaml-1.1" }).tags.find(({ tag }) => tag === "tag:yaml.org,2002:binary") as ScalarTag;

/** How this tool reads YAML: version 1.2 with the Core schema. The package reads `!!binary` in two ways, one for Node and one for a browser, and here it has one. */
export const YAML: ParseOptions & DocumentOptions & SchemaOptions = {
  version: "1.2",
  schema: "core",
  customTags: [{ ...known, resolve: bytesOf }],
};
