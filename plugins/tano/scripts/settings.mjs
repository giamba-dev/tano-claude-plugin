// Reads Claude Code's own settings to find a Tano server that someone added by hand.
// That server does not go through the plugin, so Tano refuses it, and the calls made with it are not recorded.
// The plugin only reads these settings. It never changes them.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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

// The command that removes each hand-added server for this Tano server, from the three places Claude Code keeps them.
export function tanoServersAddedByHand(cwd, origin) {
  const commands = [];
  const add = (servers, scope, folder) => {
    for (const [name, server] of Object.entries(servers ?? {})) {
      if (originOf(server?.url) !== origin) continue;
      const inFolder = folder ? `cd ${quote(folder)} && ` : '';
      commands.push(`${inFolder}claude mcp remove ${quote(name)} -s ${scope}`);
    }
  };
  const configDir = process.env.CLAUDE_CONFIG_DIR || homedir();
  const config = readJson(join(configDir, '.claude.json'));
  add(config?.mcpServers, 'user');
  for (const folder of foldersUp(cwd)) {
    add(config?.projects?.[folder]?.mcpServers, 'local', folder);
    add(readJson(join(folder, '.mcp.json'))?.mcpServers, 'project', folder);
  }
  return commands;
}
