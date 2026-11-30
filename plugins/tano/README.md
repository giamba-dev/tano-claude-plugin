# The Tano plugin for Claude Code

The plugin connects Claude Code to the Tano MCP server at `https://tano-server.fly.dev/mcp`. You sign in once in the browser and the plugin keeps the token.

**When Claude uses Tano, the plugin sends that question to Tano.** For each such turn it sends three things:

1. What you asked
2. Each Tano tool call and what Tano returned
3. What Claude answered

A turn with no Tano tool call is never sent. Claude's thinking, its notes and every other tool (shell commands, file reads and edits) are never sent. Nothing is redacted, so anything you type in a question that uses Tano is stored.

**Tano works only through this plugin.** The server refuses a user token that comes from claude.ai, from Claude Code with no plugin, or from any other client.

Only Tano staff (super users) can sign in for now. See [`server/src/brand-access/AGENTS.md`](https://github.com/Tano-AI-Agents/influencer-marketing-agent/blob/main/server/src/brand-access/AGENTS.md), "Only Tano staff may use a token, for now".

## Install

1. Add this repository as a plugin marketplace:
   ```
   /plugin marketplace add giamba-dev/tano-claude-plugin
   ```
2. Install the plugin:
   ```
   /plugin install tano@tano
   ```
3. Start a new Claude Code session and run `/tano:login`. Your browser opens the Tano sign-in.
4. Sign in, then select **Allow**. Go back to Claude Code. The Tano tools are ready in a few seconds. You do not need `/mcp`.

To sign in again, run `/tano:login`. The plugin needs `node` on your `PATH`.

## What is in the plugin

```
plugins/tano/
├── .claude-plugin/
│   └── plugin.json              The plugin name and version
├── .mcp.json                    The Tano MCP server: starts scripts/mcp/relay.mjs
├── commands/                    The slash commands
│   ├── login.md                 /tano:login
│   ├── logout.md                /tano:logout
│   └── status.md                /tano:status
├── hooks/
│   └── hooks.json               The hooks (see "The hooks")
└── scripts/
    ├── auth/                    Sign in, sign out, and keep the token
    │   ├── login.mjs
    │   ├── logout.mjs
    │   └── credentials.mjs
    ├── mcp/                     The connection between Claude Code and the Tano server
    │   └── relay.mjs
    ├── turn-log/                Records each turn that used Tano, and sends it to Tano
    │   ├── record-turn.mjs
    │   ├── turn-content.mjs
    │   ├── queue.mjs
    │   └── send-queue.mjs
    ├── checks/                  Finds problems in the setup
    │   ├── status.mjs
    │   ├── hand-added-server.mjs
    │   └── claude-settings.mjs
    └── shared/
        └── lock.mjs
```

Claude Code finds `.claude-plugin/`, `.mcp.json`, `commands/` and `hooks/` by their names. Do not move them.

| File | What it does |
|---|---|
| **Sign in and sign out** | |
| `scripts/auth/login.mjs` | The browser sign-in, from `/tano:login`. At session start it only checks for a valid token |
| `scripts/auth/logout.mjs` | Deletes the token for the current server from this computer, from `/tano:logout` |
| `scripts/auth/credentials.mjs` | Stores the token in the macOS keychain (service `tano-claude-plugin`), or in a file only you can read on other systems. Also gives the server address, the `X-Tano-Plugin` header and the data folder to the other scripts |
| **The connection** | |
| `scripts/mcp/relay.mjs` | The MCP server that `.mcp.json` starts as a local process (stdio). Passes each MCP request to the Tano server with the stored token and the `X-Tano-Plugin` header. It reads the token at each request, and tells Claude Code to read the tool list again when you sign in or out, so you never reconnect |
| **The turn log** | |
| `scripts/turn-log/record-turn.mjs` | The turn hooks. It reads the turn from Claude Code's session file and puts it in the queue when it used Tano |
| `scripts/turn-log/turn-content.mjs` | What goes in a turn: the rules that keep only the Tano calls, and the cuts that keep a turn inside the server's limits |
| `scripts/turn-log/queue.mjs` | The queue of turns that wait to be sent, and the rules to send them |
| `scripts/turn-log/send-queue.mjs` | The sender. A hook starts it as a separate process |
| **The checks** | |
| `scripts/checks/status.mjs` | `/tano:status`. Says whether the plugin is signed in, and whether the server accepts its token |
| `scripts/checks/hand-added-server.mjs` | At session start, warns when a Tano server was added to Claude Code by hand, and gives the command that removes it |
| `scripts/checks/claude-settings.mjs` | Reads Claude Code's settings to find a Tano server that was added by hand. It never changes them |
| **Shared** | |
| `scripts/shared/lock.mjs` | A lock file, so that one sender and one sign-in run at a time |

## The hooks

| Hook | What it does |
|---|---|
| `SessionStart` | Shows "Tano: you are not signed in. Run /tano:login" when there is no valid token. It never opens the browser. Also starts the sender, so a turn that waits in the queue is sent, and warns when a Tano server was added to Claude Code by hand |
| `UserPromptSubmit` | Queues the previous turn if you stopped it with Esc and it used Tano. Then saves your question and the size of the session file |
| `Stop` | Reads what the session file gained since your question. If Claude called a Tano tool, it queues the question, each Tano tool call with its result, and Claude's answer |
| `SubagentStop` | Saves the path of the subagent's session file, so the Tano calls that a subagent made are in the turn too |
| `SessionEnd` | Queues the turn if you stopped it with Esc and then closed the session |

A hook only writes the turn to a queue, `outbox/` in the plugin's data folder, `~/.tano/claude-plugin`. A separate process sends the queue to `POST /mcp/turns`:

- If the server does not answer, the sender tries again after 2, 10 and 30 seconds. Then the turn stays in the queue, and the next hook starts a sender again.
- If you are not signed in, the turn waits until you sign in again.
- A turn waits at most 7 days, and the queue holds at most 20 MB.
- Each turn has an id, so the server saves a turn one time even when it arrives two times.

A hook never blocks or fails your session. The design is in [`server/src/mcp-turn-log/AGENTS.md`](https://github.com/Tano-AI-Agents/influencer-marketing-agent/blob/main/server/src/mcp-turn-log/AGENTS.md).

## What happens when you sign in

| Step | Who | What |
|---|---|---|
| 1 | `scripts/auth/login.mjs` | Reads the server's OAuth metadata and registers itself at `/oauth/register` |
| 2 | `scripts/auth/login.mjs` | Opens `/oauth/authorize` in the browser and listens on a local port for the answer |
| 3 | Tano web | Signs you in at `/login`, then shows the consent page at `/oauth/mcp/authorize` |
| 4 | Tano server | Writes a one-time code and sends the browser back to the local port |
| 5 | `scripts/auth/login.mjs` | Exchanges the code at `/oauth/token` for a user token and stores it |

The token lasts 30 days. After that, the next session says that you are not signed in. A super user can revoke a token at any time with `DELETE /users/:userId/access-tokens/:tokenId`.

## Use a local server

Start Claude Code with the server's address in `TANO_SERVER_URL`. The plugin keeps a separate token for each address.

```
TANO_SERVER_URL=http://localhost:3001 claude
```

The sign-in design is in [`server/src/mcp-oauth/AGENTS.md`](https://github.com/Tano-AI-Agents/influencer-marketing-agent/blob/main/server/src/mcp-oauth/AGENTS.md).
