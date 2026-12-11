#!/usr/bin/env node
// ------------------------------------------------------------------------------------------------
//                summarize.mjs - One-line-per-event view of a raw spike recording - Dependencies: Node.js
// ------------------------------------------------------------------------------------------------

import { readFileSync } from 'node:fs';

const short = (value, max = 160) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text === undefined ? '' : text.length > max ? `${text.slice(0, max)}…` : text;
};

for (const file of process.argv.slice(2)) {
  const { events } = JSON.parse(readFileSync(file, 'utf8'));
  for (const event of events) {
    const m = event.message;
    let line = `${String(event.t).padStart(6)} ${event.kind}`;
    if (event.kind === 'message') {
      line += ` ${m.type}${m.subtype ? `/${m.subtype}` : ''}`;
      if (m.type === 'stream_event') { line += ` ${m.event?.type}${m.parent_tool_use_id ? ' (sub)' : ''}`; if (process.env.SKIP_STREAM) continue; }
      if (m.type === 'assistant' || m.type === 'user') {
        const blocks = Array.isArray(m.message?.content) ? m.message.content : [{ type: 'text', text: m.message?.content }];
        line += ` ${m.agent_id ? `agent=${m.agent_id} ` : ''}${m.parent_tool_use_id ? `ptu=${m.parent_tool_use_id.slice(-6)} ` : ''}`;
        line += blocks.map((b) => b.type === 'tool_use' ? `tool_use(${b.name} ${b.id.slice(-6)} ${short(b.input, 80)})`
          : b.type === 'tool_result' ? `tool_result(${b.tool_use_id.slice(-6)}${b.is_error ? ' err' : ''} ${short(b.content, 60)})`
            : `${b.type}(${short(b.text ?? b.thinking ?? '', 60)})`).join(' ');
        if (m.tool_use_result !== undefined) line += ` TUR=${short(m.tool_use_result, 120)}`;
      } else if (m.type === 'result') {
        line += ` uuids=${short(m.user_message_uuids ?? m.user_message_uuid)} usage=${short(m.usage, 80)} model=${short(Object.keys(m.modelUsage ?? {}))} cost=${m.total_cost_usd} term=${m.terminal_reason} stop=${m.stop_reason}`;
      } else if (m.type !== 'stream_event') {
        const { type, subtype, uuid, session_id, ...rest } = m;
        line += ` ${short(rest, 220)}`;
      }
    } else {
      const { t, kind, ...rest } = event;
      line += ` ${short(rest, 300)}`;
    }
    process.stdout.write(`${line}\n`);
  }
}
