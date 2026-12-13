// ------------------------------------------------------------------------------------------------
//                turnInput.ts - Convert Agent Protocol image and text input for Cursor
// ------------------------------------------------------------------------------------------------

import type { SDKImage, SDKUserMessage } from '@cursor/sdk';
import type { AgentTurnInputPart } from '@agen-ai/agent-protocol';
import { verifyProviderLocalImageInput } from '@agen-ai/provider-kit/node';
import { cursorTurnInput } from '../capabilities.js';
import { CursorFailure, cursorError } from './native.js';

export async function cursorTurnMessage(parts: readonly AgentTurnInputPart[], signal?: AbortSignal): Promise<SDKUserMessage> {
  const text: string[] = [];
  const images: SDKImage[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      text.push(part.text);
      continue;
    }
    if (part.type !== 'image') throw new TypeError('Cursor does not accept a managed content reference.');
    const source = part.source;
    const dimension = { width: source.widthPixels, height: source.heightPixels };
    switch (source.type) {
      case 'url':
        throw new CursorFailure(cursorError('cursor_url_image_unsupported', 'Cursor local agents require image bytes.', 'invalid_request'));
      case 'base64':
        images.push({ data: source.data, mimeType: source.mediaType, dimension });
        break;
      case 'local_file': {
        const verified = await verifyProviderLocalImageInput({ parts: [part], capability: cursorTurnInput, ...(signal ? { signal } : {}) });
        try {
          const image = verified.parts[0];
          if (image?.type !== 'image') throw new TypeError('Cursor image verification did not return an image.');
          images.push({ data: image.data.toString('base64'), mimeType: image.mediaType, dimension });
        } finally {
          verified.dispose();
        }
        break;
      }
    }
  }
  return { text: text.join('\n'), ...(images.length ? { images } : {}) };
}
