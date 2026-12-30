/**
 * @file src/ui/components/stats/index.ts
 * 文件职责：集中导出统计类界面共享的通用展示原语、SVG 几何函数与公开类型，避免业务面板逐个深入内部文件路径引用。
 * 主要内容：统一对外暴露工具栏、KPI 摘要卡、指标提示按钮、趋势柱图/面积图、环形占比图、可折叠明细抽屉、安全清除弹窗以及 chartGeometry 纯几何计算工具。
 * 模块边界：仅做组件、工具与类型再导出，不引入任何统计聚合、翻译服务或存储模块，保持 src/ui 层的纯粹性。
 */
export {default as StatsInfoHint} from './StatsInfoHint.vue';
export {default as StatsKpiCard} from './StatsKpiCard.vue';
export {default as StatsDonutChart, type StatsDonutSlice} from './StatsDonutChart.vue';
export {default as StatsToolbar, type StatsRangeOption} from './StatsToolbar.vue';
export {
    default as StatsTrendChart,
    type StatsBarTone,
    type StatsTrendBarItem,
    type StatsTrendBarSegment,
    type StatsTrendLegendItem,
    type StatsTrendMetricOption,
    type StatsTrendViewMode,
} from './StatsTrendChart.vue';
export {default as StatsDisclosureCard} from './StatsDisclosureCard.vue';
export {default as StatsResetDialog} from './StatsResetDialog.vue';
export {createStatsBackgroundInertController} from './useStatsBackgroundInert';
export {
    buildAreaPath,
    buildDonutArcs,
    buildMonotoneSplinePath,
    buildNiceTicks,
    computeClampedTooltipLeftPercent,
    parseMetricNumber,
    type ChartPoint,
    type DonutArcDescriptor,
    type DonutArcOptions,
    type DonutSliceInput,
    type StatsChartTone,
} from './chartGeometry';
