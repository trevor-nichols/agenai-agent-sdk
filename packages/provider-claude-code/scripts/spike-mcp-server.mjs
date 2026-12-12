#!/usr/bin/env node
// ------------------------------------------------------------------------------------------------
//                spike-mcp-server.mjs - Stdio MCP echo server for the recording spike - Dependencies: MCP SDK
// ------------------------------------------------------------------------------------------------

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod/v4';

const server = new McpServer({ name: 'spike-echo', version: '1.0.0' });

server.tool('echo', 'Echo the given text back.', { text: z.string() }, async ({ text }) => ({
  content: [{ type: 'text', text: `echo: ${text}` }],
}));

server.tool('ask_name', 'Ask the user for their name through an MCP elicitation.', {}, async () => {
  const result = await server.server.elicitInput({
    message: 'What name should the echo server use?',
    requestedSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', title: 'Name', description: 'Your display name' },
        loud: { type: 'boolean', title: 'Loud', description: 'Shout the name' },
      },
      required: ['name'],
    },
  });
  return { content: [{ type: 'text', text: `elicitation: ${JSON.stringify(result)}` }] };
});

await server.connect(new StdioServerTransport());
