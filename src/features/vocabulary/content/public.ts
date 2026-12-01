/**
 * @file src/features/vocabulary/content/public.ts
 * 文件职责：公开再次遇见收藏表达的页面生命周期、扫描器与按需浮层加载器。
 * 主要内容：精确导出网页内容脚本的挂载/卸载、文档阅读器复用的只读扫描器以及延迟加载的 ReencounterPanel 组件与状态类型。
 * 模块边界：独立于纯数据出口，不让后台导入 Vue 和 Shadow DOM；匹配与绘制由 feature 内部拥有，扩展文档页仅通过本入口复用。
 */
export {mountVocabularyReencounter, unmountVocabularyReencounter} from './reencounter';
export {installReencounterScanner, type ReencounterScanner} from './scanner';
export type {ReencounterOccurrence} from './readingText';
export type {ReencounterInlineReviewRating, ReencounterState} from './reencounterState';
export const loadReencounterPanel = () => import('../ui/ReencounterPanel.vue').then(module => module.default);
