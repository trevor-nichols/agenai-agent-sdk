// Loaded for every package test before provider code. Capture host functions before the provider can
// extract them or choose them dynamically. Only the immediate caller owns the platform operation.
import timers from 'node:timers';
import { syncBuiltinESMExports } from 'node:module';
import { getCallSites } from 'node:util';

const violations = new Set<string>();
function census(owner: object, key: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (typeof descriptor?.value !== 'function') return;
  Object.defineProperty(owner, key, { ...descriptor, value: new Proxy(descriptor.value, {
    apply(target, receiver, args) {
      const site = getCallSites(2)[1]?.scriptName ?? '';
      if (/(?:src|dist)\/node\/session\/(?:closeCycle|disposal)\.[jt]s$/u.test(site)) violations.add(site + ' called ' + key);
      return Reflect.apply(target, receiver, args);
    },
  }) });
}
for (const key of ['setTimeout', 'setInterval']) {
  census(globalThis, key);
  census(timers, key);
}
census(globalThis, 'fetch');
census(AbortController.prototype, 'abort');
census(AbortSignal, 'timeout');
census(EventTarget.prototype, 'dispatchEvent');
census(EventTarget.prototype, 'addEventListener');
syncBuiltinESMExports();
process.on('exit', () => {
  if (violations.size) {
    process.stderr.write([...violations].join('\n') + '\n');
    process.exitCode = 1;
  }
});
