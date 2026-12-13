import type { Publication } from './credentialSourceCases.js';
import { environmentRoutes, isEnvironmentRepresentative } from './credentialSourceSelection.js';
import { d56ReferenceSpans } from './d56Reference.js';

const remaining = environmentRoutes.filter((route) => !isEnvironmentRepresentative(route));
const familyOf = ({ key, label }: (typeof remaining)[number]) => [key, label.startsWith('dotenv ') ? 'dotenv' : 'launch'].join('/');
const escaped = (value: string) => JSON.stringify(value).slice(1, -1);
const dotenvWrite = (value: string) => value.replace(/["$]/gu, (unit) => '\\' + unit);
const proxyWrite = (value: string) => encodeURIComponent(value).replaceAll('%3A', ':').replaceAll('S', '%53');

export function environmentBatchPlans() {
  return Array.from(Map.groupBy(remaining, familyOf), ([family, routes]) => {
    const env: Record<string, string> = {};
    const assignments: string[] = [];
    const cases = routes.map((route, index) => {
      const dotenv = route.label.startsWith('dotenv ');
      const name = dotenv ? route.label.slice(7) : route.label;
      const seed = `S${index}-${family.replace('/', '-')}-test-value-0000:/tail`;
      const value = route.key === 'proxyPassword' ? seed : seed + '"$literal';
      const written = dotenv ? dotenvWrite(value) : route.key === 'proxyPassword' ? proxyWrite(value) : escaped(value);
      if (dotenv) assignments.push(`${name}="${written}"`);
      else env[name] = route.key === 'proxyPassword' ? `http://fixtures:${written}@127.0.0.1:9` : value;
      return { route, value, written };
    });
    const spellings = cases.flatMap(({ value, written }) => [...new Set([value, written, escaped(value)])].map((text) => ({ text })));
    const observations = cases.map(({ route, value, written }) => {
      const messages = [...new Set([value, written])].flatMap((text): (string | readonly string[])[] => {
        const half = Math.ceil(text.length / 2);
        const before = text.slice(0, half - 1);
        const at = text.slice(0, half);
        return [`Memo: ${text}.`, `Memo: ${before}`, `Memo: ${at}`, `Memo: ${text.slice(0, half + 1)}!`,
          [`Memo: ${at}`, text.slice(half) + '.']];
      });
      messages.push('Memo: visible-environment-routing.');
      return {
        cell: [route.key, route.label, 'batched environment name'],
        publications: messages.map((message): Publication => [message, d56ReferenceSpans((typeof message === 'string' ? [message] : message)
          .map((text) => ({ value: 0, text })), spellings).stream]),
      };
    });
    return { family, env, assignments, observations };
  });
}
