// The MCP headersHelper. With no plugin token it adds nothing, so a token Claude Code got by itself is refused.
import { pluginHeaders, readToken, serverOrigin } from './credentials.mjs';

let headers = {};
try {
  const token = readToken(serverOrigin(process.env.CLAUDE_CODE_MCP_SERVER_URL));
  if (token) headers = pluginHeaders(token);
} catch {
  // An error gives no headers, as if there were no token.
}
process.stdout.write(JSON.stringify(headers));
