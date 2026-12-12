// ------------------------------------------------------------------------------------------------
//                sensitiveMaterial.ts - provider secret detection
// ------------------------------------------------------------------------------------------------

export const HOST_SENSITIVE_KEY_PATTERN =
  /token|secret|password|private[\s_-]?key|authorization|api[\s_-]?key|access[\s_-]?key|credential|oauth|cookie/iu;
export const HOST_AUTHORIZATION_VALUE_PATTERN =
  /\b(?<scheme>bearer|basic)\s+[a-z0-9._~+/=-]+/giu;
export const HOST_OPAQUE_SECRET_PATTERNS = [
  /\b(?:sk-|xai-|gh[oprsu]_|github_pat_|xox[baprs]-|dop_v1_)[a-z0-9_-]{8,}/iu,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/iu,
] as const;
export const HOST_SECRET_ASSIGNMENT_PATTERN =
  /(?:^|[\s{,])["'`]?(?<key>[a-z0-9][a-z0-9_-]{0,127})["'`]?\s*[:=]\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|(?:bearer\s+)?[a-z0-9._~+/=-]+)/giu;
export const HOST_SECRET_CLI_OPTION_PATTERN =
  /(?:^|\s)--(?<key>[a-z0-9][a-z0-9_-]{0,127})(?:\s*=\s*|\s+)(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|[^\s"'`]+)/giu;
export const HOST_HTTP_URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`]+/giu;
const PERCENT_ENCODED_PATTERN = /(?:%[0-9a-f]{2})+/giu;
const SIGNED_URL_KEY_PATTERN = /(?:^|[-_.])(?:sig|signature)(?:$|[-_.])/iu;
const URL_SECRET_DELIMITER_PATTERN = /[\\/?:#&;]/gu;
const URL_DECODE_MAX_PASSES = 16;

export function isHostSensitiveMaterialKey(value: string): boolean {
  return HOST_SENSITIVE_KEY_PATTERN.test(value);
}

function containsSensitiveNamedValue(value: string, pattern: RegExp): boolean {
  for (const match of value.matchAll(pattern)) {
    if (match.groups?.key && HOST_SENSITIVE_KEY_PATTERN.test(match.groups.key)) {
      return true;
    }
  }
  return false;
}

export function containsHostSensitiveMaterial(value: string): boolean {
  const normalized = value.normalize('NFC');
  return (
    normalized.match(HOST_AUTHORIZATION_VALUE_PATTERN) !== null ||
    HOST_OPAQUE_SECRET_PATTERNS.some((pattern) => pattern.test(normalized)) ||
    containsSensitiveNamedValue(normalized, HOST_SECRET_ASSIGNMENT_PATTERN) ||
    containsSensitiveNamedValue(normalized, HOST_SECRET_CLI_OPTION_PATTERN)
  );
}

function decodedUrlVariants(value: string): readonly string[] | null {
  const variants = new Set<string>();
  let decoded = value.normalize('NFC');
  variants.add(decoded);
  for (let pass = 0; pass <= URL_DECODE_MAX_PASSES; pass += 1) {
    const next = decoded
      .replace(PERCENT_ENCODED_PATTERN, (encoded) => {
        try {
          return decodeURIComponent(encoded);
        } catch {
          return encoded;
        }
      })
      .normalize('NFC');
    if (next === decoded) break;
    if (pass === URL_DECODE_MAX_PASSES) return null;
    variants.add(next);
    decoded = next;
  }
  return [...variants];
}

function containsSensitiveParsedUrl(value: string): boolean {
  try {
    const parsed = new URL(value, 'https://provider-output.invalid');
    if (parsed.username || parsed.password) return true;
    for (const [key, nestedValue] of parsed.searchParams) {
      if (
        nestedValue.trim() &&
        (SIGNED_URL_KEY_PATTERN.test(key) ||
          HOST_SENSITIVE_KEY_PATTERN.test(key) ||
          containsHostSensitiveMaterial(`${key}=${nestedValue}`))
      ) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function containsHostUrlCredentialMaterial(value: string): boolean {
  const variants = decodedUrlVariants(value);
  if (variants === null) return true;
  return variants.some((candidate) => {
    if (
      containsSensitiveParsedUrl(candidate) ||
      containsHostSensitiveMaterial(
        candidate.replace(URL_SECRET_DELIMITER_PATTERN, ' '),
      )
    ) {
      return true;
    }
    for (const match of candidate.matchAll(HOST_HTTP_URL_PATTERN)) {
      if (containsSensitiveParsedUrl(match[0])) return true;
    }
    // A scheme-less signed URL after text that keeps the whole value from parsing (an http URL, say).
    for (const token of candidate.split(/\s+/u)) {
      if (token.includes('?') && containsSensitiveParsedUrl(token)) return true;
    }
    return false;
  });
}
