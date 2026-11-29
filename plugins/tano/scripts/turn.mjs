// What goes in a turn: the rules that keep only the Tano calls, and the cuts that keep the turn inside the server's limits.
// These functions only change data. They read no file and send nothing.

export const TANO_TOOL_PREFIX = 'mcp__plugin_tano_tano__';

// The server takes 5 MB a request; the turn is cut to stay well below it.
const MAX_BODY_BYTES = 4_500_000;
const TEXT_LIMITS = [50_000, 5_000, 500];
// The server's limits (RecordMcpTurnSchema). It refuses a turn with more messages or tool names.
const MAX_TEXT_LENGTH = 200_000;
const MAX_MESSAGES = 5_000;
const MAX_TOOL_NAMES = 500;

export const isObject = (value) => value !== null && typeof value === 'object';

// Images are dropped: they are large and the text around them says what they were.
function cleanBlock(block) {
  if (!isObject(block)) return block;
  if (block.type === 'image') return { type: 'image', omitted: true };
  if (block.type === 'tool_result' && Array.isArray(block.content)) {
    return { ...block, content: block.content.map(cleanBlock) };
  }
  return block;
}

const isTanoCall = (block) =>
  isObject(block) &&
  block.type === 'tool_use' &&
  typeof block.id === 'string' &&
  typeof block.name === 'string' &&
  block.name.startsWith(TANO_TOOL_PREFIX);

// The session file's layout is not documented, so anything it does not recognise is skipped.
export function messagesFrom(text) {
  const messages = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObject(entry) || !isObject(entry.message)) continue;
    if (entry.type !== 'user' && entry.type !== 'assistant') continue;
    const content = entry.message.content;
    if (Array.isArray(content))
      messages.push({ role: entry.type, at: entry.timestamp ?? null, content });
  }
  return messages;
}

// Keeps only the Tano tool calls and their results. Claude's thinking, its notes and every other tool are left out.
// A call or a result that is in two files is kept one time.
export function tanoMessages(messages) {
  const calls = new Set();
  const results = new Set();
  const kept = [];
  for (const message of messages) {
    const content = message.content.filter((block) => {
      if (isTanoCall(block)) {
        if (calls.has(block.id)) return false;
        calls.add(block.id);
        return true;
      }
      if (!isObject(block) || block.type !== 'tool_result') return false;
      if (!calls.has(block.tool_use_id) || results.has(block.tool_use_id))
        return false;
      results.add(block.tool_use_id);
      return true;
    });
    if (content.length > 0)
      kept.push({ ...message, content: content.map(cleanBlock) });
  }
  return kept;
}

export function toolNamesIn(messages) {
  const names = new Set();
  for (const message of messages) {
    for (const block of message.content) {
      if (isTanoCall(block)) names.add(block.name);
    }
  }
  return [...names];
}

function cutStrings(value, max) {
  if (typeof value === 'string')
    return value.length > max ? `${value.slice(0, max)}…[cut]` : value;
  if (Array.isArray(value)) return value.map((item) => cutStrings(item, max));
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, cutStrings(item, max)]),
    );
  }
  return value;
}

const fits = (turn) =>
  Buffer.byteLength(JSON.stringify(turn)) <= MAX_BODY_BYTES;

// The turn is kept inside the server's limits. Long values are cut harder until the turn fits; as a last step the messages are dropped.
export function fitted(turn) {
  const tooMany =
    turn.messages.length > MAX_MESSAGES ||
    turn.toolNames.length > MAX_TOOL_NAMES;
  const base = {
    ...turn,
    // The server cuts these texts at the same length, so nothing more is lost here.
    prompt: turn.prompt.slice(0, MAX_TEXT_LENGTH),
    response: turn.response.slice(0, MAX_TEXT_LENGTH),
    messages: turn.messages.slice(0, MAX_MESSAGES),
    toolNames: turn.toolNames.slice(0, MAX_TOOL_NAMES),
    truncated: tooMany,
  };
  if (fits(base)) return base;
  for (const max of TEXT_LIMITS) {
    const cut = {
      ...base,
      messages: cutStrings(base.messages, max),
      truncated: true,
    };
    if (fits(cut)) return cut;
  }
  return { ...base, messages: [], truncated: true };
}
