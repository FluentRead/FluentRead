/**
 * @file src/features/full-page-translation/ui/wholePageBarPublic.ts
 * 文件职责：为扩展内容应用提供「极简整页翻译」顶部轻量翻译条与独立快捷键的独立公共出口，与常规进度面板解耦以便在 userscript 构建期实现零残留 tree-shaking。
 * 主要内容：精确再导出 mountWholePageTranslateBar、unmountWholePageTranslateBar、isWholePageTranslateBarMounted、triggerWholePageReplaceTranslation、installWholePageTranslateHotkey 以及状态查询与重置函数。
 * 模块边界：仅提供稳定 UI 装配与热键导出，不持有运行时状态，不直接创建 Shadow DOM 或注册全局监听；具体生命周期与状态机分别归 content/wholePageTranslateBar 与 content/wholePageTranslateState。
 */
export {
    installWholePageTranslateHotkey,
    isWholePageTranslateBarMounted,
    mountWholePageTranslateBar,
    triggerWholePageReplaceTranslation,
    unmountWholePageTranslateBar,
} from '../content/wholePageTranslateBar';
export {getWholePageTranslateBarState, resetWholePageBarState} from '../content/wholePageTranslateState';
