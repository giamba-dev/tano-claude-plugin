# The Tano plugin for Claude Code

The plugin signs a person in to the Tano MCP server, connects Claude Code to it, and records each turn that uses Tano. The server side is in [`Tano-AI-Agents/influencer-marketing-agent`](https://github.com/Tano-AI-Agents/influencer-marketing-agent):

| Server part | Guide |
|---|---|
| The sign-in (OAuth) | `server/src/mcp-oauth/AGENTS.md` |
| `POST /mcp` and the rule that a user token works only from this plugin | `server/src/tano-mcp/AGENTS.md` |
| `POST /mcp/turns` and the Claude Conversations page | `server/src/mcp-turn-log/AGENTS.md` |
| User tokens and who may hold one | `server/src/brand-access/AGENTS.md` |

## Layout

| Path | What it is |
|---|---|
| `.claude-plugin/marketplace.json` | The marketplace `tano`. It lists one plugin, `tano`, at `./plugins/tano` |
| `plugins/tano/` | The plugin. Its `README.md` says what each file does |
| `test/plugin.test.mjs` | Runs the plugin's scripts against a stand-in Tano server |

## The contract with the server

Change these only together with the server.

| What | Plugin | Server |
|---|---|---|
| The `X-Tano-Plugin` header, with the plugin version | `pluginHeaders` in `scripts/auth/credentials.mjs`. `scripts/mcp/relay.mjs` adds it to each MCP request, and the sender adds it to `POST /mcp/turns` | `tano-plugin-client.ts` refuses a user token without it, with 403 |
| The turn | `flush` in `scripts/turn-log/record-turn.mjs`. Each turn has a random `clientTurnId`, so the server saves a resent turn one time | `RecordMcpTurnSchema`. It cuts each text at 200,000 characters and takes at most 5,000 messages and 500 tool names |
| The answers to `POST /mcp/turns` | `sendOnce` in `scripts/turn-log/queue.mjs`: 2xx deletes the turn, 401 keeps it, 408, 429, 5xx and no answer try again, any other 4xx deletes it | — |
| The body size | The hook cuts a turn to 4.5 MB | The server accepts 5 MB |
| The Tano tool names | `TANO_TOOL_PREFIX` in `scripts/turn-log/turn-content.mjs` is `mcp__plugin_tano_tano__` | — |
| The sign-in | `scripts/auth/login.mjs`: OAuth 2.1, PKCE `S256`, a loopback redirect address | `isAllowedRedirectUri` accepts loopback addresses only |
| The token | A `tano_user_` token for 30 days, with no refresh token | `POST /oauth/token` |

- **The tool prefix comes from two names**: the plugin name `tano` in `plugin.json` and the server name `tano` in `.mcp.json`. If you rename either one, the prefix changes and the hook sends nothing.
- **People keep old versions.** An installed plugin changes only when the person updates it. So the server must accept every plugin version that is still in use. The server can read the version from the `X-Tano-Plugin` header.
- **Claude Code never talks to the Tano server itself.** The MCP server in `.mcp.json` is `scripts/mcp/relay.mjs`, a local stdio process that adds the plugin's token and header to each request. So Claude Code never offers its own **Authenticate**, and a sign-in needs no reconnect: the relay sends `notifications/tools/list_changed` when the token changes.

## Make a change

1. Change the plugin.
2. Increase `version` in `plugins/tano/.claude-plugin/plugin.json`. Claude Code installs a new copy only when the version changes.
3. Run `npm test`. It needs Node 20 or later and installs nothing. On macOS, it writes a key for a `127.0.0.1` address to your keychain and deletes it at the end.
4. To try your copy in Claude Code, add your folder as a marketplace: `/plugin marketplace add /path/to/tano-claude-plugin`. To use a local server, start Claude Code with `TANO_SERVER_URL=http://localhost:3001`.

## Rules

- A hook must never block or fail the person's session. Catch every error and exit with 0.
- A hook must not call the network or wait. It writes the turn to the queue and starts the sender as a separate process. A hook never opens the browser: the sign-in starts only from `/tano:login`.
- The turn hooks must print nothing. Claude Code adds the output of some hooks to Claude's context.
- Never print or log a token.
- Never change Claude Code's own settings. When a setting stops the plugin, warn the person and give the command that fixes it (`scripts/checks/hand-added-server.mjs`).
- Claude Code's session file has no documented layout. Skip any line that you do not recognise.
- Send nothing about a turn that did not use Tano.
- Write prose in ASD-STE100 Simplified Technical English, as in the server repository.
