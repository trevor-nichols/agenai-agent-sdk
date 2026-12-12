// ------------------------------------------------------------------------------------------------
//                planArtifact.ts - Provider-neutral safe Markdown plan artifact mechanics
// ------------------------------------------------------------------------------------------------

import { Buffer } from 'node:buffer';

import type { AgentArtifactId } from '@agen-ai/agent-protocol';
import {
  createAgentArtifactCandidate,
  type AgentArtifactCandidate,
} from '@agen-ai/agent-runtime';
import { decodeString } from 'micromark-util-decode-string';

import {
  containsHostSensitiveMaterial,
  containsHostUrlCredentialMaterial,
} from '../../display/sensitiveMaterial.js';

import {
  hasPlanMarkdownRawHtml,
  hasProviderPlanMarkdownContent,
  planMarkdownDestinations,
  planMarkdownPlainText,
} from './planMarkdown.js';

export { hasProviderPlanMarkdownContent } from './planMarkdown.js';

// ------------------------------------------------------------------------------------------------
//                Contracts And Policy
// ------------------------------------------------------------------------------------------------

export const PROVIDER_PLAN_MARKDOWN_MAX_BYTES = 65_536;

export type ProviderPlanArtifactErrorCode =
  | 'plan_markdown_empty'
  | 'plan_markdown_oversized'
  | 'plan_markdown_unsafe'
  | 'plan_text_unsafe';

export class ProviderPlanArtifactError extends Error {
  constructor(readonly code: ProviderPlanArtifactErrorCode) {
    super('The provider plan violated the artifact safety policy.');
    this.name = 'ProviderPlanArtifactError';
  }
}

export interface ProviderPlanArtifact {
  readonly artifactId: AgentArtifactId;
  readonly displayName: string;
  readonly summary: string;
  readonly markdown: string;
}

// ------------------------------------------------------------------------------------------------
//                Safe Normalization
// ------------------------------------------------------------------------------------------------

const UNSAFE_CONTROL_CHARACTER_PATTERN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const UNSAFE_UNICODE_FORMAT_CONTROL_PATTERN = /[\p{Bidi_Control}\p{Cf}]/u;
const DEFAULT_IGNORABLE_CHARACTER_PATTERN =
  /\p{Default_Ignorable_Code_Point}+/gu;
const NON_HTTP_PATH_SCHEME_PATTERN =
  /\b(?!https?:)[a-z][a-z0-9+.-]+:(?=[\\/])/giu;
const ROOTED_PATH_SEPARATOR_RUN_PATTERN =
  /(^|[^\p{L}\p{M}\p{N}._~+:/\\-])\/{2,}(?=[^\s/])/gu;
const PUBLIC_APPLICATION_ROUTE_PATTERN =
  /(^|[^\p{L}\p{M}\p{N}._~+:/\\-])(?:DELETE|GET|HEAD|OPTIONS|PATCH|POST|PUT)\s+`{0,3}\/api(?:\/[A-Za-z0-9._~%+-]+)*\/?(?=$|[\s"'`()\[\]{},;!?#])/gimu;
const ABSOLUTE_HOST_PATH_PATTERN =
  /(?:^|[^\p{L}\p{M}\p{N}._~+/\\-])(?:\/(?![/\s])|(?<!:)\/{2,}(?=[^/\s])|\\\\|[A-Za-z]:[\\/]|~[\\/])/imu;
const PROVIDER_IDENTIFIER_CONTINUATION_PATTERN =
  /[\p{L}\p{M}\p{N}_~-]/u;
const UUID_IDENTIFIER_PATTERN =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const UPPERCASE_HEX_CHARACTER_PATTERN = /[A-F]/gu;
const PARENT_PATH_SEGMENT_PATTERN =
  /(?:^|[\s"'`()\[\]{}\\/])\.\.(?:[\\/]|$)/u;
const UNSAFE_MARKDOWN_URI_PATTERN =
  /(?:\]\(\s*|<\s*)(?:data|file|javascript):/iu;
const UNSAFE_HTML_ELEMENT_PATTERN =
  /<\s*\/?\s*(?:embed|iframe|link|meta|object|script|style)\b/iu;
const SAFE_METADATA_CHARACTER_PATTERN = /[^\p{L}\p{M}\p{N} .,_:;!?%+()'&-]+/gu;
const PERCENT_ENCODED_RUN_PATTERN = /(?:%[0-9a-f]{2})+/giu;
const URI_TEXT_DECODE_MAX_PASSES = 16;

function canonicalPlanTextForSafety(value: string): string {
  return value
    .replace(DEFAULT_IGNORABLE_CHARACTER_PATTERN, '')
    .replace(NON_HTTP_PATH_SCHEME_PATTERN, '')
    .replace(ROOTED_PATH_SEPARATOR_RUN_PATTERN, '$1/');
}

function containsSensitiveHostPath(value: string): boolean {
  const textWithoutPublicRoutes = value.replace(
    PUBLIC_APPLICATION_ROUTE_PATTERN,
    '$1',
  );
  return ABSOLUTE_HOST_PATH_PATTERN.test(textWithoutPublicRoutes);
}

function decodedUriTextVariants(value: string): readonly string[] | null {
  const variants = new Set<string>();
  let decoded = decodeString(value).normalize('NFC');
  variants.add(decoded);
  for (let pass = 0; pass <= URI_TEXT_DECODE_MAX_PASSES; pass += 1) {
    const next = decodeString(
      decoded.replace(PERCENT_ENCODED_RUN_PATTERN, (encoded) => {
        try {
          return decodeURIComponent(encoded);
        } catch {
          return encoded;
        }
      }),
    ).normalize('NFC');
    if (next === decoded) break;
    if (pass === URI_TEXT_DECODE_MAX_PASSES) return null;
    variants.add(next);
    decoded = next;
  }
  return [...variants];
}

function containsUnsafeUriText(
  value: string,
  providerIdentifiers: readonly string[] = [],
  containsProviderPrivateMaterial?: (value: string) => boolean,
): boolean {
  const variants = decodedUriTextVariants(value);
  if (variants === null) return true;
  return variants.some(
    (candidate) =>
      containsHostSensitiveMaterial(candidate)
      || containsHostUrlCredentialMaterial(candidate)
      || containsKnownProviderIdentifier(candidate, providerIdentifiers)
      || containsProviderPrivateMaterial?.(candidate) === true,
  );
}

function continuesProviderIdentifier(character: string | undefined): boolean {
  return (
    character !== undefined
    && PROVIDER_IDENTIFIER_CONTINUATION_PATTERN.test(character)
  );
}

function containsKnownProviderIdentifier(
  value: string,
  providerIdentifiers: readonly string[],
): boolean {
  return providerIdentifiers.some((identifier) => {
    const uuidIdentifier = UUID_IDENTIFIER_PATTERN.test(identifier);
    const comparableValue = uuidIdentifier
      ? value.replace(
          UPPERCASE_HEX_CHARACTER_PATTERN,
          (character) => character.toLowerCase(),
        )
      : value;
    const comparableIdentifier = uuidIdentifier
      ? identifier.toLowerCase()
      : identifier;
    let startIndex = comparableValue.indexOf(comparableIdentifier);
    while (identifier.length > 0 && startIndex >= 0) {
      const before = value
        .slice(Math.max(0, startIndex - 2), startIndex)
        .match(/.$/u)?.[0];
      const afterIndex = startIndex + identifier.length;
      const after = value
        .slice(afterIndex, afterIndex + 2)
        .match(/^./u)?.[0];
      if (
        !continuesProviderIdentifier(before)
        && !continuesProviderIdentifier(after)
      ) {
        return true;
      }
      startIndex = comparableValue.indexOf(
        comparableIdentifier,
        startIndex + 1,
      );
    }
    return false;
  });
}

export function assertProviderPlanSafeText(
  value: string,
  policy: Readonly<{
    readonly providerIdentifiers?: readonly string[];
    readonly containsProviderPrivateMaterial?: (value: string) => boolean;
  }> = {},
): void {
  const encoded = Buffer.from(value, 'utf8');
  const validUtf8 = encoded.toString('utf8') === value;
  encoded.fill(0);
  const presentationText = decodeString(value).normalize('NFC');
  const safetyText = canonicalPlanTextForSafety(presentationText);
  if (
    !validUtf8
    || UNSAFE_CONTROL_CHARACTER_PATTERN.test(presentationText)
    || UNSAFE_UNICODE_FORMAT_CONTROL_PATTERN.test(presentationText)
    || containsHostSensitiveMaterial(value)
    || containsHostSensitiveMaterial(safetyText)
    || policy.containsProviderPrivateMaterial?.(value) === true
    || policy.containsProviderPrivateMaterial?.(safetyText) === true
    || containsUnsafeUriText(
      value,
      policy.providerIdentifiers,
      policy.containsProviderPrivateMaterial,
    )
    || containsUnsafeUriText(
      safetyText,
      policy.providerIdentifiers,
      policy.containsProviderPrivateMaterial,
    )
    || containsSensitiveHostPath(value)
    || containsSensitiveHostPath(safetyText)
    || PARENT_PATH_SEGMENT_PATTERN.test(value)
    || PARENT_PATH_SEGMENT_PATTERN.test(safetyText)
    || UNSAFE_MARKDOWN_URI_PATTERN.test(value)
    || UNSAFE_MARKDOWN_URI_PATTERN.test(safetyText)
    || UNSAFE_HTML_ELEMENT_PATTERN.test(value)
  ) {
    throw new ProviderPlanArtifactError('plan_text_unsafe');
  }
}

export function assertProviderPlanMarkdown(input: {
  readonly markdown: string;
  readonly providerIdentifiers?: readonly string[];
  readonly containsProviderPrivateMaterial?: (value: string) => boolean;
  readonly maximumBytes?: number;
}): void {
  const maximumBytes =
    input.maximumBytes ?? PROVIDER_PLAN_MARKDOWN_MAX_BYTES;
  if (
    !Number.isSafeInteger(maximumBytes)
    || maximumBytes <= 0
    || maximumBytes > PROVIDER_PLAN_MARKDOWN_MAX_BYTES
    || Buffer.byteLength(input.markdown, 'utf8') > maximumBytes
  ) {
    throw new ProviderPlanArtifactError('plan_markdown_oversized');
  }
  try {
    assertProviderPlanSafeText(
      input.markdown,
      input,
    );
    assertProviderPlanSafeText(
      planMarkdownPlainText(input.markdown),
      input,
    );
  } catch (error) {
    if (!(error instanceof ProviderPlanArtifactError)) throw error;
    throw new ProviderPlanArtifactError('plan_markdown_unsafe');
  }
  if (
    hasPlanMarkdownRawHtml(input.markdown)
    || planMarkdownDestinations(input.markdown).some((destination) =>
      containsUnsafeUriText(
        destination,
        input.providerIdentifiers,
        input.containsProviderPrivateMaterial,
      )
    )
  ) {
    throw new ProviderPlanArtifactError('plan_markdown_unsafe');
  }
  if (!hasProviderPlanMarkdownContent(input.markdown)) {
    throw new ProviderPlanArtifactError('plan_markdown_empty');
  }
}

export function normalizeProviderPlanMetadata(value: string): string {
  return value
    .normalize('NFC')
    .replace(SAFE_METADATA_CHARACTER_PATTERN, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/\s+([.,:;!?%+)])/gu, '$1')
    .trim();
}

// ------------------------------------------------------------------------------------------------
//                Artifact Construction
// ------------------------------------------------------------------------------------------------

export function createProviderPlanArtifactCandidate(
  plan: ProviderPlanArtifact,
): AgentArtifactCandidate {
  const body = Buffer.from(plan.markdown, 'utf8');
  try {
    return createAgentArtifactCandidate({
      descriptor: {
        artifactId: plan.artifactId,
        kind: 'plan',
        displayName: plan.displayName,
        mediaType: 'text/markdown; charset=utf-8',
        summary: plan.summary,
      },
      source: { kind: 'bytes', bytes: body },
      delivery: 'required_before_reference',
    });
  } finally {
    body.fill(0);
  }
}
