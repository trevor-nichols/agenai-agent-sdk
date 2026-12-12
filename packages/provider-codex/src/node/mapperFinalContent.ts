import {
  AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT,
  AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT,
  AGENT_ITEM_FINAL_CONTENT_TRUNCATION_MARKER,
  AGENT_PROTOCOL_TEXT_MAX_LENGTH,
  compareAgentItemFinalContentParts,
  type AgentContentStreamKind,
  type AgentItemFinalContent,
  type AgentProviderRefs,
} from '@agen-ai/agent-protocol';
import type { AgentProviderEventOutput } from '@agen-ai/agent-runtime';
import { CODEX_RAW_DISPLAY, codexProjectedFinalParts, type CodexDisplay } from './displayText.js';
import { createCodexRuntimeEvent } from './mapperEvent.js';
import type { CodexRuntimeMappingContext } from './mapperTypes.js';
import { codexDisplayBoundary, codexUtf8Prefix, sliceCodexProjection, type CodexValueProjection } from './streamCredentials.js';

interface FinalPart {
  readonly streamKind: AgentContentStreamKind;
  readonly partIndex?: number;
  readonly raw: string;
}

const MARKER = AGENT_ITEM_FINAL_CONTENT_TRUNCATION_MARKER;

function* finalChunks(source: readonly FinalPart[], display: CodexDisplay) {
  const fields = Map.groupBy(source, (part) => part.streamKind);
  for (const [role, field] of fields) {
    const projected = codexProjectedFinalParts(display, field.map(({ raw }) => raw), role);
    for (const [i, projection] of projected.entries()) {
      const { streamKind, partIndex } = field[i]!;
      let start = 0;
      let chunkIndex = 0;
      do {
        const end = codexDisplayBoundary(projection, Math.min(start + AGENT_PROTOCOL_TEXT_MAX_LENGTH, projection.text.length), 'left');
        yield { streamKind, ...(partIndex === undefined ? {} : { partIndex }), chunkIndex: chunkIndex++,
          projection: sliceCodexProjection(projection, start, end) };
        start = end;
      } while (start < projection.text.length);
    }
  }
}

type FinalChunk = Omit<AgentItemFinalContent, 'text'> & { readonly projection: CodexValueProjection };

function boundedChunk(projection: CodexValueProjection, bytes: number, width: number): string {
  const end = Math.min(width, codexUtf8Prefix(projection.text, bytes).length);
  return sliceCodexProjection(projection, 0, end).text;
}

/** Settle the complete parts, then fit the published text to the item and chunk budgets. */
function boundFinalContent(source: readonly FinalPart[], display: CodexDisplay) {
  const chunks: FinalChunk[] = [];
  let size = 0;
  let truncated = false;
  for (const chunk of finalChunks(source, display)) {
    chunks.push(chunk);
    size += Buffer.byteLength(chunk.projection.text);
    if (size > AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT || chunks.length > AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT) {
      truncated = true;
      break;
    }
  }
  const entries: AgentItemFinalContent[] = [];
  let bytes = AGENT_ITEM_FINAL_CONTENT_BYTES_LIMIT - (truncated ? Buffer.byteLength(MARKER) : 0);
  for (const { projection, ...entry } of chunks) {
    const lastSlot = entries.length + 1 === AGENT_ITEM_FINAL_CONTENT_CHUNKS_LIMIT;
    const width = AGENT_PROTOCOL_TEXT_MAX_LENGTH - (truncated && lastSlot ? MARKER.length : 0);
    const text = boundedChunk(projection, bytes, width);
    entries.push({ ...entry, text });
    bytes -= Buffer.byteLength(text);
    if (text.length !== projection.text.length || lastSlot) break;
  }
  if (truncated) {
    const last = entries.at(-1)!;
    if (last.text.length + MARKER.length <= AGENT_PROTOCOL_TEXT_MAX_LENGTH) {
      entries[entries.length - 1] = { ...last, text: last.text + MARKER };
    } else {
      entries.push({ ...last, chunkIndex: last.chunkIndex + 1, text: MARKER });
    }
  }
  return { entries: entries.map((entry) => ({ ...entry, text: display.passed(entry.text) })), truncated };
}

/** Take one settled item's guarded final values and fit them to the protocol's dedicated final field. */
export function codexItemFinalContent(itemId: string, context: CodexRuntimeMappingContext, method: string, providerRefs?: AgentProviderRefs): {
  fields: { finalContent?: AgentItemFinalContent[] };
  warnings: AgentProviderEventOutput[];
} {
  const display = context.display ?? CODEX_RAW_DISPLAY;
  const source = display.takeFinal(itemId).map(({ hold, partIndex, text }): FinalPart => ({
    streamKind: hold.stream, ...(partIndex === undefined ? {} : { partIndex }), raw: text,
  })).sort(compareAgentItemFinalContentParts);
  const { entries, truncated } = boundFinalContent(source, display);
  return {
    fields: entries.length === 0 ? {} : { finalContent: entries },
    warnings: truncated ? [createCodexRuntimeEvent(context, method, {}, {
      type: 'runtime.warning',
      ...(providerRefs === undefined ? {} : { providerRefs }),
      payload: {
        code: 'codex_item_final_content_truncated',
        message: 'The Codex item final content exceeded the protocol limits and was truncated.',
        context: { operation: method, component: 'codex_app_server' },
      },
    })] : [],
  };
}
