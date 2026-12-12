// 仅供构建期：将 Zopfli 的进程级监听及内存隔离在可终止 worker 内。
// 中型条目（64 KiB ~ 2 MiB）采用 5 轮 Zopfli 充分压缩；超大 WASM（>= 2 MiB）与小条目采用 1 轮，避免冷缓存 CI 触发 180s 单任务超时。
const {parentPort, workerData} = require('node:worker_threads');
const {deflateAsync} = require('@gfx/zopfli');
const numiterations = workerData.length >= 64 * 1024 && workerData.length < 2 * 1024 * 1024 ? 5 : 1;
deflateAsync(workerData, {numiterations}).then(bytes => parentPort.postMessage(bytes));
