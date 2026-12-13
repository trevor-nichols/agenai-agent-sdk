// ------------------------------------------------------------------------------------------------
//                parsedJson.ts - Each JSON text an instance's configuration reads parse, spelled once - Dependencies: credentialSpellings
// ------------------------------------------------------------------------------------------------
// A reader parses a file each time it reads it, and every replay of a process's record reads each kept file again
// (fileAccess.ts), so the same text is parsed many times over. The parse (`parseCredentialJson`) is `JSON.parse` and then a walk of
// the text's tokens for each field's spelling, the costly part, which depends on the text alone. The first read gets the parse
// itself, and the instance keeps, under the exact text, where its spellings are (credentialSpellings.ts). Every later read of that
// text, whichever file, pass, replay or process reads it, gets `JSON.parse` of it, the parse's own construction, and its spellings,
// each copied, found by own properties. What is read, when, and what a record keeps are unchanged.
//
// The guarantee: on a host whose built-in functions are unmodified (every method, accessor, constructor and iterator method the
// language defines on its intrinsic objects holds its own function), a read through the instance equals an uncached read. The walk
// and the records it keeps read only their objects' own properties and create properties only on objects they made, so what a
// host adds to a prototype, or a prototype's changed parent, reaches neither. And while the host has a change the instance
// detects (Array.prototype's parent other than Object.prototype, an own index on Array.prototype or Object.prototype, an own `key`
// or `Symbol.iterator` on Object.prototype), a read neither uses nor adds an entry: it parses, and the entries already kept stay.
// A host that replaces a built-in function (`JSON.parse`, `RegExp.prototype.exec`, `Map.prototype.get`, ...) is outside the
// guarantee: the uncached read depends on those functions too.
//
// The instance holds at most `text` UTF-16 units of text, `size` units of documents (each value and spelling offset one, each
// object or array eight more) and `documents` documents, the earliest kept leaving first. A text past its limit is parsed at each
// read, its walk included, and never recorded; a document past the size limit, or nested past the record depth, is parsed at each
// read, the recording of its walk stopped as soon as that is known.

import { parseCredentialJson, recordCredentialJsonSpellings, restoreCredentialJsonSpellings, type CredentialJsonSpellings } from './credentialSpellings.js';

export type ClaudeCodeParsedJsonLimits = Readonly<{ text: number; size: number; documents: number }>;
const LIMITS: ClaudeCodeParsedJsonLimits = { text: 16 << 20, size: 1 << 20, documents: 8192 };

type Kept = Readonly<{ spellings: CredentialJsonSpellings | undefined; size: number }>;

const INDEX = /^(?:0|[1-9]\d*)$/u;
/** Whether `prototype` has an own indexed property: an object's own keys list indices first. */
function indexed(prototype: object): boolean {
  const first = Reflect.ownKeys(prototype)[0];
  return typeof first === 'string' && INDEX.test(first) && Number(first) < 2 ** 32 - 1;
}

/** Whether the host has a prototype change the instance detects; reading presence only, so no accessor of the host runs. */
const changed = () => Object.getPrototypeOf(Array.prototype) !== Object.prototype || indexed(Array.prototype) || indexed(Object.prototype)
  || Object.hasOwn(Object.prototype, 'key') || Object.hasOwn(Object.prototype, Symbol.iterator);

export class ClaudeCodeParsedJson {
  readonly #kept = new Map<string, Kept>();
  readonly #limits: ClaudeCodeParsedJsonLimits;
  #held = { text: 0, size: 0 };

  constructor(limits: Partial<ClaudeCodeParsedJsonLimits> = {}) {
    this.#limits = { ...LIMITS, ...limits };
  }

  /** `parseCredentialJson(text)`: the text parsed again, with the spellings it first had. A text that is not JSON throws at every read. */
  parse(text: string): unknown {
    if (changed()) return parseCredentialJson(text);
    const kept = this.#kept.get(text);
    if (kept) {
      const copy = JSON.parse(text) as object;
      if (kept.spellings) restoreCredentialJsonSpellings(copy, kept.spellings);
      return copy;
    }
    const document = parseCredentialJson(text);
    if (text.length > this.#limits.text || document === null || typeof document !== 'object') return document;
    const recorded = recordCredentialJsonSpellings(document, this.#limits.size);
    if (!recorded) return document;
    this.#kept.set(text, recorded);
    this.#held = { text: this.#held.text + text.length, size: this.#held.size + recorded.size };
    while (this.#held.text > this.#limits.text || this.#held.size > this.#limits.size || this.#kept.size > this.#limits.documents) {
      const oldest = this.#kept.keys().next().value!;
      const { size } = this.#kept.get(oldest)!;
      this.#kept.delete(oldest);
      this.#held = { text: this.#held.text - oldest.length, size: this.#held.size - size };
    }
    return document;
  }

  /** What the instance holds: texts' UTF-16 units, document units, documents. */
  held(): Readonly<{ text: number; size: number; documents: number }> {
    return { ...this.#held, documents: this.#kept.size };
  }
}
