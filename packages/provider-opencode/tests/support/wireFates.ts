// ------------------------------------------------------------------------------------------------
//                wireFates.ts - What OpenCode's answer to one request becomes on the way back: the lifecycle census's fault fates - Node test support
// ------------------------------------------------------------------------------------------------

/**
 * - `status`: OpenCode receives and applies the request, and the provider is answered `status` instead (a `503` after
 *   an applied switch, a `404` for a verification read); with `forward: false`, OpenCode never receives it (a refusal);
 * - `ignored`: answered `204`, never forwarded (a restore OpenCode ignored);
 * - `rewrite`: OpenCode's JSON answer, edited (OpenCode's default changed meanwhile);
 * - `held`: OpenCode receives and answers it, and the answer waits until `release`.
 */
export type WireFate = Readonly<{ kind: 'status'; status: number; forward?: false }> | Readonly<{ kind: 'ignored' }>
  | Readonly<{ kind: 'rewrite'; edit: (answer: any) => unknown }> | Readonly<{ kind: 'held' }>;

interface Rule {
  readonly match: (request: Readonly<{ path: string; method: string; body: any }>) => boolean;
  readonly fate: WireFate;
  times: number;
}

export function wireFates() {
  const rules: Rule[] = [];
  const held = Promise.withResolvers<void>();
  const arrived = Promise.withResolvers<void>();
  const fetch: typeof globalThis.fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    const rule = rules.find((entry) => entry.times > 0 && entry.match({ path, method, body }));
    if (!rule) return globalThis.fetch(url, init);
    rule.times -= 1;
    const { fate } = rule;
    if (fate.kind === 'ignored') return new Response(null, { status: 204 });
    const answer = fate.kind === 'status' && fate.forward === false ? undefined : await globalThis.fetch(url, init);
    if (fate.kind === 'status') return new Response(JSON.stringify({ name: 'UnknownError' }), { status: fate.status, headers: { 'content-type': 'application/json' } });
    if (!answer) throw new Error('unreachable: every other fate forwards the request');
    if (fate.kind === 'rewrite') {
      const edited = fate.edit(await answer!.json());
      return new Response(JSON.stringify(edited), { status: answer.status, headers: { 'content-type': 'application/json' } });
    }
    arrived.resolve();
    await held.promise;
    return answer!;
  };
  return {
    fetch,
    /** `fate` for the next `times` requests `match` accepts. */
    on(match: Rule['match'], fate: WireFate, times = 1) { rules.push({ match, fate, times }); },
    /** Resolves once a held answer arrived from OpenCode. */
    arrived: arrived.promise,
    release: () => held.resolve(),
  };
}

/** A request to `path` (ending with it) by `method`, its body's `key` equal to `value` when given. */
export const request = (method: string, path: string, key?: string, value?: unknown) =>
  (input: Readonly<{ path: string; method: string; body: any }>) => input.method === method && input.path.endsWith(path)
    && (key === undefined || JSON.stringify(input.body?.[key]) === JSON.stringify(value));
