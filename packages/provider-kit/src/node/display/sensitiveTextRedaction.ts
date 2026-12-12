// ------------------------------------------------------------------------------------------------
//                sensitiveTextRedaction.ts - Canonical host diagnostic secret removal
// ------------------------------------------------------------------------------------------------

import {
  containsHostUrlCredentialMaterial,
  HOST_AUTHORIZATION_VALUE_PATTERN,
  HOST_HTTP_URL_PATTERN,
  HOST_OPAQUE_SECRET_PATTERNS,
  isHostSensitiveMaterialKey,
} from '../../display/sensitiveMaterial.js';

const REDACTED = '[redacted]';
const REDACTED_URL = '[redacted-url]';
const MINIMUM_EXACT_VALUE_CHARACTERS = 4;
const MAXIMUM_INPUT_BYTES = 1_048_576;
const MAXIMUM_EXACT_VALUES = 64;
const MAXIMUM_EXACT_VALUE_BYTES = 65_536;
const MAXIMUM_TOTAL_EXACT_VALUE_BYTES = 65_536;
const QUOTED_SECRET_PROPERTY_PATTERN =
  /(["'`])([a-z0-9][a-z0-9_-]{0,127})\1(\s*[:=]\s*)(["'`])(?:\\.|(?!\4)[^\\\r\n])*\4/giu;
const QUOTED_SECRET_ASSIGNMENT_PATTERN =
  /\b([a-z0-9][a-z0-9_-]{0,127})(\s*[:=]\s*)(["'`])(?:\\.|(?!\3)[^\\\r\n])*\3/giu;
const SECRET_ASSIGNMENT_REDACTION_PATTERN =
  /\b([a-z0-9][a-z0-9_-]{0,127})\s*[:=]\s*(?!\[redacted(?:-url)?\])[^\s,}\]\r\n"'`]+/giu;
const QUOTED_SECRET_CLI_OPTION_PATTERN =
  /(^|\s)--([a-z0-9][a-z0-9_-]{0,127})(\s*=\s*|\s+)(["'`])(?:\\.|(?!\4)[^\\\r\n])*\4/gimu;
const SECRET_CLI_OPTION_REDACTION_PATTERN =
  /(^|\s)--([a-z0-9][a-z0-9_-]{0,127})(\s*=\s*|\s+)[^\s\r\n"'`]+/gimu;
const PRIVATE_KEY_BLOCK_PATTERN =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/giu;

// ------------------------------------------------------------------------------------------------
//                Exact Values
// ------------------------------------------------------------------------------------------------

function normalizedExactValues(values: readonly string[]): readonly string[] | null {
  if (values.length > MAXIMUM_EXACT_VALUES) return null;
  let totalBytes = 0;
  const unique = new Set<string>();
  for (const value of values) {
    const normalized = value.normalize('NFC');
    if (Array.from(normalized).length < MINIMUM_EXACT_VALUE_CHARACTERS) continue;
    const bytes = Buffer.byteLength(normalized, 'utf8');
    if (bytes > MAXIMUM_EXACT_VALUE_BYTES) return null;
    totalBytes += bytes;
    if (totalBytes > MAXIMUM_TOTAL_EXACT_VALUE_BYTES) return null;
    unique.add(normalized);
  }
  return [...unique].sort((left, right) => right.length - left.length);
}

function redactExactValues(value: string, exactValues: readonly string[]): string {
  return exactValues.reduce(
    (redacted, exactValue) => redacted.split(exactValue).join(REDACTED),
    value,
  );
}

// ------------------------------------------------------------------------------------------------
//                Generic Vocabulary
// ------------------------------------------------------------------------------------------------

function redactSensitiveAssignments(value: string): string {
  const quoted = value.replace(
    QUOTED_SECRET_PROPERTY_PATTERN,
    (match, keyQuote: string, key: string, separator: string, valueQuote: string) => (
      isHostSensitiveMaterialKey(key)
        ? `${keyQuote}${key}${keyQuote}${separator}${valueQuote}${REDACTED}${valueQuote}`
        : match
    ),
  );
  const quotedAssignments = quoted.replace(
    QUOTED_SECRET_ASSIGNMENT_PATTERN,
    (match, key: string, _separator: string, valueQuote: string) => (
      isHostSensitiveMaterialKey(key)
        ? `${key}=${valueQuote}${REDACTED}${valueQuote}`
        : match
    ),
  );
  return quotedAssignments.replace(
    SECRET_ASSIGNMENT_REDACTION_PATTERN,
    (match, key: string) => (
      isHostSensitiveMaterialKey(key)
        ? `${key}=${REDACTED}`
        : match
    ),
  );
}

function redactSensitiveCliOptions(value: string): string {
  const quoted = value.replace(
    QUOTED_SECRET_CLI_OPTION_PATTERN,
    (
      match,
      prefix: string,
      key: string,
      separator: string,
      valueQuote: string,
    ) => (
      isHostSensitiveMaterialKey(key)
        ? `${prefix}--${key}${separator}${valueQuote}${REDACTED}${valueQuote}`
        : match
    ),
  );
  return quoted.replace(
    SECRET_CLI_OPTION_REDACTION_PATTERN,
    (
      match,
      prefix: string,
      key: string,
      separator: string,
    ) => (
      isHostSensitiveMaterialKey(key)
        ? `${prefix}--${key}${separator}${REDACTED}`
        : match
    ),
  );
}

function redactCredentialUrls(value: string): string {
  return value.replace(HOST_HTTP_URL_PATTERN, (candidate) => (
    containsHostUrlCredentialMaterial(candidate) ? REDACTED_URL : candidate
  ));
}

// ------------------------------------------------------------------------------------------------
//                Canonical Redactor
// ------------------------------------------------------------------------------------------------

export function redactHostSensitiveText(
  value: string,
  exactValues: readonly string[] = [],
): string {
  if (Buffer.byteLength(value, 'utf8') > MAXIMUM_INPUT_BYTES) return REDACTED;
  const normalized = value.normalize('NFC');
  const normalizedValues = normalizedExactValues(exactValues);
  if (normalizedValues === null) return REDACTED;

  let redacted = redactExactValues(normalized, normalizedValues);
  redacted = redacted.replace(
    HOST_AUTHORIZATION_VALUE_PATTERN,
    (_match, scheme: string) => (
      `${scheme.toLowerCase() === 'basic' ? 'Basic' : 'Bearer'} ${REDACTED}`
    ),
  );
  redacted = redacted.replace(PRIVATE_KEY_BLOCK_PATTERN, REDACTED);
  for (const pattern of HOST_OPAQUE_SECRET_PATTERNS) {
    const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
    redacted = redacted.replace(new RegExp(pattern.source, flags), REDACTED);
  }
  redacted = redactSensitiveAssignments(redacted);
  redacted = redactSensitiveCliOptions(redacted);
  return redactCredentialUrls(redacted);
}

export const HOST_SENSITIVE_TEXT_REDACTION_LIMITS = Object.freeze({
  maximumInputBytes: MAXIMUM_INPUT_BYTES,
  maximumExactValues: MAXIMUM_EXACT_VALUES,
  maximumExactValueBytes: MAXIMUM_EXACT_VALUE_BYTES,
  maximumTotalExactValueBytes: MAXIMUM_TOTAL_EXACT_VALUE_BYTES,
  minimumExactValueCharacters: MINIMUM_EXACT_VALUE_CHARACTERS,
});
