/** What stands in for a line that is longer than the limit. Its bytes are gone. */
export const TOO_LONG = Symbol("too long");

/**
 * Cuts a stream of bytes into lines. A chunk can end anywhere, also inside a character, so only
 * complete lines leave as bytes and the reader decodes them.
 */
export class LineSplitter {
  #parts: Uint8Array[] = [];
  #size = 0;
  constructor(readonly limit: number) {}

  /** The lines that this chunk completes, without their line feed. */
  *push(chunk: Uint8Array): Generator<Uint8Array | typeof TOO_LONG> {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      this.#add(chunk.subarray(start, end));
      yield this.#take();
      start = end + 1;
    }
    this.#add(chunk.subarray(start));
  }

  /** The last line, when the stream ends without a line feed. */
  *end(): Generator<Uint8Array | typeof TOO_LONG> {
    if (this.#size) yield this.#take();
  }

  #add(part: Uint8Array): void {
    this.#size += part.length;
    // A line that is too long is only counted, so it cannot fill the memory.
    if (this.#size > this.limit) this.#parts = [];
    // The reader can use its buffer again, so this is a copy. `slice` of a Buffer is none.
    else if (part.length) this.#parts.push(Uint8Array.from(part));
  }
  #take(): Uint8Array | typeof TOO_LONG {
    const line = this.#size > this.limit ? TOO_LONG : this.#parts.length === 1 ? this.#parts[0]! : Buffer.concat(this.#parts);
    this.#parts = [];
    this.#size = 0;
    return line;
  }
}
