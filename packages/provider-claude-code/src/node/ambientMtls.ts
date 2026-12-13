// ------------------------------------------------------------------------------------------------
//                ambientMtls.ts - The mTLS client keys Claude Code and its telemetry exporters load (checklist 6)
// ------------------------------------------------------------------------------------------------
// With CLAUDE_CODE_CLIENT_KEY set, Claude Code reads that file on every route as its TLS client key
// (tests/support/releases/2.1.328/ambient-stores.json pins its loader): a regular file of at most 1 MiB,
// read whole as UTF-8 from its working directory, and used only when its last PEM block is complete.
// Its passphrase is a sign-in variable (credentialVariables.ts); the certificate CLAUDE_CODE_CLIENT_CERT
// names is public. The bundled OpenTelemetry OTLP exporters (HTTP and gRPC) read the client key their
// signal's variable or the generic one names, relative to the working directory. Each key file yields
// its private key blocks only (ambientReader.ts).

import { ambientKeyFile, ambientPath, ambientText, type ClaudeCodeAmbientReader } from './ambientReader.js';
import type { ClaudeCodeLearnedValue } from './credentialVariables.js';

const MAX_BYTES = 1_048_576;
const BEGIN = '-----BEGIN ';
const OTEL_SIGNALS = Object.freeze(['TRACES', 'METRICS', 'LOGS']);

/** Claude's PEM check: the last `-----BEGIN <label>-----` has its `-----END <label>-----` after it. */
function complete(text: string): boolean {
  const begin = text.lastIndexOf(BEGIN);
  if (begin < 0) return false;
  const close = text.indexOf('-----', begin + BEGIN.length);
  return close >= 0 && text.includes(`-----END ${text.slice(begin + BEGIN.length, close)}-----`, close);
}

/** The client key Claude Code loads for mTLS, when it loads one. */
export async function claudeCodeMtlsCredentials(reader: ClaudeCodeAmbientReader): Promise<readonly ClaudeCodeLearnedValue[]> {
  const path = ambientText(reader.env.CLAUDE_CODE_CLIENT_KEY);
  if (!path) return [];
  const text = await reader.read(ambientPath(reader, path));
  return text !== undefined && Buffer.byteLength(text) <= MAX_BYTES && complete(text) ? ambientKeyFile('claude.mtlsKey', text, ambientText(reader.env.CLAUDE_CODE_CLIENT_KEY_PASSPHRASE), reader.locked) : [];
}

/**
 * The client keys the OTLP exporters load: every file `OTEL_EXPORTER_OTLP_CLIENT_KEY` or a signal's `OTEL_EXPORTER_OTLP_<SIGNAL>_CLIENT_KEY`
 * names, whichever an exporter would take, at the path as the HTTP exporter takes it (as written) and as the gRPC one does (trimmed).
 */
export async function claudeCodeOtelKeyCredentials(reader: ClaudeCodeAmbientReader): Promise<readonly ClaudeCodeLearnedValue[]> {
  const paths = ['OTEL_EXPORTER_OTLP_CLIENT_KEY', ...OTEL_SIGNALS.map((signal) => `OTEL_EXPORTER_OTLP_${signal}_CLIENT_KEY`)].flatMap((name) => {
    const value = reader.env[name];
    return value?.trim() ? [value, value.trim()] : [];
  });
  const keys = await Promise.all([...new Set(paths)].map(async (path) => ambientKeyFile('otel.clientKey', await reader.read(ambientPath(reader, path)))));
  return [...new Set(keys.flat())];
}
