// ------------------------------------------------------------------------------------------------
//                traceConnects.ts - Every connect and send target in an strace of an installed-Codex launch, classified - Dependencies: none
// ------------------------------------------------------------------------------------------------

/**
 * Where a traced call went. Allowed: a socket at a path under the launch's own roots, loopback, the kernel (netlink),
 * a disconnect (`AF_UNSPEC`), or a send on a socket already connected. Refused: an abstract Unix address, which belongs
 * to the network namespace rather than a directory the launch owns; a socket at any other path; an address off the
 * machine; and anything else, which no rule reads.
 */
export type TraceConnectClass = 'own socket' | 'loopback' | 'kernel' | 'disconnect' | 'connected'
  | 'abstract' | 'foreign socket' | 'off machine' | 'unclassified';

export interface TraceConnect {
  readonly call: string;
  readonly target: string;
  readonly class: TraceConnectClass;
}

export const REFUSED_CONNECTS: ReadonlySet<TraceConnectClass> = new Set(['abstract', 'foreign socket', 'off machine', 'unclassified']);

// The PID column is padded inside a launch's PID namespace.
const CALL = /^(?:\d+ +)?(connect|sendto|sendmsg)\((.*)$/u;
const ADDRESS = /\{sa_family=(AF_[A-Z0-9]+)([^}]*)\}/u;
const unescape = (text: string) => text.replace(/\\x([0-9a-f]{2})/giu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))).replace(/\\(.)/gu, '$1');
const loopbackV4 = (address: string) => address.startsWith('127.');
const loopbackV6 = (address: string) => address === '::1' || /^::ffff:127\./iu.test(address);

function classify(call: string, args: string, own: readonly string[]): Omit<TraceConnect, 'call'> {
  const address = ADDRESS.exec(args);
  if (!address) {
    // A call another thread interrupts ends `<unfinished ...>` where its `)` would be.
    const unaddressed = call === 'sendto' ? /,\s*NULL,\s*0(?:\)|\s*<unfinished \.\.\.>)/u.test(args) : call === 'sendmsg' && /msg_name=NULL/u.test(args);
    return { target: 'none', class: unaddressed ? 'connected' : 'unclassified' };
  }
  const [, family, fields] = address as unknown as [string, string, string];
  if (family === 'AF_UNIX') {
    const abstract = /sun_path=@"((?:[^"\\]|\\.)*)"/u.exec(fields);
    if (abstract) return { target: `@${unescape(abstract[1]!)}`, class: 'abstract' };
    const path = /sun_path="((?:[^"\\]|\\.)*)"/u.exec(fields);
    if (!path) return { target: 'AF_UNIX', class: 'unclassified' };
    const socket = unescape(path[1]!);
    return { target: socket, class: own.some((root) => socket.startsWith(`${root}/`)) ? 'own socket' : 'foreign socket' };
  }
  if (family === 'AF_INET') {
    const host = /sin_addr=inet_addr\("([^"]*)"\)/u.exec(fields)?.[1];
    const port = /sin_port=htons\((\d+)\)/u.exec(fields)?.[1];
    if (host === undefined) return { target: 'AF_INET', class: 'unclassified' };
    return { target: `${host}:${port ?? '?'}`, class: loopbackV4(host) ? 'loopback' : 'off machine' };
  }
  if (family === 'AF_INET6') {
    const host = /inet_pton\(AF_INET6,\s*"([^"]*)"/u.exec(fields)?.[1];
    const port = /sin6_port=htons\((\d+)\)/u.exec(fields)?.[1];
    if (host === undefined) return { target: 'AF_INET6', class: 'unclassified' };
    return { target: `[${host}]:${port ?? '?'}`, class: loopbackV6(host) ? 'loopback' : 'off machine' };
  }
  if (family === 'AF_NETLINK') return { target: 'netlink', class: 'kernel' };
  if (family === 'AF_UNSPEC') return { target: 'AF_UNSPEC', class: 'disconnect' };
  return { target: family, class: 'unclassified' };
}

/**
 * Each `connect`, `sendto` and `sendmsg` an `strace -f -y` trace records, Codex's and every process it starts, with its
 * target classified; `own` holds the launch's roots, under which its own sockets lie. A call strace split keeps its
 * address on the line that began it.
 */
export function traceConnects(text: string, own: readonly string[]): TraceConnect[] {
  return text.split('\n').flatMap((line) => {
    const call = CALL.exec(line);
    return call ? [{ call: call[1]!, ...classify(call[1]!, call[2]!, own) }] : [];
  });
}
