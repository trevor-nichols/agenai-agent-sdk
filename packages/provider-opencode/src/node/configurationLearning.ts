// ------------------------------------------------------------------------------------------------
//                configurationLearning.ts - The files one OpenCode process loaded, as written and as substituted (item 6) - Dependencies: configurationDocuments, configurationEvaluation, boundedFile
// ------------------------------------------------------------------------------------------------

import { dirname } from 'node:path';

import { readOpenCodeFileBounded } from './boundedFile.js';
import { openCodeReportedDocuments, type OpenCodeConfigurationDocument } from './configurationDocuments.js';
import { openCodeConfigurationWithoutBindings, openCodeEvaluatedReferences, openCodeLiteralConfiguration,
  type OpenCodeEvaluation, type OpenCodeLaunchResolution } from './configurationEvaluation.js';

export type OpenCodeCredentialDocument = OpenCodeConfigurationDocument & Readonly<{ sourceText?: string }>;

/** The largest configuration file, or file a reference names, the provider reads. */
export const OPENCODE_CONFIGURATION_SOURCE_MAX_BYTES = 1_048_576;

/** Whose configuration a read of `GET /api/config` is. */
export interface OpenCodeConfigurationContext {
  /** The directory it was read for: each directory keeps its own protection status. */
  readonly directory: string;
  /** Distinct servers can report different documents for the same directory. */
  readonly connection?: object;
  /** A server the provider launched, with what it resolves against; without it (attach mode) values are read off the report. */
  readonly launched?: OpenCodeLaunchResolution;
  /** Ends every file read (the read's deadline, a teardown): what is left unread is untraced. */
  readonly signal?: AbortSignal;
}

/**
 * Each document OpenCode reports it loaded, with its text as written: the file it names, read bounded, or the inline
 * configuration, which only a launched server's environment tells. OpenCode 2.2.5's `Config.load` lists policy,
 * integration, well-known, global, explicit, direct and project documents, then the inline one, then system and
 * preference documents; the integration, well-known and inline documents name no file, and nothing in the report says
 * which integration one is. So the inline document is the last one with no path, and only where `OPENCODE_CONFIG_CONTENT`
 * is set and its text, substituted as OpenCode does, parses to an object: otherwise OpenCode dropped it, and that last
 * document is another. Every other document with no path has no known text. For a launched server, every reference in a
 * document's text is evaluated as OpenCode does; a document whose text is unknown carries none.
 */
export async function openCodeLoadedDocuments(configuration: unknown, context: OpenCodeConfigurationContext): Promise<readonly OpenCodeCredentialDocument[]> {
  const read = (path: string) => readOpenCodeFileBounded(path, OPENCODE_CONFIGURATION_SOURCE_MAX_BYTES, context.signal);
  const reported = openCodeReportedDocuments(configuration);
  const content = context.launched?.env.OPENCODE_CONFIG_CONTENT;
  const inline = content === undefined ? -1 : reported.findLastIndex(({ path }) => path === undefined);
  return Promise.all(reported.map(async ({ reported, path }, index): Promise<OpenCodeCredentialDocument> => {
    const located = path === undefined ? {} : { path };
    const own = path === undefined ? undefined : await read(path);
    const source = path === undefined ? (index === inline ? content : undefined) : own?.kind === 'text' ? own.text : undefined;
    // The spelling index can use readable text even when local parsing fails.
    const document = { reported, ...located, sourceText: source };
    if (source === undefined) return { ...document, ...(own?.kind === 'unread' ? { unread: 1 } : {}) };
    if (!context.launched) return { ...document, written: openCodeConfigurationWithoutBindings(source).written };
    const { unread, ...evaluated } = await openCodeEvaluatedReferences(source, { env: context.launched.env,
      base: path === undefined ? context.launched.cwd : dirname(path), read });
    if (path === undefined && !evaluated.resolved) return document;
    return { ...document, written: evaluated.written, evaluated, ...(unread > 0 ? { unread } : {}) };
  }));
}

function inlineDocument(content: string, { unread, ...evaluated }: OpenCodeEvaluation): OpenCodeCredentialDocument | undefined {
  return evaluated.resolved ? { written: evaluated.written, sourceText: content, evaluated, ...(unread > 0 ? { unread } : {}) } : undefined;
}

/** Reference-free literals can be proved without the process's environment or directory. */
export function openCodeLiteralInlineDocument(content: string | undefined): OpenCodeCredentialDocument | undefined {
  if (!content) return undefined;
  const literal = openCodeLiteralConfiguration(content);
  return literal && inlineDocument(content, literal);
}

/** Evaluate the process's inline configuration against its environment and directory. */
export function openCodeInlineDocument(launched: OpenCodeLaunchResolution, signal?: AbortSignal) {
  const content = launched.env.OPENCODE_CONFIG_CONTENT;
  if (!content) return undefined;
  const literal = openCodeLiteralConfiguration(content);
  if (literal) return inlineDocument(content, literal);
  const read = (path: string) => readOpenCodeFileBounded(path, OPENCODE_CONFIGURATION_SOURCE_MAX_BYTES, signal);
  return openCodeEvaluatedReferences(content, { env: launched.env, base: launched.cwd, read }).then((result) => inlineDocument(content, result));
}
