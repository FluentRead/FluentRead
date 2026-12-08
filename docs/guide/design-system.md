---
title: 设计系统与组件预览
description: 查看流畅阅读的颜色、字体与真实 Vue 组件，比较不同主题、皮肤与视口下的交互。
---

# 设计系统与组件预览

在静态 Storybook 展示站查看流畅阅读的颜色、字体与真实 Vue 控件，测试浅色、深色与 16 套界面皮肤（4 系列）。展示站纯本地运行，不会读取你的扩展配置。

<a class="bv-button bv-primary" href="/storybook/?path=/docs/foundations-colors--docs" target="_blank" rel="noopener noreferrer">打开组件展示站 →</a>

::: tip 与真实扩展共用组件与设计令牌
扩展中的**设置 → 基础配置 → 外观与界面**与 Storybook 展示站直接复用 `src/ui/components/` 和 `src/ui/styles/tokens.css` 中的同一套 Vue 组件与样式变量。
:::

## 使用展示站

1. 在左侧目录选择分区或组件，打开文档页或交互示例。
2. 在顶部工具栏切换浅色/深色主题、皮肤或组件语言（说明与示例文案保持原语言）。
3. 在 **Controls** 面板调整禁用状态、图标尺寸或进度值等参数。
4. 切换 Popup、Mobile 与 Desktop 视口，检查窄屏换行、键盘焦点与真实交互。

| 分区 | 内容 |
| --- | --- |
| **Overview** | 组件展示站整体介绍 |
| **Foundations** | 主题颜色、文字对比度、字体、圆角与阴影令牌 |
| **UI** | 下拉框、开关、折叠卡片、进度条、图标、按钮与弹窗 |
| **Examples** | 真实设置卡片组合示例，覆盖长文案与窄屏验证 |

> 提示：展示站不会读取或修改扩展设置，也不会下载模型或字体；未安装字体会自动回退至系统字体。

## 参与界面开发

在仓库根目录安装依赖后即可本地启动 Storybook（默认监听 `http://127.0.0.1:6006`）：

```sh
pnpm install --frozen-lockfile
pnpm storybook
```

示例与配置位于 `docs/development/storybook/`，直接复用 `src/ui/components/` 与 `src/ui/styles/` 中的真实组件和样式。

### 卡片与层级规范

- 设置页直接呈现页内导航或内容，页面标题由侧栏、窄屏分类与无障碍标题承担。
- 设置卡片复用 `src/features/settings/ui/components/` 中的 `SettingsGroup`、`SettingsItem` 与 `SettingsDisclosure`，颜色与间距统一读取 `src/ui/styles/tokens.css`。
- 常用设置保持默认展开，次要设置可折叠并在摘要保留待配置或失败状态；折叠时保留草稿，请求与保存由调用方负责。
- 标题与说明放在同一区域，每个操作区只留一个主按钮，技术细节放入帮助入口。
- 遵循 `DESIGN.md` 的**极简信息密度与图标优先原则**：删除重复说明与次要副标题，前置态隐藏不可用的下游控件，优先用图标、微动效与悬停提示传达状态和原理，将开发/低频运维项收拢进图标弹层或单行折叠区。
- 任务弹窗与确认框共用 `src/ui/styles/dialogs.css`：正文内部滚动、底部操作常驻，取消按钮只执行取消。
- 独立控件使用 `settings-controls.css` 与 `fr-settings-controls` 容器，统一开关尺寸、触控热区与键盘焦点。
- 提交前务必检查深色主题、窄屏换行、长文案、键盘焦点，以及展开再收起后的草稿保留状态。

### 本地构建与校验

```sh
pnpm storybook:typecheck
pnpm docs:build:site
pnpm storybook:check
pnpm docs:check
pnpm docs:preview
```

`docs:build:site` 会将展示站打包到文档产物的 `storybook/` 子目录，与 GitHub Pages 发布产物一致。

## 参考与来源

组件与样式全部基于流畅阅读自身的 Vue、Element Plus 与 Vite 独立实现。工具说明见 [Storybook Vue 与 Vite 文档](https://storybook.js.org/docs/8/get-started/frameworks/vue3-vite)。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/config/appearance">译文外观与阅读辅助 →</a>
    <a href="/config/">设置中心概览 →</a>
    <a href="/guide/support">赞助与支持 →</a>
  </div>
</div>
