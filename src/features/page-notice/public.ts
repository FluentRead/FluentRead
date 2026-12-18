/**
 * @file src/features/page-notice/public.ts
 * 文件职责：提供页面通知 feature 的稳定公共出口，让全文翻译、悬停翻译、图片翻译和其他内容功能可以显示通知而无需依赖 Shadow DOM 的内部结构。
 * 主要内容：导出节流错误、直接通知、按功能 key 撤销、常用翻译服务的封闭通知详情，以及同语种/排除语言跳过提示与冷却重置能力。
 * 模块边界：该 barrel 不创建 DOM、不解析消息也不打开设置；所有副作用发生在调用函数时，通知样式与节点所有权仍封装在 content 子模块。
 */
export {sendErrorMessage, showPageNotice, dismissPageNotice, showFavoriteServiceNotice} from './content/notice';
export type {NoticeType, PageNoticeAction, PageNoticeOptions} from './content/notice';
export {
    notifySameLanguageSkipped,
    dismissSameLanguageNotice,
    resetSameLanguageNoticeCooldowns,
} from './content/sameLanguageNotice';
export type {
    SameLanguageNoticeScene,
    SameLanguageNoticeReason,
    SameLanguageNoticeOptions,
} from './content/sameLanguageNotice';
