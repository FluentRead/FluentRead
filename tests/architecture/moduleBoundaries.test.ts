import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, relative, resolve, sep} from 'node:path';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';

const PROJECT_ROOT = resolve(__dirname, '../..');

function projectPath(...parts: string[]): string {
    return resolve(PROJECT_ROOT, ...parts);
}

const listedFilesCache = new Map<string, string[]>();
const sourceCache = new Map<string, string>();
const specifiersCache = new Map<string, string[]>();
const staticRuntimeImportsCache = new Map<string, string[]>();
const resolvedImportCache = new Map<string, string | null>();

function listSourceFiles(directory: string): string[] {
    const cached = listedFilesCache.get(directory);
    if (cached) return cached;
    const root = projectPath(directory);
    const files: string[] = [];

    const visit = (current: string) => {
        // 步骤 1：递归读取目录，只收集会参与 TypeScript/Vue 依赖图的源码。
        for (const entry of readdirSync(current, {withFileTypes: true})) {
            const absolute = resolve(current, entry.name);
            if (entry.isDirectory()) {
                visit(absolute);
            } else if (/\.(?:cts|mts|ts|tsx|vue)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) {
                files.push(absolute);
            }
        }
    };

    visit(root);
    files.sort();
    listedFilesCache.set(directory, files);
    return files;
}

function readSource(path: string): string {
    const cached = sourceCache.get(path);
    if (cached !== undefined) return cached;
    const content = readFileSync(path, 'utf8');
    sourceCache.set(path, content);
    return content;
}

function sourceBody(path: string): string {
    const source = readSource(projectPath(path));
    const header = source.match(/^\/\*\*[\s\S]*?\*\/\s*/u)?.[0];
    return header?.includes(`@file ${path}`) ? source.slice(header.length) : source;
}

function relativePath(path: string): string {
    return relative(PROJECT_ROOT, path).split(sep).join('/');
}

function parseScriptAst(filename: string, source: string): ts.SourceFile {
    // Vue 文件只把 script 区域交给 TypeScript；模板文字和样式不能伪装成依赖边。
    const script = source.includes('<script')
        ? [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/giu)].map((match) => match[1]).join('\n')
        : source;
    return ts.createSourceFile(filename, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function importSpecifiers(source: string): string[] {
    const sourceFile = parseScriptAst('dependency-graph.tsx', source);
    const imports = new Set<string>();

    const addStringLiteral = (node: ts.Node | undefined) => {
        if (node && ts.isStringLiteralLike(node)) imports.add(node.text);
    };
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            addStringLiteral(node.moduleSpecifier);
        } else if (ts.isCallExpression(node)
            && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            addStringLiteral(node.arguments[0]);
        } else if (ts.isImportTypeNode(node)
            && ts.isLiteralTypeNode(node.argument)) {
            addStringLiteral(node.argument.literal);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return [...imports];
}

function fileImportSpecifiers(file: string): string[] {
    const cached = specifiersCache.get(file);
    if (cached) return cached;
    // 单次 AST 解析同时产出全部依赖与静态运行时导入，避免六个架构用例重复扫描全仓库。
    const sourceFile = parseScriptAst(file, readSource(file));
    const allImports = new Set<string>();
    const staticRuntimeImports: string[] = [];

    const addStringLiteral = (node: ts.Node | undefined) => {
        if (node && ts.isStringLiteralLike(node)) allImports.add(node.text);
    };
    for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly && ts.isStringLiteral(statement.moduleSpecifier)) {
            staticRuntimeImports.push(statement.moduleSpecifier.text);
        }
    }
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            addStringLiteral(node.moduleSpecifier);
        } else if (ts.isCallExpression(node)
            && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            addStringLiteral(node.arguments[0]);
        } else if (ts.isImportTypeNode(node)
            && ts.isLiteralTypeNode(node.argument)) {
            addStringLiteral(node.argument.literal);
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    const result = [...allImports];
    specifiersCache.set(file, result);
    staticRuntimeImportsCache.set(file, staticRuntimeImports);
    return result;
}

function fileStaticRuntimeImports(file: string): string[] {
    if (!staticRuntimeImportsCache.has(file)) fileImportSpecifiers(file);
    return staticRuntimeImportsCache.get(file)!;
}

function resolveProjectImport(fromFile: string, specifier: string): string | null {
    const key = `${fromFile}\0${specifier}`;
    if (resolvedImportCache.has(key)) return resolvedImportCache.get(key)!;
    const cleanSpecifier = specifier.split('?', 1)[0] ?? specifier;
    let unresolved: string;
    if (cleanSpecifier.startsWith('@/')) {
        unresolved = projectPath(cleanSpecifier.slice(2));
    } else if (cleanSpecifier.startsWith('.')) {
        unresolved = resolve(dirname(fromFile), cleanSpecifier);
    } else {
        resolvedImportCache.set(key, null);
        return null;
    }

    for (const candidate of [
        unresolved,
        `${unresolved}.ts`,
        `${unresolved}.tsx`,
        `${unresolved}.mts`,
        `${unresolved}.cts`,
        `${unresolved}.vue`,
        resolve(unresolved, 'index.ts'),
        resolve(unresolved, 'index.tsx'),
        resolve(unresolved, 'index.mts'),
        resolve(unresolved, 'index.cts'),
        resolve(unresolved, 'index.vue'),
    ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
            resolvedImportCache.set(key, candidate);
            return candidate;
        }
    }
    resolvedImportCache.set(key, null);
    return null;
}

function lineCount(path: string): number {
    let source = readSource(projectPath(path));
    if (path.startsWith('src/') || path.startsWith('entrypoints/')) {
        const pattern = path.endsWith('.vue')
            ? /^<!--[\s\S]*?-->\s*/u
            : /^\/\*\*[\s\S]*?\*\/\s*/u;
        const header = source.match(pattern)?.[0];
        if (header?.includes('@file ' + path)) source = source.slice(header.length);
    }
    return source.endsWith('\n') ? source.split('\n').length - 1 : source.split('\n').length;
}

const APP_COMPOSITION_ROOT_ENTRYPOINT_IMPORTS = new Map<string, Set<string>>();

const PROVIDER_TRANSITIONAL_ENTRYPOINT_IMPORTS = new Set<string>();

const FEATURE_BROWSER_ENTRYPOINT_IMPORTS = new Map<string, Set<string>>();

const COMPLEXITY_DEBT_CEILINGS: Record<string, number> = {
    'entrypoints/background.ts': 11,
    'entrypoints/content.ts': 11,
    'entrypoints/offscreen/main.ts': 3,
    'entrypoints/shadowBridge.content.ts': 9,
    'entrypoints/youtubeBridge.content.ts': 9,
    'src/app/background/contextMenuRuntime.ts': 142,
    'src/app/background/messageRuntime.ts': 162,
    'src/app/background/runtime.ts': 25,
    'src/app/content/hotkeyRuntime.ts': 208,
    'src/app/content/messageRuntime.ts': 169,
    'src/app/content/runtime.ts': 277,
    'src/app/document-translation/DocumentApp.vue': 5458,
    'src/features/document-translation/ui/PdfReader.vue': 2364,
    'src/features/full-page-translation/content/runtime.ts': 1900,
    'src/features/full-page-translation/content/state.ts': 2766,
    'src/features/image-translation/services/inpainting.ts': 1766,
    'src/features/image-translation/services/mangaOcr.ts': 1487,
    'src/features/selection-translation/ui/SelectionTranslator.vue': 4100,
    'src/features/settings/ui/FluentReadCloudSync.vue': 2610,
    'src/features/settings/ui/SettingsSections.vue': 1280,
    'src/features/video-subtitle/content/platformRuntime.ts': 1206,
    'src/features/video-subtitle/content/runtime.ts': 1600,
    'src/features/video-subtitle/content/videoSubtitleStyles.ts': 1440,
    'src/features/writing-assistant/ui/WritingPanel.vue': 2207,
    'src/services/config/fluentReadCloudSync.ts': 1777,
    'src/services/translation/broker.ts': 744,
};

const PLATFORM_SHADOW_UI_LEGACY_UI_IMPORTS = new Set([
    'src/platform/shadow-ui/vue.ts -> @/src/ui/i18n',
    'src/platform/shadow-ui/vue.ts -> @/src/ui/styles/shadow-tokens.css?inline',
]);

const SERVICES_LEGACY_UPPER_IMPORTS = new Set([
    'src/services/config/learningCloudSync.ts -> @/src/features/vocabulary/learningModel',
    'src/services/config/learningCloudSync.ts -> @/src/features/vocabulary/materialProtocol',
    'src/services/harness/conversation.ts -> @/src/features/reading-assistant/types',
    'src/services/harness/modelConfig.ts -> @/src/providers/translation/ai-sdk/chatCompletionRequest',
    'src/services/harness/modelConfig.ts -> @/src/providers/translation/ai-sdk/endpoints',
    'src/services/harness/modelConfig.ts -> @/src/providers/translation/ai-sdk/transport-errors',
    'src/services/harness/modelConfig.ts -> @/src/providers/translation/auth',
    'src/services/harness/modelConfig.ts -> @/src/providers/translation/responses-api',
    'src/services/harness/modelGateway.ts -> @/src/providers/translation/ai-sdk/endpoints',
    'src/services/harness/modelGateway.ts -> @/src/providers/translation/ai-sdk/errors',
    'src/services/harness/modelGateway.ts -> @/src/providers/translation/ai-sdk/transport-errors',
    'src/services/harness/modelGateway.ts -> @/src/providers/translation/auth',
    'src/services/harness/modelGateway.ts -> @/src/providers/translation/usage',
    'src/services/harness/runtime.ts -> @/src/features/reading-assistant/types',
    'src/services/harness/runtime.ts -> @/src/features/vocabulary/public',
    'src/services/writing/runtime.ts -> @/src/features/writing-assistant/types',
]);

const UI_LEGACY_UPPER_IMPORTS = new Set([
    'src/ui/components/UiLanguageOnboarding.vue -> @/src/features/settings/model/useSettingsActionContext',
    'src/ui/components/UiLanguageSelector.vue -> @/src/features/settings/model/useSettingsActionContext',
    'src/ui/i18n/runtime.ts -> @/src/platform/i18n/uiLanguageBundles',
    'src/ui/i18n/runtime.ts -> @/src/services/config/store',
    'src/ui/interfaceAppearance.ts -> @/src/services/interfaceFonts',
    'src/ui/useThemeMode.ts -> @/src/services/config/store',
    'src/ui/view-model/compositeServiceEditor.ts -> @/src/services/translation/capabilities',
]);

interface I18nMonolithCeiling {
    maxInlineKeys: number;
    maxLines: number;
    maxBytes: number;
}

// 8 个主语言索引文件只预留少量 import / spread 挂载余量（+20 行、+2048 字节），内联键值数量严格零增长；
// 已拆分门面与 legacy-patterns 严格锁定上限，防止新文案回流单体文件。
const I18N_MONOLITH_CEILINGS: Record<string, I18nMonolithCeiling> = {
    'src/core/i18n/messages/zh-CN.ts': {maxInlineKeys: 2032, maxLines: 2136, maxBytes: 155516},
    'src/core/i18n/messages/zh-TW.ts': {maxInlineKeys: 2170, maxLines: 2295, maxBytes: 174921},
    'src/core/i18n/messages/en-US.ts': {maxInlineKeys: 3223, maxLines: 3363, maxBytes: 256126},
    'src/core/i18n/messages/ja-JP.ts': {maxInlineKeys: 3227, maxLines: 3363, maxBytes: 292498},
    'src/core/i18n/messages/ko-KR.ts': {maxInlineKeys: 3227, maxLines: 3363, maxBytes: 279219},
    'src/core/i18n/messages/fr-FR.ts': {maxInlineKeys: 3227, maxLines: 3363, maxBytes: 279101},
    'src/core/i18n/messages/ru-RU.ts': {maxInlineKeys: 3227, maxLines: 3363, maxBytes: 360934},
    'src/core/i18n/messages/es-ES.ts': {maxInlineKeys: 3229, maxLines: 3365, maxBytes: 272731},
    'src/core/i18n/messages/legacy-overrides.ts': {maxInlineKeys: 7, maxLines: 60, maxBytes: 4096},
    'src/core/i18n/messages/legacy-corrections.ts': {maxInlineKeys: 7, maxLines: 60, maxBytes: 4096},
    'src/core/i18n/messages/runtime-feedback.ts': {maxInlineKeys: 7, maxLines: 60, maxBytes: 4096},
    'src/core/i18n/messages/legacy-patterns.ts': {maxInlineKeys: 1328, maxLines: 1543, maxBytes: 103825},
};

function countInlinePropertyAssignments(path: string): number {
    const sourceFile = parseScriptAst(path, readSource(projectPath(path)));
    let count = 0;
    const visit = (node: ts.Node) => {
        if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) count += 1;
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return count;
}

describe('architecture module boundaries', () => {
    it('依赖提取覆盖副作用、导出、动态与类型 import，并忽略注释、字符串和 Vue 模板', () => {
        const source = `
            <template><p>import '@/src/template-decoy'</p></template>
            <script setup lang="ts">
                import '@/src/side-effect';
                export {value} from '@/src/re-export';
                const lazy = import('@/src/lazy');
                type Imported = import('@/src/type-only').Imported;
                const decoy = "import('@/src/string-decoy')";
                // 注释诱饵：import '@/src/comment-decoy';
            </script>
        `;

        expect(importSpecifiers(source)).toEqual([
            '@/src/side-effect',
            '@/src/re-export',
            '@/src/lazy',
            '@/src/type-only',
        ]);
    });

    it('每个 WXT 入口都有语义化中文文件说明，HTML 保持 doctype 在首行', () => {
        const files = [
            'entrypoints/background.ts',
            'entrypoints/content.ts',
            'entrypoints/document/main.ts',
            'entrypoints/offscreen/main.ts',
            'entrypoints/options/main.ts',
            'entrypoints/popup/main.ts',
            'entrypoints/shadowBridge.content.ts',
            'entrypoints/youtubeBridge.content.ts',
            'entrypoints/document/index.html',
            'entrypoints/offscreen/index.html',
            'entrypoints/options/index.html',
            'entrypoints/popup/index.html',
        ];

        for (const path of files) {
            const source = readSource(projectPath(path));
            if (path.endsWith('.html')) expect(source, path).toMatch(/^<!doctype html>\n<!--/iu);
            else expect(source, path).toMatch(/^\/\*\*/u);
            expect(source, path).toContain(`@file ${path}`);
            expect(source, path).toMatch(/文件职责：[^\n]*[\u3400-\u9fff]/u);
            expect(source, path).toMatch(/主要内容：[^\n]*[\u3400-\u9fff]/u);
            expect(source, path).toMatch(/模块边界：[^\n]*[\u3400-\u9fff]/u);
        }
    });

    it('核心 WXT entrypoint 只声明元数据并委托给唯一 app composition root', () => {
        const contracts = [
            {
                path: 'entrypoints/background.ts',
                imports: ['@/src/app/background/runtime'],
                declaration: 'defineBackground({',
                delegate: 'main: startBackgroundApp',
            },
            {
                path: 'entrypoints/content.ts',
                imports: ['@/src/app/content/loaderGate'],
                declaration: 'defineContentScript({',
                delegate: 'main: startContentLoaderGate',
            },
        ];

        for (const contract of contracts) {
            const source = readSource(projectPath(contract.path));
            expect(importSpecifiers(source), contract.path).toEqual(contract.imports);
            expect(source, contract.path).toContain(contract.declaration);
            expect(source, contract.path).toContain(contract.delegate);
            expect(source, contract.path).not.toContain('browser.');
        }
    });

    it('特殊 WXT entrypoint 只保留目标元数据并委托 app composition root', () => {
        const contracts = [
            {
                path: 'entrypoints/offscreen/main.ts',
                imports: ['@/src/app/offscreen/runtime'],
                delegate: 'startOffscreenApp();',
            },
            {
                path: 'entrypoints/shadowBridge.content.ts',
                imports: ['@/src/app/content/shadowBridge'],
                delegate: 'main: startShadowBridgeApp',
                metadata: ["runAt: 'document_start'", "world: 'MAIN'"],
            },
            {
                path: 'entrypoints/youtubeBridge.content.ts',
                imports: ['@/src/app/content/youtubeTimedTextBridge'],
                delegate: 'main: startYoutubeTimedTextBridgeApp',
                metadata: ["runAt: 'document_start'", "world: 'MAIN'"],
            },
        ];

        for (const contract of contracts) {
            const source = readSource(projectPath(contract.path));
            expect(importSpecifiers(source), contract.path).toEqual(contract.imports);
            expect(source, contract.path).toContain(contract.delegate);
            for (const metadata of contract.metadata ?? []) expect(source, contract.path).toContain(metadata);
            expect(source, contract.path).not.toContain('chrome.');
            expect(source, contract.path).not.toContain('window.');
        }
    });

    it('src 的静态依赖图不存在跨文件循环', () => {
        const files = listSourceFiles('src');
        const sourceSet = new Set(files);
        const graph = new Map(files.map((file) => [
            file,
            fileImportSpecifiers(file)
                .map((specifier) => resolveProjectImport(file, specifier))
                .filter((target): target is string => Boolean(target) && sourceSet.has(target as string)),
        ]));
        const visiting = new Set<string>();
        const visited = new Set<string>();
        const stack: string[] = [];
        const cycles: string[] = [];

        const visit = (file: string) => {
            if (visited.has(file)) return;
            if (visiting.has(file)) {
                const start = stack.indexOf(file);
                cycles.push([...stack.slice(start), file].map(relativePath).join(' -> '));
                return;
            }

            visiting.add(file);
            stack.push(file);
            for (const dependency of graph.get(file) ?? []) visit(dependency);
            stack.pop();
            visiting.delete(file);
            visited.add(file);
        };

        for (const file of files) visit(file);
        expect(cycles).toEqual([]);
    });

    it('src 只能通过精确登记的 composition/browser/provider 迁移边界读取 entrypoints', () => {
        const violations: string[] = [];
        const appRuntimeImports: string[] = [];
        const providerEntrypointImports: string[] = [];
        const featureBrowserEntrypointEdges: string[] = [];

        for (const file of listSourceFiles('src')) {
            const path = relativePath(file);
            for (const specifier of fileImportSpecifiers(file)) {
                if (!specifier.startsWith('@/entrypoints/')) continue;

                // 步骤 1：app composition root 负责把 WXT/provider/config 依赖静态注入纯 service。
                if (APP_COMPOSITION_ROOT_ENTRYPOINT_IMPORTS.get(path)?.has(specifier)) {
                    appRuntimeImports.push(`${path} -> ${specifier}`);
                    continue;
                }
                // 步骤 2：provider 已迁入目标目录；配置/模板等尚在迁移的依赖只开放精确集合。
                if (path.startsWith('src/providers/translation/')
                    && PROVIDER_TRANSITIONAL_ENTRYPOINT_IMPORTS.has(specifier)) {
                    providerEntrypointImports.push(specifier);
                    continue;
                }
                // 步骤 3：内容脚本 runtime/UI 仍承载浏览器 DOM/WXT glue；迁移期只允许逐文件精确列明的旧依赖。
                if (FEATURE_BROWSER_ENTRYPOINT_IMPORTS.get(path)?.has(specifier)) {
                    featureBrowserEntrypointEdges.push(`${path} -> ${specifier}`);
                    continue;
                }
                violations.push(`${path} -> ${specifier}`);
            }
        }

        // 步骤 4：已登记集合必须与实际依赖精确匹配，防止残留白名单静默扩大。
        expect(violations).toEqual([]);
        expect(new Set(appRuntimeImports)).toEqual(new Set(
            [...APP_COMPOSITION_ROOT_ENTRYPOINT_IMPORTS].flatMap(([path, imports]) =>
                [...imports].map((specifier) => `${path} -> ${specifier}`)),
        ));
        expect(new Set(providerEntrypointImports)).toEqual(PROVIDER_TRANSITIONAL_ENTRYPOINT_IMPORTS);
        expect(new Set(featureBrowserEntrypointEdges)).toEqual(new Set(
            [...FEATURE_BROWSER_ENTRYPOINT_IMPORTS].flatMap(([path, imports]) =>
                [...imports].map((specifier) => `${path} -> ${specifier}`)),
        ));
    });

    it('feature 的运行时和类型契约都不反向依赖 app 组装层', () => {
        const violations: string[] = [];
        for (const file of listSourceFiles('src/features')) {
            for (const specifier of fileImportSpecifiers(file)) {
                const target = resolveProjectImport(file, specifier);
                if (target && relativePath(target).startsWith('src/app/')) {
                    violations.push(`${relativePath(file)} -> ${specifier}`);
                }
            }
        }
        expect(violations).toEqual([]);
    });

    it('core 与 shared 保持低层，不依赖 app、feature、service、provider、platform 或 UI（且 shared 不依赖 core）', () => {
        const forbiddenForCore = /^src\/(?:app|features|services|providers|platform|ui)(?:\/|$)/;
        const forbiddenForShared = /^src\/(?:core|app|features|services|providers|platform|ui)(?:\/|$)/;
        const violations: string[] = [];

        for (const directory of ['src/core', 'src/shared']) {
            const forbidden = directory === 'src/shared' ? forbiddenForShared : forbiddenForCore;
            for (const file of listSourceFiles(directory)) {
                for (const specifier of fileImportSpecifiers(file)) {
                    if (specifier.startsWith('@/entrypoints/')) {
                        violations.push(`${relativePath(file)} -> ${specifier}`);
                        continue;
                    }
                    const target = resolveProjectImport(file, specifier);
                    const targetPath = target ? relativePath(target) : '';
                    if (targetPath && (targetPath.startsWith('entrypoints/') || forbidden.test(targetPath))) {
                        violations.push(`${relativePath(file)} -> ${specifier}`);
                    }
                }
            }
        }

        expect(violations).toEqual([]);
    });

    it('platform/storage 不存在对 services、features、ui 或 app 的任何反向依赖（含 import type）', () => {
        const forbidden = /^src\/(?:services|features|ui|app)(?:\/|$)/;
        const violations: string[] = [];

        for (const file of listSourceFiles('src/platform/storage')) {
            for (const specifier of fileImportSpecifiers(file)) {
                const target = resolveProjectImport(file, specifier);
                const targetPath = target ? relativePath(target) : '';
                if (targetPath && forbidden.test(targetPath)) {
                    violations.push(`${relativePath(file)} -> ${specifier}`);
                }
            }
        }

        expect(violations).toEqual([]);
    });

    it('platform/shadow-ui 对 ui 的依赖锁定精确存量基线（只减不增）', () => {
        const actual = new Set<string>();
        for (const file of listSourceFiles('src/platform/shadow-ui')) {
            for (const specifier of fileImportSpecifiers(file)) {
                const target = resolveProjectImport(file, specifier);
                const targetPath = target ? relativePath(target) : '';
                if (targetPath.startsWith('src/ui/')) {
                    actual.add(`${relativePath(file)} -> ${specifier}`);
                }
            }
        }
        expect(actual).toEqual(PLATFORM_SHADOW_UI_LEGACY_UI_IMPORTS);
    });

    it('services 对 features 或 providers 的依赖锁定精确存量基线（只减不增）', () => {
        const forbidden = /^src\/(?:features|providers)(?:\/|$)/;
        const actual = new Set<string>();
        for (const file of listSourceFiles('src/services')) {
            for (const specifier of fileImportSpecifiers(file)) {
                const target = resolveProjectImport(file, specifier);
                const targetPath = target ? relativePath(target) : '';
                if (targetPath && forbidden.test(targetPath)) {
                    actual.add(`${relativePath(file)} -> ${specifier}`);
                }
            }
        }
        expect(actual).toEqual(SERVICES_LEGACY_UPPER_IMPORTS);
    });

    it('ui 对 features、services 或 platform 的依赖锁定精确存量基线（只减不增）', () => {
        const forbidden = /^src\/(?:features|services|platform)(?:\/|$)/;
        const actual = new Set<string>();
        for (const file of listSourceFiles('src/ui')) {
            for (const specifier of fileImportSpecifiers(file)) {
                const target = resolveProjectImport(file, specifier);
                const targetPath = target ? relativePath(target) : '';
                if (targetPath && forbidden.test(targetPath)) {
                    actual.add(`${relativePath(file)} -> ${specifier}`);
                }
            }
        }
        expect(actual).toEqual(UI_LEGACY_UPPER_IMPORTS);
    });

    it('feature 不能跨目录读取另一个 feature 的内部实现', () => {
        const violations: string[] = [];

        for (const file of listSourceFiles('src/features')) {
            const path = relativePath(file);
            const owner = path.split('/')[2];
            if (!owner) continue;

            for (const specifier of fileImportSpecifiers(file)) {
                const target = resolveProjectImport(file, specifier);
                const targetPath = target ? relativePath(target) : '';
                const match = targetPath.match(/^src\/features\/([^/]+)\//);
                const usesPublicContract = /\/(?:public|protocol)\.ts$/u.test(targetPath);
                if (match && match[1] !== owner && !usesPublicContract) violations.push(`${path} -> ${specifier}`);
            }
        }

        expect(violations).toEqual([]);
    });

    it('文档 WXT 页面只通过 app public API 进入垂直功能切片', () => {
        expect(sourceBody('entrypoints/document/main.ts')).toBe(
            "import {mountDocumentTranslationApp} from '@/src/app/document-translation/page';\n\nmountDocumentTranslationApp('#app');\n",
        );
        const documentUiImports = fileImportSpecifiers(projectPath('src/app/document-translation/DocumentApp.vue'))
            .filter((specifier) => specifier.startsWith('@/src/'));
        const featureEntrypointImports = listSourceFiles('src/features/document-translation')
            .flatMap((file) => fileImportSpecifiers(file))
            .filter((specifier) => specifier.startsWith('@/entrypoints/'));

        expect(documentUiImports).toEqual(['@/src/app/document-translation']);
        expect(featureEntrypointImports).toEqual([]);
    });

    it('WXT entrypoint 只能进入 app composition root，兼容 utils 目录不得复活', () => {
        const violations: string[] = [];

        for (const file of listSourceFiles('entrypoints')) {
            const path = relativePath(file);
            for (const specifier of fileImportSpecifiers(file)) {
                if (!specifier.startsWith('@/src/')) continue;
                if (specifier.startsWith('@/src/app/')) continue;
                violations.push(`${path} -> ${specifier}`);
            }
        }

        expect(violations).toEqual([]);
        expect(existsSync(projectPath('entrypoints/utils'))).toBe(false);
    });

    it('业务模块不能继续迁入 WXT entrypoints/core 或 entrypoints/features', () => {
        const misplaced = listSourceFiles('entrypoints').filter((file) => {
            const path = relativePath(file);
            return path.startsWith('entrypoints/core/') || path.startsWith('entrypoints/features/');
        });

        expect(misplaced.map(relativePath)).toEqual([]);
    });

    it('按需加载的大体积资源不得被扩展运行时代码静态引入', () => {
        // 七种非简体中文界面文案只能经构建期 JSON 按需加载。
        const allowed = new Map<string, RegExp>([
            ['src/core/i18n/bundles.ts', /^\.\/messages\/(?:zh-TW|en-US|es-ES|fr-FR|ja-JP|ko-KR|ru-RU)$/u],
        ]);
        const onDemand = /^(?:@\/src\/core\/i18n\/bundles|\.\/bundles|(?:@\/src\/core\/i18n\/|\.\/|\.\.\/)messages\/(?:zh-TW|en-US|es-ES|fr-FR|ja-JP|ko-KR|ru-RU))$/u;
        const violations: string[] = [];
        for (const file of listSourceFiles('src')) {
            const path = relativePath(file);
            for (const specifier of fileStaticRuntimeImports(file)) {
                if (!onDemand.test(specifier)) continue;
                if (!allowed.get(path)?.test(specifier)) violations.push(`${path} -> ${specifier}`);
            }
        }
        expect(violations).toEqual([]);
    });

    it('服务配置与固定自检不拉入正文检测依赖', () => {
        for (const owner of [
            'src/features/settings/ui/services/ServiceConfiguration.vue',
            'src/features/settings/model/chromeTranslationPreparation.ts',
        ]) {
            const visited = new Set<string>();
            const pending = [projectPath(owner)];
            while (pending.length) {
                const file = pending.pop()!;
                if (visited.has(file)) continue;
                visited.add(file);
                for (const specifier of fileImportSpecifiers(file)) {
                    const dependency = resolveProjectImport(file, specifier);
                    if (dependency) pending.push(dependency);
                }
            }
            const bodyDetection = [...visited].map(relativePath).filter(path =>
                /^src\/core\/language\/(?:detect|identify|chineseText|chineseVariants|statistical|lexicon|functionWordData|scripts|technicalTokens)\.ts$/u.test(path));
            expect(bodyDetection, owner).toEqual([]);
        }
    });

    it('历史巨型文件不得继续增长，后续迁移只降低债务上限', () => {
        const growth = Object.entries(COMPLEXITY_DEBT_CEILINGS)
            .map(([path, ceiling]) => ({path, lines: lineCount(path), ceiling}))
            .filter(({lines, ceiling}) => lines > ceiling);

        expect(growth).toEqual([]);
    });

    it('单体 i18n 文案与旧覆盖文件禁止新增内联键或膨胀，新文案须走模块化 JSON', () => {
        const violations = Object.entries(I18N_MONOLITH_CEILINGS)
            .map(([path, ceiling]) => {
                const inlineKeys = countInlinePropertyAssignments(path);
                const lines = lineCount(path);
                const bytes = Buffer.byteLength(readSource(projectPath(path)), 'utf8');
                return {path, inlineKeys, lines, bytes, ceiling};
            })
            .filter(({inlineKeys, lines, bytes, ceiling}) => (
                inlineKeys > ceiling.maxInlineKeys
                || lines > ceiling.maxLines
                || bytes > ceiling.maxBytes
            ));

        expect(violations).toEqual([]);
    });
});
