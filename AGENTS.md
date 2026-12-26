# FluentRead 开发原则

- **定位与范围**：FluentRead 为浏览器双语翻译扩展；控制改动范围，不重写无关代码，不擅自升级依赖或修改版本号。
- **架构与复用**：复用现有配置、消息、翻译 broker、provider registry 和 Shadow UI 挂载机制，不另建并行状态或通信体系；内容脚本 DOM/样式/事件使用 `fr-` / `fluent-` 前缀并在卸载时清理监听、计时器、观察器与未完成请求。
- **UI 工艺规范**：所有 Popup、Options、Sidepanel、Document 与 Shadow DOM 界面改动须遵循 [DESIGN.md](./DESIGN.md) 与项目内 UI 技能 [.agents/skills/fluentread-ui-craft/SKILL.md](./.agents/skills/fluentread-ui-craft/SKILL.md)（Claude Code 通过 `.claude/skills/fluentread-ui-craft` 同步发现），并用其 `scripts/audit_fluentread_ui.py` 与架构测试守护。
- **根因与闭环**：修问题先找根因，覆盖首次翻译、恢复原文、重复触发、动态 DOM、页面卸载与失败重试，兼顾 Chrome/Edge/Firefox 行为差异。
- **验证门禁**：优先使用 `pnpm test:for -- <paths>`、`pnpm verify:dev -- --compile`、`pnpm sync:registries -- --check`；`src/` 可执行模块须达到四维 100% 覆盖率，发现 FluentRead 自身运行时错误或告警必须修复，禁止吞异常或放宽断言。
