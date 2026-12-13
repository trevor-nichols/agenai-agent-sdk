// ------------------------------------------------------------------------------------------------
//                publishedView.ts - What a member can see after a drive: outputs, catalog, nodes, environment - Node test support
// ------------------------------------------------------------------------------------------------

import { parseAgentEnvironmentId } from '@agen-ai/agent-protocol';
import type { AgentProviderOutput, AgentProviderSession } from '@agen-ai/agent-runtime';

/** With `errors`, a read the session refuses (after an uncertain turn) is recorded instead of thrown. */
export interface ViewOptions {
  readonly errors?: unknown[];
}

/**
 * Everything a member can see: outputs, the catalog, inspected collaboration nodes and the environment snapshot. With
 * `options.errors`, a read the session refuses (after an uncertain turn) is recorded instead of thrown.
 */
export async function publishedView(session: AgentProviderSession, outputs: readonly AgentProviderOutput[], options: ViewOptions = {}) {
  const read = async <T>(work: () => Promise<T>): Promise<T | null> => {
    try { return await work(); } catch (error) {
      if (!options.errors) throw error;
      options.errors.push(error);
      return null;
    }
  };
  const nodes = outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'collaboration.updated' ? [output.event.payload.node] : []);
  const inspected = await Promise.all(nodes.map(({ collaborationId }) => read(async () => session.collaboration.kind === 'supported'
    && session.collaboration.controlCollaboration({ control: { action: 'inspect', collaborationId } }))));
  const catalog = session.configuration.kind === 'selectable' ? await read(async () => session.configuration.kind === 'selectable'
    ? session.configuration.listConfiguration() : null) : null;
  const environment = session.environment.kind === 'read' ? await read(async () => session.environment.kind === 'read'
    ? session.environment.readEnvironment({ signal: AbortSignal.timeout(10_000), environmentId: parseAgentEnvironmentId('display-environment') }) : null) : null;
  const events = outputs.flatMap((output): readonly unknown[] =>
    output.kind === 'event' ? [output.event] : output.kind === 'artifact' ? [output.candidate.descriptor] : []);
  return { events, catalog, inspected, environment };
}

/** Each streamed item's deltas joined, as a member reads them. */
export function streamedItems(outputs: readonly AgentProviderOutput[]): readonly string[] {
  const items = new Map<string, string>();
  for (const output of outputs) {
    if (output.kind !== 'event' || output.event.type !== 'content.delta') continue;
    items.set(output.event.payload.itemId, (items.get(output.event.payload.itemId) ?? '') + output.event.payload.delta);
  }
  return [...items.values()];
}
