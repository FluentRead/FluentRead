# FluentRead 设计令牌、同心几何与多主题排版规范

本参考文档直接映射自 `src/ui/styles/tokens.css`、`src/ui/styles/shadow-tokens.css` 与 `src/ui/styles/interface-skins/popup-skins-base.css`，并结合 Meso 的同心圆角、亚像素层次与排版纪律，给出在 FluentRead 中可直接照做的工程配方。

---

## 一、权威 `--fr-*` 语义令牌映射表

> **硬规矩**：UI 样式中严禁直接写裸 `#hex` 色值（`tokens.css`、`shadow-tokens.css`、`interface-skins/*.css` 与首帧防闪烁内联 CSS 除外）。动态混色统一使用 `color-mix(in srgb, var(--fr-color-brand) 18%, transparent)`。

### 1.1 中性表面与文字阶梯

| 语义角色 | 权威 `--fr-*` 变量 | 兼容短别名 | 浅色 (`:root`) | 深色 (`:root.dark`) | 对比度与用途 |
|---|---|---|---|---|---|
| 安静底壳 / 工作区画布 | `--fr-color-canvas` | — | `#f6f7fa` | `#14171c` | Options 背景、暗色 Popup 根画布，避免死黑/纯白漂移 |
| 单层主表面 / 卡片纸面 | `--fr-color-surface` | `--surface` | `#ffffff` | `#1c2028` | `SettingsGroup`、Options 悬浮工作区、Popup 主卡、浮层主底 |
| 柔和次表面 / 控件轨道 | `--fr-color-surface-soft` | `--surface-soft` | `#f7f8fb` | `#232833` | 分段轨道、弱化块、表格头、静息态浅底 |
| 交互悬停底色 | `--fr-color-surface-hover` | — | `#eff1f6` | `#2b313e` | 列表行、次级按钮、菜单项 hover |
| 抬升浮层表面 | `--fr-surface-elevated` | — | `#ffffff` | `#232833` | 下拉菜单、Tooltip、对话框 |
| 主文字 | `--fr-color-ink` | `--ink` | `#172033` | `#f1f3f7` | 对比度 ≥ 10:1（亮 16.27:1），浅色绝不用纯黑 `#000` |
| 次级说明文字 | `--fr-color-muted` | `--muted` | `#5d6678` | `#b0b9ca` | 严格 WCAG 2.2 AA ≥ 4.5:1（在 surface 与 surface-soft 均达标） |
| 标准发丝分割线 | `--fr-color-line` | `--line` | `#e7eaf1` | `#2f3542` | 卡片外边、设置行分隔线 |
| 极轻次级边界 | `--fr-border-subtle` | — | `#eef0f6` | `#2a303d` | 内部轻分隔、预览画布细框 |
| 强调边界（输入框焦点前/悬停） | `--fr-color-line-strong` | — | `#d2d7e2` | `#434b5c` | 交互控件悬停边框、分割增强 |
| 中性静息徽章 | `--fr-neutral-badge-bg` / `--fr-neutral-badge-ink` | — | `#f1f3f8` / `#4b5568` | `#282e3b` / `#c8d0de` | 侧栏底部修改计数、低噪音状态标签 |

### 1.2 品牌强调色分层（严格按对比度分级消费）

| 语义角色 | 变量名 | 浅色 | 深色 | 允许使用范围 |
|---|---|---|---|---|
| 图形与图标品牌色 | `--fr-color-brand` (`--brand`) | `#ef4776` | `#f46590` | Logo 图形、开关开启态、活跃图标（图形 AA ≥ 3.0:1） |
| 品牌小字与激活文字 | `--fr-color-brand-strong` (`--brand-strong`) | `#d4235a` | `#ff85ab` | 品牌文字链接、选中标签文字、焦点环主色（文本 AA ≥ 4.5:1） |
| 主 CTA 实心底色 | `--fr-color-brand-action` | `#eb3a70` | `#e6376b` | 实心主按钮底色（配 `#ffffff` 白字 ≥ 3.5:1） |
| 主 CTA 悬停色 | `--fr-color-brand-action-hover` | `#dc2d63` | `#ef4778` | 主按钮 `:hover` 状态 |
| 主 CTA 同色微渐变 | `--fr-color-brand-action-gradient` | `linear-gradient(135deg, #f45686, #e53268)` | `linear-gradient(135deg, #f35484, #df2e63)` | 仅限页面唯一主 CTA（如翻译主按钮） |
| 柔粉选中底色 | `--fr-color-brand-soft` (`--brand-soft`) | `#fff0f5` | `rgba(244, 101, 144, .16)` | 轻强调胶囊底、下拉选中悬停底（配 `--fr-color-brand-strong` 或 `--fr-color-brand-on-soft`） |
| 品牌柔边 | `--fr-color-brand-border` | `color-mix(in srgb, var(--fr-color-brand) 32%, var(--fr-color-line))` | 同左 | 选中卡片或轻强调按钮边界 |

### 1.3 语义反馈色（独立于品牌色，文本均 ≥ 4.5:1）

- **成功**：`--fr-success`（文字） / `--fr-success-soft`（浅底）；独立状态指示灯点消费 `--fr-success-indicator` + `--fr-success-indicator-ring`（保持通透鲜活，不和深绿文字混用）。
- **警告**：`--fr-warning` / `--fr-warning-soft`。
- **危险/错误**：`--fr-danger` / `--fr-danger-soft`。
- **信息**：`--fr-info` / `--fr-info-soft`。

### 1.4 Meso 增补工艺令牌契约（Additive `--fr-*`）

以下增补令牌以向后兼容方式纳入 `tokens.css` 并保持与 `shadow-tokens.css` 1:1 对齐（消费端始终附带安全回退值 `var(--fr-*, fallback)`）：

| 语义角色 | 权威 `--fr-*` 变量 | 用途说明 |
|---|---|---|
| 悬浮工作区纸面圆角 | `--fr-radius-sheet` (`14px`) | Options 桌面端（`> 700px`）单层悬浮工作区纸面圆角 |
| 微悬停即时时长 | `--fr-duration-micro` (`90ms`) | 列表行 hover、控件背景与文字微反馈 |
| 中性导航选中/悬停底 | `--fr-nav-picked` / `--fr-nav-hover` | 侧栏克制单色胶囊选中态与悬停态（避免彩色导航喧宾夺主） |
| 控件柔和轨道/悬停底 | `--fr-field-bg` / `--fr-field-hover` | 分段轨道、搜索框、次级控件柔和填充 |
| 亚像素轮廓与悬浮阴影 | `--fr-shadow-ring` / `--fr-shadow-sheet` / `--fr-shadow-thumb` | Retina `0.5px` 轮廓环、Options 悬浮纸面阴影、分段滑块阴影 |

### 1.5 焦点环统一令牌
```css
:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
}
/* 阴影型焦点环（用于输入框/卡片容器） */
.fr-field:focus-within {
  box-shadow: var(--fr-focus-ring);
}
```

---

## 二、同心圆角数学（`外圆角 = 内圆角 + 间距`）

FluentRead 将全部圆角收敛为统一阶梯（禁止 `border-radius: 999px` 或随意 `5px / 7px / 9px / 13px`）：

| Token | 值 | 典型用途 |
|---|---|---|
| `--fr-radius-xs` | `6px` | 紧凑内嵌项（分段滑块、菜单选项、小图标底、快捷键 `<kbd>`） |
| `--fr-radius-sm` | `8px` | 输入框、按钮、下拉触发器（`--fr-control-radius`）、侧栏导航项 |
| `--fr-radius-md` | `10px` | 分段控件外轨道、紧凑弹出菜单、二级卡片 |
| `--fr-radius-lg` | `12px` | `SettingsGroup` 卡片（`--fr-card-radius`）、标准浮层菜单（`--fr-menu-radius`） |
| `--fr-radius-sheet` | `14px` | Options 桌面端单层悬浮主工作区纸面 |
| `--fr-radius-xl` | `16px` | 大瓷砖、云同步服务商磁贴、大模态弹窗 |
| `--fr-radius-full` | `9999px` | 胶囊按钮、开关轨道、圆形状态点、圆形徽章（**严禁使用 `999px`**） |

### 关键组件同心校验表

| 嵌套组合 | 外圆角 | 内边距 / 边框补偿 | 内圆角 | 公式校验 |
|---|---|---|---|---|
| Options 悬浮工作区纸面 → 内部卡片 | `--fr-radius-sheet` (`14px`) | 外留白 `8px`（`margin: 8px 8px 8px 0`） | `--fr-radius-lg` (`12px`) | 独立单层纸面 |
| `SettingsGroup` 外框 → 内部滚动/标题裁切 | `--fr-card-radius` (`12px`) | `1px` border | `calc(var(--fr-card-radius, 12px) - 1px)` (`11px`) | `12 = 11 + 1` |
| `SegmentedControl` 标准轨道 → 选项按钮 | `--fr-radius-md` (`10px`) | `3px` padding + `1px` border | `--fr-radius-xs` (`6px`) | `10 = 6 + 3 + 1` |
| `SegmentedControl.compact` → 滑块/选项 | `--fr-control-radius` (`8px`) | `2px` padding | `--fr-radius-xs` (`6px`) | `8 = 6 + 2` |
| 下拉菜单浮层（`UiSelect`）→ 菜单选项 | `--fr-radius-lg` (`12px`) | `4px` padding | `--fr-radius-sm` (`8px`) | `12 = 8 + 4` |
| 紧凑浮层菜单 → 菜单选项 | `--fr-radius-md` (`10px`) | `4px` padding | `--fr-radius-xs` (`6px`) | `10 = 6 + 4` |
| 大弹窗/瓷砖卡片 → 内部主按钮 | `--fr-radius-xl` (`16px`) | `8px` padding | `--fr-radius-sm` (`8px`) | `16 = 8 + 8` |

---

## 三、亚像素轮廓层级与阴影配方

借鉴 Meso 的 `0.5px` 亚像素轮廓环思路，并严格兼容 FluentRead 明暗双主题与皮肤系统：

| 层级 | FluentRead Token / 配方 | 适用对象 |
|---|---|---|
| L0 底壳 | `background: var(--fr-color-canvas); box-shadow: none;` | Options 根背景、暗色 Popup 背景 |
| L1 静态分组纸面 | `background: var(--fr-color-surface); border: 1px solid var(--fr-color-line); box-shadow: var(--fr-card-shadow);` | `SettingsGroup`、静态卡片（亮色极轻 `--fr-shadow-xs`，暗色 `--fr-card-shadow: none` 靠明度阶梯分层） |
| L1.5 亚像素微浮纸面与滑块 | 消费 `--fr-shadow-sheet` / `--fr-shadow-ring` / `--fr-shadow-thumb`：<br>亮色参考：`0 1px 4px rgba(23, 32, 51, 0.045), 0 0 0 0.5px rgba(23, 32, 51, 0.075)`<br>暗色参考：`0 2px 12px rgba(0, 0, 0, 0.30), 0 0 0 0.5px rgba(255, 255, 255, 0.09)` | Options 桌面端 `14px` 悬浮工作区纸面、分段滑块、悬浮小徽章（全部静态声明，**严禁对 `box-shadow` 做 transition**；并在 `forced-colors: active` 保留显式边框） |
| L2 主 CTA 按钮 | `background: var(--fr-color-brand-action-gradient); box-shadow: var(--fr-shadow-brand-action);` | 页面唯一主操作（悬停时优先切背景与不透明度，避免过渡 `box-shadow`） |
| L3 下拉与浮层菜单 | `background: var(--fr-surface-elevated); box-shadow: var(--fr-shadow-md);` | `UiSelect` popper、Tooltip、快捷抽屉 |
| L4 模态对话框 / 划词大卡片 | `background: var(--fr-surface-elevated); box-shadow: var(--fr-shadow-lg);` | `CustomHotkeyInput`、确认弹窗、跨页浮层 |

---

## 四、明暗双主题、Shadow DOM 与多皮肤兼容规则

1. **常规扩展页（Options / Popup / Document / Sidepanel）**
   - 亮色读取 `:root`，暗色读取 `:root.dark`（同时声明 `color-scheme: dark` 确保原生滚动条与表单控件同步变暗）。
2. **Shadow DOM 浮层（划词、圈选、图片、视频、词库回顾）**
   - 宿主由 `src/platform/shadow-ui/vue.ts` 注入 `@layer fr-t { shadow-tokens.css }`。
   - 暗色选择器必须同时覆盖 `:host([data-theme="dark"])`、`:host(.fr-dark-theme)` 以及 `@media (prefers-color-scheme: dark)` 下的 `:host([data-theme="auto"])`。
   - 修改 `tokens.css` 的核心变量时，**必须同步更新** `shadow-tokens.css` 以通过 `tests/designSystemTokens.test.ts` 的 1:1 对齐断言。
3. **Popup 15 套 Craft 皮肤三层隔离**
   - 皮肤变量与规则只能写在 `:root[data-popup-root]` 或 `.popup-skin-scope` 作用域内，绝不泄漏到 Options。
   - 设置页内的皮肤预览（`InterfaceSkinPreview`、`PopupPreview`）必须包裹在 `.popup-skin-scope[data-popup-theme="light"|"dark"]` 中，阻断 Options `:root.dark` 向浅色预览串色。
   - 涉及常暗皮肤（`cyber`、`terminal`、`midnight-gold`、`blueprint`、`starlight`）时，确保非激活指示点、次要图标和提示气泡仍具足够对比度。

---

## 五、排版阶梯、字重与 `tabular-nums`

### 5.1 字体与渲染
```css
/* 消费用户可选界面字体，严禁硬编码 Inter */
font-family: var(--interface-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);
font-synthesis: none;
text-rendering: optimizeLegibility;
-webkit-font-smoothing: antialiased;
```
等宽代码、API 端点、按键符号与统计数值辅助场景使用 `var(--fr-font-mono)`。

### 5.2 7 级整数像素字号（严禁 `<11px` 或小数像素如 `11.5px`）

| Token | 字号 | 适用场景 |
|---|---|---|
| `--fr-text-xs` | `11px` | 侧栏分组小标、紧凑徽章、辅助微注、版本号（下限红线） |
| `--fr-text-sm` | `12px` | 表单说明、按钮/下拉/分段选项、次要元数据 |
| `--fr-text-base` | `13px` | 设置行主标题、侧栏导航项、常规正文 |
| `--fr-text-md` | `14px` | 卡片主标签、服务名称、阅读正文 |
| `--fr-text-lg` | `15px` | `SettingsGroup` 标题（`--fr-card-title-size`）、抽屉标题 |
| `--fr-text-xl` | `18px` | 区块主标题、空状态标题 |
| `--fr-text-2xl` | `24px` | 页面级标题、关键统计大数字 |

### 5.3 字重与防抖动纪律
- **仅使用标准字重**：`400`（Regular）、`500`（Medium）、`600`（Semibold）、`700`（Bold）。禁止 `550 / 560 / 650 / 750` 等非标字重（受 `agentRuleEnforcement.test.ts` 拦截）。
- **激活态恒定字重**：Tab、侧栏导航与分段按钮在默认态与激活态保持恒定 `font-weight: 500`，只靠文字对比度（`--fr-color-muted` → `--fr-color-ink` / `--fr-color-brand-strong`）与背景胶囊区分，避免切换时文字宽度跳变。
- **强制 `tabular-nums`**：以下元素必须声明 `font-variant-numeric: tabular-nums`：
  - 翻译字符/Token/费用统计数字与图表坐标；
  - 进度百分比、模型下载速率、重试倒计时、毫秒延迟；
  - 修改项计数徽章、词库/快照数量、日期时间戳与版本号。
- **4px 空间栅格**：间距优先消费 `--fr-space-1 (4px)`、`--fr-space-2 (8px)`、`--fr-space-3 (12px)`、`--fr-space-4 (16px)`、`--fr-space-5 (20px)`、`--fr-space-6 (24px)`、`--fr-space-8 (32px)`。
