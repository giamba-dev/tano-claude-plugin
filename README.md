# The Tano plugin for Claude Code

With this plugin, you ask Claude Code about your brands in Tano. You sign in once in the browser, and the plugin keeps the key.

**The plugin records each question that uses Tano.** It sends Tano the question, each Tano tool call with its result, and Claude's answer. It sends nothing for a question that does not use Tano. [`plugins/tano/README.md`](plugins/tano/README.md) gives the details.

## Before you start

- You must be a Tano super user. Other people cannot sign in for now.
- `node` 20 or later must be on your `PATH`.

## Install

1. In Claude Code, add this repository as a plugin marketplace:
   ```
   /plugin marketplace add giamba-dev/tano-claude-plugin
   ```
2. Install the plugin:
   ```
   /plugin install tano@tano
   ```
3. Start a new Claude Code session and run `/tano:login`. Your browser opens the Tano sign-in.
4. Sign in, then select **Allow**. Go back to Claude Code.
5. Run `/mcp`. If `tano` shows "needs authentication" or "failed", select it and select **Reconnect**.

Do not select **Authenticate** in step 5. Authenticate makes Claude Code sign in by itself, and Tano refuses that key.

## Check the connection

Run `/tano:status`. It shows the Tano server, whether you are signed in and for how many more days, whether the server accepts your token, and how many turns wait to be sent. It never shows the token.

## If Tano shows as failed

If `/mcp` shows `tano` as failed after you signed in, look for a message that starts with "Tano: a Tano server was added to Claude Code by hand". Claude Code then uses that server, not the plugin's. Run the command that the message gives, then start Claude Code again.

## Sign in again

Run `/tano:login`. The key lasts 30 days. After that, Claude Code shows "Tano: you are not signed in" when a session starts.

## Sign out

Run `/tano:logout`. It deletes your token for the current Tano server from this computer. Start Claude Code again to close the Tano connection.

The server still accepts the token until it expires, or until a super user revokes it.

## Uninstall

Run this in a terminal. It removes the plugin, its marketplace, your Tano tokens in the Mac keychain, and the plugin's data folder:

```
claude plugin uninstall tano@tano; claude plugin marketplace remove tano; while security delete-generic-password -s tano-claude-plugin >/dev/null 2>&1; do :; done; rm -rf ~/.tano/claude-plugin
```

## Change the plugin

See [`AGENTS.md`](AGENTS.md).
