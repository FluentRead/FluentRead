---
name: fluentread-ui-craft
description: >-
  FluentRead 浏览器扩展专属的 UI 工艺与交互规范（融合 Meso macOS 克制美学与 FluentRead DESIGN.md
  「澄明编辑精度 + 极简信息密度」），覆盖 Vue 3 + Element Plus + WXT 0.21、--fr-* 与 shadow-tokens.css
  双轨令牌、Popup / Options / Sidepanel / Document / Shadow DOM 多表面适配、多皮肤与亮暗主题隔离、
  同心圆角、亚像素层次、纯 GPU 动效与零依赖 Python 静态合规审计。
  Use whenever designing, building, refactoring, or reviewing FluentRead UI components,
  styles, layouts, skins, animations, or accessibility in Popup, Options, Sidepanel,
  Document reader, or Shadow DOM overlays.
---

# FluentRead UI Craft 规范（FluentRead × Meso）

本 Skill 将 **[Meso](https://meso.ac/)** 的原生克制美学与交互纪律，精准校准到 **FluentRead** 的浏览器扩展架构之上（**Vue 3 + Element Plus + WXT 0.21**、`src/ui/styles/tokens.css` 语义令牌、15 套可插拔 Popup 皮肤、亮/暗双主题以及 Popup / Options / Sidepanel / Document / Shadow DOM 五类运行表面），并与 [DESIGN.md](../../../DESIGN.md) 的「极简信息密度」与「澄明编辑精度」保持完全一致。

---

## 快速索引（按需渐进加载）

遵循渐进式披露原则，按当前任务只读取所需文档或运行对应脚本：

| 使用场景 | 文件路径 |
|---|---|
| Meso 借鉴与浏览器扩展适配矩阵（什么直接提升 FluentRead、什么必须本土改造） | [references/meso-insights-and-adaptation.md](./references/meso-insights-and-adaptation.md) |
| `--fr-*` 与 `shadow-tokens.css` 精确令牌映射、同心圆角数学、亚像素轮廓层级、多皮肤与暗色隔离、排版与 `tabular-nums` | [references/design-tokens-and-geometry.md](./references/design-tokens-and-geometry.md) |
| 纯 GPU 动效规范（`<= 220ms`）、反“AI 味”禁用清单、双重减少动效守卫、Element Plus 与 Shadow DOM 工艺细节 | [references/motion-and-craft.md](./references/motion-and-craft.md) |
| 零依赖 Python 3 静态合规审计器（支持 `--strict`、`--json`、`--paths`） | [scripts/audit_fluentread_ui.py](./scripts/audit_fluentread_ui.py) |
| 跨 Agent 发现入口 | 权威源：`.agents/skills/fluentread-ui-craft/`（Antigravity / Codex 原生发现）<br>符号链接：`.claude/skills/fluentread-ui-craft` → `../../.agents/skills/fluentread-ui-craft`（Claude Code 原生发现） |
| 仓库永久设计原则与技术门禁（权威基线） | [DESIGN.md](../../../DESIGN.md) · [tokens.css](../../../src/ui/styles/tokens.css) · [shadow-tokens.css](../../../src/ui/styles/shadow-tokens.css) |
| 自动化架构与令牌门禁测试 | [agentRuleEnforcement.test.ts](../../../tests/architecture/agentRuleEnforcement.test.ts) · [designSystemTokens.test.ts](../../../tests/designSystemTokens.test.ts) |

---

## 十条 FluentRead × Meso 核心原则

1. **安静底壳 + 单层悬浮/分组纸面（拒绝卡片套卡片）**
   - 90% 界面由高可读中性层次构成：画布底壳 `--fr-color-canvas`（亮 `#f6f7fa` / 暗 `#14171c`）、单层悬浮工作区/主表面 `--fr-color-surface`（亮 `#ffffff` / 暗 `#1c2028`，桌面 Options 悬浮纸面 `--fr-radius-sheet: 14px` + `--fr-shadow-sheet`）与柔和控件区 `--fr-color-surface-soft`。
   - 设置页强制使用 `SettingsGroup` + `SettingsItem` 单层分组行（禁止 `<el-row>` / `<el-col>` 栅格拼装与多层边框嵌套）；边界用极轻发丝线（`--fr-color-line` / `--fr-border-subtle`）或 `0.5px` 亚像素轮廓阴影（`--fr-shadow-ring` / `--fr-shadow-sheet`）建立秩序，杜绝厚重线框和背景径向光斑。

2. **中性导航为主 + 精准亮玫品牌预算**
   - 亮玫红（`--fr-color-brand: #ef4776` / 暗 `#f46590`）与高对比主操作色（`--fr-color-brand-action: #eb3a70` / 暗 `#e6376b`）仅用于**主 CTA、开启态开关、下拉勾选、核心图标强调与键盘焦点环**；单面板主 CTA 只保留一个明确落点。
   - 侧栏导航激活胶囊优先采用克制中性表面（`--fr-nav-picked` / `--fr-nav-hover`），侧栏底部的低频辅助入口（如 `modified-summary-trigger`）、常规徽章与未激活态保持安静中性灰（`--fr-neutral-badge-bg` / `--fr-neutral-badge-ink`）；成功/警告/错误/信息严格消费独立语义反馈色（`--fr-success`、`--fr-warning`、`--fr-danger`、`--fr-info`），不把状态色混作品牌强调。

3. **严格同心圆角数学（`外圆角 = 内圆角 + 间距`）**
   - 所有圆角收敛到 `tokens.css` 权威阶梯：`--fr-radius-xs (6px)`、`--fr-radius-sm (8px)`、`--fr-radius-md (10px)`、`--fr-radius-lg (12px)`、`--fr-radius-xl (16px)`、`--fr-radius-full (9999px)`（禁止旧式 `999px`）。
   - 嵌套控件严守同心关系：分段控件 `10px = 6px + 3px + 1px border`（紧凑 `8px = 6px + 2px`）、下拉菜单 `12px = 8px + 4px`、`SettingsGroup` 内部裁切 `calc(var(--fr-card-radius) - 1px)`。

4. **极简信息密度 + 渐进披露（一屏只说一件事）**
   - 合并 `DESIGN.md` 极简原则与 Meso 无边框分组行：删除重复副标题、解释性长段和前置态（未登录 / `needs-setup` / `locked`）下的禁灰下游面板。
   - 补充说明收进 `FieldHelp` / `UiTooltip` 悬停图标，低频与开发运维项收进 `SettingsDisclosure`（无副标题单行折叠）或紧凑角落弹层；开关与下拉即时保存并给平静反馈，不弹多余确认框。

5. **侧栏与列表点击“零意外”原则**
   - 点击 Options 侧栏分类、服务目录条目或站点规则行，**唯一动作**是在当前工作区展示或定位其配置视图——绝不顺手拉起外部标签页、发起破坏性网络探测或弹窗打断。
   - 跳转外链、打开独立标签页、触发真实连接探活必须放在明确标注的独立按钮里（例如「在新标签页打开」「测试连接」）。

6. **虚拟预览与真实执行严格隔离**
   - `PopupPreview`、`InterfaceSkinPreview`、`TranslationStylePreview`、`TranslationLoadingPreview`、`InformationHighlightPreview` 等画布预览必须是 **100% 纯本地虚拟预览**，绝不向外部服务发请求或改写用户正在浏览的真实网页。
   - 真实 API 测活、真实页面翻译、快捷键实效测试必须收拢在显式标注目标与动作的独立操作控件中。

7. **全表面令牌单一真源 + 皮肤与暗色零串色**
   - 严禁在 UI 样式中编写裸 `#hex` 颜色；所有页面与组件消费 `tokens.css`，Shadow DOM 浮层通过 `src/platform/shadow-ui/vue.ts` 注入与之 **1:1 对齐**的 `shadow-tokens.css`。
   - Popup 的 15 套 craft 皮肤严格限定在 `:root[data-popup-root]` 与 `.popup-skin-scope[data-popup-theme="light"|"dark"]` 三层隔离防火墙内，绝不污染 Options；同时兼容常暗皮肤（`cyber` / `terminal` / `midnight-gold` / `blueprint` / `starlight`）。

8. **克制排版、恒定字重与等宽数字纪律**
   - 统一消费 `var(--interface-font-family)`（禁止硬编码 `Inter`），字号严守 `>= 11px` 整数阶梯（`--fr-text-xs` 至 `--fr-text-2xl`），字重仅使用标准 `400 / 500 / 600 / 700`。
   - 计数、配额百分比、延迟毫秒、快照数、版本号统一启用 `font-variant-numeric: tabular-nums`；新增 Tab / 导航 / 分段按钮保持激活前后恒定 `font-weight: 500`，只通过颜色与底色切换区分选中，杜绝水平抖动。

9. **纯 GPU 合成动效 + 双重减少动效守卫**
   - 只动画化合成器属性（`transform`、`opacity`、`clip-path` 及低成本色值反馈），使用 `--fr-ease-out` 与 `90ms / 120ms / 160ms / 220ms` 阶梯（`--fr-duration-micro` 至 `--fr-duration-normal`，高频快捷键操作 `0ms`）。
   - 严禁 `* { transition }`、`transition: all`、`box-shadow` 过渡/关键帧脉冲、布局属性（`width`/`height`/`margin`/`padding`）过渡、以及按钮 `:hover` 上浮跳动（`translateY(-1px/-2px)`）。
   - 所有动效必须同时尊重系统 `@media (prefers-reduced-motion: reduce)` 与 FluentRead 应用内 `config.animations === false`（由 `applyInterfaceReducedMotion` 统一映射到根节点 `[data-reduced-motion="true"]`）。

10. **无障碍、触屏与 Shadow DOM 一等公民契约**
    - 新增设置中心交互按钮组件必须完整声明四项契约：`:focus-visible`（与 `:hover` 分离）、`@media (prefers-reduced-motion: reduce)`、`@media (forced-colors: active)`、`@media (any-pointer: coarse)`（触屏命中区与 `16px` 防 Safari 自动缩放输入）。
    - Shadow DOM 内的弹层（如 `UiSelect`）必须关闭 body teleport（`teleported: false`）、启用 `createShadowSelectOutside` 与视口感知弹出方向，并在捕获阶段拦截 `Escape` 避免误关外层抽屉/模态框。

---

## 标准四步工作流与验收清单

每次在 FluentRead 中新建组件、重构界面、调整样式或做 UI 评审时，按以下四步推进：

### 第 1 步：对齐表面契约、令牌与信息密度
1. 明确当前改动归属哪个运行表面：**Popup**（内容高度自适应、皮肤隔离、宽度随语言与皮肤变化）、**Options**（`SettingsGroup` + `SettingsItem`、侧栏零意外、无皮肤串色）、**Sidepanel / Document**（紧凑工具栏 + 表格/段落等宽数字）还是 **Shadow DOM 浮层**（`shadow-tokens.css` + `fr-` / `fluent-` 前缀 + `teleported: false`）。
2. 按 [DESIGN.md](../../../DESIGN.md) 删除冗余文案、重复主操作与前置态禁用控件；按 [references/design-tokens-and-geometry.md](./references/design-tokens-and-geometry.md) 检查全部颜色、圆角、字号、字重与 `tabular-nums`。
3. 按 [references/motion-and-craft.md](./references/motion-and-craft.md) 落实纯 GPU 动效、双重减少动效与四维无障碍契约。

### 第 2 步：运行 FluentRead UI Craft Python 静态合规审计
对整个 FluentRead UI 基线执行审计：
```bash
python3 .agents/skills/fluentread-ui-craft/scripts/audit_fluentread_ui.py .
```
对本次改动的具体文件或目录执行**严格模式**（零 Error 且零 Warning）：
```bash
python3 .agents/skills/fluentread-ui-craft/scripts/audit_fluentread_ui.py . \
  --paths src/ui/components/MyComponent.vue,src/features/settings/ui/MySection.vue \
  --strict
```
需要接入脚本或留存证据时输出 JSON：
```bash
python3 .agents/skills/fluentread-ui-craft/scripts/audit_fluentread_ui.py . --json
```

### 第 3 步：通过仓库架构与令牌 Vitest 门禁
运行 FluentRead 既有自动化 UI 门禁，确保未突破任何架构与对比度基线：
```bash
pnpm test:for -- tests/architecture/agentRuleEnforcement.test.ts tests/designSystemTokens.test.ts
```
检查项覆盖：
- `tokens.css` ↔ `shadow-tokens.css` 亮暗 1:1 对齐与 WCAG 2.2 AA 分层对比度；
- 零新增 `transition: all`、`* { transition }`、`hover translateY(-)`、裸 `#hex`、`<11px` 字号、非标字重、硬编码 `Inter`、设置页 `<el-row>/<el-col>`；
- 新增设置按钮组件的 `:focus-visible` / `prefers-reduced-motion` / `forced-colors` / `any-pointer: coarse` 契约。

### 第 4 步：多状态实机/视觉验收清单
结合仓库现有 UI 测试能力（`fluentread-extension-ui-test` / `fluentread-browser-translation-test`）或在真实扩展页面中逐项核验：
- [ ] **亮/暗双主题**：默认亮色与 `:root.dark` / `[data-theme="dark"]` 下表面分层清晰、无死黑/惨白刺眼、Element Plus popper 不发白漂浮。
- [ ] **皮肤与作用域隔离**：若涉及 Popup，至少验证默认皮肤 + 1 套浅色 craft 皮肤 + 1 套常暗 craft 皮肤（如 `cyber`），且 Options 设置页零受污染。
- [ ] **多语言与窄屏安全**：切换长文案语言（如 `en` / `ru` / `ja`）及窄视口（`<= 700px` / `<= 480px`）无截断、无横向溢出、不遮挡主操作。
- [ ] **键盘与降动效**：仅用 `Tab` / 方向键 / `Escape` 完成操作，焦点环清晰且不随鼠标 hover 误现；关闭 `config.animations` 或开启系统减少动效后无残留跳动动画。
- [ ] **零意外与隔离**：侧栏点击不触发外部跳转或副作用；预览画布不发真实网络请求。
