// Exact coordinated public SDK package inventory and source dependency policy.

export const PUBLIC_PACKAGE_POLICIES = Object.freeze([
  {
    root: "packages/validation",
    name: "@agen-ai/validation",
    dependencies: { zod: "catalog:" },
  },
  {
    root: "packages/agent-protocol",
    name: "@agen-ai/agent-protocol",
    dependencies: { "@agen-ai/validation": "workspace:^", zod: "catalog:" },
  },
  {
    root: "packages/agent-runtime",
    name: "@agen-ai/agent-runtime",
    dependencies: { "@agen-ai/agent-protocol": "workspace:^" },
  },
  {
    root: "packages/agent-orchestration",
    name: "@agen-ai/agent-orchestration",
    dependencies: {
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/validation": "workspace:^",
      zod: "catalog:",
      "@modelcontextprotocol/sdk": "1.29.0",
    },
  },
  {
    root: "packages/acp-transport",
    name: "@agen-ai/acp-transport",
    dependencies: { ajv: "8.17.1" },
  },
  {
    root: "packages/provider-acp",
    name: "@agen-ai/provider-acp",
    dependencies: {
      "@agen-ai/acp-transport": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/agent-protocol": "workspace:^",
    },
  },
  {
    root: "packages/acp-registry",
    name: "@agen-ai/acp-registry",
    dependencies: { "@agen-ai/validation": "workspace:^", zod: "catalog:",
      "@openpgp/unbzip2-stream": "2.1.0", "buffer-crc32": "1.0.0", "tar-stream": "3.2.2", yauzl: "3.4.0" },
  },
  {
    root: "packages/agent-history",
    name: "@agen-ai/agent-history",
    dependencies: { "@agen-ai/agent-protocol": "workspace:^", "@agen-ai/validation": "workspace:^", zod: "catalog:" },
  },
  {
    root: "packages/sandbox",
    name: "@agen-ai/sandbox",
    dependencies: { "@agen-ai/validation": "workspace:^", zod: "catalog:" },
  },
  {
    root: "packages/sandbox-docker",
    name: "@agen-ai/sandbox-docker",
    dependencies: { "@agen-ai/sandbox": "workspace:^", "@agen-ai/validation": "workspace:^", zod: "catalog:" },
  },
  {
    root: "packages/provider-kit",
    name: "@agen-ai/provider-kit",
    dependencies: {
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      remark: "15.0.1",
      "remark-gfm": "4.0.1",
      "mdast-util-to-string": "4.0.0",
      "micromark-util-decode-string": "2.0.1",
    },
  },
  {
    root: "packages/agent-host",
    name: "@agen-ai/agent-host",
    dependencies: {
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
    },
  },
  {
    root: "packages/provider-codex",
    name: "@agen-ai/provider-codex",
    dependencies: {
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/provider-kit": "workspace:^",
      "@agen-ai/validation": "workspace:^",
      "smol-toml": "catalog:",
      zod: "catalog:",
    },
  },
  {
    root: "packages/provider-grok-build",
    name: "@agen-ai/provider-grok-build",
    dependencies: {
      "@agen-ai/acp-transport": "workspace:^",
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/provider-kit": "workspace:^",
      "@agen-ai/validation": "workspace:^",
      "smol-toml": "catalog:",
      zod: "catalog:",
    },
  },
  {
    root: "packages/provider-opencode",
    name: "@agen-ai/provider-opencode",
    dependencies: {
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/provider-kit": "workspace:^",
      "@agen-ai/validation": "workspace:^",
      zod: "catalog:",
    },
  },
  {
    root: "packages/provider-cursor",
    name: "@agen-ai/provider-cursor",
    dependencies: {
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/provider-kit": "workspace:^",
      "@agen-ai/validation": "workspace:^",
      "jsonc-parser": "3.3.1",
      zod: "catalog:",
    },
  },
  {
    root: "packages/provider-claude-code",
    name: "@agen-ai/provider-claude-code",
    dependencies: {
      "@agen-ai/agent-protocol": "workspace:^",
      "@agen-ai/agent-runtime": "workspace:^",
      "@agen-ai/provider-kit": "workspace:^",
      "@agen-ai/validation": "workspace:^",
      zod: "catalog:",
    },
  },
].map((policy) => Object.freeze({ ...policy, dependencies: Object.freeze(policy.dependencies) })));
