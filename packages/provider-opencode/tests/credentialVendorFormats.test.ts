import assert from 'node:assert/strict';
import test from 'node:test';

import { openCodeConfigurationScene, openCodeProjectReport } from './support/configurationScene.js';
import { credentialToolEcho, readCredentialToolEcho } from './support/credentialToolEcho.js';
import { createOpenCodeHarness } from './support/harness.js';

test('a fresh tool echo masks WebSocket proxy passwords in both cases and leaves a URL without userinfo visible', async () => {
  const ordinary = 'http://proxy.example:3128';
  const raw = 'test-value-0000-ws-proxy';
  const percent = 'test-value-0000-ws%2Fproxy';
  const lower = 'test-value-0000-ws-lower';
  const insecure = 'test-value-0000-ws-cleartext';
  const wss = `http://fixture:${raw}@proxy.example:3128`;
  const ws = `http://fixture:${insecure}@proxy.example:3128`;
  const scene = openCodeConfigurationScene({ written: {}, env: {
    WSS_PROXY: wss, WS_PROXY: ordinary,
    wss_proxy: `http://fixture:${lower}@proxy.example:3128`,
    ws_proxy: `http://fixture:${percent}@proxy.example:3128`,
  } });
  try {
    for (const inherited of [ordinary, ws]) {
      const text = [wss, inherited, lower, percent, 'test-value-0000-ws/proxy'].join('\n');
      const harness = await createOpenCodeHarness({ events: [credentialToolEcho([text])] }, {
        driverConfiguration: { credentials: 'harness-login', env: { ...scene.env, WS_PROXY: inherited } },
      });
      try {
        const output = await readCredentialToolEcho(harness, scene.project);
        assert.equal(output, [wss.replace(raw, '[REDACTED]'), inherited.replace(insecure, '[REDACTED]'),
          '[REDACTED]', '[REDACTED]', '[REDACTED]'].join('\n'));
        for (const secret of [raw, lower, percent, 'test-value-0000-ws/proxy', insecure]) assert.ok(!output.includes(secret));
      } finally {
        await harness.dispose();
      }
    }
  } finally {
    scene.dispose();
  }
});

test('WebSocket proxy URLs teach only inherited userinfo passwords', async () => {
  const inherited = 'http://proxy.example:3128/?token_format=plaintext';
  const settings = 'http://fixture:test-value-0000-settings-ws@proxy.example:3128/?token_format=markdown';
  const handoff = 'http://fixture:test-value-0000-handoff-ws@proxy.example:3128/?token_format=automatic';
  const credential = 'test-value-0000-host-control';
  const scene = openCodeConfigurationScene({ written: {}, env: { WS_PROXY: inherited, CLAUDE_CODE_HOST_CREDS_FILE: 'host.json' }, files: {
    'home/.claude/settings.json': JSON.stringify({ env: { WSS_PROXY: settings } }),
    'proj/host.json': JSON.stringify({ pid: process.pid, procStart: 1, expiresAt: null, env: { ws_proxy: handoff, ANTHROPIC_AUTH_TOKEN: credential } }),
  } });
  const lines = [inherited, settings, handoff, 'File formats are plaintext, markdown and automatic.'];
  try {
    const harness = await createOpenCodeHarness({ events: [credentialToolEcho([[...lines, credential].join('\n')])] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      assert.equal(await readCredentialToolEcho(harness, scene.project), [...lines, '[REDACTED]'].join('\n'));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
});

test('a fresh tool echo masks credential names in LSP and formatter maps only', async () => {
  const lsp = 'test-value-0000-lsp-token';
  const formatter = 'test-value-0000-formatter-token';
  const ordinary = ['production', 'test-value-0000-lsp-neighbour', 'test-value-0000-formatter-neighbour'];
  const config = {
    lsp: { example: { command: ['fixture-lsp'], extensions: ['.test'], env: { GITHUB_TOKEN: lsp, NODE_ENV: ordinary[0] },
      undocumented: { GITHUB_TOKEN: ordinary[1] } } },
    formatter: { example: { command: ['fixture-formatter'], extensions: ['.test'],
      environment: { GITHUB_TOKEN: formatter, NODE_ENV: ordinary[0] }, undocumented: { GITHUB_TOKEN: ordinary[2] } } },
  };
  const scene = openCodeConfigurationScene({ written: config, report: openCodeProjectReport(config), env: { OPENCODE_CONFIG_CONTENT: '{}' } });
  try {
    assert.ok(Array.isArray(scene.report));
    const harness = await createOpenCodeHarness({ config: scene.report, events: [credentialToolEcho([[lsp, formatter, ...ordinary].join('\n')])] }, {
      driverConfiguration: { credentials: 'harness-login', env: scene.env },
    });
    try {
      const output = await readCredentialToolEcho(harness, scene.project);
      assert.equal(output, ['[REDACTED]', '[REDACTED]', ...ordinary].join('\n'));
      assert.ok(!output.includes(lsp) && !output.includes(formatter));
    } finally {
      await harness.dispose();
    }
  } finally {
    scene.dispose();
  }
});
