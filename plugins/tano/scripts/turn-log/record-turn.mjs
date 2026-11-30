// Queues each turn in which Claude used Tano: the question, each Tano tool call with its result, and Claude's answer.
// Never blocks Claude: it prints nothing, calls no network and always exits with 0.
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { dataDir, serverOrigin } from '../auth/credentials.mjs';
import { enqueue, startSender } from './queue.mjs';
import {
  fitted,
  isObject,
  messagesFrom,
  TANO_TOOL_PREFIX,
  tanoMessages,
  toolNamesIn,
} from './turn-content.mjs';

// Version 0.1 saved another layout. A state with another version is ignored.
const STATE_VERSION = 2;

async function readInput() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return JSON.parse(raw);
}

function turnsDir() {
  const dir = join(dataDir(), 'turns');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

const stateFile = (sessionId) =>
  join(turnsDir(), `${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
// The session files of the subagents that ended in this session, one on each line.
const agentsFile = (file) => file.replace(/\.json$/, '.agents');

// A state file that cannot be read counts as no state, so a damaged file never stops the next turn.
function readState(file) {
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (!isObject(state) || state.version !== STATE_VERSION) return null;
    if (typeof state.sessionId !== 'string' || !state.sessionId) return null;
    if (typeof state.prompt !== 'string') return null;
    if (typeof state.transcriptPath !== 'string') return null;
    if (!Number.isInteger(state.offset) || state.offset < 0) return null;
    if (!isObject(state.agentOffsets)) return null;
    return state;
  } catch {
    return null;
  }
}

const writeState = (file, state) =>
  writeFileSync(file, JSON.stringify({ version: STATE_VERSION, ...state }), {
    mode: 0o600,
  });

function fileSize(path) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

// Reads only the bytes that the file gained after the offset, never the whole session file.
// The text is empty when the bytes do not hold the Tano prefix, so no line is parsed for a turn without Tano.
function readFrom(path, offset) {
  if (!path) return { text: '', end: 0 };
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    // A file that got smaller was written again. Its old position means nothing.
    if (size <= offset) return { text: '', end: size };
    const buffer = Buffer.allocUnsafe(size - offset);
    let length = 0;
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, offset + length);
      if (count === 0) break;
      length += count;
    }
    const bytes = buffer.subarray(0, length);
    return {
      text: bytes.includes(TANO_TOOL_PREFIX) ? bytes.toString('utf8') : '',
      end: offset + length,
    };
  } catch {
    return { text: '', end: Math.min(offset, fileSize(path)) };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Takes the list away before it reads it, so a subagent that ends at the same time is not lost.
function takeAgentPaths(file) {
  const taken = `${agentsFile(file)}.${process.pid}`;
  try {
    renameSync(agentsFile(file), taken);
  } catch {
    return [];
  }
  const paths = new Set();
  try {
    for (const line of readFileSync(taken, 'utf8').split('\n')) {
      try {
        const { path } = JSON.parse(line);
        if (typeof path === 'string' && path) paths.add(path);
      } catch {
        // A line that cannot be read is skipped.
      }
    }
  } finally {
    rmSync(taken, { force: true });
  }
  return [...paths];
}

// Queues what the session gained since the saved position, if it used Tano. A turn with no Tano tool call is never queued.
// Returns the new positions in the session file and in each subagent's file.
function flush(file, state, response) {
  const main = readFrom(state.transcriptPath, state.offset);
  const found = messagesFrom(main.text);
  const agentOffsets = { ...state.agentOffsets };
  for (const path of takeAgentPaths(file)) {
    const from = Number.isInteger(agentOffsets[path]) ? agentOffsets[path] : 0;
    const part = readFrom(path, from);
    found.push(...messagesFrom(part.text));
    agentOffsets[path] = part.end;
  }
  const messages = tanoMessages(found);
  if (messages.length > 0) {
    enqueue(
      serverOrigin(),
      fitted({
        claudeSessionId: state.sessionId,
        // The server saves a turn with the same id one time, so a resend adds no second row.
        clientTurnId: randomUUID(),
        prompt: state.prompt,
        response: typeof response === 'string' ? response : '',
        messages,
        toolNames: toolNamesIn(messages),
        truncated: false,
      }),
    );
  }
  return { offset: main.end, agentOffsets };
}

// UserPromptSubmit. A turn the person stopped never reaches Stop, so it is queued when the next prompt arrives.
function onPrompt(input, file) {
  const transcriptPath =
    typeof input.transcript_path === 'string' ? input.transcript_path : '';
  const previous = readState(file);
  let offset = fileSize(transcriptPath);
  let agentOffsets = {};
  try {
    if (previous) {
      const flushed = flush(file, previous, '');
      agentOffsets = flushed.agentOffsets;
      if (previous.transcriptPath === transcriptPath) offset = flushed.offset;
    } else {
      takeAgentPaths(file);
    }
  } catch {
    // The new question must be saved even when the old turn cannot be queued.
  }
  writeState(file, {
    sessionId: input.session_id,
    transcriptPath,
    prompt: typeof input.prompt === 'string' ? input.prompt : '',
    offset,
    agentOffsets,
  });
}

// Stop. The state stays with the new position: if another Stop hook makes Claude go on, the next Stop queues the rest.
function onStop(input, file) {
  const previous = readState(file);
  if (!previous) return;
  const flushed = flush(file, previous, input.last_assistant_message);
  writeState(file, { ...previous, ...flushed });
}

// SubagentStop. A subagent writes its steps to its own file, which the next flush reads.
function onSubagentStop(input, file) {
  const path = input.agent_transcript_path;
  if (typeof path !== 'string' || !path) return;
  appendFileSync(agentsFile(file), `${JSON.stringify({ path })}\n`, {
    mode: 0o600,
  });
}

// SessionEnd. A turn that the person stopped before they closed the session is queued now.
function onSessionEnd(file) {
  const previous = readState(file);
  try {
    if (previous) flush(file, previous, '');
  } finally {
    rmSync(file, { force: true });
    rmSync(agentsFile(file), { force: true });
  }
}

async function main() {
  const event = process.argv[2];
  const input = await readInput();
  // With no session id there is nothing to keep the turn under, and the server refuses the turn.
  if (!isObject(input) || typeof input.session_id !== 'string') return;
  if (!input.session_id.trim()) return;
  const file = stateFile(input.session_id);
  if (event === 'prompt') onPrompt(input, file);
  if (event === 'stop') onStop(input, file);
  if (event === 'subagent-stop') onSubagentStop(input, file);
  if (event === 'session-end') onSessionEnd(file);
  // 'session-start' does nothing here. It only starts the sender below.
}

try {
  await main();
} catch {
  // A hook failure must never reach the person's session.
}
// Every hook starts a sender, so a turn that an earlier sender kept is tried again.
if (process.argv[2] !== 'subagent-stop') startSender();
process.exit(0);
