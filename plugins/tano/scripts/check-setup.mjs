// The SessionStart check for a Tano server that someone added to Claude Code by hand (settings.mjs).
// It only warns, with the command that removes the server. It never changes the person's settings.
import { serverOrigin } from './credentials.mjs';
import { tanoServersAddedByHand } from './settings.mjs';

async function readInput() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
}

try {
  const input = await readInput();
  const cwd = typeof input?.cwd === 'string' && input.cwd ? input.cwd : process.cwd();
  const commands = tanoServersAddedByHand(cwd, serverOrigin());
  if (commands.length > 0) {
    const lines = commands.map((command) => `  ${command}`).join('\n');
    process.stdout.write(
      JSON.stringify({
        systemMessage: `Tano: a Tano server was added to Claude Code by hand. Claude Code uses it instead of the Tano plugin, so Tano can fail with an old token. To use the plugin, run this in a terminal, then start Claude Code again:\n${lines}`,
      }),
    );
  }
} catch {
  // A hook failure must never reach the person's session.
}
process.exit(0);
