/**
 * @file src/ui/components/stats/index.ts
 * 文件职责：集中导出统计类界面共享的通用展示原语与类型，避免业务面板逐个深入内部文件路径引用。
 * 主要内容：统一对外暴露工具栏、KPI 摘要卡、指标提示按钮、趋势柱图、可折叠明细抽屉与安全清除弹窗组件及其公开属性类型。
 * 模块边界：仅做组件与类型再导出，不引入任何统计聚合、翻译服务或存储模块，保持 src/ui 层的纯粹性。
 */
export {default as StatsInfoHint} from './StatsInfoHint.vue';
export {default as StatsKpiCard} from './StatsKpiCard.vue';
export {default as StatsToolbar, type StatsRangeOption} from './StatsToolbar.vue';
export {
    default as StatsTrendChart,
    type StatsBarTone,
    type StatsTrendBarItem,
    type StatsTrendBarSegment,
    type StatsTrendLegendItem,
    type StatsTrendMetricOption,
} from './StatsTrendChart.vue';
export {default as StatsDisclosureCard} from './StatsDisclosureCard.vue';
export {default as StatsResetDialog} from './StatsResetDialog.vue';
export {createStatsBackgroundInertController} from './useStatsBackgroundInert';
