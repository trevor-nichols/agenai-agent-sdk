globalThis.fetch = () => { throw new Error('The packed agent-host proof cannot access the network'); };
globalThis.WebSocket = class {
  constructor() { throw new Error('The packed agent-host proof cannot open a WebSocket'); }
};
