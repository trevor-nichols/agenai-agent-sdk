import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { publicLifecycleCensus } from './publicLifecycleCensus.js';

type Census = ReturnType<typeof publicLifecycleCensus>;
export type WaitSite = Census['waits'][number];

export const awaitAddress = ({ file, start, kind }: WaitSite) => `[wait ${file}:${start}:${kind === 'await' ? 'await' : 'call'}]`;

export function observeAwaitSites(sites: readonly WaitSite[]) {
  const marker = '@agen-ai/provider-cursor/tests/await-sites';
  const key = Symbol.for(marker);
  const observer: { enter?: (site: WaitSite, value: unknown) => void; hold?: (site: WaitSite, value: unknown) => unknown } = {};
  Reflect.set(globalThis, key, (index: number, value: unknown) => {
    const site = sites[index]!;
    observer.enter?.(site, value);
    return observer.hold ? observer.hold(site, value) : value;
  });

  const files = Map.groupBy(sites.entries(), ([, site]) => new URL('../../' + site.file, import.meta.url).href);
  const hooks = registerHooks({ load(url, context, nextLoad) {
    const points = files.get(url);
    if (!points) return nextLoad(url, context);
    const file = fileURLToPath(url);
    let source = readFileSync(file, 'utf8');
    const inserts = new Map<number, string[]>();
    function insert(offset: number, text: string) {
      const group = inserts.get(offset) ?? [];
      group.push(text);
      inserts.set(offset, group);
    }
    for (const [index, { start, end }] of points) {
      insert(start, `globalThis[Symbol.for('${marker}')](${index}, (`);
      insert(end, '))');
    }
    for (const [offset, edits] of [...inserts].sort(([left], [right]) => right - left)) {
      source = source.slice(0, offset) + edits.join('') + source.slice(offset);
    }
    const { outputText } = ts.transpileModule(source, {
      fileName: file,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
  } });
  return {
    observer,
    deregister() {
      hooks.deregister();
      Reflect.deleteProperty(globalThis, key);
    },
  };
}
