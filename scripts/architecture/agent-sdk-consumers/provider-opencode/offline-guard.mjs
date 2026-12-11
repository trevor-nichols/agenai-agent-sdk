// ------------------------------------------------------------------------------------------------
//                offline-guard.mjs - Loopback only: the scripted OpenCode server and nothing else - Dependencies: none
// ------------------------------------------------------------------------------------------------

const loopbackFetch = globalThis.fetch;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.protocol !== 'http:' || !LOOPBACK.has(url.hostname)) {
    throw new Error('The packed provider-opencode proof reaches only the local scripted OpenCode server.');
  }
  // A followed redirect would leave the loopback check behind.
  const response = await loopbackFetch(input, { ...init, redirect: 'manual' });
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw new Error('The packed provider-opencode proof refuses HTTP redirects.');
  }
  return response;
};
globalThis.WebSocket = class {
  constructor() { throw new Error('The packed provider-opencode proof cannot open a WebSocket'); }
};
