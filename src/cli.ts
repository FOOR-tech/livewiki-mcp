#!/usr/bin/env node
import { httpModeIgnoresProcessToken, isHttpMode, parseArgs, resolveHttpConfig, resolveStdioConfig } from './config.js';
import { startHttpServer } from './http.js';
import { redactSecrets } from './redact.js';
import { startStdio } from './stdio.js';

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (isHttpMode(args)) {
    if (httpModeIgnoresProcessToken(args)) {
      console.error(
        'livewiki-mcp: http mode ignores LIVEWIKI_API_TOKEN and --token; clients send Authorization',
      );
    }
    const config = resolveHttpConfig(args);
    await startHttpServer(config);
    return;
  }

  const resolved = resolveStdioConfig(args);
  if (!resolved.ok) {
    console.error(resolved.message);
    process.exit(2);
  }
  await startStdio(resolved.config);
}

main().catch((err) => {
  const message = err instanceof Error ? `${err.name}: ${redactSecrets(err.message)}` : 'Error';
  console.error('livewiki-mcp fatal:', message);
  process.exit(1);
});
