/**
 * @file entrypoints/content.ts
 * 文件职责：声明注入所有网页的 WXT 内容脚本入口，并把页面门控与按需启动生命周期交给内容脚本轻量门控层。
 * 主要内容：在 document_start 注入并调用 startContentLoaderGate，先过滤非支持文档并在关闭或禁用态延后加载重型运行时，需要时再动态启动翻译与交互功能。
 * 模块边界：入口不读取配置、不操作页面 DOM，也不直接挂载 feature；门控、按需加载、激活、清理和错误隔离均由 src/app/content 管理。
 */
import {startContentLoaderGate} from '@/src/app/content/loaderGate';
export default defineContentScript({
    matches: ['<all_urls>'],
    runAt: 'document_start',
    cssInjectionMode: 'ui',
    main: startContentLoaderGate,
});
