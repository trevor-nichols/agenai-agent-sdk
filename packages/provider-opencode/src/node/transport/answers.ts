// ------------------------------------------------------------------------------------------------
//                answers.ts - OpenCode's HTTP answers as the client reads and judges them: the transport's error, its categories, bounded bodies - Dependencies: none
// ------------------------------------------------------------------------------------------------

export type OpenCodeTransportCategory =
  | 'unavailable' | 'unauthorized' | 'not_found' | 'invalid_request' | 'conflict'
  | 'timeout' | 'canceled' | 'protocol_error' | 'capacity';

/** A stable reason and status only; OpenCode's response text never reaches an error. */
export class OpenCodeTransportError extends Error {
  readonly reasonCode: string;

  constructor(
    readonly category: OpenCodeTransportCategory,
    readonly operation: string,
    readonly diagnostics: Readonly<{ status?: number; sourceTag?: string }> = {},
  ) {
    super(`OpenCode ${operation} failed (${category}).`);
    this.name = 'OpenCodeTransportError';
    this.reasonCode = `opencode_transport_${category}`;
  }
}

/** OpenCode gave no HTTP answer at all (a connection refused or dropped), as when its process has exited. */
export const openCodeUnreachable = (error: unknown): boolean => error instanceof OpenCodeTransportError && error.category === 'unavailable'
  && error.diagnostics.status === undefined;

const SAFE_TAG = /^[A-Za-z][A-Za-z0-9_.-]{0,80}$/u;

/** OpenCode accepts only HTTP Basic auth, user `opencode`, with UTF-8 credentials. */
export function openCodeBasicAuthorization(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
}

export function category(status: number): OpenCodeTransportCategory {
  if (status === 401 || status === 403) return 'unauthorized';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 408 || status === 504) return 'timeout';
  if (status === 400 || status === 412 || status === 422) return 'invalid_request';
  return status >= 500 ? 'unavailable' : 'protocol_error';
}

export async function readBounded(response: Response, maxBytes: number, operation: string): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > maxBytes) throw new OpenCodeTransportError('capacity', operation, { status: response.status });
      chunks.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}

export function errorBody(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export function sourceTag(value: unknown): string | undefined {
  const tag = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>)._tag : undefined;
  return typeof tag === 'string' && SAFE_TAG.test(tag) ? tag : undefined;
}
