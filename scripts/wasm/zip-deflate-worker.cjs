// 仅供构建期：将 Zopfli 的进程级监听及内存隔离在可终止 worker 内，复用单一 Emscripten WASM 实例处理多条压缩任务。
// 中型条目（64 KiB ~ 2 MiB）采用 5 轮 Zopfli（开启 blocksplitting）充分压缩；
// 超大 WASM（>= 2 MiB）采用 1 轮（开启 blocksplitting），避免冷缓存 CI 触发 180s 单任务超时；
// 小条目（< 64 KiB）采用 1 轮且关闭 blocksplitting，避免小文件分块搜索带来 ~36x CPU 开销。
const {parentPort} = require('node:worker_threads');
const {deflateAsync} = require('@gfx/zopfli');

function isTransferableArrayBuffer(bytes) {
    return ArrayBuffer.isView(bytes)
        && bytes.byteLength > 0
        && bytes.buffer != null
        && bytes.byteOffset === 0
        && bytes.byteLength === bytes.buffer.byteLength
        && Object.prototype.toString.call(bytes.buffer) === '[object ArrayBuffer]';
}

parentPort.on('message', (message) => {
    const id = message && message.id;
    const data = message && message.data;
    if (typeof id !== 'number' || !ArrayBuffer.isView(data)) {
        parentPort.postMessage({id, error: 'WASM 压缩 worker 收到无效任务'});
        return;
    }
    const options = data.length >= 64 * 1024 && data.length < 2 * 1024 * 1024
        ? {numiterations: 5, blocksplitting: true}
        : data.length >= 2 * 1024 * 1024
            ? {numiterations: 1, blocksplitting: true}
            : {numiterations: 1, blocksplitting: false};
    deflateAsync(data, options).then(
        (bytes) => {
            if (isTransferableArrayBuffer(bytes)) {
                parentPort.postMessage({id, bytes}, [bytes.buffer]);
            } else {
                parentPort.postMessage({id, bytes});
            }
        },
        (error) => parentPort.postMessage({id, error: error instanceof Error ? error.message : String(error)}),
    );
});
