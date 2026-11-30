// The Tano MCP server that Claude Code starts for the plugin, as a local process (stdio).
// It passes each MCP request to the Tano server with the plugin's current token and the X-Tano-Plugin header.
// It reads the token at each request, so a sign-in or a sign-out works at once, with no reconnect in /mcp.
// When the sign-in changes, it tells Claude Code to read the tool list again (notifications/tools/list_changed).
// stdout carries only MCP messages. Never print anything else there, and never print the token.
import { watchFile } from 'node:fs';
import { createInterface } from 'node:readline';
import {
  pluginHeaders,
  pluginVersion,
  readToken,
  serverOrigin,
  tokenChangedFile,
} from '../auth/credentials.mjs';

const REQUEST_TIMEOUT_MS = 120_000;
const SIGN_IN_CHECK_MS = 2_000;
const NOT_SIGNED_IN = 'You are not signed in to Tano. Run /tano:login to sign in.';
const SIGN_IN_REFUSED =
  'Tano refused your sign-in: it expired or was revoked. Run /tano:login to sign in again.';

const origin = serverOrigin();
// Whether Claude Code got the Tano tools in its last tool list.
let signedIn = Boolean(readToken(origin));

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const toolError = (text) => ({ content: [{ type: 'text', text }], isError: true });
const noTools = () => ({ tools: [] });

// Sends one MCP request to the Tano server. Returns the HTTP status and the JSON answer, or null.
async function postToTano(token, message) {
  const response = await fetch(`${origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...pluginHeaders(token),
    },
    body: JSON.stringify(message),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let body = null;
  try {
    body = JSON.parse(await response.text());
  } catch {
    // An answer that is not JSON counts as no answer.
  }
  return { status: response.status, body };
}

// Gives Claude Code the Tano server's own answer. When there is none, it gives `fallback` with the reason.
async function passOn(token, message, fallback) {
  try {
    const { status, body } = await postToTano(token, message);
    if (status === 200 && body) return send(body);
    if (status === 401) return reply(message.id, fallback(SIGN_IN_REFUSED));
    const reason =
      typeof body?.message === 'string' ? body.message : `The Tano server answered HTTP ${status}.`;
    return reply(message.id, fallback(reason));
  } catch {
    return reply(message.id, fallback('The Tano server did not answer. Try again later.'));
  }
}

// The relay always answers, so the connection never fails. It says that it can change its tool list.
async function initialize(token, message) {
  let result = {
    protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
    capabilities: {},
    serverInfo: { name: 'tano', version: pluginVersion() },
    instructions: token ? undefined : NOT_SIGNED_IN,
  };
  if (token) {
    try {
      const { status, body } = await postToTano(token, message);
      if (status === 200 && body?.result) result = body.result;
    } catch {
      // The relay's own answer is used.
    }
  }
  const capabilities = { ...result.capabilities };
  capabilities.tools = { ...capabilities.tools, listChanged: true };
  reply(message.id, { ...result, capabilities });
}

async function handle(message) {
  const { id, method } = message;
  // A notification from Claude Code has no id. The Tano server needs none of them.
  if (id === undefined || id === null) return;
  const token = readToken(origin);
  if (method === 'initialize') return initialize(token, message);
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    signedIn = Boolean(token);
    return token ? passOn(token, message, noTools) : reply(id, noTools());
  }
  if (method === 'tools/call') {
    return token ? passOn(token, message, toolError) : reply(id, toolError(NOT_SIGNED_IN));
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
}

// A sign-in or a sign-out writes the file. When the sign-in changed, Claude Code reads the tool list again.
watchFile(tokenChangedFile(), { interval: SIGN_IN_CHECK_MS }, () => {
  const now = Boolean(readToken(origin));
  if (now === signedIn) return;
  signedIn = now;
  send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
});

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message && typeof message === 'object') handle(message).catch(() => {});
});
// Claude Code closes stdin when the session ends.
lines.on('close', () => process.exit(0));
