// ------------------------------------------------------------------------------------------------
//                 taskModel.ts - Native Task inputs and a reference observation model
// ------------------------------------------------------------------------------------------------

import type { InteractionUpdate, NestedTaskUpdate, SDKConnectionState, SDKMessage } from '@cursor/sdk';

const agentId = 'enumerated-child';
const ids = { callId: 'enumerated-task', modelCallId: 'enumerated-model' };
const context = { agent_id: 'enumerated-parent', run_id: 'enumerated-run' };
const args = { description: 'Inspect', prompt: 'Inspect' };
const linked = { ...args, agentId };
const outerCall = 'enumerated-outer';
const outerAgent = 'enumerated-outer-agent';
const nestedCall = 'enumerated-nested-task';
const nestedAgent = 'enumerated-nested-agent';
const nestedArgs = { ...args, agentId: nestedAgent };
const reasoning = ['first final reasoning; ', 'next final reasoning; '];
const preview = 'preview before final; ';
const suffix = 'final suffix; ';
const failure = { status: 'error', error: { message: 'native Task failure' } };
type Notice = { source: 'callback'; value: InteractionUpdate } | { source: 'stream'; value: SDKMessage }
  | { source: 'connection'; value: SDKConnectionState };

function callback(value: InteractionUpdate): Notice { return { source: 'callback', value }; }
function stream(value: SDKMessage): Notice { return { source: 'stream', value }; }
function connection(value: SDKConnectionState): Notice { return { source: 'connection', value }; }
function taskCall(type: 'tool-call-started' | 'partial-tool-call' | 'tool-call-completed',
  taskArgs = args, value?: Record<string, unknown>) {
  return callback({ ...ids, type, toolCall: { type: 'task', args: taskArgs,
    ...(value ? { result: { status: 'success', value: { isBackground: false, backgroundReason: 'unspecified', ...value } } } : {}),
  } });
}
function toolMirror(status: 'running' | 'completed' | 'error', taskArgs = args, result?: unknown) {
  return stream({ ...context, type: 'tool_call', name: 'task', call_id: ids.callId, status, args: taskArgs, result });
}
function agentText(text: string, status = 'running') {
  return stream({ ...context, type: 'task', agent_id: agentId, status, text });
}
const finalSteps = (size: number) => reasoning.slice(0, size).map((text) => ({ thinkingMessage: { text } }));
const nestedSteps = [{ thinkingMessage: { text: 'nested final ' } }, { thinkingMessage: { text: 'nested extension ' } }];

function nestedCallback(type: 'partial-tool-call' | 'tool-call-started' | 'tool-call-completed'): Notice {
  const taskUpdate = { type, callId: nestedCall, modelCallId: ids.modelCallId, toolCall: { type: 'task', args: nestedArgs,
    ...(type === 'tool-call-completed' ? { result: { status: 'success', value: {
      isBackground: false, backgroundReason: 'unspecified', agentId: nestedAgent, conversationSteps: nestedSteps.slice(0, 1),
    } } } : {}),
  } } satisfies NestedTaskUpdate;
  return callback({ type: 'tool-call-delta', callId: outerCall, modelCallId: ids.modelCallId, taskUpdate });
}

function nestedWire(phase: 'running' | 'completed' | 'error'): Notice {
  const result = phase === 'completed' ? { success: { agentId: nestedAgent, conversationSteps: nestedSteps } }
    : phase === 'error' ? { error: { error: 'Native nested failure' } } : undefined;
  return callback({ type: 'partial-tool-call', callId: outerCall, modelCallId: ids.modelCallId, toolCall: {
    type: 'task', args: { ...args, agentId: outerAgent }, result: { status: 'success', value: {
      isBackground: false, backgroundReason: 'unspecified', conversationSteps: [{
        toolCall: { toolCallId: nestedCall, taskToolCall: { args: nestedArgs, result } },
      }],
    } },
  } });
}

// The Task frame's undeclared call ID must never establish a link.
const sources = {
  'call text': (i: number) => [callback({ ...ids, type: 'tool-call-delta', taskUpdate: { type: 'text-delta', text: `C${i} ` } })],
  'agent text': (i: number) => [agentText(`A${i} `)],
  'start args': () => [taskCall('tool-call-started', linked)],
  'resume args': () => [taskCall('partial-tool-call', { ...args, resume: agentId } as typeof args)],
  'mirror args': () => [toolMirror('running', linked)],
  'assistant invocation': () => [stream({ ...context, type: 'assistant', message: { role: 'assistant',
    content: [{ type: 'tool_use', id: ids.callId, name: 'task', input: linked }],
  } })],
  'Task with undeclared call link': () => {
    const message = { ...context, type: 'task', agent_id: agentId, call_id: ids.callId, status: 'running' } as const;
    return [stream(message)];
  },
  'running snapshot': () => [taskCall('partial-tool-call', args, { conversationSteps: [] })],
  'running suffix': () => [taskCall('partial-tool-call', linked, { resultSuffix: preview })],
  'final callback': () => [taskCall('tool-call-completed', args, { agentId, conversationSteps: finalSteps(2) })],
  'final mirror': () => [toolMirror('completed', args, { status: 'success', value: {
    agentId, isBackground: false, conversationSteps: finalSteps(1),
  } })],
  'final suffix': () => [taskCall('tool-call-completed', linked, { resultSuffix: suffix })],
  'terminal metadata': () => [toolMirror('completed')],
  'callback failure': () => [callback({ ...ids, type: 'tool-call-completed',
    toolCall: { type: 'task', args, result: { ...failure, status: 'error' } },
  })],
  'terminal failure': () => [toolMirror('error', args, failure)],
  'background handoff': () => [taskCall('tool-call-completed', linked, { isBackground: true, backgroundReason: 'agentRequest' })],
  'agent cancellation': (i: number) => [agentText(`X${i} `, 'canceled')],
  'agent completion': (i: number) => [agentText(`D${i} `, 'completed')],
  'full ingress': (i: number) => [
    agentText(`P${i} `),
    ...Array.from({ length: 7 }, () => callback({ type: 'step-completed', stepId: 1, stepDurationMs: 0 })),
  ],
  'nested partial': () => [nestedCallback('partial-tool-call')],
  'nested started': () => [nestedCallback('tool-call-started')],
  'nested completed': () => [nestedCallback('tool-call-completed')],
  'nested wire running': () => [nestedWire('running')],
  'nested wire completed': () => [nestedWire('completed')],
  'nested wire error': () => [nestedWire('error')],
  'nested agent text': (i: number) => [stream({ ...context, type: 'task', agent_id: nestedAgent, status: 'running', text: `N${i} ` })],
  'parent text': (i: number) => [callback({ type: 'text-delta', text: `parent ${i}; ` })],
  'reconnecting': () => [connection({ state: 'reconnecting', attempt: 2 })],
  'connected': () => [connection({ state: 'connected' })],
} satisfies Record<string, (i: number) => Notice[]>;
type Source = keyof typeof sources;
const connectionSources = ['reconnecting', 'connected'] as const satisfies readonly Source[];
const exits = ['end', 'crash', 'cancel', 'interrupt', 'close', 'dispose'] as const;
type Exit = typeof exits[number];
type Symbol = Source | Exit;
const isExit = (symbol: Symbol): symbol is Exit => (exits as readonly string[]).includes(symbol);

const links = new Set<Source>(['start args', 'resume args', 'mirror args', 'assistant invocation',
  'running suffix', 'final callback', 'final mirror', 'final suffix', 'background handoff']);
const fromAgent = new Set<Source>(['agent text', 'agent completion', 'agent cancellation', 'full ingress', 'Task with undeclared call link']);
const nestedLinks = new Set<Source>(['nested partial', 'nested started', 'nested completed',
  'nested wire running', 'nested wire completed', 'nested wire error']);
const nested = (source: Source) => source === 'nested agent text' || nestedLinks.has(source);

function unresolvedAtPublication(observations: readonly Source[], small: boolean) {
  type Agent = 'root' | 'nested';
  const linked = new Set<Agent>();
  const provisional = new Set<Agent>();
  const queue: Array<Agent | null> = [];
  function drain(final = false) {
    while (queue.length) {
      const agent = queue[0];
      if (agent && !linked.has(agent)) {
        if (!final && (!small || queue.length < 8)) return;
        provisional.add(agent);
      }
      queue.shift();
    }
  }
  for (const source of observations) {
    if (links.has(source)) linked.add('root');
    if (nestedLinks.has(source)) linked.add('nested');
    queue.push(fromAgent.has(source) ? 'root' : source === 'nested agent text' ? 'nested' : null);
    drain();
    if (source === 'full ingress') for (let index = 0; index < 7; index++) {
      queue.push(null);
      drain();
    }
  }
  drain(true);
  return provisional;
}

function expected(observations: readonly Source[], small: boolean) {
  const firstLink = observations.findIndex((entry) => links.has(entry));
  const forced = unresolvedAtPublication(observations, small);
  const provisional = forced.has('root');
  const provisionalAttached = provisional && firstLink >= 0;
  const call = observations.some((event) => event !== 'parent text' && event !== 'reconnecting' && event !== 'connected' &&
    !fromAgent.has(event) && !nested(event));
  const hasNestedLink = observations.some((event) => nestedLinks.has(event));
  const text = (event: Source, index: number) => {
    if (event === 'call text') return `C${index} `;
    if (event === 'agent text') return `A${index} `;
    if (event === 'agent completion') return `D${index} `;
    if (event === 'agent cancellation') return `X${index} `;
    if (event === 'full ingress') return `P${index} `;
    if (event === 'nested agent text') return `N${index} `;
    if (event === 'parent text') return `parent ${index}; `;
    return '';
  };
  let reasoningCount = 0;
  let nestedCount = 0;
  let wrotePreview = false;
  let wroteSuffix = false;
  let allText = '';
  for (const [index, event] of observations.entries()) {
    allText += text(event, index);
    const size = event === 'final callback' ? 2 : event === 'final mirror' ? 1 : 0;
    if (size > reasoningCount) {
      allText += reasoning.slice(reasoningCount, size).join('');
      reasoningCount = size;
    }
    if (event === 'running suffix' && !wrotePreview && !wroteSuffix) {
      allText += preview;
      wrotePreview = true;
    } else if (event === 'final suffix' && !wroteSuffix) {
      allText += suffix;
      wroteSuffix = true;
    }
    const nestedSize = event === 'nested wire completed' ? 2 : event === 'nested completed' ? 1 : 0;
    if (nestedSize > nestedCount) {
      allText += nestedSteps.slice(nestedCount, nestedSize).map((step) => step.thinkingMessage.text).join('');
      nestedCount = nestedSize;
    }
  }
  const provisionalText = firstLink < 0 ? observations.map((event, index) => fromAgent.has(event) ? text(event, index) : '').join('') : undefined;
  const size = observations.includes('final callback') ? 2 : Number(observations.includes('final mirror'));
  const agentOutcome = observations.includes('agent cancellation') ? 'canceled'
    : observations.includes('agent completion') ? 'completed' : undefined;
  const callOutcome = observations.includes('terminal failure') || observations.includes('callback failure') ? 'failed'
    : firstLink >= 0 && agentOutcome === 'canceled' ? 'canceled'
      : size || observations.includes('final suffix') ? 'completed'
        : firstLink >= 0 ? agentOutcome : undefined;
  const provisionalOutcome = firstLink < 0 ? agentOutcome : undefined;
  const nestedOutcome = observations.includes('nested wire error') ? 'failed' : nestedCount ? 'completed' : undefined;
  return {
    allText, nestedOutcome, nestedNodes: 2 * Number(hasNestedLink) + Number(forced.has('nested')),
    diagnosticCount: forced.size,
    nodes: Number(call) + Number(provisional), provisional, provisionalAttached, provisionalText, callOutcome, provisionalOutcome,
  };
}

export function observationsAt(small: boolean) {
  return (Object.keys(sources) as Source[]).filter((entry) =>
    entry !== 'reconnecting' && entry !== 'connected' && (small || entry !== 'full ingress'));
}

export { agentId, callback, connectionSources, context, exits, expected, ids, isExit, nestedAgent, sources, taskCall };
export type { Exit, Notice, Source, Symbol };
