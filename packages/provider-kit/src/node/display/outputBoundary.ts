// ------------------------------------------------------------------------------------------------
//                outputBoundary.ts - The one boundary harness output leaves an adapter through - Agent Protocol
// ------------------------------------------------------------------------------------------------

import {
  parseAgentCollaborationNode,
  parseAgentConfigurationCatalog,
  parseAgentProviderRefs,
  type AgentCollaborationNode,
  type AgentConfigurationCatalog,
  type AgentConfigurationField,
  type AgentConfigurationSelectOption,
  type AgentEvent,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';
import {
  createAgentArtifactCandidate,
  createAgentEventOutput,
  createAgentLifecycleOutput,
  type AgentProviderOutput,
} from '@agen-ai/agent-runtime';

// ------------------------------------------------------------------------------------------------
//                Field Roles
// ------------------------------------------------------------------------------------------------

/**
 * Identity: correlation values and protocol vocabulary (ids, keys, revisions, hashes, codes, kinds,
 * statuses, timestamps). The boundary refuses unsafe identities to preserve correlation.
 *
 * Every other string is display text (titles, prompts, labels, descriptions, explanations, messages,
 * summaries, plan steps, tool and server names, paths, objectives, progress), shown as the shared redactor
 * leaves it. A field added later is therefore redacted by default, never published raw.
 */
const IDENTITY_FIELDS: ReadonlySet<string> = new Set([
  // Envelope and correlation.
  'protocolVersion', 'type', 'sessionId', 'turnId', 'occurredAt', 'requestId', 'itemId', 'artifactId', 'stepId',
  'progressId', 'collaborationId', 'rootCollaborationId', 'parentCollaborationId', 'createdAt', 'updatedAt', 'terminalAt',
  // Requests and configuration.
  'requestKind', 'optionId', 'decision', 'persistence', 'fieldId', 'value', 'sensitivity', 'key', 'currentValue',
  'fieldKind', 'scope', 'applicationTiming', 'fieldKey', 'defaultOptionId',
  // Vocabulary and codes.
  'kind', 'itemKind', 'status', 'state', 'phase', 'outcome', 'reason', 'reasons', 'priority', 'role', 'changeKind',
  'trigger', 'streamKind', 'measurementScope', 'code', 'category', 'action',
  // Usage.
  'observationId', 'viewId', 'scopeId', 'modelId', 'authority', 'accounting', 'descendants', 'auxiliary',
  'modelCalls', 'turns', 'cause', 'finality',
  // Artifacts.
  'mediaType', 'delivery', 'algorithm',
]);

/** Assistant and reasoning deltas and the original input prompt retain their exact text. */
const TRANSCRIPT_PATHS: Readonly<Partial<Record<AgentEvent['type'], string>>> = Object.freeze({
  'content.delta': 'event.payload.delta',
  'turn.started': 'event.payload.message',
});

const REDACTED = '[REDACTED]';

export interface ProviderPublicationChecks {
  readonly contains: (value: string) => boolean;
  readonly displayText: (value: string) => string | undefined;
  /** Use when the provider has already applied its policy at each raw display boundary. */
  readonly displayTextAlreadyMapped?: boolean;
  /** The error an output kind's rule catches when an identity field may not be shown. */
  readonly refuse: (field: string) => Error;
}

export interface ProviderPublicationBoundary {
  readonly publishOutput: (output: AgentProviderOutput) => AgentProviderOutput;
  readonly publishConfigurationCatalog: (catalog: AgentConfigurationCatalog) => AgentConfigurationCatalog;
  readonly publishCollaborationNode: (node: AgentCollaborationNode) => AgentCollaborationNode;
}

// ------------------------------------------------------------------------------------------------
//                Boundary
// ------------------------------------------------------------------------------------------------

/**
 * Every harness output passes here before it leaves the adapter: items and their details, requests and
 * their options, plans and plan artifacts, collaboration nodes, usage and warnings. Display text is
 * redacted, a plan artifact's Markdown is refused rather than rewritten, and an unsafe identity throws the
 * adapter's refusal; the caller then applies its output kind's rule (the harness's native answer for a
 * request, a failed turn otherwise).
 */
export function createProviderPublicationBoundary(checks: ProviderPublicationChecks): ProviderPublicationBoundary {
  /**
   * Display text as the shared redactor leaves it, never longer than the harness's, so it keeps the
   * field's bound. Text it redacts nothing from stays the harness's exact text: two paths may differ only
   * in their normalization.
   */
  function displayText(value: string): string {
    if (!value) return value;
    const shown = checks.displayText(value) ?? REDACTED;
    if (shown === value.normalize('NFC').trim()) return value;
    let bounded = '';
    for (const character of shown) {
      if (bounded.length + character.length > value.length) break;
      bounded += character;
    }
    bounded = bounded.trim();
    return bounded && !checks.contains(bounded) ? bounded : REDACTED.slice(0, value.length);
  }

  /** A usage model that may not be shown is attributed as unknown, as a mixed-model prompt is. */
  function unpublishableModel(attribution: object): boolean {
    const { kind, model } = attribution as Readonly<{ kind?: unknown; model?: Readonly<{ modelId?: unknown }> }>;
    return kind === 'model' && typeof model?.modelId === 'string' && checks.contains(model.modelId);
  }

  /** Every string is identity, transcript or display text; a value is copied only when something changed. */
  function walk(value: unknown, field: string, path: string, transcript?: string): unknown {
    if (typeof value === 'string') {
      if (path === transcript) return value;
      if (!IDENTITY_FIELDS.has(field)) return checks.displayTextAlreadyMapped ? value : displayText(value);
      if (checks.contains(value)) throw checks.refuse(path);
      return value;
    }
    if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value)) return value;
    if (field === 'attribution' && unpublishableModel(value)) return { kind: 'unknown' };
    let changed = false;
    if (Array.isArray(value)) {
      const next = value.map((entry, index) => {
        const published = walk(entry, field, `${path}[${index}]`, transcript);
        changed ||= published !== entry;
        return published;
      });
      return changed ? next : value;
    }
    const next = Object.fromEntries(Object.entries(value).map(([key, entry]) => {
      const published = walk(entry, key, `${path}.${key}`, transcript);
      changed ||= published !== entry;
      return [key, published];
    }));
    return changed ? next : value;
  }

  function publishedProviderRefs(refs: AgentProviderRefs | undefined): AgentProviderRefs | undefined {
    if (refs === undefined) return undefined;
    const entries = Object.entries(refs).filter(([, value]) => typeof value !== 'string' || !checks.contains(value));
    if (entries.length === Object.keys(refs).length) return refs;
    return entries.length === 0 ? undefined : parseAgentProviderRefs(Object.fromEntries(entries));
  }

  function publishOutput(output: AgentProviderOutput): AgentProviderOutput {
    switch (output.kind) {
      case 'event': {
        const { providerRefs, ...event } = output.event;
        const published = walk(event, '', 'event', TRANSCRIPT_PATHS[event.type]);
        const refs = publishedProviderRefs(providerRefs);
        if (published === event && refs === providerRefs) return output;
        return createAgentEventOutput(Object.assign({}, published, refs === undefined ? {} : { providerRefs: refs }), {
          ...(output.evidence === undefined ? {} : { evidence: output.evidence }),
          ...(output.requestContext === undefined ? {} : { requestContext: output.requestContext }),
        });
      }
      case 'artifact': {
        const { candidate } = output;
        if (candidate.source.kind === 'bytes'
          && checks.contains(Buffer.from(candidate.source.bytes).toString('utf8'))) {
          throw checks.refuse('artifact.source');
        }
        const descriptor = walk(candidate.descriptor, '', 'artifact.descriptor');
        return descriptor === candidate.descriptor ? output : {
          kind: 'artifact', candidate: createAgentArtifactCandidate({ ...candidate, descriptor: descriptor as typeof candidate.descriptor }),
        };
      }
      case 'lifecycle': {
        const lifecycle = walk(output.lifecycle, '', 'lifecycle');
        return lifecycle === output.lifecycle ? output : createAgentLifecycleOutput(lifecycle as typeof output.lifecycle);
      }
      default:
        return output;
    }
  }

  /** A dependent menu with an id that may not be shown is left out whole, so it reads as unknown rather than partial. */
  function publishedDependentOptions(option: AgentConfigurationSelectOption): AgentConfigurationSelectOption {
    const entries = option.dependentOptions;
    if (entries === undefined) return option;
    const kept = entries.filter((entry) =>
      !(entry.defaultOptionId !== undefined && checks.contains(entry.defaultOptionId))
      && !entry.options.some(({ optionId }) => checks.contains(optionId)));
    if (kept.length === entries.length) return option;
    const { dependentOptions: _dependentOptions, ...descriptor } = option;
    return kept.length === 0 ? descriptor : { ...descriptor, dependentOptions: kept };
  }

  /** A listed option whose id may not be shown is left out; the current value must already be safe. */
  function publishConfigurationCatalog(catalog: AgentConfigurationCatalog): AgentConfigurationCatalog {
    let dropped = false;
    const fields = catalog.fields.map((field): AgentConfigurationField => {
      if (field.fieldKind !== 'single_select') return field;
      const options = field.options
        .filter((option) => option.optionId === field.currentValue || !checks.contains(option.optionId))
        .map(publishedDependentOptions);
      if (options.length === field.options.length && options.every((option, index) => option === field.options[index])) {
        return field;
      }
      dropped = true;
      return { ...field, options };
    });
    const candidate = dropped ? { ...catalog, fields } : catalog;
    const published = walk(candidate, '', 'catalog');
    return published === catalog ? catalog : parseAgentConfigurationCatalog(published);
  }

  function publishCollaborationNode(node: AgentCollaborationNode): AgentCollaborationNode {
    const published = walk(node, '', 'node');
    return published === node ? node : parseAgentCollaborationNode(published);
  }

  return Object.freeze({ publishOutput, publishConfigurationCatalog, publishCollaborationNode });
}
