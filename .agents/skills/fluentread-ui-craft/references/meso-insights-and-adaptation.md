# Meso 设计洞察与 FluentRead 浏览器扩展适配矩阵

本文档明确区分两类知识：**哪些 Meso (`meso.ac`) 原生 macOS 工艺应直接吸收以拔高 FluentRead 的质感**，以及**哪些桌面原生假设在浏览器扩展架构下必须改造或摒弃**，避免机械照搬导致“水土不服”或破坏 FluentRead 既有测试与多皮肤契约。

---

## 一、总览迁移矩阵

| 维度 | Meso 原生 macOS 模式 | FluentRead 决策 | FluentRead 落地方式与归属文件 |
|---|---|---|---|
| 底壳与纸面层次 | 安静底壳 `--p-chrome` + 单层 `14px` 悬浮纸面 `--p-canvas`，零卡片套卡片 | **直接吸收并令牌化** | `--fr-color-canvas` 底壳 + 单层 `--fr-color-surface`（`SettingsGroup` / Popup 主卡），禁止在 `SettingsGroup` 内再套带边框卡片 |
| 亚像素轮廓阴影 | `0 0 0 0.5px rgba(...)` 配合极轻柔光，拒绝厚重线框 | **吸收用于亮暗与浮层** | 配合 `--fr-shadow-xs` / `--fr-shadow-md` 与 `--fr-border-subtle`，在 Retina 屏用亚像素轮廓替代重边框与旧式粉色光晕 |
| 同心圆角数学 | `外圆角 = 内圆角 + 间距`（`14 / 12 / 10=6+4 / 8=6+2`） | **直接吸收并映射 `--fr-radius-*`** | 收敛到 `6 / 8 / 10 / 12 / 16 / 9999px`（`--fr-radius-xs..full`），彻底淘汰零散圆角与 `999px` |
| 单色克制导航与强调色预算 | 侧栏纯中性灰选中，苹果蓝只给开关/焦点/主图 | **保留克制预算，品牌色归 FluentRead** | 保留 FluentRead 亮玫红（`--fr-color-brand` / `--fr-color-brand-action`）作为唯一主强调色；低频入口（如侧栏底部 `modified-summary-trigger`）和普通徽章保持安静中性灰 |
| 侧栏点击“零意外” | 点侧栏只切右侧配置，绝不拉起外部 App | **完全采用** | 点 Options 侧栏分组、服务条目或站点规则只展示当前配置，不自动打开外链、不发真实 API 探活、不改当前网页状态；外部操作放在显式按钮 |
| 虚拟预览 vs 实机执行隔离 | 点硬件图仅本地虚拟预览，实机触发收敛到独立测试行 | **完全采用** | `PopupPreview`、`InterfaceSkinPreview`、`TranslationStylePreview`、`TranslationLoadingPreview`、`InformationHighlightPreview` 仅做纯本地视觉预览；真实翻译/测活走显式按钮 |
| 点击录制快捷键 UX | 点按键胶囊进入录制态、`event.code` 解析、`Esc` 优雅取消、一键恢复默认 | **对齐并增强现有组件** | 复用 `src/ui/components/CustomHotkeyInput.vue`，结合冲突提示、纯修饰键忽略、`Escape` 仅取消录制与一键清除/恢复 |
| 渐进披露进无边框分组行 | 高阶能力收进无边框分组行，无冗余副标题，开关即时保存 | **与 `DESIGN.md` 深度融合** | 强制 `SettingsGroup` + `SettingsItem` + `FieldHelp` + `SettingsDisclosure`；前置态（`needs-setup` / `locked`）隐藏不可用下游表单 |
| 纯 GPU 动效 + 反 AI 味 | 仅动画 `transform`/`opacity`/`clip-path`，`<=220ms`，恒定字重，双重降动效 | **完全采用并接入审计** | 消费 `--fr-ease-out` + `120/160/220ms`，严禁 `transition: all`、`box-shadow` 过渡、布局过渡、hover 上浮与激活字重跳变 |
| 原生窗口壳（红绿灯/等比例锁/拖拽区/毛玻璃/藏 Dock） | `NSWindow` `880×620`、`SetAspectRatio`、`--app-region: drag`、`Vibrancy` | **摒弃（不适用于扩展）** | 浏览器管理 Popup 与标签页窗口；Popup 采用内容自适应高度（`max-height: 560px`）与按语言/皮肤定宽，Options 采用全视口响应式布局 |
| `--p-*` 变量与 Tailwind 工具类 | `--p-chrome` / `--p-accent` + Tailwind CSS | **禁止照搬** | FluentRead 强制 **Vue 3 + Element Plus + WXT 0.21 + `--fr-*` 语义 CSS**，`agentRuleEnforcement.test.ts` 明确禁止引入 Tailwind / React |

---

## 二、九项直接拔高 FluentRead 的 Meso 模式详解

### 1. 安静底壳 + 单层分组纸面
- **Meso 启发**：真正耐看的工具界面不是靠“给每个模块加阴影卡片”，而是让背景退后一步，让内容表面成为唯一清晰的视觉主体。
- **FluentRead 落地**：
  - Options 工作区背景为 `--fr-color-canvas`，设置卡片由 `SettingsGroup` 承载单层 `--fr-color-surface`，内部设置行仅靠 `1px solid var(--fr-card-border)` 分隔。
  - **禁止**在 `SettingsGroup` 里再嵌套圆角实线子卡片包一层又一层；如确需局部预览画布或对比区，使用低对比 `--fr-color-surface-soft` 无重框区块即可。

### 2. 亚像素轮廓阴影与零“装饰性光斑”
- **Meso 启发**：在 Retina 屏幕上，`0 0 0 0.5px rgba(...)` 叠加轻微垂直柔光，比厚重 `1px` 边框或高饱和投影更精致。
- **FluentRead 落地**：
  - 浮层、弹出菜单、工具提示采用 `--fr-shadow-md` / `--fr-shadow-lg` 搭配亚像素边缘，呼应 `tests/designSystemTokens.test.ts` 已确立的“移除径向光斑与 Logo 粉色光晕”基线。
  - 深色模式下（`:root.dark`）主卡片不靠黑糊糊的阴影浮起，而靠清晰的亮度阶梯（`#14171c` → `#1c2028` → `#232833`）与微弱轮廓线区分层级。

### 3. 同心圆角数学
- **Meso 启发**：内圆角随手乱填是界面显得“拼凑感”的头号元凶；内圆角必须等于 `外圆角 - 内边距`。
- **FluentRead 落地**：全部使用 `--fr-radius-xs (6px)` 到 `--fr-radius-full (9999px)` 五级阶梯，详见 [references/design-tokens-and-geometry.md](./references/design-tokens-and-geometry.md)。

### 4. 克制的单色基础与精准品牌预算
- **Meso 启发**：如果导航、徽章、边框、按钮全都在亮色发光，主操作就会彻底失去焦点。
- **FluentRead 落地**：
  - 遵循 `DESIGN.md`：**90% 中性，10% 亮玫点睛**。
  - 仅主 CTA（`--fr-color-brand-action` / `--fr-color-brand-action-gradient`）、当前激活指示、核心品牌图标与 `:focus-visible` 消费品牌色。
  - 侧栏底部的「已修改设置」按钮（`.modified-summary-trigger`）在静息态保持中性灰底与中性徽章（已在 `designSystemTokens.test.ts` 锁死，严禁改回亮玫色框）。

### 5. 侧栏与列表点击“零意外”
- **Meso 启发**：用户的信任来自可预测性——点一个条目只是“查看和配置它”，绝不应该突然跳转页面、触发请求或抢占焦点。
- **FluentRead 落地**：
  - Options 侧栏点击只切换当前视图或锚点定位。
  - 服务目录（`ServiceCatalog`）选中某翻译服务只打开右侧配置面板，绝不自动调用外部 API 探活。
  - 站点规则列表选中某站点只展开编辑区，绝不自动打开该网站。

### 6. 虚拟预览与真实执行严格隔离
- **Meso 启发**：用户敢大胆探索配置，前提是知道“点预览不会弄坏真实环境”。
- **FluentRead 落地**：
  - 皮肤工作室（`InterfaceSkinPreview`）、弹窗布局预览（`PopupLayoutPreview`）、译文样式预览（`TranslationStylePreview`）、加载样式预览（`TranslationLoadingPreview`）与智能高亮预览（`InformationHighlightPreview`）全部使用本地静态示例与作用域隔离容器（如 `.popup-skin-scope`），**零真实翻译请求、零宿主 DOM 副作用**。
  - 真实的连通性测试、立即同步、全页翻译必须放在显式标注动作与对象的按钮中，并在进行中给出清晰状态反馈。

### 7. 点击录制快捷键体验
- **Meso 启发**：手工下拉拼凑修饰键很反人类，点击胶囊直接录制、自动识别按键、按 `Esc` 优雅退出且可一键恢复才符合直觉。
- **FluentRead 落地**：
  - 统一复用 `src/ui/components/CustomHotkeyInput.vue`（与 `src/core/hotkey` 解析规则）。
  - 关键工艺检查点：
    - macOS 下优先兼容物理键码语义，避免 `Option + 字母` 产生 `∂` / `ø` 乱码；
    - 忽略单独按下的修饰键，仅在完整组合确认后更新状态；
    - `Escape` 优先取消录制或关闭当前弹层并阻止冒泡，不误伤外层设置页/抽屉；
    - 提供清晰的冲突告警、推荐预设与一键清除/恢复默认。

### 8. 渐进披露进无边框分组行
- **Meso 启发**：强大的配置自由度不等于杂乱表单——按用户心智分组，把低频参数藏在干净的次级入口。
- **FluentRead 落地**：
  - 与 `DESIGN.md` 第 1 节三条铁律直接对齐：
    1. 未登录 / `needs-setup` / `locked` 状态下**隐藏**下游不可用表单；
    2. 补充解释放进 `SettingsItem` 的 `help` 属性（渲染为 `FieldHelp` 图标），不把三行小字摊在界面上；
    3. 开发者/高级运维项收进 `SettingsDisclosure` 单行折叠区（默认收起）；
    4. 常规布尔开关和选择器即时生效并平静提示，不为低风险开关弹确认模态框。

### 9. 纯 GPU 动效与零抖动交互
- 完整规范见 [references/motion-and-craft.md](./references/motion-and-craft.md)。

---

## 三、浏览器扩展必须本土适配的六大边界

以下 Meso 桌面假设**严禁**原样套用到 FluentRead，必须按浏览器扩展工程规则改造：

### 1. 无原生 macOS 窗口控制权
- **不适用**：`NSWindow` 标题栏隐藏、`TrafficLightPosition`、`--app-region: drag`、`SetAspectRatio(880/620)`、`DisableFullScreen`、`NSVisualEffectView` 毛玻璃、`LSUIElement` / 藏 Dock。
- **FluentRead 正确做法**：
  - **Options / Document**：运行在浏览器标签页（或 userscript 视口级 Shadow DOM）内，必须完整适配桌面宽屏、平板与窄屏（`<= 700px`、`<= 480px`），不人为锁死单一宽高比。
  - **Sidepanel**：运行在浏览器侧边栏窄容器内，采用纵向单列流式布局与紧凑顶部工具条。

### 2. 坚持 `--fr-*` 令牌与 Vue 3 + Element Plus（禁 Tailwind / `--p-*`）
- FluentRead 的 `tests/architecture/agentRuleEnforcement.test.ts` 明确锁死 **Vue 3 + Element Plus + WXT 0.21**，**禁止**引入 `tailwindcss`、`react` 或并行 `--p-*` 命名空间。
- 所有视觉能力必须沉淀到 `src/ui/styles/tokens.css` 与 `src/ui/styles/shadow-tokens.css`。

### 3. 品牌色与 15 套 Popup Craft 皮肤体系
- FluentRead 的品牌人格是「澄明中性 + 亮玫红」（`#ef4776` / `#eb3a70`），不是 Meso 的苹果蓝（`#1a7cff`）。
- Popup 拥有 15 套可插拔 craft 皮肤（`src/ui/styles/interface-skins/`）：
  - 皮肤选择器严格限定在 `:root[data-popup-root]` 与 `.popup-skin-scope[data-popup-theme="light"|"dark"]`；
  - 新增 Popup 元素时必须确保在默认皮肤、浅色 craft 皮肤与常暗 craft 皮肤（`cyber`、`terminal`、`midnight-gold`、`blueprint`、`starlight`）下均可读且不破坏皮肤画布。

### 4. Popup 的极致紧凑与跨浏览器视口约束
- 工具栏 Popup 不能使用固定大窗比例：
  - 宽度由 `--fluentread-localized-popup-width` / `--interface-popup-width`（默认 `320px`，西文/俄文/日文自动放宽）驱动；
  - 高度遵循 `[data-popup-height="content"]` 随内容自然伸缩，上限 `max-height: 560px` 内滚动；
  - 面向 Safari / Firefox Android 粗指针设备时，命中区放宽至 `46px`，搜索/表单输入框使用 `16px` 字号防止 iOS Safari 聚焦自动放大。

### 5. Shadow DOM 隔离与宿主网页防御
- 划词翻译、圈选翻译、浮球、图片/漫画翻译、视频字幕面板、userscript 快捷设置等界面运行在宿主网页的 **Shadow DOM** 中：
  - 挂载统一走 `src/platform/shadow-ui/vue.ts`（`@layer fr-f, fr-t`、`:host { all: initial !important }`、`zoom: var(--fr-host-zoom, 1)`）；
  - 令牌必须来自 `shadow-tokens.css`，不能假设宿主页存在 `:root` 上的 `tokens.css`；
  - 内容脚本相关类名/ID 坚持 `fr-` / `fluent-` 前缀；Element Plus 下拉（`UiSelect`）在 ShadowRoot 内必须自动关闭 `teleported` 避免弹层逃逸到宿主 `<body>` 丢失样式。

### 6. 自动化门禁优先于口头约束
- Meso 的静态审计脚本检查 `--p-*` 与 `main.go`；FluentRead 使用专属的 [audit_fluentread_ui.py](../scripts/audit_fluentread_ui.py) 配合 Vitest `agentRuleEnforcement.test.ts` 与 `designSystemTokens.test.ts` 形成双重机械护栏。
