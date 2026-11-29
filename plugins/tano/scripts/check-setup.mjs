// The SessionStart check for a Tano server that someone added to Claude Code by hand.
// Claude Code then uses that server and not the plugin's, so an old token in it is refused and a new sign-in does not help.
// The check only warns, with the command that removes the server. It never changes the person's settings.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { serverOrigin } from './credentials.mjs';

async function readInput() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// The folder and each folder above it. Claude Code keys a project by its root, which can be above the session's folder.
function foldersUp(folder) {
  const folders = [folder];
  while (dirname(folders.at(-1)) !== folders.at(-1))
    folders.push(dirname(folders.at(-1)));
  return folders;
}

const quote = (text) => (/^[\w./:@-]+$/.test(text) ? text : JSON.stringify(text));

// Each server added by hand, in the three places Claude Code keeps them, with the command that removes it.
function handAddedServers(cwd) {
  const found = [];
  const add = (servers, scope, folder) => {
    for (const [name, server] of Object.entries(servers ?? {})) {
      const inFolder = folder ? `cd ${quote(folder)} && ` : '';
      found.push({
        origin: originOf(server?.url),
        remove: `${inFolder}claude mcp remove ${quote(name)} -s ${scope}`,
      });
    }
  };
  const configDir = process.env.CLAUDE_CONFIG_DIR || homedir();
  const config = readJson(join(configDir, '.claude.json'));
  add(config?.mcpServers, 'user');
  for (const folder of foldersUp(cwd)) {
    add(config?.projects?.[folder]?.mcpServers, 'local', folder);
    add(readJson(join(folder, '.mcp.json'))?.mcpServers, 'project', folder);
  }
  return found;
}

try {
  const input = await readInput();
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const origin = serverOrigin();
  const conflicts = handAddedServers(cwd).filter((server) => server.origin === origin);
  if (conflicts.length > 0) {
    const commands = conflicts.map((server) => `  ${server.remove}`).join('\n');
    process.stdout.write(
      JSON.stringify({
        systemMessage: `Tano: a Tano server was added to Claude Code by hand. Claude Code uses it instead of the Tano plugin, so Tano can fail with an old token. To use the plugin, run this in a terminal, then start Claude Code again:\n${commands}`,
      }),
    );
  }
} catch {
  // A hook failure must never reach the person's session.
}
process.exit(0);
