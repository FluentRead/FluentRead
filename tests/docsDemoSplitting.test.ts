/**
 * @file tests/docsDemoSplitting.test.ts
 * 文件职责：验证官网 VitePress 巨型交互 Demo 已按功能模块拆分为懒加载子组件，且全仓引用无断链、体量健康。
 * 主要内容：核验 core/ 与 advanced/ 24 组 Demo ID 注册完整性、静态扫描 docs Markdown 与主题 SFC 中的 <LiveDemo kind="..."> 引用、检查薄壳向后兼容出口与 LiveDemo 异步路由、约束拆分后单文件体量上限并通过 vue/compiler-sfc 验证模板与脚本可编译。
 * 模块边界：仅做文件系统、静态注册表、SFC 语法编译与运行时异步解析器契约校验，不启动 VitePress 构建或浏览器渲染。
 */
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {compileScript, compileStyle, compileTemplate, parse} from 'vue/compiler-sfc';
import {
    ADVANCED_ASYNC_DEMOS,
    ADVANCED_DEMO_KINDS,
    ADVANCED_DEMO_LOADERS,
    ALL_LIVE_DEMO_KINDS,
    CORE_ASYNC_DEMOS,
    CORE_DEMO_LOADERS,
    CORE_READING_DEMO_KINDS,
    isAdvancedDemoKind,
    isCoreReadingDemoKind,
    LIVE_ASYNC_DEMOS,
    LIVE_DEMO_LOADERS,
    resolveLiveDemoComponent,
} from '@/docs/.vitepress/theme/demos/registry';

const PROJECT_ROOT = resolve(__dirname, '..');
const DOCS_ROOT = resolve(PROJECT_ROOT, 'docs');
const THEME_ROOT = resolve(DOCS_ROOT, '.vitepress/theme');
const DEMOS_ROOT = resolve(THEME_ROOT, 'demos');
const CORE_DIR = resolve(DEMOS_ROOT, 'core');
const ADVANCED_DIR = resolve(DEMOS_ROOT, 'advanced');

const MIN_SUB_DEMO_BYTES = 500;
const MAX_SUB_DEMO_BYTES = 25 * 1024;
const MAX_SHELL_BYTES = 2 * 1024;

function walkFiles(dir: string, matcher: (filePath: string) => boolean): string[] {
    const results: string[] = [];
    for (const entry of readdirSync(dir)) {
        if (entry === 'dist' || entry === 'cache' || entry === 'node_modules') continue;
        const full = resolve(dir, entry);
        const stat = statSync(full);
        if (stat.isDirectory()) {
            results.push(...walkFiles(full, matcher));
        } else if (matcher(full)) {
            results.push(full);
        }
    }
    return results.sort();
}

describe('docs VitePress LiveDemo on-demand code splitting', () => {
    it('registers all 12 core and 12 advanced demo kinds uniquely with valid async loaders', () => {
        expect(CORE_READING_DEMO_KINDS).toHaveLength(12);
        expect(ADVANCED_DEMO_KINDS).toHaveLength(12);
        expect(ALL_LIVE_DEMO_KINDS).toHaveLength(24);
        expect(new Set(ALL_LIVE_DEMO_KINDS).size).toBe(24);

        expect(Object.keys(CORE_DEMO_LOADERS).sort()).toEqual([...CORE_READING_DEMO_KINDS].sort());
        expect(Object.keys(ADVANCED_DEMO_LOADERS).sort()).toEqual([...ADVANCED_DEMO_KINDS].sort());
        expect(Object.keys(LIVE_DEMO_LOADERS).sort()).toEqual([...ALL_LIVE_DEMO_KINDS].sort());

        for (const kind of CORE_READING_DEMO_KINDS) {
            expect(isCoreReadingDemoKind(kind)).toBe(true);
            expect(isAdvancedDemoKind(kind)).toBe(false);
            expect(resolveLiveDemoComponent(kind)).toBe(CORE_ASYNC_DEMOS[kind]);
            expect(resolveLiveDemoComponent(kind)).toBe(LIVE_ASYNC_DEMOS[kind]);
            expect(typeof (CORE_ASYNC_DEMOS[kind] as {__asyncLoader?: unknown}).__asyncLoader).toBe('function');
        }

        for (const kind of ADVANCED_DEMO_KINDS) {
            expect(isAdvancedDemoKind(kind)).toBe(true);
            expect(isCoreReadingDemoKind(kind)).toBe(false);
            expect(resolveLiveDemoComponent(kind)).toBe(ADVANCED_ASYNC_DEMOS[kind]);
            expect(resolveLiveDemoComponent(kind)).toBe(LIVE_ASYNC_DEMOS[kind]);
            expect(typeof (ADVANCED_ASYNC_DEMOS[kind] as {__asyncLoader?: unknown}).__asyncLoader).toBe('function');
        }

        expect(isCoreReadingDemoKind('non-existent-demo')).toBe(false);
        expect(isAdvancedDemoKind('non-existent-demo')).toBe(false);
        expect(resolveLiveDemoComponent('non-existent-demo' as never)).toBeNull();
    });

    it('maps every registry dynamic import to an existing sub-component without orphan files', () => {
        const registrySource = readFileSync(resolve(DEMOS_ROOT, 'registry.ts'), 'utf8');
        const matches = [...registrySource.matchAll(/'([a-z0-9-]+)':\s*\(\)\s*=>\s*import\('(\.\/(?:core|advanced)\/[A-Za-z0-9]+\.vue)'\)/gu)];

        expect(matches).toHaveLength(ALL_LIVE_DEMO_KINDS.length);

        const referencedCore = new Set<string>();
        const referencedAdvanced = new Set<string>();

        for (const [, kind, relImport] of matches) {
            expect(ALL_LIVE_DEMO_KINDS).toContain(kind);
            const targetPath = resolve(DEMOS_ROOT, relImport);
            expect(existsSync(targetPath), `${kind} -> ${relImport} must exist`).toBe(true);
            if (relImport.startsWith('./core/')) referencedCore.add(targetPath);
            if (relImport.startsWith('./advanced/')) referencedAdvanced.add(targetPath);
        }

        const diskCore = readdirSync(CORE_DIR)
            .filter((name) => name.endsWith('.vue'))
            .map((name) => resolve(CORE_DIR, name));
        const diskAdvanced = readdirSync(ADVANCED_DIR)
            .filter((name) => name.endsWith('.vue'))
            .map((name) => resolve(ADVANCED_DIR, name));

        expect(diskCore.sort()).toEqual([...referencedCore].sort());
        expect(diskAdvanced.sort()).toEqual([...referencedAdvanced].sort());
    });

    it('keeps LiveDemo and backward-compatible shells thin and free of eager monolith imports', () => {
        const liveDemoSource = readFileSync(resolve(THEME_ROOT, 'LiveDemo.vue'), 'utf8');
        expect(liveDemoSource).not.toContain('CoreReadingDemos.vue');
        expect(liveDemoSource).not.toContain('AdvancedDemos.vue');
        expect(liveDemoSource).toContain('./demos/registry');
        expect(liveDemoSource).toContain('resolveLiveDemoComponent');

        for (const shellName of ['CoreReadingDemos.vue', 'AdvancedDemos.vue'] as const) {
            const shellPath = resolve(DEMOS_ROOT, shellName);
            const bytes = statSync(shellPath).size;
            const source = readFileSync(shellPath, 'utf8');
            expect(bytes, `${shellName} must remain a thin backward-compatible shell`).toBeLessThan(MAX_SHELL_BYTES);
            expect(source).toContain('./registry');
            expect(source).not.toContain('v-else-if="kind ===');
        }
    });

    it('keeps every split sub-component within healthy size bounds and valid Vue SFC syntax', () => {
        const demoSharedCss = readFileSync(resolve(DEMOS_ROOT, 'demo-shared.css'), 'utf8');
        expect(demoSharedCss).toContain('.ld-collapse-inner');
        expect(demoSharedCss).toContain('.ld-send-btn');
        expect(demoSharedCss).toContain('@keyframes ld-wave-bar');

        const advSharedCssPath = resolve(ADVANCED_DIR, 'advanced-shared.css');
        expect(existsSync(advSharedCssPath)).toBe(true);
        const advSharedCss = readFileSync(advSharedCssPath, 'utf8');
        expect(advSharedCss).toContain('.adv-shell');
        expect(advSharedCss).not.toContain(':global(');

        const subComponents = [
            ...walkFiles(CORE_DIR, (p) => p.endsWith('.vue')),
            ...walkFiles(ADVANCED_DIR, (p) => p.endsWith('.vue')),
        ];
        expect(subComponents).toHaveLength(24);

        for (const filePath of subComponents) {
            const size = statSync(filePath).size;
            expect(size, `${filePath} should not be empty`).toBeGreaterThan(MIN_SUB_DEMO_BYTES);
            expect(size, `${filePath} should stay modular (< 25 KB)`).toBeLessThan(MAX_SUB_DEMO_BYTES);

            const source = readFileSync(filePath, 'utf8');
            expect(source, `${filePath} must not contain monolithic kind branching`).not.toMatch(/v-(?:else-)?if="kind ===/u);
            expect(source).toContain('<script setup lang="ts">');
            expect(source).toContain('<template>');
            expect(source).toContain('<style scoped>');

            if (dirname(filePath) === ADVANCED_DIR) {
                expect(source).toContain("import './advanced-shared.css'");
                expect(source).toContain('class="adv-shell"');
            }

            const parsed = parse(source, {filename: filePath});
            expect(parsed.errors, `${filePath} SFC parse errors`).toEqual([]);
            expect(parsed.descriptor.template, `${filePath} template`).toBeTruthy();

            const compiledTpl = compileTemplate({
                source: parsed.descriptor.template!.content,
                filename: filePath,
                id: 'demo-split-test',
            });
            expect(compiledTpl.errors, `${filePath} template compile errors`).toEqual([]);
            expect(() => compileScript(parsed.descriptor, {id: 'demo-split-test'})).not.toThrow();

            for (const style of parsed.descriptor.styles) {
                const compiledStyle = compileStyle({
                    source: style.content,
                    filename: filePath,
                    id: 'data-v-demo-split',
                    scoped: style.scoped,
                });
                expect(compiledStyle.errors, `${filePath} style compile errors`).toEqual([]);
            }
        }
    });

    it('ensures every <LiveDemo kind="..."> across docs markdown and theme components has no broken links', () => {
        const validKinds = new Set<string>(ALL_LIVE_DEMO_KINDS);
        const docFiles = walkFiles(DOCS_ROOT, (p) => p.endsWith('.md') || p.endsWith('.vue'));
        const usedKinds = new Set<string>();
        const broken: Array<{file: string; kind: string}> = [];

        for (const filePath of docFiles) {
            const content = readFileSync(filePath, 'utf8');
            for (const match of content.matchAll(/<LiveDemo\b[^>]*\bkind="([^"]+)"/gu)) {
                const kind = match[1];
                usedKinds.add(kind);
                if (!validKinds.has(kind)) {
                    broken.push({file: filePath, kind});
                }
            }
        }

        expect(broken).toEqual([]);
        expect(usedKinds.size).toBeGreaterThanOrEqual(20);
    });
});
