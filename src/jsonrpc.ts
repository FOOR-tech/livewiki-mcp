import { redactSecrets } from './redact.js';

export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
export const RPC_SERVER_ERROR = -32000;

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: Record<string, unknown>;
}

export interface JsonRpcErrorBody {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type ParsedMessage =
  | { kind: 'invalid'; id?: JsonRpcId }
  | { kind: 'request'; id: JsonRpcId; method: string; params?: unknown }
  | { kind: 'notification'; method: string; params?: unknown }
  | { kind: 'response' };

const MAX_ID_LENGTH = 128;
const MAX_METHOD_LENGTH = 128;

function classifyId(value: unknown): { ok: true; value: JsonRpcId } | { ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) {
    return { ok: false };
  }
  // Do not echo an id that is itself credential-shaped.
  if (redactSecrets(value) !== value) return { ok: false };
  return { ok: true, value };
}

function echoableId(value: unknown): JsonRpcId | undefined {
  if (value === undefined) return undefined;
  const classified = classifyId(value);
  return classified.ok ? classified.value : undefined;
}

export function errorBody(
  id: JsonRpcId | undefined,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): JsonRpcErrorBody {
  const body: JsonRpcErrorBody = {
    jsonrpc: '2.0',
    error: data === undefined ? { code, message } : { code, message, data },
  };
  if (id !== undefined) body.id = id;
  return body;
}

export function parseMessage(value: unknown): ParsedMessage {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { kind: 'invalid' };
  }
  const msg = value as Record<string, unknown>;
  if (msg.jsonrpc !== '2.0') {
    return { kind: 'invalid', id: echoableId(msg.id) };
  }

  if (typeof msg.method === 'string') {
    if (msg.method.length === 0 || msg.method.length > MAX_METHOD_LENGTH) {
      return { kind: 'invalid', id: echoableId(msg.id) };
    }
    if (!('id' in msg)) {
      return { kind: 'notification', method: msg.method, params: msg.params };
    }
    const id = classifyId(msg.id);
    if (!id.ok) return { kind: 'invalid' };
    return { kind: 'request', id: id.value, method: msg.method, params: msg.params };
  }

  if ('result' in msg || 'error' in msg) return { kind: 'response' };
  return { kind: 'invalid', id: echoableId(msg.id) };
}
