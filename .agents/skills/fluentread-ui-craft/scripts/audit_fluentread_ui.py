#!/usr/bin/env python3
"""
FluentRead UI Craft 静态合规审计器（零第三方依赖）

针对 FluentRead 扩展 UI（Vue 3 + Element Plus + WXT 0.21 + --fr-* 令牌）执行静态审计，
默认覆盖：
  - src/ui/
  - entrypoints/options/
  - entrypoints/popup/
  - src/app/options/
  - src/app/popup/
  - src/features/settings/ui/

检查真实可落地的工艺问题（零误报适配 FluentRead 令牌/皮肤/首帧架构）：
  - [ERROR]   全局 `* { transition }`、`transition: all`、`transition: font-weight`、
              设置页 `<el-row>` / `<el-col>`、核心 `--fr-*` / 暗色 / `shadow-tokens.css` 缺失
  - [WARNING] `box-shadow` 过渡、布局属性过渡（width/height/top/left/right/bottom/margin/padding）、
              允许列表外的裸 `#hex` 颜色、缺少 `@media (prefers-reduced-motion: reduce)`、
              激活态 `font-weight` 切换抖动、`:hover` 上浮跳动 `translateY(-...)`、
              `<11px` 极小字号、非标准数字字重、旧式 `border-radius: 999px`、硬编码 `Inter` 字体、
              内部调试后缀文案泄漏
  - [INFO]    `font-variant-numeric: tabular-nums` 覆盖提示

用法：
  python3 audit_fluentread_ui.py /path/to/FluentRead
  python3 audit_fluentread_ui.py /path/to/FluentRead --strict --json
  python3 audit_fluentread_ui.py /path/to/FluentRead --paths src/ui/components/UiSelect.vue --strict
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Optional, Tuple

SKIP_DIRS = {
    ".git",
    "node_modules",
    "dist",
    "build",
    "coverage",
    ".wxt",
    ".output",
    "__pycache__",
}

DEFAULT_TARGET_DIRS = [
    "src/ui",
    "entrypoints/options",
    "entrypoints/popup",
    "src/app/options",
    "src/app/popup",
    "src/features/settings/ui",
]

UI_EXTS = {".vue", ".css", ".html"}

# 权威令牌、皮肤主题表与首帧防闪烁内联 CSS 允许声明原始 hex
RAW_HEX_ALLOWED_RE = re.compile(
    r"^(?:"
    r"src/ui/styles/tokens\.css|"
    r"src/ui/styles/shadow-tokens\.css|"
    r"src/ui/styles/interface-skins/[^/]+\.css|"
    r"entrypoints/popup/index\.html"
    r")$"
)

# 皮肤变量主题文件由 popup-skins-base.css 统一提供 reduced-motion 规则，不重复告警
REDUCED_MOTION_SHARED_RE = re.compile(
    r"^src/ui/styles/interface-skins/popup-skins-themes\.css$"
)

REQUIRED_FR_TOKENS = [
    "--fr-color-brand",
    "--fr-color-brand-action",
    "--fr-color-brand-strong",
    "--fr-color-canvas",
    "--fr-color-surface",
    "--fr-color-surface-soft",
    "--fr-color-ink",
    "--fr-color-muted",
    "--fr-color-line",
    "--fr-radius-xs",
    "--fr-radius-sm",
    "--fr-radius-md",
    "--fr-radius-lg",
    "--fr-radius-full",
    "--fr-ease-out",
    "--fr-duration-instant",
    "--fr-duration-fast",
    "--fr-duration-normal",
    "--fr-focus-ring",
]

STANDARD_FONT_WEIGHTS = {"400", "500", "600", "700"}

# CSS / 模板反模式正则
RE_STYLE_BLOCK = re.compile(r"<style\b[^>]*>([\s\S]*?)</style>", re.IGNORECASE)
RE_BLOCK_COMMENT = re.compile(r"/\*[\s\S]*?\*/")
RE_CUSTOM_PROP_DECL = re.compile(r"--[\w-]+\s*:[^;}]+")

RE_STAR_TRANSITION = re.compile(r"(?:^|[}\s,])\*\s*\{[^}]*\btransition\s*:", re.IGNORECASE)
RE_TRANSITION_ALL = re.compile(r"\btransition-all\b|\btransition\s*:\s*all\b", re.IGNORECASE)
RE_BOX_SHADOW_TRANS = re.compile(
    r"\btransition(?:-property)?\s*:[^;{}]*\bbox-shadow\b|\btransition-shadow\b",
    re.IGNORECASE,
)
RE_LAYOUT_TRANS = re.compile(
    r"\btransition(?:-property)?\s*:[^;{}]*\b(width|height|top|left|right|bottom|margin|padding)\b",
    re.IGNORECASE,
)
RE_FONT_WEIGHT_TRANS = re.compile(
    r"\btransition(?:-property)?\s*:[^;{}]*\bfont-weight\b",
    re.IGNORECASE,
)
RE_HOVER_LIFT = re.compile(r":hover[^{]*\{[^}]*translateY\(\s*-", re.IGNORECASE)
RE_ACTIVE_FONT_WEIGHT_SHIFT = re.compile(
    r"(?:\.active|\.is-active|\[aria-current|\[aria-selected)[^{]*\{[^}]*\bfont-weight\s*:\s*(600|700)\b",
    re.IGNORECASE,
)
RE_SUB_11PX_FONT = re.compile(r"\bfont-size\s*:\s*(\d+(?:\.\d+)?)px\b", re.IGNORECASE)
RE_NUMERIC_FONT_WEIGHT = re.compile(r"\bfont-weight\s*:\s*(\d{3})\b", re.IGNORECASE)
RE_LEGACY_RADIUS_999 = re.compile(r"\bborder-radius\s*:\s*999px\b", re.IGNORECASE)
RE_HARDCODED_INTER = re.compile(r"\bfont-family\s*:[^;{}\n]*\bInter\b", re.IGNORECASE)
RE_RAW_HEX = re.compile(r"#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b")
RE_ACTIVE_MOTION = re.compile(
    r"\b(?:animation(?:-name)?|transition(?:-property)?)\s*:\s*(?!none\b|0s?\b)",
    re.IGNORECASE,
)
RE_EL_ROW_COL = re.compile(r"<el-(?:row|col)\b", re.IGNORECASE)
RE_RAW_DEBUG_COPY = re.compile(
    r'["\'`](?:运行中|Running|已连接|Connected)\s*\((?:generic|sqlite|process|http_hook)\)["\'`]'
)


@dataclass
class Finding:
    severity: str  # "error" | "warning" | "info"
    rule: str
    file: str
    line: int
    message: str


def strip_css_comments_preserve_lines(css: str) -> str:
    """移除 CSS 注释但保留原有换行数量，确保行号精确对应源码。"""

    def _repl(match: re.Match[str]) -> str:
        return "\n" * match.group(0).count("\n")

    return RE_BLOCK_COMMENT.sub(_repl, css)


def extract_style_segments(fpath: Path, source: str) -> List[Tuple[str, int]]:
    """
    提取文件中的 CSS 段落及其在原文件中的 1-indexed 起始行号。
    对于 .vue / .html 仅提取 <style>...</style> 块，避免误报模板 SVG 属性或 JS 逻辑。
    """
    suffix = fpath.suffix.lower()
    if suffix == ".css":
        return [(strip_css_comments_preserve_lines(source), 1)]
    if suffix in {".vue", ".html"}:
        segments: List[Tuple[str, int]] = []
        for match in RE_STYLE_BLOCK.finditer(source):
            start_line = source.count("\n", 0, match.start(1)) + 1
            segments.append((strip_css_comments_preserve_lines(match.group(1)), start_line))
        return segments
    return []


def line_for_offset(text: str, base_line: int, offset: int) -> int:
    return base_line + text.count("\n", 0, offset)


def normalize_rel(root: Path, p: Path) -> str:
    try:
        return p.relative_to(root).as_posix()
    except ValueError:
        return p.as_posix()


def collect_target_files(root: Path, custom_paths: Optional[List[str]]) -> Tuple[List[str], List[Path]]:
    """解析目标扫描范围，支持传入整个 FluentRead 根目录或任意子目录/文件。"""
    targets: List[Path] = []
    scanned_labels: List[str] = []

    if custom_paths:
        for raw in custom_paths:
            candidate = (root / raw).resolve() if not Path(raw).is_absolute() else Path(raw).resolve()
            if not candidate.exists():
                continue
            scanned_labels.append(normalize_rel(root, candidate))
            if candidate.is_file():
                if candidate.suffix.lower() in UI_EXTS:
                    targets.append(candidate)
            else:
                for dp, dirnames, fnames in os.walk(candidate):
                    dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
                    for fn in fnames:
                        fp = Path(dp) / fn
                        if fp.suffix.lower() in UI_EXTS:
                            targets.append(fp)
    else:
        matched_default_dir = False
        for rel_dir in DEFAULT_TARGET_DIRS:
            d = root / rel_dir
            if d.is_dir():
                matched_default_dir = True
                scanned_labels.append(rel_dir)
                for dp, dirnames, fnames in os.walk(d):
                    dirnames[:] = [dname for dname in dirnames if dname not in SKIP_DIRS]
                    for fn in fnames:
                        fp = Path(dp) / fn
                        if fp.suffix.lower() in UI_EXTS:
                            targets.append(fp)
        if not matched_default_dir:
            # 用户直接传入了子目录（例如 src/ui）
            scanned_labels.append(".")
            for dp, dirnames, fnames in os.walk(root):
                dirnames[:] = [dname for dname in dirnames if dname not in SKIP_DIRS]
                for fn in fnames:
                    fp = Path(dp) / fn
                    if fp.suffix.lower() in UI_EXTS:
                        targets.append(fp)

    deduped = sorted(set(targets), key=lambda p: normalize_rel(root, p))
    return scanned_labels, deduped


def audit_repo_token_foundation(root: Path) -> List[Finding]:
    """当审计整个 FluentRead 仓库时，验证 tokens.css 与 shadow-tokens.css 基础契约。"""
    findings: List[Finding] = []
    tokens_path = root / "src/ui/styles/tokens.css"
    shadow_tokens_path = root / "src/ui/styles/shadow-tokens.css"

    if not tokens_path.is_file():
        return findings

    try:
        tokens_text = tokens_path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return findings

    missing = [tok for tok in REQUIRED_FR_TOKENS if tok not in tokens_text]
    if missing:
        findings.append(
            Finding(
                "error",
                "fr-tokens-required",
                "src/ui/styles/tokens.css",
                0,
                f"缺少核心 FluentRead `--fr-*` 语义令牌：{', '.join(missing)}。",
            )
        )

    if ":root.dark" not in tokens_text:
        findings.append(
            Finding(
                "error",
                "dual-theme-required",
                "src/ui/styles/tokens.css",
                0,
                "缺少 `:root.dark` 深色主题令牌块。",
            )
        )

    if not shadow_tokens_path.is_file():
        findings.append(
            Finding(
                "error",
                "shadow-tokens-required",
                "src/ui/styles/shadow-tokens.css",
                0,
                "缺少 Shadow DOM 1:1 对齐令牌表 `src/ui/styles/shadow-tokens.css`。",
            )
        )

    if 'data-reduced-motion="true"' not in tokens_text and "data-reduced-motion='true'" not in tokens_text:
        findings.append(
            Finding(
                "info",
                "global-reduced-motion-attr",
                "src/ui/styles/tokens.css",
                0,
                '建议在 `tokens.css` 中补充 `:root[data-reduced-motion="true"]` 规则，与 `config.animations === false` 联动实现全局双重减少动效。',
            )
        )

    return findings


def audit_file(root: Path, fpath: Path) -> Tuple[List[Finding], bool]:
    findings: List[Finding] = []
    try:
        source = fpath.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return findings, False

    rel = normalize_rel(root, fpath)
    segments = extract_style_segments(fpath, source)
    has_tabular_nums = "tabular-nums" in source

    # 1. 设置中心禁止使用旧式 <el-row> / <el-col>
    if rel.startswith("src/features/settings/ui/") and fpath.suffix.lower() == ".vue":
        match = RE_EL_ROW_COL.search(source)
        if match:
            line = source.count("\n", 0, match.start()) + 1
            findings.append(
                Finding(
                    "error",
                    "no-el-row-col-in-settings",
                    rel,
                    line,
                    "设置中心禁止使用 `<el-row>` / `<el-col>`，请改用 `SettingsGroup` + `SettingsItem`。",
                )
            )

    # 2. 禁止在 UI 文案中暴露内部调试后缀
    for match in RE_RAW_DEBUG_COPY.finditer(source):
        line = source.count("\n", 0, match.start()) + 1
        findings.append(
            Finding(
                "warning",
                "no-raw-debug-copy",
                rel,
                line,
                f"禁止在用户文案中暴露内部探测后缀：{match.group(0)}。",
            )
        )

    if not segments:
        return findings, has_tabular_nums

    combined_css = "\n".join(seg for seg, _ in segments)
    raw_hex_hits: List[Tuple[int, str]] = []
    sub11_hits: List[Tuple[int, str]] = []
    nonstandard_weights: List[Tuple[int, str]] = []
    radius_999_lines: List[int] = []

    for css, base_line in segments:
        # 全局 * { transition }
        for m in RE_STAR_TRANSITION.finditer(css):
            findings.append(
                Finding(
                    "error",
                    "no-star-transition",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    "禁止声明全局 `* { transition }`，请仅在具体交互元素上过渡合成器属性。",
                )
            )

        # transition: all / transition-all
        for m in RE_TRANSITION_ALL.finditer(css):
            findings.append(
                Finding(
                    "error",
                    "no-transition-all",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    "禁止使用 `transition: all` / `transition-all`，请显式声明 GPU 属性（transform / opacity）。",
                )
            )

        # transition: ... font-weight ...
        for m in RE_FONT_WEIGHT_TRANS.finditer(css):
            findings.append(
                Finding(
                    "error",
                    "no-font-weight-transition",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    "禁止过渡 `font-weight`，会导致逐帧排版重排与横向抖动。",
                )
            )

        # transition: ... box-shadow ...
        for m in RE_BOX_SHADOW_TRANS.finditer(css):
            findings.append(
                Finding(
                    "warning",
                    "no-box-shadow-transition",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    "避免动画化 `box-shadow`（触发全区域重绘），请改用静态阴影或伪元素 `opacity` 过渡。",
                )
            )

        # transition: ... width/height/top/left/right/bottom/margin/padding ...
        for m in RE_LAYOUT_TRANS.finditer(css):
            findings.append(
                Finding(
                    "warning",
                    "no-layout-transition",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    f"避免过渡布局属性 `{m.group(1)}`（触发布局重排 Reflow），请改用 `transform` / `opacity` / `clip-path`。",
                )
            )

        # :hover translateY(-...)
        for m in RE_HOVER_LIFT.finditer(css):
            findings.append(
                Finding(
                    "warning",
                    "no-hover-lift",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    "禁止按钮/卡片 `:hover` 上浮跳动 `translateY(-...)`（违背 DESIGN.md 沉稳精度原则）。",
                )
            )

        # 激活态切换 font-weight 600/700 造成水平抖动
        for m in RE_ACTIVE_FONT_WEIGHT_SHIFT.finditer(css):
            findings.append(
                Finding(
                    "warning",
                    "active-font-weight-shift",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    f"激活态切换 `font-weight: {m.group(1)}` 可能导致标签宽度水平抖动，建议保持恒定 `font-weight: 500` 并用色值/底色区分。",
                )
            )

        # 硬编码 Inter 字体
        for m in RE_HARDCODED_INTER.finditer(css):
            findings.append(
                Finding(
                    "warning",
                    "no-hardcoded-inter-font",
                    rel,
                    line_for_offset(css, base_line, m.start()),
                    "禁止硬编码 `Inter` 字体，请消费 `var(--interface-font-family)`。",
                )
            )

        # <11px 字号
        for m in RE_SUB_11PX_FONT.finditer(css):
            px_val = float(m.group(1))
            if px_val < 11.0:
                sub11_hits.append((line_for_offset(css, base_line, m.start()), f"{m.group(1)}px"))

        # 非标准数字字重
        for m in RE_NUMERIC_FONT_WEIGHT.finditer(css):
            if m.group(1) not in STANDARD_FONT_WEIGHTS:
                nonstandard_weights.append((line_for_offset(css, base_line, m.start()), m.group(1)))

        # 旧式 border-radius: 999px
        for m in RE_LEGACY_RADIUS_999.finditer(css):
            radius_999_lines.append(line_for_offset(css, base_line, m.start()))

        # 裸 hex 颜色（排除权威令牌/皮肤/首帧文件，且跳过 CSS 自定义属性声明 `--foo: #...`）
        if not RAW_HEX_ALLOWED_RE.search(rel):
            # 保留换行地抹掉自定义属性声明
            def _strip_var_decl(match: re.Match[str]) -> str:
                return "\n" * match.group(0).count("\n")

            css_without_vars = RE_CUSTOM_PROP_DECL.sub(_strip_var_decl, css)
            for m in RE_RAW_HEX.finditer(css_without_vars):
                raw_hex_hits.append((line_for_offset(css_without_vars, base_line, m.start()), m.group(0).lower()))

    if raw_hex_hits:
        unique_hexes = list(dict.fromkeys(h for _, h in raw_hex_hits))
        sample = ", ".join(unique_hexes[:5])
        extra = f" 等共 {len(raw_hex_hits)} 处" if len(raw_hex_hits) > 5 else f"（共 {len(raw_hex_hits)} 处）"
        findings.append(
            Finding(
                "warning",
                "no-raw-hex-color",
                rel,
                raw_hex_hits[0][0],
                f"检测到裸 hex 颜色 {sample}{extra}，请消费 `src/ui/styles/tokens.css` 语义 `--fr-*` 令牌。",
            )
        )

    if sub11_hits:
        sample = ", ".join(dict.fromkeys(v for _, v in sub11_hits))
        findings.append(
            Finding(
                "warning",
                "no-sub-11px-font",
                rel,
                sub11_hits[0][0],
                f"检测到小于 11px 的极小字号（{sample}，共 {len(sub11_hits)} 处），请使用 `--fr-text-xs (11px)` 及以上阶梯。",
            )
        )

    if nonstandard_weights:
        sample = ", ".join(dict.fromkeys(v for _, v in nonstandard_weights))
        findings.append(
            Finding(
                "warning",
                "no-nonstandard-font-weight",
                rel,
                nonstandard_weights[0][0],
                f"检测到非标准字重（{sample}，共 {len(nonstandard_weights)} 处），请仅使用 `400 / 500 / 600 / 700`。",
            )
        )

    if radius_999_lines:
        findings.append(
            Finding(
                "warning",
                "use-radius-full-token",
                rel,
                radius_999_lines[0],
                f"检测到旧式 `border-radius: 999px`（共 {len(radius_999_lines)} 处），请统一使用 `var(--fr-radius-full, 9999px)`。",
            )
        )

    # 3. 含真实动效但缺少 prefers-reduced-motion 降级守卫
    if (
        not REDUCED_MOTION_SHARED_RE.search(rel)
        and RE_ACTIVE_MOTION.search(combined_css)
        and "prefers-reduced-motion" not in combined_css
    ):
        findings.append(
            Finding(
                "warning",
                "missing-reduced-motion",
                rel,
                segments[0][1],
                "文件定义了 CSS `transition` 或 `animation`，但缺少 `@media (prefers-reduced-motion: reduce)` 降级守卫。",
            )
        )

    return findings, has_tabular_nums


def main() -> int:
    parser = argparse.ArgumentParser(description="FluentRead UI Craft 静态合规审计器（零依赖）")
    parser.add_argument("path", nargs="?", default=".", help="FluentRead 仓库根目录或待审计目录")
    parser.add_argument(
        "--paths",
        default="",
        help="可选：逗号分隔的相对路径列表（支持单个文件或目录，用于增量严格审计）",
    )
    parser.add_argument("--strict", action="store_true", help="严格模式：Warning 也视为不通过（退出码 1）")
    parser.add_argument("--json", action="store_true", help="以 JSON 格式输出完整审计报告")
    parser.add_argument(
        "--max-findings",
        type=int,
        default=0,
        help="人类可读输出中最多展示多少条明细（0 表示展示全部；JSON 模式始终输出全部）",
    )
    args = parser.parse_args()

    root = Path(args.path).resolve()
    if not root.exists():
        print(f"错误：路径不存在：{root}", file=sys.stderr)
        return 2

    custom_paths = [p.strip() for p in args.paths.split(",") if p.strip()] if args.paths else None
    scanned_labels, files = collect_target_files(root, custom_paths)

    findings: List[Finding] = []
    if not custom_paths:
        findings.extend(audit_repo_token_foundation(root))

    if not files:
        findings.append(
            Finding("error", "no-ui-files-found", ".", 0, "未在目标范围内找到可审计的 `.vue` / `.css` / `.html` 文件。")
        )

    any_tabular_nums = False
    for fpath in files:
        file_findings, has_tn = audit_file(root, fpath)
        findings.extend(file_findings)
        any_tabular_nums = any_tabular_nums or has_tn

    if files and not custom_paths and not any_tabular_nums:
        findings.append(
            Finding(
                "info",
                "missing-tabular-nums",
                "ui",
                0,
                "未检测到 `font-variant-numeric: tabular-nums`，建议为数字指标、计数与延迟添加等宽数字。",
            )
        )

    errors = [f for f in findings if f.severity == "error"]
    warnings = [f for f in findings if f.severity == "warning"]
    infos = [f for f in findings if f.severity == "info"]
    rule_counts: Dict[str, int] = dict(Counter(f.rule for f in findings).most_common())

    passed = len(errors) == 0 and (not args.strict or len(warnings) == 0)

    if args.json:
        print(
            json.dumps(
                {
                    "root": str(root),
                    "scannedPaths": scanned_labels,
                    "filesScanned": len(files),
                    "passed": passed,
                    "strict": args.strict,
                    "counts": {"errors": len(errors), "warnings": len(warnings), "info": len(infos)},
                    "summaryByRule": rule_counts,
                    "findings": [asdict(f) for f in findings],
                },
                indent=2,
                ensure_ascii=False,
            )
        )
    else:
        status = "PASS" if passed else "FAIL"
        mode_tag = " [STRICT]" if args.strict else ""
        print(f"[FluentRead UI Craft 静态审计]{mode_tag} {status} — {root.name}")
        print(f"  扫描范围：{', '.join(scanned_labels)}（共 {len(files)} 个文件）")
        print(f"  错误：{len(errors)} | 告警：{len(warnings)} | 提示：{len(infos)}")
        if rule_counts:
            summary_parts = [f"{rule}={count}" for rule, count in rule_counts.items()]
            print(f"  规则分布：{', '.join(summary_parts)}")
        shown = findings if args.max_findings <= 0 else findings[: args.max_findings]
        for f in shown:
            loc = f"{f.file}:{f.line}" if f.line else f.file
            print(f"  [{f.severity.upper():7s}] ({f.rule}) {loc} — {f.message}")
        if args.max_findings > 0 and len(findings) > args.max_findings:
            print(f"  ... 其余 {len(findings) - args.max_findings} 条已省略（移除 --max-findings 或使用 --json 查看完整明细）")

    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())
