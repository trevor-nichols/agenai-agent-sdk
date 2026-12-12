// ------------------------------------------------------------------------------------------------
//                streamViews.ts - The credential streams read as text, for the D56 oracle tests - Node test support
// ------------------------------------------------------------------------------------------------

import { createOpenCodeCredentialStreams, createOpenCodeHeldStream, type OpenCodeHeldStream } from '../../src/node/credentialStream.js';
import { createOpenCodeFittedTexts } from '../../src/node/fittedText.js';
import { decodeOpenCodeNative } from '../../src/node/raw.js';

/** The stream views as text, each piece published as the guard publishes it. */
export function streamsOf(values: () => Iterable<string>, scheme?: (value: string) => number) {
  const views = createOpenCodeCredentialStreams({ values, publish: createOpenCodeFittedTexts({ values: () => [], expression: () => null }).published,
    ...(scheme ? { scheme } : {}) });
  return {
    hold: (stream: OpenCodeHeldStream, text: string) => views.hold(stream, text).text,
    settle: (stream: OpenCodeHeldStream) => views.settle(stream).text,
    end: (stream: OpenCodeHeldStream, later?: string) => views.end(stream, later).text,
    value: (stream: OpenCodeHeldStream, text: string, mirrored?: boolean) => views.value(stream, text, mirrored).text,
    mirror: views.mirror,
  };
}

/** Text as OpenCode wrote it, read the way the provider reads OpenCode's JSON. */
export const native = (text: string) => decodeOpenCodeNative(JSON.stringify(text));

/** The module fed `values` (each in `chunks`), every value ended, the stream settled; what it published, joined. */
export function published(protectedValues: readonly string[], values: readonly string[], chunking: 'whole' | 'characters', later = '',
  scheme?: (value: string) => number): string {
  const streams = streamsOf(() => protectedValues, scheme);
  const stream = createOpenCodeHeldStream();
  let shown = '';
  for (const value of values) {
    for (const chunk of chunking === 'whole' ? [value] : [...value]) shown += streams.hold(stream, chunk);
    shown += streams.settle(stream);
  }
  return shown + streams.end(stream, later);
}
