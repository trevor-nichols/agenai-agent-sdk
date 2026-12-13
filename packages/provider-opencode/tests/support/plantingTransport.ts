// ------------------------------------------------------------------------------------------------
//                plantingTransport.ts - A value planted in OpenCode's HTTP answers, taken off what reaches it - Node test support
// ------------------------------------------------------------------------------------------------

import { OPENCODE_SAVED_ACCOUNTS_ROUTE } from '../../src/node/savedAccounts.js';
import { OPENCODE_SETTING_CREDENTIAL_MAPS, OPENCODE_SETTING_CREDENTIALS } from '../../src/node/settingCredentials.js';

import { plantStrings } from './planting.js';
import { createPlanter, type LocationTurn, type PlantedPositions, type Planter } from './plantingRecording.js';

export interface PlantingTransport {
  readonly fetch: typeof fetch;
  /** What the provider wrote, before the planted value was taken off: method, path, query and body. */
  readonly writes: unknown[];
  readonly positions: () => PlantedPositions;
  /**
   * OpenCode's answer to the next saved-accounts read (`GET /api/credential`) reaches the provider only once `release`
   * is called, which also stops holding when no such read came, and says whether one did.
   */
  readonly holdSavedAccounts: () => Readonly<{ release: () => boolean }>;
}

type PlantingInput = Readonly<{ planted: string; kept: ReadonlySet<string>; plantable: (key: string) => boolean; turn: LocationTurn }>;

/** Each event frame's data planted like an answer, the event's own type left as it is, so ids the answers name match. */
function plantedFrames(input: PlantingInput, planter: Planter): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffered = '';
  const frame = (text: string) => text.split('\n').map((line) => {
    if (!line.startsWith('data: ')) return line;
    const event = JSON.parse(line.slice('data: '.length)) as Readonly<{ id?: unknown; type?: unknown; data?: unknown }>;
    return `data: ${JSON.stringify({ ...event, ...(typeof event.id === 'string' ? { id: planter.place(event.id) } : {}),
      data: plantStrings(event.data, input.plantable, '', planter.place, input.kept) })}`;
  }).join('\n');
  return new TransformStream({
    transform(chunk, controller) {
      buffered += decoder.decode(chunk, { stream: true });
      const frames = buffered.split('\n\n');
      buffered = frames.pop() ?? '';
      for (const text of frames) controller.enqueue(encoder.encode(`${frame(text)}\n\n`));
    },
    flush(controller) {
      if (buffered) controller.enqueue(encoder.encode(frame(buffered)));
    },
  });
}

/**
 * Plants `planted` at the start, middle or end (as the turn selects) of every string of every JSON answer and event whose key `plantable`
 * accepts, except the event's type and the strings `kept` names. Every request has it taken off again before OpenCode
 * receives it, so OpenCode sees only its own values and every flow runs as recorded; what the provider wrote is kept
 * as it wrote it.
 */
/** The names the providers answer's key settings end in (`settingCredentials.ts`), and the map OpenCode sends each value of. */
const REPORTED_KEYS: ReadonlySet<string> = new Set([...OPENCODE_SETTING_CREDENTIALS.map((path) => path.split('/').at(-1)!), ...OPENCODE_SETTING_CREDENTIAL_MAPS]);

export function plantingTransport(input: PlantingInput): PlantingTransport {
  const writes: unknown[] = [];
  const planter = createPlanter(input.planted, input.turn);
  const take = (text: string) => text.replaceAll(input.planted, '');
  let held: { taken: boolean; released: PromiseWithResolvers<void> } | undefined;
  const transport: typeof fetch = async (request, init) => {
    const url = new URL(request instanceof Request ? request.url : String(request));
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    if (method !== 'GET') {
      writes.push({ method, path: decodeURIComponent(url.pathname), query: Object.fromEntries([...url.searchParams].sort()),
        body: body === undefined ? null : JSON.parse(body) });
    }
    const saved = held && !held.taken && method === 'GET' && url.pathname === OPENCODE_SAVED_ACCOUNTS_ROUTE ? held : undefined;
    if (saved) saved.taken = true;
    const response = await fetch(take(url.href), { ...init, ...(body === undefined ? {} : { body: take(body) }) });
    if (url.pathname.endsWith('/api/event')) {
      return response.body ? new Response(response.body.pipeThrough(plantedFrames(input, planter)), { status: response.status, headers: response.headers })
        : response;
    }
    const text = await response.text();
    await saved?.released.promise;
    if (!text) return new Response(null, { status: response.status, headers: response.headers });
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return new Response(text, { status: response.status, headers: response.headers }); }
    // A provider setting OpenCode reports it sends as a key is a credential the guard learns (the owner's ruling 2), never a public value.
    const plantable = url.pathname.endsWith('/api/provider') ? (key: string) => input.plantable(key) && !REPORTED_KEYS.has(key) : input.plantable;
    const planted = plantStrings(parsed, plantable, '', planter.place, input.kept);
    return new Response(JSON.stringify(planted), { status: response.status, headers: response.headers });
  };
  const holdSavedAccounts = () => {
    const own = { taken: false, released: Promise.withResolvers<void>() };
    held = own;
    return Object.freeze({ release: () => {
      if (held === own) held = undefined;
      own.released.resolve();
      return own.taken;
    } });
  };
  return { fetch: transport, writes, positions: planter.positions, holdSavedAccounts };
}
