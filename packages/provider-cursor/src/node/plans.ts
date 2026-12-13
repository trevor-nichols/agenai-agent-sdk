// ------------------------------------------------------------------------------------------------
//                plans.ts - Cursor plan and to-do observations
// ------------------------------------------------------------------------------------------------

import { AGENT_PROTOCOL_COLLECTION_MAX_LENGTH, AGENT_PROTOCOL_TEXT_MAX_LENGTH, parseAgentArtifactId, type AgentPlanStep } from '@agen-ai/agent-protocol';
import { randomUUID } from 'node:crypto';
import { createProviderPlanArtifactCandidate } from '@agen-ai/provider-kit/node';
import type { CursorDisplay } from './display.js';
import { record, string } from './native.js';
import type { CursorPublication, CursorReferences } from './publication.js';
import { publishCursorArtifact } from './toolArtifacts.js';

const statuses = new Map<string, AgentPlanStep['status']>([
  ['pending', 'pending'], ['inProgress', 'in_progress'], ['completed', 'completed'], ['cancelled', 'canceled'],
]);

export function cursorPlan(pub: CursorPublication, display: CursorDisplay, args: Readonly<Record<string, unknown>>,
  result: Readonly<Record<string, unknown>>, providerRefs?: CursorReferences) {
  const todos = result.todos ?? args.todos;
  if (Array.isArray(todos)) {
    const steps = todos.slice(0, AGENT_PROTOCOL_COLLECTION_MAX_LENGTH).flatMap((raw, index) => {
      const todo = record(raw);
      if (typeof todo.content !== 'string') return [];
      const text = display.text('plan.step', todo.content, { limit: AGENT_PROTOCOL_TEXT_MAX_LENGTH }) ?? 'Cursor plan step';
      return [{ stepId: `cursor-todo-${index}`, text, status: statuses.get(string(todo.status) ?? '') ?? 'pending' }];
    });
    pub.plan(steps, providerRefs);
    return;
  }
  const markdown = display.memo('plan.markdown', string(args.plan) ?? '')?.read({ byteLimit: 65_536 });
  if (!markdown) return;
  const candidate = createProviderPlanArtifactCandidate({
    artifactId: parseAgentArtifactId(randomUUID()), displayName: 'Cursor plan', summary: 'Plan created by Cursor',
    markdown,
  });
  return publishCursorArtifact(pub, candidate, providerRefs);
}
