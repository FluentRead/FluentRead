#!/usr/bin/env node
/**
 * @file integrations/zotero/build.mjs
 * 文件职责：在单进程内通过 Vite 编程式 API 构建 Zotero 全部 4 个入口（先 native 清空输出目录，再并发构建 runner、workspace、preferences）。
 * 主要内容：复用 integrations/zotero/vite.config.ts 的模式配置，消除 4 次 CLI 冷启动开销，保持产物完全一致。
 * 模块边界：仅负责 Zotero Vite 构建，不修改 WXT、浏览器扩展、Obsidian 或打包验证流程。
 */
import {dirname, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {build} from 'vite';

const integrationDir = dirname(fileURLToPath(import.meta.url));
const configFile = resolve(integrationDir, 'vite.config.ts');

export async function buildZoteroBundles() {
    await build({configFile, mode: 'native'});
    await Promise.all(
        (['runner', 'workspace', 'preferences']).map(mode => build({configFile, mode})),
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    buildZoteroBundles().catch(error => {
        console.error(`[zotero-build] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
    });
}
