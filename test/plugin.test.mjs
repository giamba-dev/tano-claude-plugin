import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scripts = fileURLToPath(new URL('../plugins/tano/scripts/', import.meta.url));
const { version } = JSON.parse(
  readFileSync(new URL('../plugins/tano/.claude-plugin/plugin.json', import.meta.url), 'utf8'),
);
const TANO_TOOL = 'mcp__plugin_tano_tano__list_creators';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const tanoCall = (id, name = TANO_TOOL) => ({
  type: 'assistant',
  timestamp: 't1',
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] },
});
const tanoResult = (id, content = 'ok') => ({
  type: 'user',
  timestamp: 't2',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});

describe('the Tano plugin', () => {
  const received = [];
  const signIn = {};
  // The stand-in server answers the next turns with these statuses, then with 201.
  const answers = [];
  let work;
  let origin;
  let server;
  let env;
  let outbox;

  const runScript = (file, args, input, extraEnv = {}) =>
    new Promise((resolve) => {
      const child = spawn('node', [join(scripts, file), ...args], {
        env: { ...env, ...extraEnv },
      });
      let stdout = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.on('close', (code) => resolve({ code, stdout }));
      child.stdin.end(input ?? '');
    });

  // One Claude Code session: its own session file and hook input, as Claude Code passes them.
  const session = (sessionId) => {
    const transcript = join(work, `${sessionId}.jsonl`);
    writeFileSync(transcript, '');
    return {
      transcript,
      line: (entry) => appendFileSync(transcript, `${JSON.stringify(entry)}\n`),
      hook: (event, input, extraEnv) =>
        runScript(
          'turn-log/record-turn.mjs',
          [event],
          JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: '/tmp/project', ...input }),
          extraEnv,
        ),
    };
  };

  // Claude Code's side of the relay: it writes MCP messages to the relay and reads what the relay writes back.
  const startRelay = () => {
    const child = spawn('node', [join(scripts, 'mcp/relay.mjs')], { env });
    const messages = [];
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end !== -1; end = buffer.indexOf('\n')) {
        messages.push(JSON.parse(buffer.slice(0, end)));
        buffer = buffer.slice(end + 1);
      }
    });
    const take = async (match, what) => {
      await waitFor(what, () => messages.some(match));
      return messages.splice(messages.findIndex(match), 1)[0];
    };
    let nextId = 1;
    return {
      request: (method, params = {}) => {
        const id = nextId++;
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        return take((message) => message.id === id, `the answer to ${method}`);
      },
      notification: (method) => take((message) => message.method === method, `the notification ${method}`),
      output: () => JSON.stringify(messages),
      stop: () => new Promise((resolve) => {
        child.on('close', resolve);
        child.stdin.end();
      }),
    };
  };

  const sentFor = (sessionId) => received.filter((turn) => turn.body.claudeSessionId === sessionId);
  const queuedFiles = () => (existsSync(outbox) ? readdirSync(outbox).filter((name) => name.endsWith('.json')) : []);

  const waitFor = async (what, check, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await check()) return;
      await sleep(25);
    }
    assert.fail(`${what} did not happen in ${ms} ms`);
  };
  // A hook only queues the turn. The sender, a separate process, sends it.
  const sent = async (sessionId, count = 1) => {
    await waitFor(`${count} turn(s) of ${sessionId}`, () => sentFor(sessionId).length >= count);
    await senderDone();
    return sentFor(sessionId);
  };
  const senderDone = () =>
    waitFor('the sender to end', () => queuedFiles().length === 0 && !existsSync(join(outbox, '.sending')));

  before(async () => {
    work = mkdtempSync(join(tmpdir(), 'tano-plugin-test-'));
    outbox = join(work, 'data', 'outbox');
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        const url = new URL(request.url, origin);
        const json = (status, value) =>
          response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
        if (url.pathname === '/.well-known/oauth-authorization-server') {
          json(200, {
            authorization_endpoint: `${origin}/oauth/authorize`,
            token_endpoint: `${origin}/oauth/token`,
            registration_endpoint: `${origin}/oauth/register`,
          });
          return;
        }
        if (url.pathname === '/oauth/register') {
          signIn.registrations = (signIn.registrations ?? 0) + 1;
          signIn.redirectUri = JSON.parse(body).redirect_uris[0];
          json(201, { client_id: 'client-1' });
          return;
        }
        if (url.pathname === '/oauth/authorize') {
          signIn.challenge = url.searchParams.get('code_challenge');
          const back = new URL(url.searchParams.get('redirect_uri'));
          back.searchParams.set('code', 'code-1');
          back.searchParams.set('state', url.searchParams.get('state'));
          response.writeHead(302, { Location: back.toString() }).end();
          return;
        }
        if (url.pathname === '/oauth/token') {
          const form = new URLSearchParams(body);
          const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (form.get('code') !== 'code-1' || challenge !== signIn.challenge) {
            json(400, { error: 'invalid_grant', error_description: 'The code is not valid.' });
            return;
          }
          json(200, { access_token: signIn.token, token_type: 'Bearer', expires_in: 3600 });
          return;
        }
        // The MCP connection: like the real server, it refuses a token with no plugin header, or one that was revoked.
        if (url.pathname === '/mcp') {
          const token = request.headers.authorization ?? '';
          if (!token.startsWith('Bearer tano_user_') || token.endsWith('revoked') || !request.headers['x-tano-plugin']) {
            json(401, { message: 'This token is not valid, it expired, or it was revoked.' });
            return;
          }
          const { id, method, params } = JSON.parse(body);
          const results = {
            initialize: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tano-brand' } },
            'tools/list': { tools: [{ name: 'list_my_brands' }, { name: 'list_creators' }] },
            'tools/call': { content: [{ type: 'text', text: `${params?.name} answered` }] },
          };
          json(200, { jsonrpc: '2.0', id, result: results[method] });
          return;
        }
        const status = answers.shift() ?? 201;
        if (status === 201) {
          received.push({
            path: request.url,
            authorization: request.headers.authorization,
            plugin: request.headers['x-tano-plugin'],
            body: JSON.parse(body),
          });
        }
        json(status, {});
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;
    // Stands in for the browser: it follows the sign-in address to the plugin's loopback port.
    const bin = join(work, 'bin');
    mkdirSync(bin);
    for (const name of ['open', 'xdg-open']) {
      writeFileSync(join(bin, name), '#!/usr/bin/env node\nawait fetch(process.argv[2]).catch(() => {});\n');
      chmodSync(join(bin, name), 0o755);
    }
    mkdirSync(join(work, 'claude-config'));
    env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      TANO_PLUGIN_DATA: join(work, 'data'),
      TANO_SERVER_URL: origin,
    };

    process.env.TANO_PLUGIN_DATA = env.TANO_PLUGIN_DATA;
    const { saveToken } = await import(join(scripts, 'auth/credentials.mjs'));
    saveToken(origin, 'tano_user_test', 3600);
  });

  after(() => {
    server.close();
    if (process.platform === 'darwin') {
      execFileSync('security', ['delete-generic-password', '-s', 'tano-claude-plugin', '-a', origin], {
        stdio: 'ignore',
      });
    }
    rmSync(work, { recursive: true, force: true });
  });

  it('gives Claude the Tano tools as soon as the person signs in, with no reconnect, and takes them away at sign-out', async () => {
    const { saveToken, deleteToken } = await import(join(scripts, 'auth/credentials.mjs'));
    deleteToken(origin);
    const relay = startRelay();

    const start = await relay.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(start.result.capabilities.tools.listChanged, true, 'the connection never fails, and the tool list can change');
    assert.deepEqual((await relay.request('tools/list')).result, { tools: [] });
    const notSignedIn = await relay.request('tools/call', { name: 'list_my_brands', arguments: {} });
    assert.equal(notSignedIn.result.isError, true);
    assert.match(notSignedIn.result.content[0].text, /Run \/tano:login/);

    saveToken(origin, 'tano_user_test', 3600);
    await relay.notification('notifications/tools/list_changed');
    const tools = await relay.request('tools/list');
    assert.deepEqual(tools.result.tools.map((tool) => tool.name), ['list_my_brands', 'list_creators']);
    // The stand-in server answers only with the token and the X-Tano-Plugin header.
    const called = await relay.request('tools/call', { name: 'list_my_brands', arguments: {} });
    assert.deepEqual(called.result, { content: [{ type: 'text', text: 'list_my_brands answered' }] });

    deleteToken(origin);
    await relay.notification('notifications/tools/list_changed');
    assert.deepEqual((await relay.request('tools/list')).result, { tools: [] });
    assert.ok(!relay.output().includes('tano_user_'), 'the token is never written to Claude');
    await relay.stop();
    saveToken(origin, 'tano_user_test', 3600);
  });

  it('tells Claude to sign in again when Tano refuses the token', async () => {
    const { saveToken } = await import(join(scripts, 'auth/credentials.mjs'));
    saveToken(origin, 'tano_user_revoked', 3600);
    const relay = startRelay();

    const called = await relay.request('tools/call', { name: 'list_my_brands', arguments: {} });

    assert.equal(called.result.isError, true);
    assert.match(called.result.content[0].text, /refused your sign-in.*Run \/tano:login/);
    assert.ok(!relay.output().includes('tano_user_'), 'the token is never written to Claude');
    await relay.stop();
    saveToken(origin, 'tano_user_test', 3600);
  });

  it('sends the question, only the Tano calls with their results, and the answer', async () => {
    const { line, hook } = session('tano-turn');
    line({ type: 'assistant', timestamp: 't0', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'old', name: TANO_TOOL, input: {} }] } });
    const prompt = await hook('prompt', { prompt: 'How many creators posted?' });
    line({ type: 'user', timestamp: 't1', message: { role: 'user', content: 'How many creators posted?' } });
    line({
      type: 'assistant',
      timestamp: 't2',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'secret thinking', signature: 'xyz' },
          { type: 'text', text: 'Let me check.' },
          { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'cat ~/.ssh/id_rsa' } },
          { type: 'tool_use', id: 'tano-1', name: TANO_TOOL, input: { organizationId: 'org1' } },
        ],
      },
    });
    line({
      type: 'user',
      timestamp: 't3',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'bash-1', content: 'PRIVATE KEY' },
          {
            type: 'tool_result',
            tool_use_id: 'tano-1',
            content: [
              { type: 'text', text: '{"total":12}' },
              { type: 'image', source: { data: 'AAAA' } },
            ],
          },
        ],
      },
    });
    line({ type: 'assistant', timestamp: 't4', message: { role: 'assistant', content: [{ type: 'text', text: 'Twelve.' }] } });

    const stop = await hook('stop', { last_assistant_message: 'Twelve creators posted.' });

    assert.equal(prompt.stdout, '', 'the output of the prompt hook would go into the context of Claude');
    assert.equal(stop.code, 0);
    assert.equal(stop.stdout, '');
    const [turn, ...others] = await sent('tano-turn');
    assert.equal(others.length, 0);
    assert.equal(turn.path, '/mcp/turns');
    assert.equal(turn.authorization, 'Bearer tano_user_test');
    assert.equal(turn.plugin, version);
    const { clientTurnId, ...body } = turn.body;
    assert.match(clientTurnId, UUID);
    assert.deepEqual(body, {
      claudeSessionId: 'tano-turn',
      prompt: 'How many creators posted?',
      response: 'Twelve creators posted.',
      messages: [
        {
          role: 'assistant',
          at: 't2',
          content: [{ type: 'tool_use', id: 'tano-1', name: TANO_TOOL, input: { organizationId: 'org1' } }],
        },
        {
          role: 'user',
          at: 't3',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tano-1',
              content: [{ type: 'text', text: '{"total":12}' }, { type: 'image', omitted: true }],
            },
          ],
        },
      ],
      toolNames: [TANO_TOOL],
      truncated: false,
    });
  });

  it('sends nothing for a turn with no Tano call', async () => {
    const { line, hook } = session('other-turn');
    await hook('prompt', { prompt: 'Fix my code' });
    line({
      type: 'assistant',
      timestamp: 't1',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'edit-1', name: 'Edit', input: { file_path: '/a.ts' } }] },
    });
    line({
      type: 'user',
      timestamp: 't2',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit-1', content: 'ok' }] },
    });

    const stop = await hook('stop', { last_assistant_message: 'Fixed it.' });

    assert.equal(stop.code, 0);
    assert.deepEqual(queuedFiles(), []);
    assert.equal(sentFor('other-turn').length, 0);
  });

  it('skips session-file lines that it does not recognise and still sends the turn', async () => {
    const { line, hook, transcript } = session('odd-lines-turn');
    await hook('prompt', { prompt: 'Show my brands' });
    appendFileSync(transcript, 'not json\nnull\n42\n"text"\n');
    line({ type: 'user', message: 'not an object' });
    line({
      type: 'assistant',
      timestamp: 't1',
      message: { role: 'assistant', content: [null, 'text', { type: 'tool_use', id: 'tano-3', name: TANO_TOOL, input: {} }] },
    });

    const stop = await hook('stop', { last_assistant_message: 'Done.' });

    assert.equal(stop.code, 0);
    const [turn] = await sent('odd-lines-turn');
    assert.deepEqual(turn.body.toolNames, [TANO_TOOL]);
  });

  it('cuts a turn that is too large and says so', async () => {
    const { line, hook } = session('large-turn');
    await hook('prompt', { prompt: 'Export all' });
    line(tanoCall('tano-4'));
    line(tanoResult('tano-4', 'x'.repeat(6_000_000)));

    await hook('stop', { last_assistant_message: 'Here it is.' });

    const [turn] = await sent('large-turn');
    assert.equal(turn.body.truncated, true);
    assert.equal(turn.body.messages.length, 2);
    assert.ok(JSON.stringify(turn.body).length < 4_500_000);
  });

  it('saves the new question when the saved state is damaged, and exits with 0 for bad input', async () => {
    const { line, hook } = session('damaged-state');
    await hook('prompt', { prompt: 'First' });
    writeFileSync(join(work, 'data', 'turns', 'damaged-state.json'), '{not json');
    await hook('prompt', { prompt: 'Second' });
    line(tanoCall('tano-5'));
    await hook('stop', { last_assistant_message: 'Done.' });

    const [turn] = await sent('damaged-state');
    assert.equal(turn.body.prompt, 'Second');
    for (const input of ['{not json', 'null', '{}']) {
      const { code, stdout } = await runScript('turn-log/record-turn.mjs', ['stop'], input);
      assert.equal(code, 0);
      assert.equal(stdout, '');
    }
  });

  it('sends a turn stopped with Esc at the next question, with no answer', async () => {
    const { line, hook } = session('stopped-turn');
    await hook('prompt', { prompt: 'List my brands' });
    line(tanoCall('tano-2', 'mcp__plugin_tano_tano__list_my_brands'));

    const next = await hook('prompt', { prompt: 'Never mind' });

    assert.equal(next.code, 0);
    const [turn] = await sent('stopped-turn');
    assert.equal(turn.body.prompt, 'List my brands');
    assert.equal(turn.body.response, '');
    assert.deepEqual(turn.body.toolNames, ['mcp__plugin_tano_tano__list_my_brands']);
  });

  it('sends a turn stopped with Esc when the session ends', async () => {
    const { line, hook } = session('closed-turn');
    await hook('prompt', { prompt: 'List my brands' });
    line(tanoCall('tano-6'));

    await hook('session-end', { reason: 'exit' });

    const [turn] = await sent('closed-turn');
    assert.equal(turn.body.prompt, 'List my brands');
    assert.equal(turn.body.response, '');
    assert.equal(existsSync(join(work, 'data', 'turns', 'closed-turn.json')), false);
  });

  it('sends the Tano calls that a subagent made, one time each', async () => {
    const { line, hook } = session('subagent-turn');
    const agent = session('subagent-turn-agent-1');
    await hook('prompt', { prompt: 'Research my creators' });
    line({ type: 'assistant', timestamp: 't1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'task-1', name: 'Agent', input: {} }] } });
    agent.line(tanoCall('tano-8'));
    agent.line(tanoResult('tano-8', 'from the subagent'));
    await hook('subagent-stop', { agent_id: 'agent-1', agent_transcript_path: agent.transcript });
    await hook('stop', { last_assistant_message: 'Researched.' });

    const [turn] = await sent('subagent-turn');
    assert.equal(turn.body.response, 'Researched.');
    assert.deepEqual(
      turn.body.messages.flatMap((message) => message.content.map((block) => block.tool_use_id ?? block.id)),
      ['tano-8', 'tano-8'],
    );

    // The subagent goes on in the next turn: only its new call is sent.
    await hook('prompt', { prompt: 'One more' });
    agent.line(tanoCall('tano-9'));
    await hook('subagent-stop', { agent_id: 'agent-1', agent_transcript_path: agent.transcript });
    await hook('stop', { last_assistant_message: 'More.' });

    const [, second] = await sent('subagent-turn', 2);
    assert.deepEqual(second.body.messages.map((message) => message.content[0].id), ['tano-9']);
  });

  it('sends the rest of a turn when another Stop hook made Claude go on', async () => {
    const { line, hook } = session('continued-turn');
    await hook('prompt', { prompt: 'Check twice' });
    line(tanoCall('tano-10'));
    await hook('stop', { last_assistant_message: 'First part.' });
    line(tanoCall('tano-11'));
    await hook('stop', { last_assistant_message: 'Second part.', stop_hook_active: true });

    const [first, second, ...others] = await sent('continued-turn', 2);
    assert.equal(others.length, 0);
    assert.deepEqual([first.body.prompt, second.body.prompt], ['Check twice', 'Check twice']);
    assert.deepEqual([first.body.response, second.body.response], ['First part.', 'Second part.']);
    assert.deepEqual(second.body.messages.map((message) => message.content[0].id), ['tano-11']);
    assert.notEqual(first.body.clientTurnId, second.body.clientTurnId);
  });

  it('sends a turn again, with the same id, when the server fails', async () => {
    const { line, hook } = session('resent-turn');
    await hook('prompt', { prompt: 'Try me' });
    line(tanoCall('tano-12'));
    answers.push(503);

    const stop = await hook('stop', { last_assistant_message: 'Tried.' });

    assert.equal(stop.code, 0);
    const turns = await sent('resent-turn');
    assert.equal(turns.length, 1);
    assert.match(turns[0].body.clientTurnId, UUID);
  });

  it('deletes a turn that the server will never take', async () => {
    const { line, hook } = session('refused-turn');
    await hook('prompt', { prompt: 'Refuse me' });
    line(tanoCall('tano-13'));
    answers.push(403);

    await hook('stop', { last_assistant_message: 'Refused.' });

    await senderDone();
    assert.equal(sentFor('refused-turn').length, 0);
  });

  it('keeps a turn until the person signs in again, and sends it only to its own server', async () => {
    const { line, hook } = session('kept-turn');
    await hook('prompt', { prompt: 'Keep me' });
    line(tanoCall('tano-14'));
    // A sender of an earlier test can still be waiting for its turn, so each sender gets a 401.
    answers.push(401, 401, 401, 401, 401);

    await hook('stop', { last_assistant_message: 'Kept.' });

    await waitFor('the sender to end', () => !existsSync(join(outbox, '.sending')) && answers.length < 5);
    await sleep(200);
    assert.equal(queuedFiles().length, 1);
    assert.equal(JSON.parse(readFileSync(join(outbox, queuedFiles()[0]), 'utf8')).origin, origin);
    assert.equal(sentFor('kept-turn').length, 0);

    // The person signed in again. Any later hook starts the sender.
    answers.length = 0;
    await session('some-session').hook('session-start', {});
    const [turn] = await sent('kept-turn');
    assert.equal(turn.body.prompt, 'Keep me');
  });

  it('warns, with the command that removes it, about a Tano server that was added by hand', async () => {
    const config = join(work, 'claude-config');
    const project = join(work, 'project');
    const folder = join(project, 'sub folder');
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(config, '.claude.json'),
      JSON.stringify({
        mcpServers: { other: { type: 'http', url: 'https://example.com/mcp' } },
        projects: { [folder]: { mcpServers: { tano: { type: 'http', url: `${origin}/mcp` } } } },
      }),
    );
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { 'tano-old': { type: 'http', url: `${origin}/mcp` } } }));

    const { code, stdout } = await runScript('checks/hand-added-server.mjs', [], JSON.stringify({ session_id: 's', cwd: folder }), {
      CLAUDE_CONFIG_DIR: config,
    });

    assert.equal(code, 0);
    const message = JSON.parse(stdout).systemMessage;
    assert.match(message, /added to Claude Code by hand/);
    assert.ok(message.includes(`cd ${JSON.stringify(folder)} && claude mcp remove tano -s local`), message);
    assert.ok(message.includes(`cd ${project} && claude mcp remove tano-old -s project`), message);
    assert.ok(!message.includes('other'), 'a server for another address is not a problem');
  });

  it('says nothing at session start when no Tano server was added by hand', async () => {
    const config = join(work, 'empty-config');
    mkdirSync(config);
    for (const input of [JSON.stringify({ session_id: 's', cwd: work }), '{not json']) {
      const { code, stdout } = await runScript('checks/hand-added-server.mjs', [], input, { CLAUDE_CONFIG_DIR: config });
      assert.equal(code, 0);
      assert.equal(stdout, '');
    }
  });

  it('signs out: deletes the token for this server only, and says so when there is no token', async () => {
    const { saveToken, readToken } = await import(join(scripts, 'auth/credentials.mjs'));
    const otherServer = 'http://127.0.0.1:2';
    saveToken(otherServer, 'tano_user_other_server', 3600);

    const first = await runScript('auth/logout.mjs', [], '');
    const second = await runScript('auth/logout.mjs', [], '');

    assert.equal(first.code, 0);
    assert.match(first.stdout, /^Signed out of Tano/);
    assert.ok(!first.stdout.includes('tano_user_'), 'the token is never printed');
    assert.match(second.stdout, /^You were not signed in to Tano/);
    assert.equal(readToken(origin), null);
    assert.equal(readToken(otherServer), 'tano_user_other_server', 'the token of another server stays');
    const { deleteToken } = await import(join(scripts, 'auth/credentials.mjs'));
    deleteToken(otherServer);
    // The tests after this one need the person to be signed in.
    saveToken(origin, 'tano_user_test', 3600);
  });

  it('shows that the plugin is signed in and connected, with no token in the output', async () => {
    const config = join(work, 'status-config');
    mkdirSync(config, { recursive: true });

    const { code, stdout } = await runScript('checks/status.mjs', [], '', { CLAUDE_CONFIG_DIR: config });

    assert.equal(code, 0);
    assert.match(stdout, new RegExp(`^Tano plugin ${version.replaceAll('.', '\\.')}$`, 'm'));
    assert.match(stdout, new RegExp(`^Server: +${origin}$`, 'm'));
    assert.match(stdout, /^Signed in: +yes, until \d{4}-\d{2}-\d{2} \(0 days left\)$/m);
    assert.match(stdout, /^Connection: +OK, the server accepts your token \(2 Tano tools\)$/m);
    assert.match(stdout, /^Queue: +/m);
    assert.ok(!stdout.includes('tano_user_'), 'the token is never printed');
  });

  it('says what is wrong: a refused token, no sign-in, or a server that does not answer', async () => {
    const config = join(work, 'status-config');
    mkdirSync(config, { recursive: true });
    const { saveToken } = await import(join(scripts, 'auth/credentials.mjs'));
    saveToken(origin, 'tano_user_revoked', 3600);

    const refused = await runScript('checks/status.mjs', [], '', { CLAUDE_CONFIG_DIR: config });
    const away = await runScript('checks/status.mjs', [], '', { CLAUDE_CONFIG_DIR: config, TANO_SERVER_URL: 'http://127.0.0.1:1' });

    assert.match(refused.stdout, /^Connection: +the server refused your token\. Run \/tano:login$/m);
    assert.ok(!refused.stdout.includes('tano_user_'), 'the token is never printed');
    assert.match(away.stdout, /^Signed in: +no\. Run \/tano:login$/m);
    assert.match(away.stdout, /^Connection: +the server did not answer\./m);
    assert.equal(away.code, 0);
    // The tests after this one need a valid token.
    saveToken(origin, 'tano_user_test', 3600);
  });

  it('says why the sign-in did not finish when the server has no sign-in, and exits with 0', async () => {
    const { code, stdout } = await runScript('auth/login.mjs', ['--force'], '', {
      TANO_SERVER_URL: 'http://127.0.0.1:1',
    });

    assert.equal(code, 0);
    assert.match(stdout, /Tano sign-in did not finish: http:\/\/127\.0\.0\.1:1 has no Tano sign-in/);
  });

  it('signs in through the browser with PKCE and stores the token', async () => {
    signIn.token = 'tano_user_by_hand';
    const first = await runScript('auth/login.mjs', ['--hook'], '');
    assert.equal(first.stdout, '', 'a valid token means no new sign-in');

    const { code, stdout } = await runScript('auth/login.mjs', ['--force'], '');

    assert.equal(code, 0);
    assert.match(stdout, /Signed in to Tano/);
    assert.match(signIn.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    assert.ok(!stdout.includes('tano_user_'), 'the token is never printed');
    const { readToken } = await import(join(scripts, 'auth/credentials.mjs'));
    assert.equal(readToken(origin), 'tano_user_by_hand');
  });

  it('at session start, says how to sign in and opens no browser', async () => {
    const { saveToken } = await import(join(scripts, 'auth/credentials.mjs'));
    // One second left counts as no token.
    saveToken(origin, 'tano_user_dying', 1);
    const registrationsBefore = signIn.registrations ?? 0;

    const { code, stdout } = await runScript('auth/login.mjs', ['--hook'], '');

    assert.equal(code, 0);
    assert.equal(
      JSON.parse(stdout).systemMessage,
      `Tano: you are not signed in to ${origin}. Run /tano:login to sign in.`,
    );
    await sleep(500);
    assert.equal(signIn.registrations ?? 0, registrationsBefore, 'no sign-in was started');
    // The tests after this one need a valid token.
    saveToken(origin, 'tano_user_test', 3600);
  });
});
