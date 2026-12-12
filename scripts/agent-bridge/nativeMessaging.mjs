// FluentRead Chrome Native Messaging 协议编解码：零依赖 Node ESM 实现 4 字节小端长度前缀帧收发。

export const NATIVE_MESSAGE_HEADER_BYTES = 4;
export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

export class NativeMessagingError extends Error {
  constructor(message, code = 'invalid_frame') {
    super(message);
    this.name = 'NativeMessagingError';
    this.code = code;
  }
}

function assertValidMaxBytes(maxBytes) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_NATIVE_MESSAGE_BYTES) {
    throw new NativeMessagingError(
      `Native Messaging 最大帧长度必须在 1 到 ${MAX_NATIVE_MESSAGE_BYTES} 字节之间。`,
      'invalid_limit',
    );
  }
}

/** 将 JSON 对象编码为 Chrome Native Messaging 的 4 字节 UInt32LE 长度前缀帧。 */
export function encodeNativeMessage(message, maxBytes = MAX_NATIVE_MESSAGE_BYTES) {
  assertValidMaxBytes(maxBytes);
  let json;
  try {
    json = JSON.stringify(message);
  } catch {
    throw new NativeMessagingError('Native Messaging 消息无法序列化为 JSON。', 'invalid_message');
  }
  if (typeof json !== 'string') {
    throw new NativeMessagingError('Native Messaging 消息必须可序列化为 JSON。', 'invalid_message');
  }
  const payload = Buffer.from(json, 'utf8');
  if (payload.byteLength > maxBytes) {
    throw new NativeMessagingError(
      `Native Messaging 消息长度 (${payload.byteLength} 字节) 超过上限 ${maxBytes} 字节。`,
      'message_too_large',
    );
  }
  const frame = Buffer.allocUnsafe(NATIVE_MESSAGE_HEADER_BYTES + payload.byteLength);
  frame.writeUInt32LE(payload.byteLength, 0);
  payload.copy(frame, NATIVE_MESSAGE_HEADER_BYTES);
  return frame;
}

/** 有状态流式 Native Messaging 解码器：支持任意分片、防 1MB 越界与流末尾截断检测。 */
export class NativeMessageDecoder {
  constructor({maxBytes = MAX_NATIVE_MESSAGE_BYTES} = {}) {
    assertValidMaxBytes(maxBytes);
    this.maxBytes = maxBytes;
    this.buffer = Buffer.alloc(0);
    this.expectedLength = null;
    this.textDecoder = new TextDecoder('utf-8', {fatal: true});
  }

  push(chunk) {
    if (!(chunk instanceof Uint8Array)) {
      throw new NativeMessagingError('Native Messaging 帧块必须是 Uint8Array 或 Buffer。', 'invalid_frame');
    }
    const piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (piece.byteLength > 0) {
      this.buffer = this.buffer.byteLength === 0 ? piece : Buffer.concat([this.buffer, piece]);
    }
    const messages = [];
    while (true) {
      if (this.expectedLength === null) {
        if (this.buffer.byteLength < NATIVE_MESSAGE_HEADER_BYTES) break;
        const length = this.buffer.readUInt32LE(0);
        if (length === 0) {
          this.reset();
          throw new NativeMessagingError('Native Messaging 帧长度不能为 0。', 'invalid_frame');
        }
        if (length > this.maxBytes) {
          this.reset();
          throw new NativeMessagingError(
            `Native Messaging 帧长度 (${length} 字节) 超过上限 ${this.maxBytes} 字节。`,
            'message_too_large',
          );
        }
        this.expectedLength = length;
        this.buffer = this.buffer.subarray(NATIVE_MESSAGE_HEADER_BYTES);
      }
      if (this.buffer.byteLength < this.expectedLength) break;
      const payload = this.buffer.subarray(0, this.expectedLength);
      this.buffer = this.buffer.subarray(this.expectedLength);
      this.expectedLength = null;
      let text;
      try {
        text = this.textDecoder.decode(payload);
      } catch {
        this.reset();
        throw new NativeMessagingError('Native Messaging 载荷包含无效 UTF-8 字节序列。', 'invalid_json');
      }
      try {
        messages.push(JSON.parse(text));
      } catch {
        this.reset();
        throw new NativeMessagingError('Native Messaging 载荷不是有效 JSON。', 'invalid_json');
      }
    }
    return messages;
  }

  /** 在输入流结束时调用，检测是否存在被截断的头部或未完整载荷。 */
  end() {
    if (this.expectedLength !== null || this.buffer.byteLength > 0) {
      this.reset();
      throw new NativeMessagingError('Native Messaging 帧被截断，存在未完整字节。', 'truncated_frame');
    }
  }

  reset() {
    this.buffer = Buffer.alloc(0);
    this.expectedLength = null;
  }
}

/** 解码单个完整的 Native Messaging 帧，拒绝截断帧、超限帧与多余尾随字节。 */
export function decodeNativeMessage(frame, maxBytes = MAX_NATIVE_MESSAGE_BYTES) {
  if (!(frame instanceof Uint8Array)) {
    throw new NativeMessagingError('Native Messaging 帧必须是 Uint8Array 或 Buffer。', 'invalid_frame');
  }
  if (frame.byteLength < NATIVE_MESSAGE_HEADER_BYTES) {
    throw new NativeMessagingError('Native Messaging 帧头不足 4 字节。', 'truncated_frame');
  }
  const decoder = new NativeMessageDecoder({maxBytes});
  const messages = decoder.push(frame);
  decoder.end();
  if (messages.length !== 1) {
    throw new NativeMessagingError('Native Messaging 单帧解码期望恰好一条消息。', 'invalid_frame');
  }
  return messages[0];
}

/** 将 NativeMessageDecoder 与 encodeNativeMessage 绑定到 Node Readable/Writable 流。 */
export function createNativeMessagingTransport(input, output, {maxBytes = MAX_NATIVE_MESSAGE_BYTES} = {}) {
  const decoder = new NativeMessageDecoder({maxBytes});
  const messageListeners = new Set();
  const errorListeners = new Set();
  let closed = false;

  const emitError = (error) => {
    for (const listener of errorListeners) listener(error);
  };

  const onData = (chunk) => {
    if (closed) return;
    try {
      const normalized = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      for (const message of decoder.push(normalized)) {
        for (const listener of messageListeners) listener(message);
      }
    } catch (error) {
      emitError(error);
    }
  };

  const onEnd = () => {
    if (closed) return;
    try {
      decoder.end();
    } catch (error) {
      emitError(error);
    }
  };

  const onError = (error) => {
    if (!closed) emitError(error);
  };

  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', onError);

  return {
    send(message) {
      if (closed) {
        throw new NativeMessagingError('Native Messaging 传输通道已关闭。', 'transport_closed');
      }
      const frame = encodeNativeMessage(message, maxBytes);
      output.write(frame);
    },
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    onError(listener) {
      errorListeners.add(listener);
      return () => errorListeners.delete(listener);
    },
    close() {
      if (closed) return;
      closed = true;
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onError);
      decoder.reset();
      messageListeners.clear();
      errorListeners.clear();
    },
  };
}
