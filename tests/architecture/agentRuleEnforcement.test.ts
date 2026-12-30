/**
 * @file tests/architecture/agentRuleEnforcement.test.ts
 * 文件职责：以可执行断言强制落实原散落在 AGENTS.md、DESIGN.md、PRODUCT.md 与技能文档中的工程约束，用代码门禁替代脆弱的自然语言约束。
 * 主要内容：冻结 7 个旧单体 i18n 文件键数并强制新功能使用模块化 JSON；阻止 React/Tailwind 及跨参考仓库耦合；禁止 UI 组件直接发起 fetch/XMLHttpRequest 或硬编码服务商 API 地址；锁定全局通配 transition、设置页旧式 el-row/el-col、hover 上浮、硬编码 Inter 字体、<11px 字号与裸 hex 颜色的历史债务上限；校验秘钥字面量、凭据日志泄漏、自动化 CTRL 键名与 bringToFront 禁令。
 * 模块边界：纯静态源码与依赖图审计测试，归属 architecture 分组并随 CI 和本地验证门禁运行，不启动浏览器或发起网络请求。
 */
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {relative, resolve, sep} from 'node:path';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';
import {referenceAiPlatformServices} from '@/src/core/config/catalog/services';
import baselines from './agent-rule-baselines.json';

const PROJECT_ROOT = resolve(__dirname, '../..');

function projectPath(...parts: string[]): string {
    return resolve(PROJECT_ROOT, ...parts);
}

function relativePath(file: string): string {
    return relative(PROJECT_ROOT, file).split(sep).join('/');
}

function walkFiles(directory: string, predicate: (rel: string) => boolean): string[] {
    const root = projectPath(directory);
    if (!existsSync(root)) return [];
    const results: string[] = [];
    const visit = (current: string) => {
        for (const entry of readdirSync(current, {withFileTypes: true})) {
            if (['node_modules', '.git', '.output', '.wxt', 'dist', 'coverage'].includes(entry.name)) continue;
            const absolute = resolve(current, entry.name);
            if (entry.isDirectory()) {
                visit(absolute);
            } else if (statSync(absolute).isFile()) {
                const rel = relativePath(absolute);
                if (predicate(rel)) results.push(rel);
            }
        }
    };
    visit(root);
    return results.sort();
}

function readProject(rel: string): string {
    return readFileSync(projectPath(rel), 'utf8');
}

function extractCssFromFile(rel: string, source: string): string {
    const blocks = rel.endsWith('.vue')
        ? [...source.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/giu)].map(match => match[1])
        : [source];
    return blocks.join('\n').replace(/\/\*[\s\S]*?\*\//gu, '');
}

function countObjectLiteralKeys(rel: string): number {
    const source = readProject(rel);
    const sourceFile = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const keys = new Set<string>();
    const visit = (node: ts.Node) => {
        if (ts.isPropertyAssignment(node)) {
            if (ts.isStringLiteralLike(node.name) || ts.isIdentifier(node.name)) {
                keys.add(node.name.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return keys.size;
}

const UI_STYLE_PATH = /^(?:src\/ui\/|src\/features\/[^/]+\/ui\/|src\/app\/(?:popup|options|document-translation)\/).*\.(?:vue|css)$/u;
const ALLOWED_TOKEN_FILES = /^src\/ui\/styles\/(?:tokens|skins|shadow-tokens)[^/]*\.css$/u;
const RAW_HEX_PATTERN = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/gu;

describe('executable enforcement of former agent prose rules', () => {
    it('冻结 7 个巨型单体语言文件键数上限，新增功能文案必须走模块化 JSON (pnpm i18n:scaffold)', () => {
        const growth: Array<{file: string; keys: number; ceiling: number}> = [];
        for (const [file, ceiling] of Object.entries(baselines.monolithicI18nMaxKeys)) {
            const keys = countObjectLiteralKeys(file);
            if (keys > ceiling) growth.push({file, keys, ceiling});
        }
        expect(growth, '禁止向单体语言文件追加新键，请使用 src/core/i18n/messages/<feature>/*.json').toEqual([]);
    });

    it('保持 Vue 3 + Element Plus + WXT 0.21 技术基线，禁止引入 React、Tailwind 或跨参考仓库耦合', () => {
        const pkg = JSON.parse(readProject('package.json')) as {
            dependencies?: Record<string, string>;
            devDependencies?: Record<string, string>;
        };
        const allDeps = {
            ...(pkg.dependencies ?? {}),
            ...(pkg.devDependencies ?? {}),
        };
        const forbiddenPackages = ['react', 'react-dom', 'preact', 'tailwindcss', '@tailwindcss/vite'];
        const foundForbidden = forbiddenPackages.filter(name => name in allDeps);
        expect(foundForbidden).toEqual([]);
        expect(allDeps.wxt).toMatch(/^\^?0\.21\./u);

        const srcFiles = walkFiles('src', rel => /\.(?:ts|tsx|mts|cts|vue)$/u.test(rel));
        const badImports: string[] = [];
        for (const rel of srcFiles) {
            const source = readProject(rel);
            if (/(?:from|import\s*\()\s*['"](?:react|react-dom|preact|tailwindcss|.*references\/repos\/|.*read-frog|.*kiss-translator)/u.test(source)) {
                badImports.push(rel);
            }
        }
        expect(badImports).toEqual([]);
    });

    it('禁止在 UI 组件中直接发起 fetch/XMLHttpRequest 或硬编码外部翻译服务商 API URL', () => {
        const uiFiles = walkFiles('src', rel =>
            /^(?:src\/ui\/|src\/features\/[^/]+\/ui\/|src\/app\/(?:popup|options)\/).*\.(?:vue|ts)$/u.test(rel),
        );
        // interfaceAppearance.ts 仅透传 fetch 以读取扩展包内本地字体 CSS 资产。
        const allowedFetchFiles = new Set(['src/ui/interfaceAppearance.ts']);
        const networkViolations: string[] = [];
        const hardcodedApiUrlViolations: string[] = [];

        for (const rel of uiFiles) {
            const source = readProject(rel);
            const scriptOnly = rel.endsWith('.vue')
                ? [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)].map(m => m[1]).join('\n')
                : source;
            if (!allowedFetchFiles.has(rel)) {
                if (/\b(?:window\.|globalThis\.)?fetch\s*\(/u.test(scriptOnly) || /\bnew\s+XMLHttpRequest\b/u.test(scriptOnly)) {
                    networkViolations.push(rel);
                }
            }
            const urls = [...source.matchAll(/https?:\/\/api\.[^\s'"`<>)]+\/(?:v\d|chat|translate|responses|completions)[^\s'"`<>)]*/giu)]
                .map(m => m[0])
                .filter(url => !url.startsWith('https://api.example.com/'));
            if (urls.length) hardcodedApiUrlViolations.push(`${rel}: ${urls.join(', ')}`);
        }

        expect(networkViolations, '网络请求必须通过 src/providers/ 与 src/services/ 编排，禁止散落在 UI 中').toEqual([]);
        expect(hardcodedApiUrlViolations, '默认接口地址必须集中登记在 src/core/config/constants.ts').toEqual([]);
    });

    it('强制执行编辑级 UI CSS 守卫：禁止全局 * { transition }、设置页 el-row/el-col，并锁定历史样式债务上限', () => {
        const styleFiles = walkFiles('src', rel => /\.(?:vue|css)$/u.test(rel));
        const starTransitions: string[] = [];
        const newTransitionAll: string[] = [];
        const newHoverLifts: string[] = [];
        const newInterFonts: string[] = [];
        const sub11Regressions: Array<{file: string; count: number; ceiling: number}> = [];
        const rawHexRegressions: Array<{file: string; count: number; ceiling: number}> = [];
        const elRowColViolations: string[] = [];

        const allowedTransitionAll = new Set<string>(baselines.legacyTransitionAllFiles);
        const allowedHoverLift = new Set<string>(baselines.legacyHoverLiftFiles);
        const allowedInter = new Set<string>(baselines.legacyInterFontFiles);
        const sub11Baselines: Record<string, number> = baselines.legacySub11pxMaxByFile;
        const hexBaselines: Record<string, number> = baselines.legacyRawHexMaxByFile;

        for (const rel of styleFiles) {
            const source = readProject(rel);
            const css = extractCssFromFile(rel, source);

            if (/\*\s*\{[^}]*transition\s*:/iu.test(css)) starTransitions.push(rel);
            if (/transition\s*:\s*all\b/iu.test(css) && !allowedTransitionAll.has(rel)) newTransitionAll.push(rel);
            if (/:hover[^{]*\{[^}]*translateY\(\s*-/iu.test(css) && !allowedHoverLift.has(rel)) newHoverLifts.push(rel);

            if (rel.startsWith('src/features/settings/ui/') && rel.endsWith('.vue') && /<el-(?:row|col)\b/iu.test(source)) {
                elRowColViolations.push(rel);
            }

            if (UI_STYLE_PATH.test(rel)) {
                if (/font-family\s*:[^;\n]*\bInter\b/iu.test(css) && !allowedInter.has(rel)) {
                    newInterFonts.push(rel);
                }

                const sub11Count = [...css.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/giu)]
                    .filter(match => Number.parseFloat(match[1]) < 11).length;
                const sub11Ceiling = sub11Baselines[rel] ?? 0;
                if (sub11Count > sub11Ceiling) {
                    sub11Regressions.push({file: rel, count: sub11Count, ceiling: sub11Ceiling});
                }

                if (!ALLOWED_TOKEN_FILES.test(rel)) {
                    const withoutVars = css.replace(/--[\w-]+\s*:[^;}]+/gu, '');
                    const hexCount = [...withoutVars.matchAll(RAW_HEX_PATTERN)].length;
                    const hexCeiling = hexBaselines[rel] ?? 0;
                    if (hexCount > hexCeiling) {
                        rawHexRegressions.push({file: rel, count: hexCount, ceiling: hexCeiling});
                    }
                }
            }
        }

        expect(starTransitions, '禁止声明全局 * { transition }').toEqual([]);
        expect(elRowColViolations, '设置中心禁止使用 <el-row>/<el-col>，请使用 SettingsGroup + SettingsItem').toEqual([]);
        expect(newTransitionAll, '禁止新增 transition: all').toEqual([]);
        expect(newHoverLifts, '禁止新增按钮 hover 上浮跳动 (translateY(-...))').toEqual([]);
        expect(newInterFonts, '禁止在 UI 样式中硬编码 Inter 字体，请消费 var(--interface-font-family)').toEqual([]);
        expect(sub11Regressions, '禁止新增 <11px 极小字号，请使用 --fr-text-xs (11px) 及以上 Token').toEqual([]);
        expect(rawHexRegressions, '禁止新增硬编码裸 hex 色值，请消费 src/ui/styles/tokens.css 语义 Token').toEqual([]);
    });

    it('禁止源码、测试与脚本提交真实秘钥字面量，并禁止 provider/service 日志直接打印原始凭据', () => {
        const codeFiles = [
            ...walkFiles('src', rel => /\.(?:ts|tsx|vue|js|mjs|cjs|json)$/u.test(rel)),
            ...walkFiles('tests', rel => /\.(?:ts|tsx|js|mjs|cjs|json)$/u.test(rel)),
            ...walkFiles('scripts', rel => /\.(?:ts|js|mjs|cjs)$/u.test(rel)),
        ];
        // google.ts 内置的是浏览器公开翻译客户端 Key；privacyProtection.test.ts 使用显式合成样例。
        const secretPattern = /\bsk-proj-(?!THIS_IS_A_SYNTHETIC_EXAMPLE)[A-Za-z0-9_-]{20,}|\bAIza[0-9A-Za-z_-]{35}\b|\bghp_[0-9A-Za-z]{36}\b/u;
        const secretViolations: string[] = [];
        const credentialLogViolations: string[] = [];

        for (const rel of codeFiles) {
            const source = readProject(rel);
            if (rel !== 'src/providers/translation/google.ts' && secretPattern.test(source)) {
                secretViolations.push(rel);
            }
            if ((rel.startsWith('src/providers/') || rel.startsWith('src/services/')) && rel.endsWith('.ts')) {
                if (/\bconsole\.(?:log|info|warn|error|debug)\s*\([^)\n]*(?:apiKey|secretKey|accessToken|apiSecret)\b/u.test(source)) {
                    credentialLogViolations.push(rel);
                }
            }
        }

        expect(secretViolations, '禁止将真实 API 密钥/令牌写入源码、测试夹具或脚本').toEqual([]);
        expect(credentialLogViolations, '禁止将原始 API 凭据直接输出到控制台日志').toEqual([]);
    });

    it('自动化测试与脚本统一使用标准 Control 键名而非 CTRL，且不调用 bringToFront()', () => {
        const automationFiles = [
            ...walkFiles('scripts', rel => /\.(?:ts|js|mjs|cjs)$/u.test(rel)),
            ...walkFiles('tests', rel => /\.(?:ts|js|mjs|cjs)$/u.test(rel)),
            ...walkFiles('.agents/skills', rel => /\.(?:js|mjs|cjs)$/u.test(rel)),
        ];
        const ctrlViolations: string[] = [];
        const bringToFrontViolations: string[] = [];

        for (const rel of automationFiles) {
            if (rel === 'tests/architecture/agentRuleEnforcement.test.ts' || rel === 'tests/checkStagedFast.test.ts') continue;
            const source = readProject(rel);
            if (/['"`]CTRL['"`]/u.test(source)) {
                ctrlViolations.push(rel);
            }
            if ((rel.startsWith('scripts/') || rel.startsWith('.agents/skills/')) && /\.bringToFront\s*\(/u.test(source)) {
                bringToFrontViolations.push(rel);
            }
        }

        expect(ctrlViolations, '自动化按键名称必须使用标准 Control，不得使用 CTRL').toEqual([]);
        expect(bringToFrontViolations, '隔离后台浏览器脚本禁止调用 bringToFront()').toEqual([]);
    });

    it('平台型 AI 服务目录与 UI 测试脚本 expectedPlatformServices 保持同步', () => {
        const scriptSource = readProject('scripts/testing/run-service-catalog-ui-test.cjs');
        const listMatch = scriptSource.match(/expectedPlatformServices\s*=\s*\[([\s\S]*?)\]/u);
        expect(listMatch, '缺少 expectedPlatformServices 定义').toBeTruthy();
        const listed = new Set([...(listMatch?.[1] ?? '').matchAll(/['"]([^'"]+)['"]/gu)].map(m => m[1]));
        const missing = referenceAiPlatformServices.filter(serviceId => !listed.has(serviceId));
        expect(missing, '新增 referenceAiPlatformServices 必须同步更新 scripts/testing/run-service-catalog-ui-test.cjs').toEqual([]);
    });

    it('新增设置中心交互按钮组件必须内置焦点、降动效、高对比与粗指针无障碍契约', () => {
        const legacyButtons = new Set<string>(baselines.legacySettingsButtonComponents);
        const components = walkFiles('src/features/settings/ui/components', rel => rel.endsWith('.vue'));
        const violations: string[] = [];

        for (const rel of components) {
            if (legacyButtons.has(rel)) continue;
            const source = readProject(rel);
            if (!/<button\b/iu.test(source)) continue;
            const css = extractCssFromFile(rel, source);
            const missing: string[] = [];
            if (!/:focus-visible\b/u.test(css)) missing.push(':focus-visible');
            if (!/prefers-reduced-motion\s*:\s*reduce/u.test(css)) missing.push('prefers-reduced-motion: reduce');
            if (!/forced-colors\s*:\s*active/u.test(css)) missing.push('forced-colors: active');
            if (!/any-pointer\s*:\s*coarse/u.test(css)) missing.push('any-pointer: coarse');
            if (missing.length) violations.push(`${rel}: missing ${missing.join(', ')}`);
        }

        expect(violations, '新增带交互按钮的设置组件必须声明完整键盘/动效/高对比/触屏 CSS 契约').toEqual([]);
    });

    it('新增模块化 i18n TS 封装必须使用强类型键集合，禁止退化为宽泛 Record<string, string>', () => {
        const legacyLoose = new Set(baselines.legacyLooseModularI18nWrappers);
        const wrappers = walkFiles('src/core/i18n/messages', rel =>
            /^src\/core\/i18n\/messages\/[^/]+\.ts$/u.test(rel),
        );
        const violations: string[] = [];

        for (const rel of wrappers) {
            if (legacyLoose.has(rel)) continue;
            const source = readProject(rel);
            if (!/\.\/[^/]+\/zh-CN\.json/u.test(source)) continue;
            if (/Record<\s*string\s*,\s*string\s*>/u.test(source)) {
                violations.push(rel);
            }
        }

        expect(violations, '新增模块化 i18n 封装须使用 keyof typeof 强类型键名，禁止 Record<string, string>').toEqual([]);
    });

    it('新增 UI 样式仅使用标准字重（400/500/600/700），锁定非标字重历史债务上限', () => {
        const legacyNonStandard = new Set<string>(baselines.legacyNonStandardFontWeightFiles);
        const standardWeights = new Set(['400', '500', '600', '700']);
        const uiStyles = walkFiles('src', rel => UI_STYLE_PATH.test(rel));
        const violations: string[] = [];

        for (const rel of uiStyles) {
            if (legacyNonStandard.has(rel)) continue;
            const css = extractCssFromFile(rel, readProject(rel));
            const bad = [...css.matchAll(/font-weight\s*:\s*(\d{3})\b/giu)]
                .map(m => m[1])
                .filter(w => !standardWeights.has(w));
            if (bad.length) violations.push(`${rel}: ${[...new Set(bad)].join(', ')}`);
        }

        expect(violations, '禁止新增非标准数值字重，请仅使用 400 / 500 / 600 / 700').toEqual([]);
    });

    it('禁止在 document 或 ownerDocument 上绑定 wheel / onwheel 监听，避免抑制 Chromium legacy mousewheel（#1840）', () => {
        const srcFiles = walkFiles('src', rel => /\.(?:ts|tsx|js|mjs|cjs|vue)$/u.test(rel));
        const stripScriptComments = (code: string): string => code.replace(
            /("(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/gu,
            (_match, literal: string | undefined) => (literal ?? ' '),
        );
        const docWheelPattern = /\b(?:document|ownerDocument)\s*\??\.\s*(?:addEventListener\s*\(\s*['"`]wheel['"`]|onwheel\s*=)/u;
        const violations: string[] = [];

        for (const rel of srcFiles) {
            const source = readProject(rel);
            const code = rel.endsWith('.vue')
                ? [
                    ...[...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)].map(m => stripScriptComments(m[1])),
                    source
                        .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, ' ')
                        .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, ' ')
                        .replace(/<!--[\s\S]*?-->/gu, ' '),
                ].join('\n')
                : stripScriptComments(source);
            if (docWheelPattern.test(code)) {
                violations.push(rel);
            }
        }

        expect(
            violations,
            '禁止在 document / ownerDocument 上注册 wheel 或 onwheel 监听：Chromium 会抑制同节点派发的 legacy mousewheel，导致 B 站全屏滚轮调音量失效（#1840）。请改绑到 window 或扩展自有 UI 元素。',
        ).toEqual([]);
    });
});
