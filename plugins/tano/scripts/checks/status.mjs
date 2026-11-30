// /tano:status: says whether the plugin is signed in, and whether the Tano server accepts its token.
// It sends the same first requests as Claude Code's Tano connection. It never prints the token.
import {
  pluginHeaders,
  pluginVersion,
  readStoredToken,
  serverOrigin,
} from '../auth/credentials.mjs';
import { queuedCount } from '../turn-log/queue.mjs';
import { tanoServersAddedByHand } from './claude-settings.mjs';

const TIMEOUT_MS = 10_000;
const DAY_MS = 24 * 60 * 60 * 1000;

async function call(origin, path, options = {}) {
  const response = await fetch(`${origin}${path}`, {
    ...options,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let json = null;
  try {
    json = JSON.parse(await response.text());
  } catch {
    // An answer that is not JSON has no details to show.
  }
  return { status: response.status, json };
}

const postMcp = (origin, token, method, params) =>
  call(origin, '/mcp', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...pluginHeaders(token),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

async function checkConnection(origin, token) {
  try {
    if (!token) {
      const { status } = await call(origin, '/.well-known/oauth-authorization-server');
      return status === 200
        ? 'not checked, because you are not signed in'
        : `this server has no Tano sign-in (HTTP ${status})`;
    }
    const start = await postMcp(origin, token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'tano-plugin-status', version: pluginVersion() },
    });
    if (start.status === 401)
      return 'the server refused your token. Run /tano:login';
    if (start.status !== 200) {
      const reason = typeof start.json?.message === 'string' ? `: ${start.json.message}` : '';
      return `the server answered HTTP ${start.status}${reason}`;
    }
    const tools = (await postMcp(origin, token, 'tools/list', {})).json?.result?.tools;
    const count = Array.isArray(tools) ? ` (${tools.length} Tano tools)` : '';
    return `OK, the server accepts your token${count}`;
  } catch {
    return 'the server did not answer. Check that it is running';
  }
}

try {
  const origin = serverOrigin();
  const stored = readStoredToken(origin);
  const lines = [`Tano plugin ${pluginVersion()}`, `Server:      ${origin}`];
  if (stored) {
    const days = Math.floor((stored.expiresAt.getTime() - Date.now()) / DAY_MS);
    lines.push(
      `Signed in:   yes, until ${stored.expiresAt.toISOString().slice(0, 10)} (${days} days left)`,
    );
  } else {
    lines.push('Signed in:   no. Run /tano:login');
  }
  const connection = await checkConnection(origin, stored?.accessToken);
  lines.push(`Connection:  ${connection}`);
  const waiting = queuedCount();
  lines.push(
    `Queue:       ${waiting === 0 ? 'no turns waiting to be sent' : `${waiting} turns waiting to be sent`}`,
  );
  const handAdded = tanoServersAddedByHand(process.cwd(), origin);
  if (handAdded.length > 0) {
    lines.push(
      'Warning:     a Tano server was added to Claude Code by hand. It does not go through the plugin, so Tano refuses it. To remove it, run this in a terminal:',
      ...handAdded.map((command) => `               ${command}`),
    );
  }
  console.log(lines.join('\n'));
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  console.log(`The Tano status check did not finish: ${reason}.`);
}
process.exit(0);
