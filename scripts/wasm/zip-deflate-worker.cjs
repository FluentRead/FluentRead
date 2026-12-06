// 仅供构建期：将 Zopfli 的进程级监听及内存隔离在可终止 worker 内。
const {parentPort, workerData} = require('node:worker_threads');
const {deflateAsync} = require('@gfx/zopfli');
const numiterations = workerData.length >= 64 * 1024 ? 5 : 1;
deflateAsync(workerData, {numiterations}).then(bytes => parentPort.postMessage(bytes));
