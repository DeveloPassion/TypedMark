/*
 * Each name of a browser that the engine uses. It compiles without the types of a browser, because those
 * have functions that a phone does not have yet. A new name comes here after a look at the oldest
 * system that the engine runs on, which is iOS 16.4.
 */
declare class TextEncoder {
  encode(text?: string): Uint8Array<ArrayBuffer>;
}
declare class TextDecoder {
  constructor(label?: string, options?: { fatal?: boolean; ignoreBOM?: boolean });
  decode(bytes?: Uint8Array): string;
}
declare function structuredClone<T>(value: T): T;
declare function btoa(bytes: string): string;
declare const crypto: { getRandomValues<T extends Uint8Array>(bytes: T): T };
declare function setTimeout(run: () => void, wait: number): number;
