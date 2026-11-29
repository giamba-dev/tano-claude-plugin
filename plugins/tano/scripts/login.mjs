// Signs the person in to Tano in the browser and stores the token.
// --hook: the SessionStart hook. It starts the sign-in as a separate process and ends at once, so the session never waits.
// --background: that separate process. It prints nothing.
// No flag, or --force: run by hand or by /tano:login. It waits for the sign-in and says the result.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  dataDir,
  readToken,
  saveToken,
  serverOrigin,
} from './credentials.mjs';
import { releaseLock, takeLock } from './lock.mjs';

const WAIT_MS = 180_000;
const REQUEST_TIMEOUT_MS = 15_000;
const asHook = process.argv.includes('--hook');
const inBackground = process.argv.includes('--background');
const force = process.argv.includes('--force');

function report(message) {
  if (asHook) process.stdout.write(JSON.stringify({ systemMessage: message }));
  else console.log(message);
}

function openBrowser(url) {
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? // cmd's start would split the URL at each &.
          ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true });
    // A computer with no browser command must not stop the sign-in: the person can still use the link.
    child.on('error', () => {});
    child.unref();
  } catch {
    // The same.
  }
}

async function request(url, options = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new Error(`the server at ${new URL(url).origin} did not answer`);
  }
  let json = null;
  try {
    json = await response.json();
  } catch {
    // An answer that is not JSON is an error below.
  }
  const isObject = json !== null && typeof json === 'object';
  if (!response.ok || !isObject) {
    const reason = isObject && (json.error_description || json.error);
    throw new Error(
      typeof reason === 'string' && reason
        ? reason
        : `the server answered HTTP ${response.status}`,
    );
  }
  return json;
}

const postJson = (url, body) =>
  request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

const postForm = (url, body) =>
  request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });

async function readMetadata(origin) {
  let metadata;
  try {
    metadata = await request(`${origin}/.well-known/oauth-authorization-server`);
  } catch (error) {
    throw new Error(`${origin} has no Tano sign-in (${error.message})`);
  }
  for (const key of [
    'authorization_endpoint',
    'token_endpoint',
    'registration_endpoint',
  ]) {
    let protocol = '';
    try {
      protocol = new URL(metadata[key]).protocol;
    } catch {
      // An address that cannot be read is an error below.
    }
    if (protocol !== 'https:' && protocol !== 'http:')
      throw new Error(`${origin} has no Tano sign-in (no ${key})`);
  }
  return metadata;
}

function waitForCallback(server, expectedState) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the sign-in was not finished in 3 minutes')),
      WAIT_MS,
    );
    server.on('request', (request, response) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const answer = (status, text) =>
        response
          .writeHead(status, {
            'Content-Type': 'text/plain; charset=utf-8',
            Connection: 'close',
          })
          .end(text);
      if (url.pathname !== '/callback') {
        answer(404, 'Not found.');
        return;
      }
      // Only the answer to this sign-in has the state. Any other request is ignored, so it cannot stop the sign-in.
      if (url.searchParams.get('state') !== expectedState) {
        answer(400, 'This is not the answer to the Tano sign-in.');
        return;
      }
      const error = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const ok = !error && Boolean(code);
      answer(
        200,
        ok
          ? 'Signed in to Tano. You can close this tab and go back to Claude.'
          : 'Tano sign-in was not completed.',
      );
      clearTimeout(timer);
      if (ok) resolve(code);
      else
        reject(
          new Error(
            error === 'access_denied'
              ? 'you cancelled the sign-in'
              : 'the sign-in answer was not valid',
          ),
        );
    });
  });
}

async function signIn(origin) {
  const metadata = await readMetadata(origin);
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;
    const client = await postJson(metadata.registration_endpoint, {
      client_name: 'Tano plugin for Claude Code',
      redirect_uris: [redirectUri],
    });
    if (typeof client.client_id !== 'string' || !client.client_id)
      throw new Error('the server did not register the plugin');
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    const authorize = new URL(metadata.authorization_endpoint);
    for (const [key, value] of Object.entries({
      response_type: 'code',
      client_id: client.client_id,
      redirect_uri: redirectUri,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state,
      scope: 'mcp',
      resource: `${origin}/mcp`,
    })) {
      authorize.searchParams.set(key, value);
    }
    const callback = waitForCallback(server, state);
    openBrowser(authorize.toString());
    if (!inBackground)
      console.log(`If the browser did not open, go to:\n${authorize}`);
    const code = await callback;
    const token = await postForm(metadata.token_endpoint, {
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    });
    saveToken(origin, token.access_token, token.expires_in);
  } finally {
    server.close();
  }
}

function startInBackground() {
  const child = spawn(
    process.execPath,
    [fileURLToPath(import.meta.url), '--background'],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  child.on('error', () => {});
  child.unref();
}

// One sign-in runs at a time, so two sessions that start together open one browser tab.
async function signInOnce(origin) {
  const lock = join(dataDir(), 'login.lock');
  if (!takeLock(lock, WAIT_MS + 60_000)) return;
  try {
    await signIn(origin);
  } finally {
    releaseLock(lock);
  }
}

// Every error ends here, so the SessionStart hook never fails the person's session.
try {
  const origin = serverOrigin();
  if (inBackground) {
    await signInOnce(origin);
  } else if (!force && readToken(origin)) {
    if (!asHook) console.log(`Already signed in to ${origin}.`);
  } else if (asHook) {
    startInBackground();
    report(
      'Tano is opening its sign-in in your browser. Sign in and select Allow. Then run /mcp and reconnect tano.',
    );
  } else {
    await signIn(origin);
    report(
      `Signed in to Tano (${origin}). Run /mcp and reconnect tano if it shows as failed.`,
    );
  }
} catch (error) {
  if (!inBackground) {
    const reason = error instanceof Error ? error.message : String(error);
    report(
      `Tano sign-in did not finish: ${reason}. Run /tano:login to try again.`,
    );
  }
}
process.exit(0);
