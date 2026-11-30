import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const KEYCHAIN_SERVICE = 'tano-claude-plugin';
const DEFAULT_SERVER = 'https://tano-server.fly.dev';
const PLUGIN_HEADER = 'X-Tano-Plugin';

export function pluginVersion() {
  try {
    const manifest = new URL('../../.claude-plugin/plugin.json', import.meta.url);
    return JSON.parse(readFileSync(manifest, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

// The server serves a user token only with the plugin header, so Tano works only through this plugin.
export function pluginHeaders(token) {
  return { Authorization: `Bearer ${token}`, [PLUGIN_HEADER]: pluginVersion() };
}

export function serverOrigin(mcpUrl) {
  const url = mcpUrl || process.env.TANO_SERVER_URL || DEFAULT_SERVER;
  return new URL(url).origin;
}

// One fixed folder for every script. Claude Code gives CLAUDE_PLUGIN_DATA to hooks and MCP servers, but not to commands that
// Claude runs with the Bash tool, so a folder from that variable would not be the same for all of them. TANO_PLUGIN_DATA is for tests.
export function dataDir() {
  const dir =
    process.env.TANO_PLUGIN_DATA || join(homedir(), '.tano', 'claude-plugin');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const credentialFile = () => join(dataDir(), 'credentials.json');

// Each sign-in and sign-out writes this file. The relay watches it, so it knows when to read the token again.
export const tokenChangedFile = () => join(dataDir(), 'token-changed');
const markTokenChanged = () =>
  writeFileSync(tokenChangedFile(), String(Date.now()), { mode: 0o600 });

// A file that cannot be read counts as empty, so a damaged file never stops a new sign-in.
function readCredentialFile() {
  try {
    const all = JSON.parse(readFileSync(credentialFile(), 'utf8'));
    return all && typeof all === 'object' && !Array.isArray(all) ? all : {};
  } catch {
    return {};
  }
}

function readStore(origin) {
  if (process.platform === 'darwin') {
    const result = spawnSync(
      'security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', origin, '-w'],
      { encoding: 'utf8' },
    );
    return result.status === 0 ? result.stdout.trim() : null;
  }
  const value = readCredentialFile()[origin];
  return typeof value === 'string' ? value : null;
}

// On macOS the secret goes to the keychain through stdin, so it never appears in the process list.
function writeStore(origin, value) {
  if (process.platform === 'darwin') {
    const quote = (text) => `"${text.replace(/(["\\])/g, '\\$1')}"`;
    execFileSync('security', ['-i'], {
      input: `add-generic-password -U -s ${quote(KEYCHAIN_SERVICE)} -a ${quote(origin)} -w ${quote(value)}\n`,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return;
  }
  const all = readCredentialFile();
  all[origin] = value;
  writeFileSync(credentialFile(), JSON.stringify(all), { mode: 0o600 });
  chmodSync(credentialFile(), 0o600);
}

// Returns true when there was a token to delete.
function deleteStore(origin) {
  if (process.platform === 'darwin') {
    const result = spawnSync(
      'security',
      ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', origin],
      { stdio: 'ignore' },
    );
    return result.status === 0;
  }
  const all = readCredentialFile();
  if (!(origin in all)) return false;
  delete all[origin];
  writeFileSync(credentialFile(), JSON.stringify(all), { mode: 0o600 });
  return true;
}

// The token and the date it expires. A token with less than a minute left counts as gone, so a call never starts with a dying token.
export function readStoredToken(origin) {
  try {
    const stored = readStore(origin);
    if (!stored) return null;
    const { accessToken, expiresAt } = JSON.parse(stored);
    if (typeof accessToken !== 'string' || !accessToken) return null;
    const msLeft = Date.parse(expiresAt) - Date.now();
    // A date that cannot be read gives NaN, and NaN counts as gone.
    if (!(msLeft >= 60_000)) return null;
    return { accessToken, expiresAt: new Date(expiresAt) };
  } catch {
    return null;
  }
}

export function readToken(origin) {
  return readStoredToken(origin)?.accessToken ?? null;
}

export function saveToken(origin, accessToken, expiresInSeconds) {
  if (typeof accessToken !== 'string' || !accessToken)
    throw new Error('the server sent no token');
  const seconds = Number(expiresInSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new Error('the server did not say how long the token lasts');
  const expiresAt = new Date(Date.now() + seconds * 1000).toISOString();
  const value = JSON.stringify({ accessToken, expiresAt });
  writeStore(origin, value);
  // The keychain command exits with 0 even when it fails, so the token is read back.
  if (readStore(origin) !== value)
    throw new Error('the token could not be stored');
  markTokenChanged();
}

// Deletes the token for one server from this computer. The server still accepts it until it expires or a super user revokes it.
export function deleteToken(origin) {
  const deleted = deleteStore(origin);
  if (readStore(origin) !== null)
    throw new Error('the token could not be deleted');
  if (deleted) markTokenChanged();
  return deleted;
}
