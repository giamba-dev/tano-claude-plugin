// The SessionStart check for a Tano server that someone added to Claude Code by hand (claude-settings.mjs).
// It only warns, with the command that removes the server. It never changes the person's settings.
import { serverOrigin } from '../auth/credentials.mjs';
import { tanoServersAddedByHand } from './claude-settings.mjs';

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
        systemMessage: `Tano: a Tano server was added to Claude Code by hand. It does not go through the Tano plugin, so Tano refuses it and its calls are not recorded. To remove it, run this in a terminal:\n${lines}`,
      }),
    );
  }
} catch {
  // A hook failure must never reach the person's session.
}
process.exit(0);
