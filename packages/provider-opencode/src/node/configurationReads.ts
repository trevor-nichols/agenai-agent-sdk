// ------------------------------------------------------------------------------------------------
//                configurationReads.ts - Credential observations from a connection's reports and process inputs
// ------------------------------------------------------------------------------------------------

import { openCodeAmbientCredentials, openCodeAmbientProviderSources } from './ambient/index.js';
import { openCodeBoundedBy } from './boundedFile.js';
import { openCodeReportedContext, type OpenCodeEvaluationContext } from './configurationContext.js';
import { openCodeReportedDocuments } from './configurationDocuments.js';
import type { OpenCodeLaunchResolution } from './configurationEvaluation.js';
import { openCodeInlineDocument, openCodeLiteralInlineDocument, openCodeLoadedDocuments,
  type OpenCodeConfigurationContext, type OpenCodeCredentialDocument } from './configurationLearning.js';
import type { OpenCodeConfigurationSpellings } from './configurationSpellings.js';
import { designatedVariables, openCodeCredentialRoutes, openCodeProviderCredentialReport } from './credentialRoutes.js';
import { openCodeSecretVariable, record, records, strings } from './credentialPositions.js';
import type { OpenCodeLearnCredential } from './credentialSources.js';
import { openCodeConfiguredEnvironmentObservation, openCodeLearnDesignatedVariables } from './credentialVariables.js';
import { openCodeExpansionRoutes } from './variableExpansions.js';

export type OpenCodeDirectoryRead = Readonly<{ untraced: number; ambient: number; literals: readonly string[]; ambientLiterals: readonly string[] }>;
export type OpenCodeConfigurationAnswers = Readonly<{ configuration?: unknown; providers?: unknown }>;

type ConnectionReports = {
  documents?: Promise<readonly OpenCodeCredentialDocument[]>;
  providers?: unknown;
};

const ambiguous = () => ({ origin: 'ambiguous' } as const);

/** Reports and their document snapshots belong to their connection. Readiness retains only counts and undeclared literals. */
export function createOpenCodeConfigurationReads({ observe, registerWritten }: Readonly<{ observe: OpenCodeLearnCredential;
  registerWritten?: (spellings: readonly OpenCodeConfigurationSpellings[]) => void }>) {
  const observed = new Map<string, OpenCodeDirectoryRead>();
  const latest = new Map<string, object>();
  const connections = new WeakMap<object, Map<string, ConnectionReports>>();
  const withoutConnection = new Map<string, ConnectionReports>();
  const reportsFor = ({ connection, directory }: OpenCodeConfigurationContext) => {
    const directories = connection ? connections.get(connection) ?? new Map<string, ConnectionReports>() : withoutConnection;
    if (connection) connections.set(connection, directories);
    const reports = directories.get(directory) ?? {};
    directories.set(directory, reports);
    return reports;
  };

  const learn = (context: OpenCodeEvaluationContext, pending = false) => {
    const { documents, configured, process } = context;
    const routes = openCodeCredentialRoutes(context, pending);
    registerWritten?.(routes.spellings);
    const launched = process?.env;
    const raw = launched && configured ? Object.fromEntries(Object.entries(launched).filter(([name]) => name === 'SHELL' || !configured.has(name))) : launched;
    const expansions = openCodeExpansionRoutes(documents, raw);
    for (const observation of routes.observations) observe(observation);
    for (const value of expansions.inferredValues) observe({ source: 'baseUrlExpansion', value });
    if (configured) {
      const values = Object.fromEntries([...configured].map(([name, entry]) => [name, entry.value]));
      const expansions = new Set(openCodeExpansionRoutes(documents, values).inferredValues);
      for (const { value, spellings } of configured.values()) {
        if (expansions.has(value)) observe(openCodeConfiguredEnvironmentObservation(value, false, spellings));
      }
    }
    if (launched) {
      openCodeLearnDesignatedVariables(observe, launched, designatedVariables(undefined, 'documented'), false, configured);
      openCodeLearnDesignatedVariables(observe, launched, routes.inferredVariables, true, configured);
    }
    return { ...routes, untraced: routes.untraced + expansions.untraced };
  };

  /** Learn an answered report immediately. Only provenance or store selection that needs a companion uses its pending documents. */
  const observeReports = async (answers: OpenCodeConfigurationAnswers, context: OpenCodeConfigurationContext) => {
    const { directory, launched, signal } = context;
    const observation = {};
    latest.set(directory, observation);
    const reports = reportsFor(context);
    const configurationAnswered = Object.hasOwn(answers, 'configuration');
    const providersAnswered = Object.hasOwn(answers, 'providers');
    if (configurationAnswered) {
      reports.documents = openCodeLoadedDocuments(answers.configuration, context);
      const reported = openCodeReportedContext(context, openCodeReportedDocuments(answers.configuration));
      const { observations, inferredVariables } = openCodeCredentialRoutes(reported, true);
      for (const credential of observations) observe(credential);
      if (launched) openCodeLearnDesignatedVariables(observe, launched.env, inferredVariables, true);
    }
    if (providersAnswered) {
      reports.providers = answers.providers;
      for (const credential of openCodeProviderCredentialReport(answers.providers, ambiguous)) observe(credential);
      const data = record(answers.providers)?.data;
      if (launched && Array.isArray(data)) {
        const names = records(data).flatMap((provider) => strings(provider.env)).filter(openCodeSecretVariable);
        openCodeLearnDesignatedVariables(observe, launched.env, names, true);
      }
    }
    const providerSources = launched && providersAnswered && answers.providers != null && !configurationAnswered
      ? openCodeAmbientProviderSources(openCodeReportedContext(context, [], { providers: answers.providers })) : undefined;
    const reading = reports.documents;
    const authored = reading && await (configurationAnswered ? reading : openCodeBoundedBy(reading, signal, undefined));
    let documents = authored;
    if (documents === undefined && launched) {
      const inline = await openCodeInlineDocument(launched, signal);
      if (inline) documents = [inline];
    }
    const providers = providersAnswered ? answers.providers : reports.providers;
    const evaluation = openCodeReportedContext(context, documents ?? [], { providers });
    const routes = learn(evaluation, context.connection !== undefined && authored === undefined);
    for (const credential of openCodeProviderCredentialReport(providers, routes.resolvedField)) observe(credential);
    const found = await openCodeAmbientCredentials(evaluation, providerSources);
    for (const observation of found.observations) observe(observation);
    const service = found.serviceContext ? learn(found.serviceContext) : undefined;
    if (latest.get(directory) === observation) observed.set(directory, {
      untraced: routes.untraced, ambient: found.untraced + found.unread + (service?.untraced ?? 0),
      literals: routes.literals, ambientLiterals: service?.literals ?? [],
    });
    return !signal?.aborted && !evaluation.documents.some(({ unread }) => unread) && found.unread === 0;
  };

  return Object.freeze({
    observeReports, observed: observed as ReadonlyMap<string, OpenCodeDirectoryRead>,
    learnLiteralInline(content: string | undefined) {
      const document = openCodeLiteralInlineDocument(content);
      if (document) learn(openCodeReportedContext({ directory: '' }, [document]));
    },
    learnInline(launched: OpenCodeLaunchResolution, signal: AbortSignal) {
      const document = openCodeInlineDocument(launched, signal);
      const accept = (inline: OpenCodeCredentialDocument | undefined) => {
        if (inline && !signal.aborted) learn(openCodeReportedContext({ directory: launched.cwd, launched, signal }, [inline]));
        return !signal.aborted && !inline?.unread;
      };
      if (document instanceof Promise) return document.then(accept);
      accept(document);
      return undefined;
    },
  });
}
