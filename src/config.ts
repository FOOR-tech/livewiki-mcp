export interface StdioConfig {
  baseUrl: string;
  token: string;
  tenant: string;
}

export interface HttpConfig {
  baseUrl?: string;
  /** Used only when a tools/call omits X-LiveWiki-Tenant. Leave unset on a multi-tenant host. */
  defaultTenant?: string;
  host: string;
  port: number;
  path: string;
  allowedOrigins: string[];
  allowedHosts: string[];
  trustProxy: boolean;
  rateLimitBurst: number;
  rateLimitRps: number;
}

export interface ParsedArgs {
  baseUrl?: string;
  token?: string;
  tenant?: string;
  http: boolean;
  host?: string;
  port?: string;
  path?: string;
  allowedOrigins?: string;
  allowedHosts?: string;
  trustProxy: boolean;
  transport?: string;
}

const STDIO_CONFIG_ERROR = [
  'livewiki-mcp: missing configuration.',
  'Required: LIVEWIKI_API_URL, LIVEWIKI_API_TOKEN, LIVEWIKI_TENANT',
  '(or --base-url, --token, --tenant)',
].join('\n');

export function parseArgs(argv: string[]): ParsedArgs {
  const raw: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const match = argv[i].match(/^--([a-zA-Z0-9-]+)(?:=(.*))?$/);
    if (!match) continue;
    const key = match[1].replace(/-/g, '').toLowerCase();
    if (match[2] !== undefined) {
      raw[key] = match[2];
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      raw[key] = next;
      i++;
    } else {
      raw[key] = true;
    }
  }

  const str = (key: string): string | undefined => {
    const value = raw[key];
    return typeof value === 'string' && value !== '' ? value : undefined;
  };
  const flag = (key: string): boolean => raw[key] === true || raw[key] === 'true' || raw[key] === '1';
  const transport = str('transport');

  return {
    baseUrl: str('baseurl'),
    token: str('token'),
    tenant: str('tenant'),
    http: flag('http') || transport === 'http' || transport === 'streamable-http',
    host: str('host'),
    port: str('port'),
    path: str('path'),
    allowedOrigins: str('allowedorigins'),
    allowedHosts: str('allowedhosts'),
    trustProxy: flag('trustproxy'),
    transport,
  };
}

export function isHttpMode(args: ParsedArgs, env: NodeJS.ProcessEnv = process.env): boolean {
  if (args.http) return true;
  const transport = env.LIVEWIKI_TRANSPORT?.trim().toLowerCase();
  return transport === 'http' || transport === 'streamable-http';
}

export function resolveStdioConfig(
  args: ParsedArgs,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true; config: StdioConfig } | { ok: false; message: string } {
  const baseUrl = (args.baseUrl ?? env.LIVEWIKI_API_URL)?.replace(/\/+$/, '');
  const token = args.token ?? env.LIVEWIKI_API_TOKEN;
  const tenant = args.tenant ?? env.LIVEWIKI_TENANT;
  if (!baseUrl || !token || !tenant) return { ok: false, message: STDIO_CONFIG_ERROR };
  return { ok: true, config: { baseUrl, token, tenant } };
}

export function resolveHttpConfig(args: ParsedArgs, env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const baseUrl = (args.baseUrl ?? env.LIVEWIKI_API_URL)?.replace(/\/+$/, '') || undefined;
  const defaultTenant = (args.tenant ?? env.LIVEWIKI_TENANT)?.trim() || undefined;
  return {
    baseUrl,
    defaultTenant,
    host: args.host ?? (env.LIVEWIKI_HTTP_HOST?.trim() || '127.0.0.1'),
    port: parsePort(args.port ?? env.LIVEWIKI_HTTP_PORT, 8787),
    path: normalizePath(args.path ?? env.LIVEWIKI_HTTP_PATH ?? '/mcp'),
    allowedOrigins: splitList(args.allowedOrigins ?? env.LIVEWIKI_ALLOWED_ORIGINS),
    allowedHosts: splitList(args.allowedHosts ?? env.LIVEWIKI_ALLOWED_HOSTS),
    trustProxy: args.trustProxy || envFlag(env.LIVEWIKI_TRUST_PROXY),
    rateLimitBurst: nonNegative(argsNumber(env.LIVEWIKI_RATE_LIMIT_BURST), 30),
    rateLimitRps: nonNegative(argsNumber(env.LIVEWIKI_RATE_LIMIT_RPS), 5),
  };
}

export function httpModeIgnoresProcessToken(args: ParsedArgs, env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(args.token || env.LIVEWIKI_API_TOKEN);
}

function parsePort(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return fallback;
  return port;
}

function normalizePath(path: string): string {
  let normalized = path.trim();
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  if (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (!/^\/[A-Za-z0-9/_-]*$/.test(normalized) || normalized.includes('//') || normalized.includes('..')) {
    return '/mcp';
  }
  return normalized;
}

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

function envFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

function argsNumber(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nonNegative(value: number | undefined, fallback: number): number {
  if (value === undefined || value < 0) return fallback;
  return value;
}
