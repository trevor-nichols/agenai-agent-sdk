// ------------------------------------------------------------------------------------------------
//                traceConnects.test.ts - Every connect target strace records for a launch is classified, abstract addresses refused - Dependencies: traceConnects
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { REFUSED_CONNECTS, traceConnects } from './support/traceConnects.js';

const OWN = '/tmp/codex-trace-AbC123';
const INJECTED = '= -1 ECONNREFUSED (Connection refused) (INJECTED)';

test("each traced connect and send target is classified as strace prints it, and an abstract Unix address, another process's socket, an address off the machine or a shape no rule reads is refused", () => {
  const trace = [
    `101 connect(9<TCP:[7001]>, {sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("127.0.0.1")}, 16) ${INJECTED}`,
    `101 connect(9<TCPv6:[7002]>, {sa_family=AF_INET6, sin6_port=htons(9), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "::1", &sin6_addr), sin6_scope_id=0}, 28) ${INJECTED}`,
    `102 connect(5<UNIX:[7003]>, {sa_family=AF_UNIX, sun_path="${OWN}/home/.launch-tmp-x/41000.sock"}, 110) ${INJECTED}`,
    `102 connect(5<UNIX:[7004]>, {sa_family=AF_UNIX, sun_path=@"/tmp/.X11-unix/X0"}, 20) ${INJECTED}`,
    `102 connect(5<UNIX:[7005]>, {sa_family=AF_UNIX, sun_path="/run/user/1000/bus"}, 110) ${INJECTED}`,
    `103 sendto(6<NETLINK:[7006]>, [{nlmsg_len=20, nlmsg_type=RTM_GETADDR, nlmsg_flags=NLM_F_REQUEST|NLM_F_DUMP, nlmsg_seq=1, nlmsg_pid=0}, {ifa_family=AF_UNSPEC}], 20, 0, {sa_family=AF_NETLINK, nl_pid=0, nl_groups=00000000}, 12) ${INJECTED}`,
    `103 sendto(7<UDP:[7007]>, "\\x12\\x34", 2, MSG_NOSIGNAL, NULL, 0) ${INJECTED}`,
    `103 sendmsg(7<UDP:[7008]>, {msg_name={sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("10.0.0.2")}, msg_namelen=16, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, 0) ${INJECTED}`,
    `103 sendmsg(8<UNIX-STREAM:[7009]>, {msg_name=NULL, msg_namelen=0, msg_iov=[{iov_base="x", iov_len=1}], msg_iovlen=1, msg_controllen=0, msg_flags=0}, MSG_NOSIGNAL) ${INJECTED}`,
    `104 connect(9<UDP:[7010]>, {sa_family=AF_UNSPEC, sa_data="\\0\\0\\0\\0"}, 16) = 0`,
    `104 connect(9<UNIX:[7011]>, {sa_family=AF_UNIX}, 2) ${INJECTED}`,
    `104 connect(9<ALG:[7012]>, {sa_family=AF_ALG, salg_type="hash"}, 88) ${INJECTED}`,
    '105 openat(AT_FDCWD</>, "/etc/hosts", O_RDONLY|O_CLOEXEC) = 3</etc/hosts>',
  ].join('\n');
  const found = traceConnects(trace, [OWN]);
  assert.deepEqual(found.map((entry) => [entry.call, entry.target, entry.class]), [
    ['connect', '127.0.0.1:9', 'loopback'],
    ['connect', '[::1]:9', 'loopback'],
    ['connect', `${OWN}/home/.launch-tmp-x/41000.sock`, 'own socket'],
    ['connect', '@/tmp/.X11-unix/X0', 'abstract'],
    ['connect', '/run/user/1000/bus', 'foreign socket'],
    ['sendto', 'netlink', 'kernel'],
    ['sendto', 'none', 'connected'],
    ['sendmsg', '10.0.0.2:53', 'off machine'],
    ['sendmsg', 'none', 'connected'],
    ['connect', 'AF_UNSPEC', 'disconnect'],
    ['connect', 'AF_UNIX', 'unclassified'],
    ['connect', 'AF_ALG', 'unclassified'],
  ]);
  assert.deepEqual(found.filter((entry) => REFUSED_CONNECTS.has(entry.class)).map((entry) => entry.target),
    ['@/tmp/.X11-unix/X0', '/run/user/1000/bus', '10.0.0.2:53', 'AF_UNIX', 'AF_ALG']);
});
