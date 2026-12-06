/**
 * @file src/features/information-highlight/domain/public.ts
 * 文件职责：向设置界面与阅读运行时公开智能高亮的纯算法与呈现规则，使预览与真实绘制共用同一套跨段 TF-IDF、色板、浓度和词项选择。
 * 主要内容：再导出色板、透明度、热力层级、文档语料构建器以及单段/多段关键词评分与选区函数；不含页面控制器或浏览器接口。
 * 模块边界：只是纯算法的公共出口，不读取 DOM、配置存储或网络；内容脚本入口仍是 feature 根目录的 public。
 */
export {
    INFORMATION_HIGHLIGHT_COLORS,
    INFORMATION_HIGHLIGHT_LEVELS,
    INFORMATION_HIGHLIGHT_PALETTES,
    informationHighlightOpacity,
    presentInformationHeatmap,
    type InformationHeatmapCalibration,
    type InformationHeatmapSpan,
} from './presentation';
export {scoreInformationDocument, scoreInformationKeywords, selectInformationSpans} from './keywords';
export {createInformationDocumentCorpus, type InformationCorpusStats, type InformationDocumentCorpus} from './corpus';
