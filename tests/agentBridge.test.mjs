import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {request as httpRequest} from 'node:http';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, before, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {createOpenAICompatible} from '@ai-sdk/openai-compatible';
import {generateText} from 'ai';
import {AcpClient, agentProfile, createBridge, extractBearerToken, parseChatRequest} from '../scripts/agent-bridge/bridge.mjs';

const fixture = fileURLToPath(new URL('./fixtures/mockAcpAgent.mjs', import.meta.url));
const token = 'fixture-agent-token-with-more-than-32-chars';
let bridge;
let url;
let launchedArgs;

before(async () => {
  bridge = await createBridge({agent: 'copilot', port: 0, token,
    spawnProcess: (_command, args, options) => {
      launchedArgs = args;
      return spawn(process.execPath, [fixture], options);
    }});
  url = `http://127.0.0.1:${bridge.port}/v1/chat/completions`;
});
after(async () => { await bridge?.close(); });

function post(body, headers = {}) {
  return fetch(url, {method: 'POST', headers: {
    authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers,
  }, body: JSON.stringify(body)});
}

test('ACP bridge returns OpenAI-compatible text, isolates sessions, and selects requested model', async () => {
  const first = await post({model: 'default', messages: [
    {role: 'system', content: 'Translate to Chinese.'},
    {role: 'user', content: 'Hello'},
  ]});
  assert.equal(first.status, 200);
  assert.equal((await first.json()).choices[0].message.content, '译文(default)');
  assert.ok(launchedArgs.includes('--available-tools='));
  assert.ok(launchedArgs.some((value) => value.startsWith('--deny-tool=')));
  const second = await post({model: 'fixture-model', messages: [{role: 'user', content: 'Hello again'}]});
  assert.equal(second.status, 200);
  assert.equal((await second.json()).choices[0].message.content, '译文(fixture-model)');
});

test('OpenCode profile overrides tool permissions in a dedicated translation agent', () => {
  const profile = agentProfile('opencode', {OPENCODE_CONFIG_CONTENT: JSON.stringify({
    permission: {'*': 'allow'}, default_agent: 'build',
  })});
  const config = JSON.parse(profile.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(config.default_agent, 'fluentread_translate');
  assert.equal(config.permission['*'], 'deny');
  assert.equal(config.agent.fluentread_translate.permission['*'], 'deny');
  assert.equal(config.agents.fluentread_translate.permissions[0].effect, 'deny');
});

test('the existing OpenAI-compatible SDK can consume the bridge response', async () => {
  const provider = createOpenAICompatible({
    name: 'fluentread-agent-test', baseURL: `http://127.0.0.1:${bridge.port}/v1`, apiKey: token,
  });
  const result = await generateText({model: provider('default'), prompt: 'Hello', maxRetries: 0});
  assert.equal(result.text, '译文(default)');
});

test('ACP bridge denies requested permissions', async () => {
  const response = await post({model: 'default', messages: [{role: 'user', content: 'request-permission'}]});
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, '权限已拒绝');
});

test('ACP bridge rejects unauthorized origins and calls', async () => {
  const body = {model: 'default', messages: [{role: 'user', content: 'Hello'}]};
  const badToken = await post(body, {authorization: 'Bearer wrong'});
  assert.equal(badToken.status, 401);
  const website = await post(body, {origin: 'https://example.com'});
  assert.equal(website.status, 403);
  const extension = await post(body, {origin: 'chrome-extension://test-extension'});
  assert.equal(extension.status, 200);
  assert.equal(extension.headers.get('access-control-allow-origin'), 'chrome-extension://test-extension');
});

test('ACP bridge rejects unsupported content and unavailable models before using another model', async () => {
  assert.throws(() => parseChatRequest({model: 'default', messages: [
    {role: 'user', content: [{type: 'image_url', image_url: {url: 'data:image/png;base64,a'}}]},
  ]}), /文本/);
  const response = await post({model: 'missing-model', messages: [{role: 'user', content: 'Hello'}]});
  assert.equal(response.status, 422);
  assert.equal((await response.json()).error.code, 'model_unavailable');
});

test('ACP bridge stops if an agent attempts a tool call', async () => {
  const response = await post({model: 'default', messages: [{role: 'user', content: 'tool-call'}]});
  assert.equal(response.status, 502);
  assert.equal((await response.json()).error.code, 'tool_call_blocked');
  const afterBlocked = await post({model: 'default', messages: [{role: 'user', content: 'Hello'}]});
  assert.equal(afterBlocked.status, 200);
});

test('ACP bridge enforces strict Bearer <token> authorization and omits empty CORS origin on OPTIONS', async () => {
  assert.equal(extractBearerToken(`Bearer ${token}`), token);
  assert.equal(extractBearerToken(token), null);
  assert.equal(extractBearerToken(`bearer ${token}`), null);
  assert.equal(extractBearerToken(`Basic ${token}`), null);
  assert.equal(extractBearerToken(`Bearer ${token} extra`), null);
  assert.equal(extractBearerToken(undefined), null);

  const body = {model: 'default', messages: [{role: 'user', content: 'Hello'}]};
  for (const header of [token, `bearer ${token}`, `Basic ${token}`, `Bearer  ${token}`]) {
    const res = await post(body, {authorization: header});
    assert.equal(res.status, 401);
  }

  const optionsNoOrigin = await fetch(url, {method: 'OPTIONS'});
  assert.equal(optionsNoOrigin.status, 204);
  assert.equal(optionsNoOrigin.headers.get('access-control-allow-origin'), null);

  const optionsExtension = await fetch(url, {method: 'OPTIONS', headers: {origin: 'chrome-extension://test-extension'}});
  assert.equal(optionsExtension.status, 204);
  assert.equal(optionsExtension.headers.get('access-control-allow-origin'), 'chrome-extension://test-extension');
});

test('ACP bridge trips circuit breaker on oversized streaming chunks and enforces readBody timeout', async () => {
  const hardened = await createBridge({
    agent: 'copilot',
    port: 0,
    token,
    bodyTimeoutMs: 120,
    maxResponseBytes: 4096,
    spawnProcess: (_command, _args, options) => spawn(process.execPath, [fixture], options),
  });
  const hardenedUrl = `http://127.0.0.1:${hardened.port}/v1/chat/completions`;
  try {
    const oversized = await fetch(hardenedUrl, {
      method: 'POST',
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify({model: 'default', messages: [{role: 'user', content: 'oversized-stream'}]}),
    });
    assert.equal(oversized.status, 502);
    assert.equal((await oversized.json()).error.code, 'response_too_large');

    const recovered = await fetch(hardenedUrl, {
      method: 'POST',
      headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
      body: JSON.stringify({model: 'default', messages: [{role: 'user', content: 'Hello'}]}),
    });
    assert.equal(recovered.status, 200);

    // 慢速不完整请求体应在 bodyTimeoutMs 内返回 408 request_timeout，而非无限挂起。
    const slowResult = await new Promise((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1',
        port: hardened.port,
        path: '/v1/chat/completions',
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': '200',
        },
      }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => resolve({status: res.statusCode, body: JSON.parse(data)}));
      });
      req.on('error', reject);
      req.write('{"model":"default"');
      // 故意不调用 req.end()，触发服务端 readBody 超时保护。
    });
    assert.equal(slowResult.status, 408);
    assert.equal(slowResult.body.error.code, 'request_timeout');
  } finally {
    await hardened.close();
  }
});

test('AcpClient.start() deduplicates concurrent startups until initialize settles', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'fluentread-acp-start-'));
  let spawnCount = 0;
  const client = new AcpClient(
    {command: process.execPath, args: [fixture], env: {...process.env, MOCK_ACP_INIT_DELAY_MS: '80'}},
    cwd,
    (command, args, options) => {
      spawnCount += 1;
      return spawn(command, args, options);
    },
  );
  try {
    await Promise.all([client.start(), client.start(), client.start()]);
    assert.equal(spawnCount, 1);
    assert.equal(client.ready, true);
    await client.start();
    assert.equal(spawnCount, 1);
  } finally {
    await client.close();
    rmSync(cwd, {recursive: true, force: true});
  }
});
