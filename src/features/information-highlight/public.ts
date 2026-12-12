/**
 * @file src/features/information-highlight/public.ts
 * 文件职责：提供信息高亮 feature 的纯本地内容脚本公共装配入口。
 * 主要内容：导出页面控制器与 highlight 名称常量；跨上下文纯数据类型另从 protocol 导入，纯算法从 domain/public 导入。
 * 模块边界：此出口不依赖后台、Worker 或网络服务，应用负责装配页面生命周期与可选的点击划词端口。
 */
export {installInformationHighlight, INFORMATION_HIGHLIGHT_NAME, type InformationHighlightController} from './content/runtime';
