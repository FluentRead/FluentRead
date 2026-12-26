# FluentRead 纯 GPU 动效、反“AI 味”护栏与组件工艺

融合 **Meso (`meso.ac`)**、**Emil Design Engineering** 与 **FluentRead `DESIGN.md`** 的工程细则，聚焦浏览器扩展环境下的流畅度、可打断性、Element Plus 定制与 Shadow DOM 避坑。

---

## 一、纯 GPU 动效时长与缓动表

所有动效消费 `src/ui/styles/tokens.css`（或 `shadow-tokens.css`）物理令牌，时长上限严格 `<= 220ms`：

| 交互类型 | FluentRead Token | 时长 | 缓动曲线 | 允许动画的属性 |
|---|---|---|---|---|
| 即时悬停 / 色值反馈 | `--fr-duration-micro` | `90ms` | `--fr-ease-out` (`cubic-bezier(0.23, 1, 0.32, 1)`) | `background-color`、`color`、`border-color` |
| 微按压触感（`:active`） | `--fr-duration-instant` | `120ms` | `--fr-ease-out` | `transform: scale(0.97–0.985)` |
| 开关滑动、胶囊切换、轻浮层淡入 | `--fr-duration-fast` | `160ms` | `--fr-ease-out` | `transform` (`translate3d` / `scale`)、`opacity`、`background-color` |
| 抽屉滑入、面板切换、分段滑块（`translate3d`） | `--fr-duration-normal` | `220ms` | `--fr-ease-out` / `--fr-ease-in-out` | `transform`、`opacity`、`clip-path` |
| 高频快捷键、键盘连续导航、实时搜索过滤 | **零动画** | `0ms` | — | 瞬时响应，零延迟拖影 |

### 动效三条铁律
1. **缓出为主，拒绝 `ease-in`**：点击与入场必须用强减速 `--fr-ease-out`（起步快、落点稳）；`linear` 只允许用于无限旋转的加载指示器（且受减少动效关闭）。
2. **随时可打断**：优先用 CSS `transition` 驱动 `transform` / `opacity`，不要用不可逆的 JS 定时动画或长 keyframe；用户中途反向点击时自然折返。
3. **显式列出属性**：永远写出具体过渡属性，绝不偷懒写 `all`。

```css
/* 推荐写法：仅合成器属性 + 低成本色值 */
.fr-chip {
  transition:
    transform var(--fr-duration-instant, 120ms) var(--fr-ease-out),
    opacity var(--fr-duration-instant, 120ms) var(--fr-ease-out),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out);
}
.fr-chip:active:not(:disabled) {
  transform: scale(0.98);
}
```

---

## 二、反“AI 味”与性能反模式禁用清单

下列写法均会被 `scripts/audit_fluentread_ui.py` 与/或 `tests/architecture/agentRuleEnforcement.test.ts` 拦截：

| 禁用写法 | 危害 / 视觉问题 | FluentRead 正确替代方案 |
|---|---|---|
| `* { transition: ... }` | 导致整棵 DOM 树在主题/皮肤切换和缩放时卡顿闪烁 | 仅在目标交互元素上声明局部过渡 |
| `transition: all` / `transition-all` | 连带动画化布局、阴影、边框与字号，严重掉帧 | 显式列出 `transform` / `opacity` / `background-color` / `color` |
| `transition: box-shadow ...` | 每帧触发大面积光栅化重绘，尤其在 Retina 与多浮层页面发烫掉帧 | 使用静态阴影，或给 `::after` 放静态阴影并只过渡 `opacity` |
| 过渡 `width` / `height` / `top` / `left` / `margin` / `padding` | 每帧触发布局重排（Reflow） | 进度条/滑块/展开改用 `transform: scaleX(...)` / `translate3d(...)` / `clip-path` |
| `:hover { transform: translateY(-1px/-2px) }` | 典型“AI 模板”悬浮跳动感，破坏编辑器级沉稳精度并导致鼠标边缘抖动 | 用静稳的背景/边框/文字对比度变化表达悬停，仅在 `:active` 做克制下压 `scale(0.98)` |
| 激活态切换 `font-weight`（如 `500 → 600`） | 引起 Tab / 导航 / 分段标签宽度横跳 | 保持恒定 `font-weight: 500`，通过颜色与滑块/底色区分选中 |
| `transition: ... font-weight ...` | 逐帧字体重排与文字抖动 | 禁止过渡 `font-weight` |
| 卡片套卡片、径向光斑背景、Logo 粉色光晕、紫色霓虹渐变 | 视觉噪音与塑料感，违背 `DESIGN.md` 中性编辑美学 | 单层 `SettingsGroup` 纸面 + 90% 中性灰 + 10% 亮玫点睛 |
| `border-radius: 999px` | 与 `tokens.css` 契约不一致 | 统一使用 `var(--fr-radius-full, 9999px)` |
| 用户文案露出 `(generic)` / `(sqlite)` / 原始枚举 | 暴露内部实现，破坏产品质感 | 翻译为自然、克制的模块化 i18n 文案 |
| 为低风险布尔开关弹确认模态框 | 频繁打断用户流 | 即时保存 + 轻量状态提示 |

---

## 三、双重减少动效守卫（系统偏好 + FluentRead 应用开关）

FluentRead 必须同时尊重 **操作系统级 `prefers-reduced-motion: reduce`** 与 **用户设置 `config.animations === false`**。

### 3.1 CSS 级守卫（所有含 `transition` / `animation` 的样式文件必备）
```css
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}

/* 同步响应 FluentRead 应用内动画关闭（由 applyInterfaceReducedMotion 写入根属性） */
:root[data-reduced-motion="true"] *,
:root[data-reduced-motion="true"] *::before,
:root[data-reduced-motion="true"] *::after,
:host([data-reduced-motion="true"]) *,
:host([data-reduced-motion="true"]) *::before,
:host([data-reduced-motion="true"]) *::after {
  animation-duration: 0.01ms !important;
  animation-iteration-count: 1 !important;
  transition-duration: 0.01ms !important;
  scroll-behavior: auto !important;
}
```

### 3.2 Vue / TS 逻辑级守卫（统一接入 `interfaceAppearance.ts`）
```ts
// 应用挂载与配置变更时统一桥接 config.animations === false 到根属性
applyInterfaceReducedMotion(config.animations === false, root)

// 组件内部局部判断（如动画计时器/预览循环）
const prefersReducedMotion = () =>
  typeof window !== 'undefined' &&
  window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true

const animationsActive = computed(
  () => props.config.animations !== false && !prefersReducedMotion(),
)
```
- 动画关闭时，加载态仍需提供清晰**静态**视觉反馈（如静态圆弧、稳态文案或进度数值），不能让加载指示器直接消失。

---

## 四、Element Plus 工艺定制规范

1. **禁止 `<el-row>` / `<el-col>` 拼设置表单**：设置页统一使用 `SettingsGroup` + `SettingsItem`（受 `agentRuleEnforcement.test.ts` 强制拦截）。
2. **Element Plus 变量必须桥接到 `--fr-*`**：
   - 在 `:root` 与 `:root.dark` 中把 `--el-color-primary`、`--el-bg-color`、`--el-bg-color-overlay`、`--el-border-color`、`--el-text-color-*` 映射到 `--fr-*`，不要散落 `!important` 硬编码色值覆盖。
   - 实心 `.el-button--primary:not(.is-plain, .is-text, .is-link)` 使用 `--fr-color-brand-action`（确保白字对比度 ≥ 3.5:1），暗色 `.el-popper.is-light` 使用抬升表面与清晰深色边框。
3. **表单控件高度与触屏命中**：
   - 常规设置控件遵循 `--fr-control-min-height: 38px`、`--fr-control-radius: var(--fr-radius-sm)`；
   - 独立开关行沿用 `settings-controls.css` 的 44px 舒适命中区与整行点击转发（`SettingsItem.toggleSimpleSwitch`）。

---

## 五、Shadow DOM 与无障碍工艺细节

### 5.1 Shadow DOM 弹层与隔离
- **样式注入**：统一经由 `src/platform/shadow-ui/vue.ts` 挂载，共享构造样式表 `@layer fr-t { shadow-tokens.css }`，业务 CSS 经 `css` 参数注入当前 ShadowRoot，绝不泄漏到宿主 `document.head`。
- **下拉菜单防逃逸**：在 ShadowRoot 内使用 `UiSelect.vue` 时，组件会自动设置 `teleported = false`、启用 `createShadowSelectOutside` 并按窄屏切换 `placement`（`bottom-start` / `top-start`）与 `fallback-placements`。自定义新弹层须遵循同样模式。
- **捕获阶段拦截 `Escape`**：嵌套在抽屉或模态框内的下拉、Tooltip、快捷键录制态，必须在捕获阶段（或 `@keydown.esc.stop.prevent`）先关闭自身并恢复触发器焦点，绝不连带关闭外层弹窗。
- **缩放与前缀**：宿主遵循 `zoom: var(--fr-host-zoom, 1)`，所有内容脚本 DOM 类名与自定义属性使用 `fr-` / `fluent-` 前缀。

### 5.2 四维无障碍契约（新增设置交互按钮组件强制）
`tests/architecture/agentRuleEnforcement.test.ts` 对 `src/features/settings/ui/components/*.vue` 中包含 `<button>` 的新组件强制要求以下四段 CSS：

```css
/* 1. 仅键盘聚焦显环：严禁把 :hover 与 :focus-visible 合并写 outline */
.fr-action-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--fr-color-brand-strong));
  outline-offset: 2px;
}

/* 2. 尊重系统减少动效 */
@media (prefers-reduced-motion: reduce) {
  .fr-action-btn {
    transition: none;
    animation: none;
  }
}

/* 3. Windows / 系统高对比度模式兼容 */
@media (forced-colors: active) {
  .fr-action-btn {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }
  .fr-action-btn:focus-visible {
    outline: 2px solid Highlight;
  }
}

/* 4. 粗指针 / 触屏设备增大点击目标（并保持输入 >= 16px 防 iOS Safari 自动缩放） */
@media (any-pointer: coarse) {
  .fr-action-btn {
    min-height: 44px;
    min-width: 44px;
  }
}
```
