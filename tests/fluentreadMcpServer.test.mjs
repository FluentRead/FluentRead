import assert from 'node:assert/strict';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';
import {
  createNativeMessagingTransport,
  decodeNativeMessage,
  encodeNativeMessage,
  MAX_NATIVE_MESSAGE_BYTES,
  NativeMessageDecoder,
  NativeMessagingError,
} from '../scripts/agent-bridge/nativeMessaging.mjs';
import {
  createMcpServer,
  createNativeBridgeDispatcher,
  MCP_ERROR_CODES,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  validateToolArguments,
} from '../scripts/agent-bridge/mcpServer.mjs';

test('nativeMessaging encodes and decodes 4-byte UInt32LE frames across arbitrary chunk splits', () => {
  const payload = {action: 'translate', text: '流畅阅读 🚀', count: 2};
  const frame = encodeNativeMessage(payload);
  assert.equal(frame.readUInt32LE(0), Buffer.byteLength(JSON.stringify(payload), 'utf8'));
  assert.deepEqual(decodeNativeMessage(frame), payload);

  const second = {ok: true, items: ['a', 'b']};
  const combined = Buffer.concat([frame, encodeNativeMessage(second)]);
  const decoder = new NativeMessageDecoder();
  const received = [];
  // 逐字节切分喂入，验证跨帧头与载荷边界的流式重组。
  for (let i = 0; i < combined.byteLength; i++) {
    received.push(...decoder.push(combined.subarray(i, i + 1)));
  }
  decoder.end();
  assert.deepEqual(received, [payload, second]);
});

test('nativeMessaging guards against 1MB overflow, zero-length, truncated, and malformed frames', () => {
  assert.throws(
    () => encodeNativeMessage({data: 'x'.repeat(MAX_NATIVE_MESSAGE_BYTES)}, MAX_NATIVE_MESSAGE_BYTES),
    (error) => error instanceof NativeMessagingError && error.code === 'message_too_large',
  );
  assert.throws(
    () => encodeNativeMessage(undefined),
    (error) => error instanceof NativeMessagingError && error.code === 'invalid_message',
  );

  const oversizedHeader = Buffer.alloc(4);
  oversizedHeader.writeUInt32LE(MAX_NATIVE_MESSAGE_BYTES + 1, 0);
  assert.throws(
    () => new NativeMessageDecoder().push(oversizedHeader),
    (error) => error instanceof NativeMessagingError && error.code === 'message_too_large',
  );

  const zeroHeader = Buffer.alloc(4);
  zeroHeader.writeUInt32LE(0, 0);
  assert.throws(
    () => new NativeMessageDecoder().push(zeroHeader),
    (error) => error instanceof NativeMessagingError && error.code === 'invalid_frame',
  );

  const truncated = encodeNativeMessage({hello: 'world'}).subarray(0, 8);
  assert.throws(
    () => decodeNativeMessage(truncated),
    (error) => error instanceof NativeMessagingError && error.code === 'truncated_frame',
  );
  assert.throws(
    () => decodeNativeMessage(Buffer.from([1, 2])),
    (error) => error instanceof NativeMessagingError && error.code === 'truncated_frame',
  );

  const badJsonHeader = Buffer.alloc(4);
  const badBytes = Buffer.from('{not-json', 'utf8');
  badJsonHeader.writeUInt32LE(badBytes.byteLength, 0);
  assert.throws(
    () => decodeNativeMessage(Buffer.concat([badJsonHeader, badBytes])),
    (error) => error instanceof NativeMessagingError && error.code === 'invalid_json',
  );

  const twoFrames = Buffer.concat([encodeNativeMessage({a: 1}), encodeNativeMessage({b: 2})]);
  assert.throws(
    () => decodeNativeMessage(twoFrames),
    (error) => error instanceof NativeMessagingError && error.code === 'invalid_frame',
  );
});

test('MCP server supports initialize, ping, tools/list, and strict tool schema validation', async () => {
  const server = createMcpServer({
    handlers: {
      fluentread_translate_text: async (args) => ({translatedText: `[${args.targetLang}] ${args.text}`, sourceLang: args.sourceLang}),
      fluentread_extract_bilingual_page: async (args) => ({segments: [{orig: 'Hi', trans: '你好'}], maxSegments: args.maxSegments}),
      fluentread_query_glossary: async (args) => ({matches: [{term: args.query, domain: args.domain ?? null}]}),
      fluentread_search_vocabulary: async (args) => ({entries: [], limit: args.limit, offset: args.offset}),
    },
  });

  const init = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {protocolVersion: '2025-03-26', clientInfo: {name: 'test', version: '1.0'}},
  });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'fluentread-mcp');
  assert.equal(server.isInitialized, true);

  const notif = await server.handleMessage({jsonrpc: '2.0', method: 'notifications/initialized'});
  assert.equal(notif, null);

  const ping = await server.handleMessage({jsonrpc: '2.0', id: 2, method: 'ping'});
  assert.deepEqual(ping, {jsonrpc: '2.0', id: 2, result: {}});

  const listed = await server.handleMessage({jsonrpc: '2.0', id: 3, method: 'tools/list'});
  assert.deepEqual(
    listed.result.tools.map((t) => t.name),
    [
      'fluentread_translate_text',
      'fluentread_extract_bilingual_page',
      'fluentread_query_glossary',
      'fluentread_search_vocabulary',
    ],
  );
  assert.equal(MCP_TOOLS.length, 4);

  const translateRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {name: 'fluentread_translate_text', arguments: {text: 'Hello', targetLang: 'zh-CN'}},
  });
  assert.equal(translateRes.result.isError, false);
  assert.deepEqual(JSON.parse(translateRes.result.content[0].text), {
    translatedText: '[zh-CN] Hello',
    sourceLang: 'auto',
  });

  const extractRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: {
      name: 'fluentread_extract_bilingual_page',
      arguments: {url: 'https://example.com/article', maxSegments: 50},
    },
  });
  assert.equal(extractRes.result.isError, false);
  assert.equal(JSON.parse(extractRes.result.content[0].text).maxSegments, 50);

  const glossaryRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: {name: 'fluentread_query_glossary', arguments: {query: 'LLM', domain: 'arxiv.org'}},
  });
  assert.equal(glossaryRes.result.isError, false);
  assert.deepEqual(JSON.parse(glossaryRes.result.content[0].text), {matches: [{term: 'LLM', domain: 'arxiv.org'}]});

  const vocabRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: {name: 'fluentread_search_vocabulary', arguments: {query: 'ephemeral', tag: 'gre', limit: 10, offset: 5}},
  });
  assert.equal(vocabRes.result.isError, false);
  assert.deepEqual(JSON.parse(vocabRes.result.content[0].text), {entries: [], limit: 10, offset: 5});

  // 严格 Schema 校验拒绝非法参数、未知字段、危险 URL 与未知工具。
  const invalidCases = [
    ['fluentread_translate_text', {text: '', targetLang: 'zh-CN'}],
    ['fluentread_translate_text', {text: 'hi', targetLang: 'bad lang!'}],
    ['fluentread_translate_text', {text: 'hi', targetLang: 'zh-CN', extra: true}],
    ['fluentread_extract_bilingual_page', {url: 'javascript:alert(1)'}],
    ['fluentread_extract_bilingual_page', {maxSegments: 5000}],
    ['fluentread_query_glossary', {query: 'ai', domain: 'https://evil.com/path'}],
    ['fluentread_search_vocabulary', {limit: 0}],
    ['unknown_tool', {}],
  ];
  for (const [toolName, args] of invalidCases) {
    assert.equal(validateToolArguments(toolName, args).ok, false, `expected ${toolName} to reject`);
    const resp = await server.handleMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: {name: toolName, arguments: args},
    });
    assert.equal(resp.error.code, MCP_ERROR_CODES.INVALID_PARAMS);
  }

  // JSON-RPC 协议错误与未知方法。
  const badJson = await server.handleRawLine('{broken');
  assert.equal(badJson.error.code, MCP_ERROR_CODES.PARSE_ERROR);
  const badMethod = await server.handleMessage({jsonrpc: '2.0', id: 10, method: 'resources/read'});
  assert.equal(badMethod.error.code, MCP_ERROR_CODES.METHOD_NOT_FOUND);
  const fallbackInit = await server.handleMessage({jsonrpc: '2.0', id: 11, method: 'initialize', params: {protocolVersion: '1999-01-01'}});
  assert.equal(fallbackInit.result.protocolVersion, MCP_PROTOCOL_VERSION);
});

test('MCP server dispatches tool calls end-to-end over Native Messaging transport and stdio streams', async () => {
  const hostToExt = new PassThrough();
  const extToHost = new PassThrough();

  const hostTransport = createNativeMessagingTransport(extToHost, hostToExt);
  const extensionTransport = createNativeMessagingTransport(hostToExt, extToHost);

  extensionTransport.onMessage((msg) => {
    if (msg.tool === 'fluentread_translate_text' && msg.arguments.text === 'trigger-error') {
      extensionTransport.send({id: msg.id, ok: false, error: 'extension engine offline'});
      return;
    }
    extensionTransport.send({
      id: msg.id,
      ok: true,
      result: {bridgedTool: msg.tool, text: `译:${msg.arguments.text}`},
    });
  });

  const dispatcher = createNativeBridgeDispatcher(hostTransport, {timeoutMs: 2000});
  const server = createMcpServer({dispatcher});

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = [];
  stdout.setEncoding('utf8');
  stdout.on('data', (chunk) => {
    for (const line of chunk.split('\n')) {
      if (line.trim()) lines.push(JSON.parse(line));
    }
  });

  const session = server.attachStdio(stdin, stdout);
  try {
    stdin.write(`${JSON.stringify({jsonrpc: '2.0', id: 1, method: 'ping'})}\n`);
    stdin.write(`${JSON.stringify({jsonrpc: '2.0', method: 'notifications/initialized'})}\n`);
    stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {name: 'fluentread_translate_text', arguments: {text: 'Bridge', targetLang: 'zh-CN'}},
    })}\n`);
    stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {name: 'fluentread_translate_text', arguments: {text: 'trigger-error', targetLang: 'zh-CN'}},
    })}\n`);
    stdin.end();
    await session.flush();

    assert.equal(lines.length, 3);
    assert.deepEqual(lines[0], {jsonrpc: '2.0', id: 1, result: {}});
    assert.equal(lines[1].id, 2);
    assert.equal(lines[1].result.isError, false);
    assert.deepEqual(JSON.parse(lines[1].result.content[0].text), {
      bridgedTool: 'fluentread_translate_text',
      text: '译:Bridge',
    });
    assert.equal(lines[2].id, 3);
    assert.equal(lines[2].result.isError, true);
    assert.equal(lines[2].result.content[0].text, 'extension engine offline');
  } finally {
    session.close();
    dispatcher.close();
    hostTransport.close();
    extensionTransport.close();
  }
});
