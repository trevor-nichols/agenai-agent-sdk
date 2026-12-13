// ------------------------------------------------------------------------------------------------
//                raw.ts - Text as its source wrote it: the only text a bound may cut (D56)
// ------------------------------------------------------------------------------------------------

import type { z } from 'zod/v4';

declare const RAW: unique symbol;

/**
 * Text as its source wrote it (OpenCode's, or the application's own), before any replacement: what a field settles
 * whole. Marked where it is read from its source, so text already replaced is never settled again.
 */
export type OpenCodeRawText = string & { readonly [RAW]: true };
/** A value read from OpenCode (an event's data, a response body), every string in it raw text. */
export type OpenCodeNative = OpenCodeRawText | number | boolean | null | OpenCodeNative[] | { readonly [key: string]: OpenCodeNative | undefined };
/** Where OpenCode's JSON is read: the only way its values become `OpenCodeNative`. */
export const decodeOpenCodeNative = (json: string): OpenCodeNative => JSON.parse(json) as OpenCodeNative;
/** The application's own text (a turn's summary or prompt, a session choice), raw as it wrote it. */
export const openCodeApplicationText = (text: string): OpenCodeRawText => text as OpenCodeRawText;
/** The provider's own words, which hold no credential, where a field takes OpenCode's text or the provider's in its place. */
export const openCodeProviderText = (text: string): OpenCodeRawText => text as OpenCodeRawText;
/** OpenCode's value as text: its string as written, any other value as JSON's `String` writes it. */
export const openCodeNativeString = (value: OpenCodeNative | undefined): OpenCodeRawText => (typeof value === 'string' ? value : String(value) as OpenCodeRawText);
/** A part of raw text from `start` (an MCP tool's name after its server's), still as its source wrote it. */
export const sliceOpenCodeRaw = (text: OpenCodeRawText, start: number): OpenCodeRawText => text.slice(start) as OpenCodeRawText;
/** Raw pieces joined as OpenCode writes them together (a model reference): still text as its source wrote it. */
export const joinOpenCodeRaw = (parts: readonly OpenCodeRawText[], separator: '/'): OpenCodeRawText => parts.join(separator) as OpenCodeRawText;
/** A zod string schema for OpenCode's own JSON, whose strings it reads as raw text. */
export const openCodeRawString = <S extends z.ZodType<string>>(schema: S) => schema.transform((text) => text as OpenCodeRawText);
