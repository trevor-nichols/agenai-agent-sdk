// ------------------------------------------------------------------------------------------------
//                displayRecording.ts - OpenCode text as a French setup writes it, padded and multiline (D33) - Node test support
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

import { OPENCODE_RECORDED_SESSION_ID, openCodeRecordingPath, readOpenCodeRecording, type OpenCodeRecordedEvent } from '../../src/testing/index.js';

const WEBFETCH_CALL = 'call_OwoXl5KcinrNSAELfeUnTZZF';
const FIRST_TODO = 'Create this todo list';
const PADDED_MESSAGE = 'msg_display_padded';

/** OpenCode's own text in the recorded turn, as a member's French OpenCode setup writes it. */
export const NATIVE_TEXT = Object.freeze({
  pluginTool: ' recherche/docs·v2 ',
  pluginQuery: '  Où est\ndéfini add() ?  ',
  subagentTitle: ' Trouver add()\n— src/math.ts ',
  formTitle: '  Préférences\n/ thème  ',
  fieldTitle: ' Couleur préférée\n/ thème ',
  fieldDescription: '\nQuelle couleur préférez-vous ? (é/è)  ',
  options: [{ value: 'Red', label: '  Rouge\n✓ ', description: ' Choisir\n« rouge ». ' }, { value: 'Blue', label: 'Bleu / azur', description: 'Choisir bleu.' }],
  todo: '  Créer\n la liste  ',
  textDeltas: ['  Bonjour\n', ' le monde  '],
  /** Longer than one protocol text chunk, so the policy must see it whole before it is chunked. */
  reasoningDeltas: ['\n  Je réfléchis  ', 'é'.repeat(4_500)],
  agentName: 'Construire ✓',
  modelName: ' Modèle léger\n/ rapide ',
  defaultModelName: 'Llama 3.1 405B\n/ Instruct',
  /** OpenCode's own skill's description. */
  skillDescription: '  Utilisez cette compétence\npour toute question sur OpenCode.  ',
} as const);

/** The text items the padded recording adds to the root session's first step, in order. */
export const PADDED_ITEMS = Object.freeze([
  { kind: 'assistant_message', deltas: NATIVE_TEXT.textDeltas },
  { kind: 'reasoning', deltas: NATIVE_TEXT.reasoningDeltas },
] as const);

function contentEvents(kind: 'text' | 'reasoning', deltas: readonly string[]): readonly OpenCodeRecordedEvent[] {
  const data = { sessionID: OPENCODE_RECORDED_SESSION_ID, assistantMessageID: PADDED_MESSAGE, ordinal: 0 };
  return [
    { event: { type: `session.${kind}.started`, data } },
    ...deltas.map((delta) => ({ event: { type: `session.${kind}.delta`, data: { ...data, delta } } })),
    { event: { type: `session.${kind}.ended`, data: { ...data, text: deltas.join('') } } },
  ];
}

/** The recorded todos, MCP, question and subagent turn carrying `NATIVE_TEXT` wherever OpenCode wrote text. */
export function displayRecording(): readonly OpenCodeRecordedEvent[] {
  const recorded = readOpenCodeRecording('todos-mcp-question-subagent');
  const firstStep = recorded.findIndex(({ event }) => event.type === 'session.step.started' && event.data.sessionID === OPENCODE_RECORDED_SESSION_ID);
  const events = recorded.map((recorded) => {
    const { type, data } = recorded.event;
    const edit = (next: Readonly<Record<string, unknown>>): OpenCodeRecordedEvent => ({ ...recorded, event: { ...recorded.event, data: { ...data, ...next } } });
    if (data.id === WEBFETCH_CALL && type === 'session.tool.input.started') return edit({ name: NATIVE_TEXT.pluginTool });
    if (data.id === WEBFETCH_CALL && type === 'session.tool.input.ended') return edit({ text: JSON.stringify({ query: NATIVE_TEXT.pluginQuery }) });
    if (data.id === WEBFETCH_CALL && type === 'session.tool.called') return edit({ input: { query: NATIVE_TEXT.pluginQuery } });
    if (type === 'session.created') return edit({ title: NATIVE_TEXT.subagentTitle });
    const metadata = data.metadata as Readonly<{ todos?: readonly Readonly<Record<string, unknown>>[] }> | undefined;
    if (type === 'session.tool.success' && metadata?.todos) {
      return edit({ metadata: { ...metadata, todos: metadata.todos.map((todo) => (todo.content === FIRST_TODO ? { ...todo, content: NATIVE_TEXT.todo } : todo)) } });
    }
    if (type !== 'form.created') return recorded;
    const form = data.form as Readonly<{ fields: readonly Readonly<Record<string, unknown>>[] }>;
    return edit({ form: { ...form, title: NATIVE_TEXT.formTitle, fields: [{ ...form.fields[0], title: NATIVE_TEXT.fieldTitle,
      description: NATIVE_TEXT.fieldDescription, options: NATIVE_TEXT.options }] } });
  });
  return [...events.slice(0, firstStep + 1), ...contentEvents('text', NATIVE_TEXT.textDeltas),
    ...contentEvents('reasoning', NATIVE_TEXT.reasoningDeltas), ...events.slice(firstStep + 1)];
}

/** The recorded catalogs with OpenCode's agent and model names as the same setup writes them. */
export function displayCatalogs(defaultModelName: string = NATIVE_TEXT.defaultModelName): Record<string, any> {
  const catalogs = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8'));
  catalogs.defaultModel.data.name = defaultModelName;
  catalogs.agents.data = catalogs.agents.data.map((agent: Record<string, unknown>) => (agent.id === 'build' ? { ...agent, name: NATIVE_TEXT.agentName } : agent));
  catalogs.models.data = catalogs.models.data.map((model: Record<string, unknown>) => (model.id === 'gpt-6.1-terra' ? { ...model, name: NATIVE_TEXT.modelName } : model));
  catalogs.skills.data = catalogs.skills.data.map((skill: Record<string, unknown>) => (skill.id === 'opencode' ? { ...skill, description: NATIVE_TEXT.skillDescription } : skill));
  return catalogs;
}
