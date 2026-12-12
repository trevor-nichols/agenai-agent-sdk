// ------------------------------------------------------------------------------------------------
//                publication.ts - The optional publication boundary built from a display policy - provider kit
// ------------------------------------------------------------------------------------------------

import { parseAgentArtifactDescriptor,
  parseAgentConfigurationCatalog, parseAgentError, type AgentCollaborationNode,
  type AgentConfigurationCatalog, type AgentEvent } from '@agen-ai/agent-protocol';
import { AgentArtifactDescriptorSchema, AgentConfigurationCatalogSchema, AgentErrorContextSchema,
  AgentErrorSchema, AgentEventSchema } from '@agen-ai/agent-protocol/zod';
import { createAgentArtifactCandidate, createAgentAuthenticationOutput, createAgentEventOutput, createAgentLifecycleOutput, createAgentProviderEvidence,
  createAgentProviderRequestContext, type AgentProviderOutput } from '@agen-ai/agent-runtime';
import type { ProviderDisplayPolicy } from '@agen-ai/provider-kit';
import { z } from 'zod/v4';

import { OPENCODE_PROVIDER_KEY } from '../capabilities.js';
import { openCodeApplicationValue } from './applicationCallbacks.js';
import { guardAuthenticationProgress, guardError, guardProtocolValue, guardTextFields } from './credentialFields.js';
import { OPENCODE_CREDENTIAL_PLACEHOLDER } from './credentialStream.js';
import type { OpenCodeCredentialGuard } from './credentials.js';
import { fitOpenCodeSettledText } from './fit.js';
import { openCodeEventOutput, openCodeFittedAt, openCodeFittedOf, openCodeHoldFitted, openCodeMoveFitted, openCodePath,
  type OpenCodePath } from './fittedPositions.js';
import type { OpenCodeFittedText } from './fittedText.js';
import { createOpenCodeNodePublication, type OpenCodeCollaborationIdentity, type OpenCodePublishedNodeField } from './nodePublication.js';
import { isProtocolText as prose, protocolDefinition as definition, unwrapProtocolSchema as unwrap, type ProtocolSchema } from './protocolShapes.js';

export interface OpenCodePublication {
  readonly publishOutput: (output: AgentProviderOutput) => AgentProviderOutput;
  /** An output as it leaves the instance: published again when the credential set grew since it was published. */
  readonly republishOutput: (output: AgentProviderOutput) => AgentProviderOutput;
  readonly publishConfigurationCatalog: (catalog: AgentConfigurationCatalog) => AgentConfigurationCatalog;
  readonly publishCollaborationNode: (node: AgentCollaborationNode) => AgentCollaborationNode;
  /**
   * How a node not yet published shows its title and objective: rendered from OpenCode's own text with the credentials
   * known when it is first published.
   */
  readonly nameCollaboration: (collaborationId: string, identity: () => OpenCodeCollaborationIdentity) => void;
  /**
   * Since the credential set last grew, the fields of collaboration nodes as last published (their identity, progress and
   * outcome message) in which the settlement rule would now replace something, each field's value named once. A published observation
   * never changes; the next one is rendered with the credentials known then, the identity and a set outcome kept as
   * first published.
   */
  readonly latePublishedFields: () => readonly Readonly<{ collaborationId: string; field: OpenCodePublishedNodeField }>[];
}

export type { OpenCodeCollaborationIdentity, OpenCodePublishedNodeField } from './nodePublication.js';

/** Each output as published: the credential set's revision then, and the publication that published it (with its policy or none). */
const PUBLISHED = new WeakMap<object, Readonly<{ revision: number; final: boolean; again: (output: AgentProviderOutput) => AgentProviderOutput }>>();

/** An event with the whole credentials in its text replaced. */
function eventWithoutCredentials(credentials: OpenCodeCredentialGuard, event: Extract<AgentProviderOutput, { kind: 'event' }>['event']) {
  return guardProtocolValue(credentials, event, AgentEventSchema);
}

type EventOutput = Extract<AgentProviderOutput, { kind: 'event' }>;
type Wrappers = Parameters<typeof createAgentEventOutput>[1];

/**
 * An event's evidence and request context with the credentials replaced; each carries its own byte accounting, so a
 * replaced one is made again. An evidence's category and source (the native event's type) are the protocol's; its data
 * is OpenCode's.
 */
function wrappersWithoutCredentials(credentials: OpenCodeCredentialGuard, output: EventOutput): Wrappers {
  const evidence = output.evidence === undefined || !credentials.containsValue(output.evidence.data) ? output.evidence
    : createAgentProviderEvidence({ category: output.evidence.category, source: output.evidence.source,
      data: credentials.redactValue(output.evidence.data) });
  const requestContext = output.requestContext === undefined || !credentials.containsValue(output.requestContext) ? output.requestContext
    : createAgentProviderRequestContext(credentials.redactValue(output.requestContext.data));
  return { ...(evidence === undefined ? {} : { evidence }), ...(requestContext === undefined ? {} : { requestContext }) };
}

/**
 * The output with the instance's credentials replaced in every text it carries and its native identifiers as aliases.
 * An artifact's bytes are the plan agent's answer as its stream published it, derived like any text the display published.
 */
function withoutCredentials(credentials: OpenCodeCredentialGuard, output: AgentProviderOutput): AgentProviderOutput {
  switch (output.kind) {
    case 'event': {
      const event = eventWithoutCredentials(credentials, output.event);
      const wrappers = wrappersWithoutCredentials(credentials, output);
      if (event === output.event && wrappers?.evidence === output.evidence && wrappers?.requestContext === output.requestContext) return output;
      return openCodeEventOutput(event, wrappers);
    }
    case 'artifact': {
      const { candidate } = output;
      const descriptor = guardProtocolValue(credentials, candidate.descriptor, AgentArtifactDescriptorSchema);
      // Only text is text: a binary artifact's bytes, and so its digest, pass verbatim.
      const text = candidate.source.kind === 'bytes' && candidate.descriptor.mediaType?.startsWith('text/')
        ? Buffer.from(candidate.source.bytes).toString('utf8') : undefined;
      const replaced = text === undefined ? undefined : credentials.guard(openCodeFittedAt(candidate, 'source/bytes', text) ?? text).text;
      if (descriptor === candidate.descriptor && replaced === text) return output;
      if (replaced === undefined || replaced === text) return { kind: 'artifact', candidate: createAgentArtifactCandidate({ ...candidate, descriptor }) };
      // The replaced bytes get their own size and digest.
      const { byteSize: _size, digest: _digest, ...described } = descriptor;
      return { kind: 'artifact', candidate: createAgentArtifactCandidate({ ...candidate, descriptor: described,
        source: { kind: 'bytes', bytes: Buffer.from(replaced, 'utf8') } }) };
    }
    case 'lifecycle': {
      const { error } = output.lifecycle;
      const texts = guardTextFields(credentials, output.lifecycle, ['message']);
      const guarded = error === undefined ? undefined : guardError(credentials, error);
      if (texts === output.lifecycle && guarded === error) return output;
      return createAgentLifecycleOutput({ ...texts, ...(guarded === undefined ? {} : { error: guarded }) });
    }
    case 'authentication': {
      const progress = guardAuthenticationProgress(credentials, output.progress);
      return progress === output.progress ? output : createAgentAuthenticationOutput(progress);
    }
    default:
      // The provider publishes no diagnostic evidence output of its own.
      return output;
  }
}

/** A catalog with its text guarded; its option ids and selections are OpenCode's own, verbatim (item 6). */
function catalogWithoutCredentials<T>(credentials: OpenCodeCredentialGuard, catalog: T): T {
  return guardProtocolValue(credentials, catalog, AgentConfigurationCatalogSchema);
}

/** Refit catalog text when the credential set has grown since publication, preserving fitted positions after parsing. */
export function republishOpenCodeConfigurationCatalog(credentials: OpenCodeCredentialGuard, catalog: unknown): AgentConfigurationCatalog {
  const guarded = catalogWithoutCredentials(credentials, catalog);
  return openCodeHoldFitted(parseAgentConfigurationCatalog(guarded), openCodeFittedOf(guarded));
}

type Schema = ProtocolSchema;

type Show = (value: string, maximum: number, path: OpenCodePath) => string;

/** Interpret the protocol's output schema. Opaque JSON, enums, literals and constrained identities stay intact. */
function showFields(value: unknown, schema: Schema | undefined, show: Show, path: OpenCodePath = ''): unknown {
  if (schema === undefined || value == null) return value;
  schema = unwrap(schema);
  if (schema === unwrap(AgentErrorContextSchema)) return value;
  const def = definition(schema);
  switch (def.type) {
    case 'union': {
      const discriminator = (def as Partial<z.core.$ZodDiscriminatedUnionDef>).discriminator;
      const branch = def.options.find((option) => {
        if (discriminator === undefined || typeof value !== 'object') return z.core.safeParse(option, value).success;
        const tag = (value as Record<string, unknown>)[discriminator];
        return typeof tag === 'string' && option._zod.propValues?.[discriminator]?.has(tag) === true;
      });
      return showFields(value, branch, show, path);
    }
    case 'object': {
      if (typeof value !== 'object') return value;
      let changed = false;
      const entries = Object.entries(value).map(([key, member]) => {
        const shown = showFields(member, Object.hasOwn(def.shape, key) ? def.shape[key] : undefined, show, openCodePath(path, key));
        changed ||= shown !== member;
        return [key, shown];
      });
      return changed ? Object.fromEntries(entries) : value;
    }
    case 'array': {
      if (!Array.isArray(value)) return value;
      const shown = value.map((member: unknown, index) => showFields(member, def.element, show, openCodePath(path, index)));
      return shown.some((member, index) => member !== value[index]) ? shown : value;
    }
    case 'string':
      return typeof value === 'string' && prose(schema)
        ? show(value, typeof schema._zod.bag.maximum === 'number' ? schema._zod.bag.maximum : value.length, path) : value;
    default:
      return value;
  }
}

/**
 * Every turn output, catalog and inspected node passes here. Credentials are replaced throughout before any policy
 * callback. The policy sees provider-authored prose that the display has yet to publish.
 */
export function createOpenCodePublication(credentials: OpenCodeCredentialGuard, policy?: ProviderDisplayPolicy): OpenCodePublication {
  /**
   * Provider prose in `root` as the policy shows it; refused, the placeholder. Fitted text a display already showed (read
   * by position) is not shown again. A throw refuses too, except where the caller has a fixed form to fall back on
   * (`strict`: a warning's prose), so a label always stays and no turn ends for it. What it publishes goes into `into`.
   */
  const shown = (strict: boolean, root: unknown, into: Map<OpenCodePath, OpenCodeFittedText>): Show => (value, maximum, path) => {
    const fitted = openCodeFittedAt(root, path, value);
    const keep = (asked: boolean) => {
      if (fitted || asked) into.set(path, asked ? credentials.published(fitted ?? { text: value, spans: [] }, true) : fitted!);
      return value;
    };
    if (!policy || !value || fitted?.shown) return keep(false);
    const projected = openCodeApplicationValue(() => policy(value, { field: 'display', kind: 'display', providerKey: OPENCODE_PROVIDER_KEY }),
      strict ? (error) => { throw error; } : undefined);
    if (projected === value) return keep(true);
    const cut = projected === undefined ? undefined : fitOpenCodeSettledText(credentials.derived(projected), maximum, 'canonical');
    const published = credentials.published(cut ?? { text: OPENCODE_CREDENTIAL_PLACEHOLDER, spans: [[0, OPENCODE_CREDENTIAL_PLACEHOLDER.length]] }, true);
    into.set(path, published);
    return published.text;
  };
  /** `value` read by `schema` with its prose shown, holding what it publishes by position. */
  const showAll = <T>(value: T, schema: Schema, strict = false): T => {
    const into = new Map<OpenCodePath, OpenCodeFittedText>();
    return openCodeHoldFitted(showFields(value, schema, shown(strict, value, into)) as T, into);
  };

  const nodes = createOpenCodeNodePublication({ credentials, ...(policy ? { policy } : {}), showAll });

  /**
   * A node's event: its node observed, its references and evidence guarded and shown as any event's are. Published again
   * as it leaves the instance (`final`), its node is observed from the state it was first observed from.
   */
  function publishNodeEvent(output: EventOutput & { event: Extract<AgentEvent, { type: 'collaboration.updated' }> }, final: boolean): AgentProviderOutput {
    const { event } = output;
    const node = nodes.observe(nodes.sourceOf(event.payload.node), final);
    const others = [...openCodeFittedOf(event) ?? []].filter(([path]) => path !== 'payload/node' && !path.startsWith('payload/node/'));
    const fitted = new Map([...others, ...openCodeMoveFitted(openCodeFittedOf(node), '', 'payload/node')]);
    return openCodeEventOutput(openCodeHoldFitted({ ...event, payload: { ...event.payload, node } }, fitted), wrappersWithoutCredentials(credentials, output));
  }

  /** `final` when the output leaves the instance (`republishOutput`); a turn publishes it first, when it is mapped. */
  function publishOutput(output: AgentProviderOutput, final = false): AgentProviderOutput {
    const revision = credentials.revision();
    const published = output.kind === 'event' && output.event.type === 'collaboration.updated'
      ? publishNodeEvent(output as Parameters<typeof publishNodeEvent>[0], final)
      : policy ? shownOutput(withoutCredentials(credentials, output)) : withoutCredentials(credentials, output);
    PUBLISHED.set(published, { revision, final, again: (again) => publishOutput(again, true) });
    return published;
  }

  function shownOutput(safe: AgentProviderOutput): AgentProviderOutput {
    switch (safe.kind) {
      case 'event': {
        const { event, ...wrappers } = safe;
        // Input echoes and streamed text belong to the transcript. Terminal reasons and structured results are data.
        // Provider references are identifiers: verbatim, never shown to the policy.
        const into = new Map(openCodeFittedOf(event) ?? []);
        const prose = shown(event.type === 'runtime.warning', event, into);
        const displayed = event.type === 'turn.started' || event.type === 'content.delta' ? event
          : event.type === 'turn.completed' ? { ...event, payload: { ...event.payload,
            ...(event.payload.error === undefined ? {} : { error: showFields(event.payload.error, AgentErrorSchema, prose, 'payload/error') }) } }
            : showFields(event, AgentEventSchema, prose);
        const { providerRefs: _refs, ...text } = displayed as typeof event;
        return openCodeEventOutput(openCodeHoldFitted({ ...text, ...(event.providerRefs === undefined ? {} : { providerRefs: event.providerRefs }) }, into), wrappers);
      }
      case 'artifact': {
        const { candidate } = safe;
        const descriptor = showAll(candidate.descriptor, AgentArtifactDescriptorSchema);
        return descriptor === candidate.descriptor ? safe
          : { kind: 'artifact', candidate: createAgentArtifactCandidate({ ...candidate, descriptor: parseAgentArtifactDescriptor(descriptor) }) };
      }
      case 'lifecycle': {
        const { lifecycle } = safe;
        const error = lifecycle.error === undefined ? undefined : parseAgentError(showAll(lifecycle.error, AgentErrorSchema));
        const message = lifecycle.message === undefined ? undefined : shown(false, lifecycle, new Map())(lifecycle.message, 4_000, 'message');
        return createAgentLifecycleOutput({ ...lifecycle, ...(error === undefined ? {} : { error }), ...(message === undefined ? {} : { message }) });
      }
      default:
        return safe;
    }
  }

  return Object.freeze({
    publishOutput: (output: AgentProviderOutput) => publishOutput(output),
    republishOutput(output: AgentProviderOutput) {
      const published = PUBLISHED.get(output);
      const node = output.kind === 'event' && output.event.type === 'collaboration.updated';
      if (published?.revision === credentials.revision() && (published.final || !node)) return output;
      return (published?.again ?? ((again: AgentProviderOutput) => publishOutput(again, true)))(output);
    },
    publishConfigurationCatalog: (catalog: AgentConfigurationCatalog) => {
      const shownCatalog = showAll(catalogWithoutCredentials(credentials, catalog), AgentConfigurationCatalogSchema);
      return openCodeHoldFitted(parseAgentConfigurationCatalog(shownCatalog), openCodeFittedOf(shownCatalog));
    },
    publishCollaborationNode: (node: AgentCollaborationNode) => nodes.observe(node),
    nameCollaboration: nodes.name,
    latePublishedFields: () => nodes.lateFields(),
  });
}
