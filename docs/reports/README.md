# 历史验证报告与证据归档说明

本目录（`docs/reports/`）属于仓库内部验证材料，已通过 `docs/.vitepress/config.ts` 的 `srcExclude` 排除出公开文档站点。

## 保留策略

- **不向 `HEAD` 提交大体积逐次验证产物**：单次回归或排查产生的浏览器截图（`.png`/`.jpg`/`.webp`）、原始 JSON/日志/HTML 转储及已被替代的历史审计目录，统一保留在 Git 历史或 CI 产物中，不再长期堆积在主分支工作树里。
- **仅在 `HEAD` 保留仍被引用的基线证据**：当前保留的文件均为代码、自动化测试、构建/体积校验脚本、`docs/testing/`、`docs/free-translation-apis.md` 或 `docs/maintainers/` 仍直接引用的基线数据与报告摘要（例如 `translation-quality-20261015/live-baseline-smoke/report.json`、`web-stability-20261015/verification.json`、各次 userscript 体积基线与专项文档引用的核对记录）。
- **如何找回历史完整截图与转储**：可通过 `git log -- docs/reports/<report-dir>` 或对应提交哈希在 Git 历史中检索完整原始文件。
