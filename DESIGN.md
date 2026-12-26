# FluentRead — Design System & Permanent UI Principles (`DESIGN.md`)

> FluentRead 的长期产品设计规范，基于 **Vue 3 + Element Plus + WXT** 与 `src/ui/styles/tokens.css` 语义令牌体系构建，约束扩展 Popup、设置中心、云同步、文档/网页阅读浮层及跨端面板的视觉与产品交互设计。

---

## 1. 极简信息密度与图标优先原则（Minimalist Density & Icon-First Guidance）

> **永久核心原则**：所有界面重构与新功能设计默认遵循以下三条准则，作为最高优先级的交互与文案审查基线。

1. **能删就删，一屏只说一件事**
   - 删除重复解释、次要副标题、说明性长句与前置态下的幽灵/禁用控件；每个核心提示只出现一次。
   - 处于未登录、待初始化（`needs-setup`）或锁定（`locked`）等前置状态时，**隐藏**尚不可用的下游仪表盘与禁灰表单，只呈现当前阶段唯一需要用户聚焦的卡片与主操作。
   - 同一面板内核心主操作（如「立即同步」）只保留一个明确落点，不上下重复。

2. **图标与微动效优先传达状态和原理**
   - 能用图标 + 微动效 + 悬停 Tooltip（`FieldHelp` / `el-tooltip` / 图标徽章）讲清的内容（加密链路、加密解锁状态、技术参数、快照计数、安全边界说明），一律不堆叠文字段落或独立长标签。
   - 图标与标签保持短平快（网格瓷砖标题不截断、图示节点 ≤ 5 字、状态与时间单行聚合），仅在告警/风险阈值触发时（如配额 ≥ 80%、冲突或校验失败）内联显现提醒图标与短文案。

3. **高频外露、低频/开发配置收拢**
   - 主界面只保留当前状态下用户真正高频点击的核心操作与关键指标。
   - 账号运维、密钥留存策略、开发/测试服务地址与连接探活等低频项，统一收拢进紧凑图标按钮弹层（如角落 `⚙`）或无副标题的单行折叠区（`更多`），默认收起、不打扰常规用户；首次引导采用安全顺滑的默认策略，消除决策疲劳。

---

## 2. 视觉方向与工程基线（Luminous Editorial Precision）

- **中性为底，亮玫点睛**：90% 界面由高可读中性表面（`--fr-color-canvas` / `--fr-color-surface` / `--fr-color-surface-soft`）与 1px 轻边框（`--fr-color-line`）构成；亮玫红（`--fr-color-brand`）仅承载主 CTA、选中态、图标强调与键盘焦点。
- **零裸色值与分层对比度**：所有 UI 样式必须消费 `src/ui/styles/tokens.css` 语义变量（禁止硬编码裸 hex）；正文与辅助文本满足 WCAG 2.2 AA（≥ 4.5:1），明暗主题与内置皮肤零色差。
- **克制排版与字重**：仅使用标准字重（`400 / 500 / 600 / 700`）与 `≥ 11px` 字号阶梯（`--fr-text-xs` 至 `--fr-text-2xl`），数字指标统一 `font-variant-numeric: tabular-nums`。
- **物理一致与降噪动效**：使用 `--fr-ease-out`、`120ms–220ms` 克制时长与显式属性过渡（禁止全局 `* { transition }`、`transition: all` 与 hover 上浮跳动），完整响应 `@media (prefers-reduced-motion: reduce)` 与应用动画开关，所有交互元素声明 `:focus-visible` 焦点环。
- **可执行门禁**：色彩、字号、字重、过渡与无障碍约束由 `tests/architecture/agentRuleEnforcement.test.ts` 与 `tests/designSystemTokens.test.ts` 强制守护。
- **UI 工艺实操技能**：组件几何、同心圆角、亚像素层次、纯 GPU 动效与零依赖静态审计脚本见 [.agents/skills/fluentread-ui-craft/SKILL.md](./.agents/skills/fluentread-ui-craft/SKILL.md)（静态审计：`python3 .agents/skills/fluentread-ui-craft/scripts/audit_fluentread_ui.py .`）。
