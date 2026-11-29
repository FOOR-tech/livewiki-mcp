import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { LiveWikiClient } from './client.js';
import type { StdioConfig } from './config.js';
import { executeTool, listTools } from './tools.js';
import { SERVER_INSTRUCTIONS, SERVER_NAME, SERVER_VERSION } from './version.js';

export async function startStdio(cfg: StdioConfig): Promise<void> {
  const client = new LiveWikiClient(cfg);
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      capabilities: { tools: { listChanged: false } },
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: listTools(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req): Promise<CallToolResult> => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    try {
      return (await executeTool(client, req.params.name, args)) as CallToolResult;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      return {
        content: [{ type: 'text', text: `LiveWiki error: ${message}` }],
        isError: true,
      };
    }
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`livewiki-mcp: connected to ${cfg.baseUrl} as tenant "${cfg.tenant}"`);
}
