#!/usr/bin/env node
// FluentRead 双向标准 MCP stdio Server：实现 JSON-RPC 2.0 MCP 协议并经安全桥接层分发至扩展能力。

import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {createNativeMessagingTransport} from './nativeMessaging.mjs';

export const MCP_PROTOCOL_VERSION = '2024-11-05';
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26']);
export const MAX_MCP_LINE_BYTES = 1024 * 1024;
export const MCP_SERVER_INFO = Object.freeze({
  name: 'fluentread-mcp',
  version: '0.1.0',
});

export const MCP_ERROR_CODES = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const LANG_CODE_RE = /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{2,8})*$/;
const ENGINE_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'fluentread_translate_text',
    description: 'Translate plain text using FluentRead translation engines.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'targetLang'],
      properties: {
        text: {type: 'string', minLength: 1, maxLength: 50000, description: 'Source text to translate.'},
        targetLang: {type: 'string', minLength: 2, maxLength: 32, description: 'Target BCP-47 language code.'},
        sourceLang: {type: 'string', minLength: 2, maxLength: 32, default: 'auto', description: 'Source language code or auto.'},
        engine: {type: 'string', minLength: 1, maxLength: 64, description: 'Optional translation engine identifier.'},
        context: {type: 'string', maxLength: 4000, description: 'Optional surrounding reading context.'},
      },
    },
  }),
  Object.freeze({
    name: 'fluentread_extract_bilingual_page',
    description: 'Extract bilingual translated segments from an open web page in FluentRead.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        url: {type: 'string', maxLength: 2048, description: 'Optional http(s) URL of the page to inspect.'},
        tabId: {type: 'integer', minimum: 1, description: 'Optional browser tab ID.'},
        includeOriginal: {type: 'boolean', default: true, description: 'Whether to include source text alongside translations.'},
        maxSegments: {type: 'integer', minimum: 1, maximum: 1000, default: 200, description: 'Maximum bilingual segments to return.'},
      },
    },
  }),
  Object.freeze({
    name: 'fluentread_query_glossary',
    description: 'Query FluentRead glossary terms by keyword and optional site domain.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['query'],
      properties: {
        query: {type: 'string', minLength: 1, maxLength: 200, description: 'Search query for glossary entries.'},
        domain: {type: 'string', minLength: 1, maxLength: 255, description: 'Optional domain scope filter.'},
        limit: {type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Maximum entries to return.'},
      },
    },
  }),
  Object.freeze({
    name: 'fluentread_search_vocabulary',
    description: 'Search saved learning vocabulary entries in FluentRead.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {type: 'string', maxLength: 200, description: 'Optional keyword query.'},
        tag: {type: 'string', minLength: 1, maxLength: 64, description: 'Optional vocabulary tag filter.'},
        limit: {type: 'integer', minimum: 1, maximum: 100, default: 20, description: 'Maximum entries to return.'},
        offset: {type: 'integer', minimum: 0, maximum: 10000, default: 0, description: 'Pagination offset.'},
      },
    },
  }),
]);

const TOOL_NAME_SET = new Set(MCP_TOOLS.map((tool) => tool.name));

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readStrictObject(input, allowedKeys) {
  if (!isPlainObject(input)) return {ok: false, message: '参数必须是 JSON 对象。'};
  if (Object.getOwnPropertySymbols(input).length > 0) {
    return {ok: false, message: '参数不允许包含 Symbol 键。'};
  }
  const clean = {};
  for (const key of Object.getOwnPropertyNames(input)) {
    if (DANGEROUS_KEYS.has(key) || !allowedKeys.includes(key)) {
      return {ok: false, message: `包含不允许的参数字段：${key}`};
    }
    clean[key] = input[key];
  }
  return {ok: true, value: clean};
}

function validateBoundedInt(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return {ok: false, message: `${field} 必须是 ${min} 到 ${max} 之间的整数。`};
  }
  return {ok: true, value};
}

/** 严格校验 4 个 FluentRead 标准 MCP 工具的输入参数，拒绝未知字段与越界值。 */
export function validateToolArguments(toolName, rawArgs) {
  if (!TOOL_NAME_SET.has(toolName)) {
    return {ok: false, message: `未知工具：${String(toolName)}`};
  }
  const input = rawArgs === undefined ? {} : rawArgs;

  if (toolName === 'fluentread_translate_text') {
    const obj = readStrictObject(input, ['text', 'targetLang', 'sourceLang', 'engine', 'context']);
    if (!obj.ok) return obj;
    const {text, targetLang, sourceLang, engine, context} = obj.value;
    if (typeof text !== 'string' || !text.trim() || text.length > 50_000) {
      return {ok: false, message: 'text 必须为 1 到 50000 字符的非空字符串。'};
    }
    if (typeof targetLang !== 'string' || !LANG_CODE_RE.test(targetLang.trim()) || targetLang.trim().length > 32) {
      return {ok: false, message: 'targetLang 必须是有效的语言代码。'};
    }
    const normalized = {
      text,
      targetLang: targetLang.trim(),
      sourceLang: 'auto',
    };
    if (sourceLang !== undefined) {
      if (typeof sourceLang !== 'string') return {ok: false, message: 'sourceLang 必须是字符串。'};
      const trimmedSource = sourceLang.trim();
      if (trimmedSource !== 'auto' && (!LANG_CODE_RE.test(trimmedSource) || trimmedSource.length > 32)) {
        return {ok: false, message: 'sourceLang 必须是 auto 或有效的语言代码。'};
      }
      normalized.sourceLang = trimmedSource;
    }
    if (engine !== undefined) {
      if (typeof engine !== 'string' || !ENGINE_ID_RE.test(engine.trim())) {
        return {ok: false, message: 'engine 必须是有效的引擎标识。'};
      }
      normalized.engine = engine.trim();
    }
    if (context !== undefined) {
      if (typeof context !== 'string' || context.length > 4_000) {
        return {ok: false, message: 'context 必须为不超过 4000 字符的字符串。'};
      }
      normalized.context = context;
    }
    return {ok: true, value: normalized};
  }

  if (toolName === 'fluentread_extract_bilingual_page') {
    const obj = readStrictObject(input, ['url', 'tabId', 'includeOriginal', 'maxSegments']);
    if (!obj.ok) return obj;
    const {url, tabId, includeOriginal, maxSegments} = obj.value;
    const normalized = {
      includeOriginal: true,
      maxSegments: 200,
    };
    if (url !== undefined) {
      if (typeof url !== 'string' || !url.trim() || url.length > 2048) {
        return {ok: false, message: 'url 必须为不超过 2048 字符的非空字符串。'};
      }
      let parsed;
      try {
        parsed = new URL(url.trim());
      } catch {
        return {ok: false, message: 'url 不是合法地址。'};
      }
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return {ok: false, message: 'url 仅允许不含认证信息的 http/https 地址。'};
      }
      normalized.url = parsed.toString();
    }
    if (tabId !== undefined) {
      const checked = validateBoundedInt(tabId, 'tabId', 1, Number.MAX_SAFE_INTEGER);
      if (!checked.ok) return checked;
      normalized.tabId = checked.value;
    }
    if (includeOriginal !== undefined) {
      if (typeof includeOriginal !== 'boolean') {
        return {ok: false, message: 'includeOriginal 必须是布尔值。'};
      }
      normalized.includeOriginal = includeOriginal;
    }
    if (maxSegments !== undefined) {
      const checked = validateBoundedInt(maxSegments, 'maxSegments', 1, 1000);
      if (!checked.ok) return checked;
      normalized.maxSegments = checked.value;
    }
    return {ok: true, value: normalized};
  }

  if (toolName === 'fluentread_query_glossary') {
    const obj = readStrictObject(input, ['query', 'domain', 'limit']);
    if (!obj.ok) return obj;
    const {query, domain, limit} = obj.value;
    if (typeof query !== 'string' || !query.trim() || query.trim().length > 200) {
      return {ok: false, message: 'query 必须为 1 到 200 字符的非空字符串。'};
    }
    const normalized = {query: query.trim(), limit: 20};
    if (domain !== undefined) {
      if (typeof domain !== 'string') return {ok: false, message: 'domain 必须是字符串。'};
      const cleanDomain = domain.trim().toLowerCase().replace(/\.$/, '');
      if (!cleanDomain || cleanDomain.length > 255 || !DOMAIN_RE.test(cleanDomain)) {
        return {ok: false, message: 'domain 必须是合法域名，不含协议与路径。'};
      }
      normalized.domain = cleanDomain;
    }
    if (limit !== undefined) {
      const checked = validateBoundedInt(limit, 'limit', 1, 100);
      if (!checked.ok) return checked;
      normalized.limit = checked.value;
    }
    return {ok: true, value: normalized};
  }

  // fluentread_search_vocabulary
  const obj = readStrictObject(input, ['query', 'tag', 'limit', 'offset']);
  if (!obj.ok) return obj;
  const {query, tag, limit, offset} = obj.value;
  const normalized = {limit: 20, offset: 0};
  if (query !== undefined) {
    if (typeof query !== 'string' || query.length > 200) {
      return {ok: false, message: 'query 必须为不超过 200 字符的字符串。'};
    }
    normalized.query = query.trim();
  }
  if (tag !== undefined) {
    if (typeof tag !== 'string' || !tag.trim() || tag.trim().length > 64) {
      return {ok: false, message: 'tag 必须为 1 到 64 字符的非空字符串。'};
    }
    normalized.tag = tag.trim();
  }
  if (limit !== undefined) {
    const checked = validateBoundedInt(limit, 'limit', 1, 100);
    if (!checked.ok) return checked;
    normalized.limit = checked.value;
  }
  if (offset !== undefined) {
    const checked = validateBoundedInt(offset, 'offset', 0, 10_000);
    if (!checked.ok) return checked;
    normalized.offset = checked.value;
  }
  return {ok: true, value: normalized};
}

function makeErrorResponse(id, code, message, data) {
  const error = data === undefined ? {code, message} : {code, message, data};
  return {jsonrpc: '2.0', id: id ?? null, error};
}

function makeSuccessResponse(id, result) {
  return {jsonrpc: '2.0', id, result};
}

function normalizeToolResult(result) {
  if (isPlainObject(result) && Array.isArray(result.content)) {
    return {
      content: result.content,
      isError: result.isError === true,
    };
  }
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? null);
  return {
    content: [{type: 'text', text}],
    isError: false,
  };
}

/** 创建通过 Chrome Native Messaging 传输通道转发 MCP 工具调用的安全桥接分发器。 */
export function createNativeBridgeDispatcher(transport, {timeoutMs = 30_000} = {}) {
  const pending = new Map();
  let closed = false;

  const unsubscribeMessage = transport.onMessage((message) => {
    if (!isPlainObject(message) || typeof message.id !== 'string') return;
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.ok === true) {
      entry.resolve(message.result);
    } else {
      const errorText = typeof message.error === 'string' && message.error.trim()
        ? message.error.trim()
        : '扩展桥接执行工具失败。';
      entry.reject(new Error(errorText));
    }
  });

  const failAll = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const unsubscribeError = transport.onError((error) => {
    failAll(error instanceof Error ? error : new Error(String(error)));
  });

  const dispatch = (toolName, args) => {
    if (closed) {
      return Promise.reject(new Error('Native Messaging 桥接分发器已关闭。'));
    }
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`工具 ${toolName} 响应超时。`));
      }, timeoutMs);
      pending.set(id, {resolve, reject, timer});
      try {
        transport.send({id, type: 'mcp_tool_call', tool: toolName, arguments: args});
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  };

  dispatch.close = () => {
    if (closed) return;
    closed = true;
    unsubscribeMessage();
    unsubscribeError();
    failAll(new Error('Native Messaging 桥接分发器已关闭。'));
  };

  return dispatch;
}

/** 创建标准 JSON-RPC 2.0 MCP Server 实例，支持 initialize / tools/list / tools/call / ping。 */
export function createMcpServer({
  handlers = {},
  dispatcher = null,
  serverInfo = MCP_SERVER_INFO,
  maxLineBytes = MAX_MCP_LINE_BYTES,
} = {}) {
  let initialized = false;

  async function handleMessage(message) {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      const id = isPlainObject(message) && (typeof message.id === 'string' || typeof message.id === 'number')
        ? message.id
        : null;
      return makeErrorResponse(id, MCP_ERROR_CODES.INVALID_REQUEST, '无效的 JSON-RPC 2.0 请求。');
    }

    const hasId = Object.hasOwn(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    if (hasId && typeof id !== 'string' && typeof id !== 'number' && id !== null) {
      return makeErrorResponse(null, MCP_ERROR_CODES.INVALID_REQUEST, 'JSON-RPC id 必须为字符串、数字或 null。');
    }

    const {method, params} = message;

    // 通知消息（无 id）不返回响应。
    if (!hasId) {
      if (method === 'notifications/initialized') {
        initialized = true;
      }
      return null;
    }

    if (method === 'initialize') {
      if (params !== undefined && !isPlainObject(params)) {
        return makeErrorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, 'initialize 参数必须为对象。');
      }
      const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;
      initialized = true;
      return makeSuccessResponse(id, {
        protocolVersion,
        capabilities: {tools: {listChanged: false}},
        serverInfo,
      });
    }

    if (method === 'ping') {
      return makeSuccessResponse(id, {});
    }

    if (method === 'tools/list') {
      if (params !== undefined && !isPlainObject(params)) {
        return makeErrorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, 'tools/list 参数必须为对象。');
      }
      return makeSuccessResponse(id, {tools: MCP_TOOLS});
    }

    if (method === 'tools/call') {
      if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
        return makeErrorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, 'tools/call 需要有效的工具名称。');
      }
      const toolName = params.name;
      const validated = validateToolArguments(toolName, params.arguments);
      if (!validated.ok) {
        return makeErrorResponse(id, MCP_ERROR_CODES.INVALID_PARAMS, validated.message);
      }

      const handler = Object.hasOwn(handlers, toolName) && typeof handlers[toolName] === 'function'
        ? handlers[toolName]
        : null;
      if (!handler && typeof dispatcher !== 'function') {
        return makeSuccessResponse(id, {
          content: [{type: 'text', text: `工具 ${toolName} 尚未连接到 FluentRead 扩展桥接。`}],
          isError: true,
        });
      }

      try {
        const rawResult = handler
          ? await handler(validated.value, {toolName, initialized})
          : await dispatcher(toolName, validated.value, {toolName, initialized});
        return makeSuccessResponse(id, normalizeToolResult(rawResult));
      } catch (error) {
        const messageText = error instanceof Error ? error.message : String(error);
        return makeSuccessResponse(id, {
          content: [{type: 'text', text: messageText || '工具执行失败。'}],
          isError: true,
        });
      }
    }

    return makeErrorResponse(id, MCP_ERROR_CODES.METHOD_NOT_FOUND, `不支持的方法：${method}`);
  }

  async function handleRawLine(line) {
    if (typeof line !== 'string') {
      return makeErrorResponse(null, MCP_ERROR_CODES.PARSE_ERROR, '输入必须是文本行。');
    }
    if (Buffer.byteLength(line, 'utf8') > maxLineBytes) {
      return makeErrorResponse(null, MCP_ERROR_CODES.INVALID_REQUEST, 'JSON-RPC 消息超过最大字节限制。');
    }
    const trimmed = line.trim();
    if (!trimmed) return null;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return makeErrorResponse(null, MCP_ERROR_CODES.PARSE_ERROR, 'JSON 解析失败。');
    }
    return handleMessage(parsed);
  }

  function attachStdio(input = process.stdin, output = process.stdout) {
    let buffer = '';
    let closed = false;
    let writeChain = Promise.resolve();

    const enqueueLine = (line) => {
      writeChain = writeChain.then(async () => {
        if (closed) return;
        const response = await handleRawLine(line);
        if (response && !closed) {
          output.write(`${JSON.stringify(response)}\n`);
        }
      });
    };

    const onData = (chunk) => {
      if (closed) return;
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        enqueueLine(line);
      }
      if (Buffer.byteLength(buffer, 'utf8') > maxLineBytes) {
        buffer = '';
        const errorResponse = makeErrorResponse(
          null,
          MCP_ERROR_CODES.INVALID_REQUEST,
          'JSON-RPC 消息超过最大字节限制。',
        );
        output.write(`${JSON.stringify(errorResponse)}\n`);
      }
    };

    const onEnd = () => {
      if (closed) return;
      if (buffer.trim()) {
        const tail = buffer;
        buffer = '';
        enqueueLine(tail);
      }
    };

    input.on('data', onData);
    input.on('end', onEnd);

    return {
      flush: () => writeChain,
      close() {
        if (closed) return;
        closed = true;
        input.off('data', onData);
        input.off('end', onEnd);
      },
    };
  }

  return {
    handleMessage,
    handleRawLine,
    attachStdio,
    get isInitialized() {
      return initialized;
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv.includes('--native-stdio') ? 'native' : 'mcp-stdio';
  if (mode === 'native') {
    const transport = createNativeMessagingTransport(process.stdin, process.stdout);
    transport.onError((error) => {
      process.stderr.write(`[fluentread-native] ${error.message}\n`);
    });
  } else {
    const server = createMcpServer();
    server.attachStdio(process.stdin, process.stdout);
  }
}
