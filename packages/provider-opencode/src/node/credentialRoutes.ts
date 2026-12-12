// ------------------------------------------------------------------------------------------------
//                credentialRoutes.ts - Where OpenCode documents that a credential reaches it (D32) - Dependencies: configurationDocuments, configurationWalk
// ------------------------------------------------------------------------------------------------

import { OPENCODE_REFERENCE as REFERENCE } from './configurationDocuments.js';
import { openCodeConfigurationStrings } from './configurationJsonStrings.js';
import { openCodeWrittenStrings, type OpenCodeMixedMap, type OpenCodeReferencePosition, type OpenCodeSubstitution } from './configurationWalk.js';
import { openCodeSettingCredentials } from './settingCredentials.js';
import { openCodeAuthorizationHeader, openCodeInferredCredential as inferredCredential, openCodeReferenceSyntax, openCodeSchemeToken,
  openCodeSecretHeader } from './credentialNames.js';
import { openCodeJsonSpelling } from './ambient/json.js';
import { classify, credentialEntry, credentialPositions, mixedMaps,
  openCodeSecretVariable, openCodeSelectedPositions, providersOf, record, records, schemeWord, strings } from './credentialPositions.js';
import { openCodeConfigurationOrigins, openCodeMcpFieldMapping, openCodeOccurrenceKeys } from './configurationFieldMapping.js';
import { openCodeOccurrenceOrigins, type OpenCodeOccurrenceOrigin } from './configurationProvenance.js';
import { openCodeConfigurationSpellings, openCodeIndexResolvedUrl, type OpenCodeConfigurationSpellings } from './configurationSpellings.js';
import { OPENCODE_CREDENTIAL_SOURCES, type OpenCodeCredentialObservation, type OpenCodeWrittenCredential } from './credentialSources.js';
import type { OpenCodeEvaluationContext } from './configurationContext.js';
import { openCodeConfiguredEnvironmentObservation } from './credentialVariables.js';
import { openCodeUrlQueryEntries } from './credentialUrls.js';
import { openCodeConfiguredSyntax, openCodeReportAlignment } from './credentialValue.js';
import { openCodeConfiguredMcpOAuth } from './mcpOAuthCredentials.js';

export { openCodeNameClass } from './credentialNames.js';
export { openCodeSecretVariable } from './credentialPositions.js';

/**
 * Variables OpenCode's own code signs in with that its integration catalog does not list (the binary sweep,
 * `tests/support/ambientSweep.json`): Amazon Bedrock's access key (`providers.md`, Bedrock), the other names its
 * provider loaders accept (`auth: ds(settings, names)`, 2.4.2's video providers' too), Cloudflare's AI Gateway token,
 * its server's passwords and its SSH askpass token. Bundled libraries read more on their own (`ambient/environment.ts`,
 * at the floor, D59). The AWS chain's other variables hold a profile, region, path, URI or time, never a credential.
 */
const DOCUMENTED_VARIABLES = OPENCODE_CREDENTIAL_SOURCES.documentedVariable.names;
function undeclaredMapLiteral(kind: OpenCodeMixedMap, name: string, value: string): boolean {
  const http = kind === 'headers';
  return (kind === 'environment' || openCodeSecretHeader(name)) && !value.match(REFERENCE)
    && !openCodeReferenceSyntax(value, http ? name : undefined) && inferredCredential(value)
    && !credentialEntry(kind, name) && !openCodeSchemeToken(name, value, false, http);
}
/** What one reading of OpenCode's configuration contributes to the instance's credential set. */
export interface OpenCodeCredentialRoutes {
  readonly observations: readonly OpenCodeCredentialObservation[];
  readonly spellings: readonly OpenCodeConfigurationSpellings[];
  /** The provenance of the provider's occurrence when both reports supply evidence. */
  readonly resolvedField: (position: string, value: string) => OpenCodeOccurrenceOrigin;
  /** Providers' `env` lists name these values at the inferred floor. */
  readonly inferredVariables: readonly string[];
  readonly untraced: number;
  /** A literal under a name without a credential term is left to the application to declare. */
  readonly literals: readonly string[];
}

/** Observe individual substitutions and the field OpenCode built, retaining the latter's origin at its position. */
export function openCodeCredentialRoutes({ documents, configured, process }: OpenCodeEvaluationContext, pending = false): OpenCodeCredentialRoutes {
  const observations: OpenCodeCredentialObservation[] = [];
  const writtenSpellings: OpenCodeConfigurationSpellings[] = [];
  const fieldOrigins = new Map<string, { value: string; evidence: OpenCodeOccurrenceOrigin }[]>();
  const inferredVariables: string[] = [];
  const literals: string[] = [];
  let untraced = 0;
  for (const document of documents) {
    const { reported, written, evaluated, sourceText } = document;
    const fieldMapping = openCodeMcpFieldMapping(document, configured);
    const { effective } = fieldMapping;
    const effectivePosition = openCodeSelectedPositions(effective);
    const authoredPosition = openCodeSelectedPositions(evaluated?.resolved ?? written);
    const { alignmentAt, references } = openCodeConfigurationOrigins(document, authoredPosition, configured);
    const hasEffective = reported !== undefined || evaluated !== undefined;
    for (const provider of effective ? providersOf(effective) : []) inferredVariables.push(...strings(provider.env).filter(openCodeSecretVariable));
    const writtenMaps = written ? mixedMaps(written) : undefined;
    const effectiveMaps = hasEffective && effective ? mixedMaps(effective) : undefined;
    untraced += (writtenMaps?.skipped ?? 0) + (effectiveMaps?.skipped ?? 0);
    const { templates, fields, urls } = credentialPositions(written, authoredPosition);
    const effectiveValues = credentialPositions(hasEffective ? effective : undefined, effectivePosition);
    const mappedLiterals = evaluated?.literals ?? (written && sourceText !== undefined
      ? openCodeConfigurationStrings(sourceText).literals.map(({ raw }) => raw) : undefined);
    const spellings = openCodeConfigurationSpellings(sourceText, mappedLiterals);
    writtenSpellings.push(spellings);
    const variants = (value: string): readonly OpenCodeWrittenCredential<'json'>[] | undefined =>
      spellings.get(value)?.filter((form): form is OpenCodeWrittenCredential<'json'> => form.encoding === 'json');
    const mcpTemplates = credentialPositions(record(written?.mcp) ? { mcp: written?.mcp } : undefined, fieldMapping.authoredPosition).templates;
    const awaitingSource = pending && (document.path !== undefined || process?.env.OPENCODE_CONFIG_CONTENT !== undefined);
    observations.push(...openCodeConfiguredMcpOAuth(fieldMapping, hasEffective, (position, value) => {
      const template = mcpTemplates.get(position);
      const alignment = template === undefined ? undefined : fieldMapping.alignmentAt(position, template, value);
      const syntax = openCodeConfiguredSyntax(value, alignment?.origin);
      const unresolved = (awaitingSource || !hasEffective || template === value) && syntax.match(REFERENCE) !== null
        && !fieldMapping.completedMember(position, value);
      return { syntax, unresolved };
    }));
    const provenance = openCodeOccurrenceOrigins(document, templates, alignmentAt, effective, pending);
    const occurrenceKey = openCodeOccurrenceKeys(effective);
    const rememberProviderOrigin = (position: string, value: string, evidence: OpenCodeOccurrenceOrigin) => {
      if (!hasEffective) return;
      const key = occurrenceKey(position);
      const seen = fieldOrigins.get(key) ?? [];
      seen.push({ value, evidence });
      fieldOrigins.set(key, seen);
    };
    const judged = (position: OpenCodeReferencePosition, substitution: OpenCodeSubstitution, template: string | undefined) =>
      schemeWord(template, position, substitution) ? { secret: false, anyLength: false } : classify(position, substitution);
    const authorizationAt = (position: OpenCodeReferencePosition, substitution: OpenCodeSubstitution, template: string | undefined) => {
      const { map } = position;
      if (map?.kind !== 'headers' || !openCodeAuthorizationHeader(map.entry)) return undefined;
      return template?.trim() === `{${substitution.kind}:${substitution.name}}` ? map.entry : undefined;
    };
    if (evaluated) {
      for (const { position, substitution, fileText } of evaluated.references) {
        const key = authoredPosition(position.path);
        if (key === undefined) continue;
        const template = templates.get(key);
        const { secret, anyLength } = judged(position, substitution, template);
        if (!secret) continue;
        const again = substitution.kind === 'env' && substitution.value.includes('{file:');
        const entry = substitution.kind === 'env' ? configured?.get(substitution.name) : undefined;
        const source = again ? (anyLength ? 'credentialFileExpression' : 'inferredFileExpression')
          : anyLength ? 'credentialSubstitution' : 'inferredSubstitution';
        const peers = references.get(key)?.get(`{${substitution.kind}:${substitution.name}}`);
        const alternatives: OpenCodeWrittenCredential<'json'>[] = [];
        let writtenOnly = false;
        for (const peer of peers ?? []) {
          if (openCodeJsonSpelling(substitution.value, peer)) writtenOnly = true;
          const spelling = openCodeJsonSpelling(peer, substitution.value);
          if (spelling) alternatives.push(spelling);
        }
        if (!writtenOnly) {
          if (entry?.value === substitution.value) alternatives.push(...entry.spellings ?? []);
          const authorization = authorizationAt(position, substitution, template);
          observations.push(entry ? { ...openCodeConfiguredEnvironmentObservation(substitution.value, anyLength, alternatives), authorization }
            : { source, value: substitution.value, spellings: alternatives, authorization, fileText });
        }
      }
      untraced += evaluated.untraced;
    } else if (written && reported) {
      const skipped = openCodeWrittenStrings(written, (template, position) => {
        if (!template.match(REFERENCE)) return;
        const key = authoredPosition(position.path);
        if (key === undefined) return;
        const value = position.site ? undefined : effectiveValues.templates.get(key);
        if (value === template) return;
        const alignment = value === undefined ? undefined : openCodeReportAlignment(template, value);
        if (!alignment || value === undefined) {
          untraced += 1;
          return;
        }
        for (const { span, references } of alignment.substitutions) {
          const text = value.slice(...span);
          const ambiguous = references.length > 1;
          if (ambiguous) untraced += 1;
          const secret = references.map((reference) => judged(position, { ...reference, value: ambiguous ? '' : text }, template))
            .filter((decision) => decision.secret);
          if (secret.length) observations.push({ source: secret.some((decision) => decision.anyLength)
            ? 'credentialSubstitution' : 'inferredSubstitution', value: text,
            fileText: !ambiguous && references[0]?.kind === 'file' ? text : undefined });
        }
      });
      untraced += skipped;
    } else if (reported) untraced += 1;

    for (const [position, value] of hasEffective ? effectiveValues.fields : fields) {
      const { raw, origin } = hasEffective ? provenance(position, value) : {};
      rememberProviderOrigin(position, value, { raw, origin });
      if (!raw && value.match(REFERENCE) && (!hasEffective || templates.get(position) === value)) continue;
      if (raw) observations.push({ source: 'resolvedConfigurationField', value, origin });
      else observations.push({ source: 'configurationField', value, origin, spellings: variants(value) });
    }
    for (const [position, value] of hasEffective ? effectiveValues.urls : urls) {
      const { raw, origin, written: urlSource } = hasEffective ? provenance(position, value, true) : {};
      if (urlSource) openCodeIndexResolvedUrl(spellings, value, urlSource);
      rememberProviderOrigin(position, value, { raw, origin });
      observations.push(...openCodeUrlQueryEntries(raw ? 'rawUrlQuery' : 'configuredUrlQuery', value,
        undefined, undefined, undefined, origin, spellings));
    }

    const observeMapLiteral = (kind: OpenCodeMixedMap, name: string, value: string) => {
      observations.push({ source: kind === 'headers' ? 'configurationHeader' : 'configurationMap', value, spellings: variants(value),
        entry: { name, mode: 'entry', nameKind: kind === 'environment' ? 'environment' : undefined } });
    };
    for (const { kind, entries, path } of writtenMaps?.maps ?? []) {
      for (const [name, value] of Object.entries(entries)) {
        if (typeof value !== 'string') continue;
        if (!evaluated?.resolved && name.match(REFERENCE)) continue;
        const position = authoredPosition([...path, name]);
        if (position === undefined) continue;
        if (!hasEffective && !value.match(REFERENCE)) observeMapLiteral(kind, name, value);
        if (effectiveValues.templates.get(position) !== value && undeclaredMapLiteral(kind, name, value)) literals.push(value);
        // Read defaults and a complete literal scheme token to the written template, even beside a raw substitution.
        if (value.match(REFERENCE)) {
          observations.push({ source: kind === 'headers' ? 'configurationHeader' : 'configurationMap', value, spellings: variants(value),
            entry: { name, mode: 'template', nameKind: kind === 'environment' ? 'environment' : undefined } });
        }
      }
    }
    for (const { kind, entries, path } of effectiveMaps?.maps ?? []) {
      for (const [name, value] of Object.entries(entries)) {
        if (typeof value !== 'string' || !value) continue;
        const position = effectivePosition([...path, name]);
        if (position === undefined) continue;
        const template = templates.get(position);
        const http = kind === 'headers';
        const entry = { name, mode: 'entry' as const, nameKind: kind === 'environment' ? 'environment' as const : undefined };
        if (template === value && !value.match(REFERENCE)) {
          observeMapLiteral(kind, name, value);
          if (undeclaredMapLiteral(kind, name, value)) literals.push(value);
          continue;
        }
        const { raw, origin } = provenance(position, value);
        observations.push({ source: http ? (raw ? 'resolvedConfigurationHeader' : 'configurationHeader')
          : raw ? 'resolvedConfigurationMap' : 'configurationMap', value, origin, entry });
        const traced = evaluated !== undefined || !written || origin !== 'ambiguous';
        if (!traced && (kind === 'environment' || openCodeSecretHeader(name)) && !openCodeSchemeToken(name, value, credentialEntry(kind, name), http)) untraced += 1;
      }
    }
  }
  return { observations, spellings: writtenSpellings, inferredVariables, untraced, literals,
    resolvedField: (position, value) => {
      const occurrences = fieldOrigins.get(position);
      const matches = occurrences?.filter((candidate) => candidate.value === value) ?? [];
      return matches.length === 1 ? matches[0]!.evidence
        : occurrences || pending ? { origin: 'ambiguous' } : {};
    } };
}

/** Provider list records identify their effective settings by provider ID. */
export function openCodeProviderCredentialReport(answer: unknown, resolved: OpenCodeCredentialRoutes['resolvedField']): OpenCodeCredentialObservation[] {
  const data = record(answer)?.data;
  if (!Array.isArray(data)) return [];
  return records(data).flatMap((provider): OpenCodeCredentialObservation[] => {
    if (typeof provider.id !== 'string') {
      return strings(openCodeSettingCredentials({ providers: [provider] })).map((value) =>
        ({ source: 'providerReport', value, origin: resolved('', value).origin }));
    }
    const document = { providers: { [provider.id]: provider } };
    const { fields, urls } = credentialPositions(document);
    const key = openCodeOccurrenceKeys(document);
    return [...[...fields].map(([position, value]): OpenCodeCredentialObservation => {
      const { raw, origin } = resolved(key(position), value);
      return { source: raw ? 'resolvedProviderReport' : 'providerReport', value, origin };
    }), ...[...urls].flatMap(([position, url]) =>
      openCodeUrlQueryEntries('configuredUrlQuery', url, undefined, undefined, undefined, resolved(key(position), url).origin))];
  });
}

/**
 * The secret-bearing variables OpenCode's integration catalog (`env` methods' `names`), or its documentation, designates
 * for signing in.
 */
export function designatedVariables(value: unknown, source: 'integrations' | 'documented'): readonly string[] {
  if (source === 'documented') return DOCUMENTED_VARIABLES;
  const data = record(value)?.data;
  const integrations = Array.isArray(data) ? data : [data];
  return integrations.flatMap((integration) => (Array.isArray(record(integration)?.methods) ? record(integration)!.methods as unknown[] : [])
    .flatMap((method) => record(method)?.type === 'env' ? strings(record(method)!.names) : [])).filter(openCodeSecretVariable);
}
