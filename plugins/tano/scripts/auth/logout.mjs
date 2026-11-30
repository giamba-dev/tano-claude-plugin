// Signs the person out of Tano on this computer: it deletes the plugin's token for the current server.
// Turns that wait in the queue stay there, and are sent after the next sign-in.
import { deleteToken, serverOrigin } from './credentials.mjs';

try {
  const origin = serverOrigin();
  if (deleteToken(origin)) {
    console.log(
      `Signed out of Tano (${origin}). Start Claude Code again to close the Tano connection. Run /tano:login to sign in again.`,
    );
  } else {
    console.log(`You were not signed in to Tano (${origin}).`);
  }
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error);
  console.log(`Tano sign-out did not finish: ${reason}.`);
}
process.exit(0);
