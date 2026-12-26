/**
 * @file src/features/video-subtitle/bridgeEvents.ts
 * 文件职责：集中声明视频字幕 MAIN-world 桥与隔离世界之间共享的零依赖 DOM 事件名常量，避免通用 content 入口因引用桥实现而拉入重型视频解析分片。
 * 主要内容：导出 B 站字幕清单桥的启用与销毁事件名称，其字面量与 bilibiliCaptionBridge 保持完全一致，供 mainWorldBridgeLifecycle 在非视频网页中轻量派发。
 * 模块边界：本文件不得导入任何 runtime、DOM、配置、平台或课程解析模块，也不包含函数实现与可变状态；实际桥监听和校验逻辑仍由各站点桥模块独立维护。
 */
export const BILIBILI_BRIDGE_DISPOSE_EVENT = 'fluentread-bilibili-bridge-dispose';
export const BILIBILI_BRIDGE_ENABLE_EVENT = 'fluentread-bilibili-bridge-enable';
