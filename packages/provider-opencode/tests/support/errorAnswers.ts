// ------------------------------------------------------------------------------------------------
//                errorAnswers.ts - The error answers OpenCode documents or sends for the provider's requests, and their variants (D36) - Node test support
// ------------------------------------------------------------------------------------------------

import { OPENCODE_RECORDED_SESSION_ID } from '../../src/testing/index.js';
import { turnSource } from './httpSources.js';
import type { ParityRun, ParityScenario } from './parity.js';
import { answerPrefix, openApiRoute, type ObservedAnswer } from './positions.js';
import type { OpenApi, Schema } from './schema.js';
import { copy, FUTURE_FIELD, FUTURE_VALUE, objectsIn, record, type Json } from './tolerance.js';

const resolved = (doc: OpenApi, schema: unknown): Json => {
  const node = record(schema) ?? {};
  return typeof node.$ref === 'string' ? record(doc.components.schemas[node.$ref.replace('#/components/schemas/', '')]) ?? {} : node;
};

/** A body in the shape a schema declares: its first union branch, each required member, a member's first enum value or a plain value. */
function declared(doc: OpenApi, schema: unknown): unknown {
  const node = resolved(doc, schema);
  if (Array.isArray(node.anyOf)) return declared(doc, node.anyOf[0]);
  if (Array.isArray(node.enum)) return node.enum[0];
  if (node.type === 'object') {
    return Object.fromEntries((Array.isArray(node.required) ? node.required as string[] : [])
      .map((key) => [key, declared(doc, record(node.properties)?.[key])]));
  }
  return node.type === 'number' || node.type === 'integer' ? 0 : node.type === 'array' ? [] : 'OpenCode could not do this.';
}

/**
 * The last permission reply of each recording that asks for one and ends on its own. An answer that is not delivered
 * leaves the session unusable (D47), so the drive stops there; after the last request nothing is left to stop.
 */
export const REFUSED = [
  { recording: 'native-turn', suffix: '/permission/per_1eeb04dcc001Pu4nsv6uT3Ken1/reply' },
  { recording: 'todos-mcp-question-subagent', suffix: '/permission/per_1eeb2c704001GfxfnsGWYVImGx/reply' },
] as const;
const SERVICE_UNAVAILABLE = { $ref: '#/components/schemas/ServiceUnavailableErrorEncoded' };

export interface ErrorCase {
  readonly label: string;
  readonly source: ParityScenario;
  readonly matches: (answer: ObservedAnswer) => boolean;
  readonly status: number;
  readonly body: unknown;
  /** The source's own run already received this answer. */
  readonly observed: boolean;
}

/** Each error the document declares for those writes, a 503, and every error answer a source received from OpenCode itself. */
export async function errorCases(doc: OpenApi, sources: readonly ParityScenario[],
  baseline: (source: ParityScenario) => Promise<ParityRun>): Promise<readonly ErrorCase[]> {
  const cases: ErrorCase[] = [];
  for (const target of REFUSED) {
    const route = openApiRoute(doc, `/api/session/${OPENCODE_RECORDED_SESSION_ID}${target.suffix}`);
    const responses = (route ? doc.paths[route]?.post?.responses : undefined) ?? {};
    const errors: [number, Schema | undefined][] = Object.entries(responses).filter(([status]) => Number(status) >= 400)
      .map(([status, response]) => [Number(status), response.content?.['application/json']?.schema]);
    if (!errors.some(([status]) => status >= 500)) errors.push([503, SERVICE_UNAVAILABLE]);
    for (const [status, schema] of errors) {
      // An answer that is not delivered leaves the session unusable, so these drives read no catalog afterwards.
      cases.push({ label: `${status} for ${target.suffix} in ${target.recording}`, source: turnSource(target.recording, false), status,
        body: declared(doc, schema), observed: false, matches: (answer) => answer.method === 'POST' && answer.path.endsWith(target.suffix) });
    }
  }
  for (const source of sources) {
    const seen = new Set<string>();
    for (const answer of (await baseline(source)).answers.filter((entry) => entry.status >= 400)) {
      const prefix = answerPrefix(doc, answer);
      if (seen.has(prefix)) continue;
      seen.add(prefix);
      cases.push({ label: `${prefix} in ${source.name}`, source, status: answer.status, body: answer.body, observed: true,
        matches: (other) => answerPrefix(doc, other) === prefix });
    }
  }
  return cases;
}

function withUnknownMembers(body: unknown): unknown {
  const copied = copy(body);
  for (const object of objectsIn(copied)) object[FUTURE_FIELD] = { future: [FUTURE_VALUE, 1] };
  return copied;
}

/** The declared body with unknown members, with an unknown `_tag`, and a body that is not JSON: `[variant, text, content type]`. */
export const errorVariants = (body: unknown): readonly (readonly [string, string, string])[] => [
  ['unknown members', JSON.stringify(withUnknownMembers(body)), 'application/json'],
  ['an unknown _tag', JSON.stringify({ ...record(body), _tag: 'OpenCodeFutureError' }), 'application/json'],
  ['a body that is not JSON', 'OpenCode could not answer this request.', 'text/plain; charset=utf-8'],
];
