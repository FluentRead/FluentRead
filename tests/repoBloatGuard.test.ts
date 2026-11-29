/**
 * @file tests/repoBloatGuard.test.ts
 * 文件职责：验证仓库体积守卫 scripts/testing/check-repo-bloat.ts 的引用解析、孤儿检出和断言行为，并对当前工作区执行零孤儿回归检查。
 * 主要内容：通过临时夹具覆盖两处引用源合并、注释忽略、目录缺失、非语言文件及子目录忽略、孤儿 .json/.d.json.ts 排序报错等全部路径，同时校验真实工作区 userscript/languages 仅保留活跃语言基线与声明。
 * 模块边界：测试层纯文件系统夹具与真实工作区只读断言，仅覆盖 scripts/testing/check-repo-bloat.ts，不触碰真实语言包文件，不发起网络请求。
 */

import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
    assertDocsReportsWithinBudget,
    assertNoOrphanUserscriptLanguageFiles,
    collectReferencedUserscriptLanguageFiles,
    DEFAULT_DOCS_REPORTS_MAX_BYTES,
    findOrphanUserscriptLanguageFiles,
    measureDirectoryBytes,
} from '@/scripts/testing/check-repo-bloat';

const PROJECT_ROOT = resolve(__dirname, '..');
const tempRoots: string[] = [];

function createFixture(options: {
    bundlesSource: string;
    remotePacksSource: string;
    languageFiles?: readonly string[];
    languageSubdirs?: readonly string[];
    createLanguagesDir?: boolean;
}): string {
    const root = mkdtempSync(resolve(tmpdir(), 'fluentread-repo-bloat-'));
    tempRoots.push(root);
    mkdirSync(resolve(root, 'userscript'), {recursive: true});
    mkdirSync(resolve(root, 'src/core/i18n'), {recursive: true});
    writeFileSync(resolve(root, 'userscript/languageBundles.ts'), options.bundlesSource, 'utf8');
    writeFileSync(resolve(root, 'src/core/i18n/remoteLanguagePacks.ts'), options.remotePacksSource, 'utf8');
    if (options.createLanguagesDir !== false) {
        const langDir = resolve(root, 'userscript/languages');
        mkdirSync(langDir, {recursive: true});
        for (const fileName of options.languageFiles ?? []) {
            writeFileSync(resolve(langDir, fileName), '{}\n', 'utf8');
        }
        for (const dirName of options.languageSubdirs ?? []) {
            mkdirSync(resolve(langDir, dirName), {recursive: true});
        }
    }
    return root;
}

afterEach(() => {
    for (const root of tempRoots.splice(0)) {
        rmSync(root, {recursive: true, force: true});
    }
});

describe('userscript/languages 仓库体积守卫', () => {
    it('合并解析 userscript/languageBundles.ts 与 remoteLanguagePacks.ts 的活跃语言包及配对声明并忽略注释与无关节点', () => {
        const root = createFixture({
            bundlesSource: [
                '// import ignored from "./languages/es-ES.0000000000000000.json";',
                "import {other} from '../src/core/i18n/bundles';",
                "import ja from './languages/ja-JP.1111111111111111.json';",
                'import malformed from 123;',
                'export const kept = [other, ja, malformed];',
            ].join('\n'),
            remotePacksSource: [
                "// path: 'userscript/languages/ru-RU.0000000000000000.json'",
                "export const unrelated = 'userscript/other.json';",
                'export const assets = {',
                "    'ja-JP': {path: 'userscript/languages/ja-JP.1111111111111111.json'},",
                '    "ko-KR": {path: `userscript/languages/ko-KR.2222222222222222.json`},',
                '};',
            ].join('\n'),
        });

        const referenced = collectReferencedUserscriptLanguageFiles(root);
        expect([...referenced].sort()).toEqual([
            'ja-JP.1111111111111111.d.json.ts',
            'ja-JP.1111111111111111.json',
            'ko-KR.2222222222222222.d.json.ts',
            'ko-KR.2222222222222222.json',
        ]);
    });

    it('在目录缺失时返回空列表，在目录干净且含非语言辅助文件或子目录时通过断言', () => {
        const missingDirRoot = createFixture({
            bundlesSource: "import ja from './languages/ja-JP.1111111111111111.json';\n",
            remotePacksSource: "export const p = 'userscript/languages/ja-JP.1111111111111111.json';\n",
            createLanguagesDir: false,
        });
        expect(findOrphanUserscriptLanguageFiles(missingDirRoot)).toEqual([]);
        expect(() => assertNoOrphanUserscriptLanguageFiles(missingDirRoot)).not.toThrow();

        const cleanRoot = createFixture({
            bundlesSource: "import ja from './languages/ja-JP.1111111111111111.json';\n",
            remotePacksSource: "export const p = 'userscript/languages/ja-JP.1111111111111111.json';\n",
            languageFiles: [
                'ja-JP.1111111111111111.json',
                'ja-JP.1111111111111111.d.json.ts',
                'README.md',
                '.DS_Store',
            ],
            languageSubdirs: ['nested.json'],
        });
        expect(findOrphanUserscriptLanguageFiles(cleanRoot)).toEqual([]);
        expect(() => assertNoOrphanUserscriptLanguageFiles(cleanRoot)).not.toThrow();
    });

    it('按字典序报告未被引用的孤儿 .json 与 .d.json.ts 文件并在断言中列出全部路径', () => {
        const dirtyRoot = createFixture({
            bundlesSource: "import ja from './languages/ja-JP.1111111111111111.json';\n",
            remotePacksSource: "export const p = 'userscript/languages/ja-JP.1111111111111111.json';\n",
            languageFiles: [
                'ja-JP.1111111111111111.json',
                'ja-JP.1111111111111111.d.json.ts',
                'ru-RU.aaaaaaaaaaaaaaaa.json',
                'es-ES.bbbbbbbbbbbbbbbb.d.json.ts',
                'fr-FR.cccccccccccccccc.json',
            ],
        });

        expect(findOrphanUserscriptLanguageFiles(dirtyRoot)).toEqual([
            'es-ES.bbbbbbbbbbbbbbbb.d.json.ts',
            'fr-FR.cccccccccccccccc.json',
            'ru-RU.aaaaaaaaaaaaaaaa.json',
        ]);

        expect(() => assertNoOrphanUserscriptLanguageFiles(dirtyRoot)).toThrowError(
            /发现 3 个未被引用的 userscript\/languages 孤儿文件：[\s\S]*- userscript\/languages\/es-ES\.bbbbbbbbbbbbbbbb\.d\.json\.ts[\s\S]*- userscript\/languages\/fr-FR\.cccccccccccccccc\.json[\s\S]*- userscript\/languages\/ru-RU\.aaaaaaaaaaaaaaaa\.json/u,
        );
    });

    it('校验真实工作区 userscript/languages 仅包含被引用的五组固定语言基线与声明', () => {
        const referenced = collectReferencedUserscriptLanguageFiles(PROJECT_ROOT);
        expect([...referenced].sort()).toEqual([
            'es-ES.ccf366fbe218633c.d.json.ts',
            'es-ES.ccf366fbe218633c.json',
            'fr-FR.fcc79905550b3705.d.json.ts',
            'fr-FR.fcc79905550b3705.json',
            'ja-JP.b81984c57e32c317.d.json.ts',
            'ja-JP.b81984c57e32c317.json',
            'ko-KR.f9dd4e317a3ccbac.d.json.ts',
            'ko-KR.f9dd4e317a3ccbac.json',
            'ru-RU.83347fe7c1e5f5da.d.json.ts',
            'ru-RU.83347fe7c1e5f5da.json',
        ]);
        expect(findOrphanUserscriptLanguageFiles(PROJECT_ROOT)).toEqual([]);
        expect(() => assertNoOrphanUserscriptLanguageFiles(PROJECT_ROOT)).not.toThrow();
    });

    it('统计 docs/reports 字节预算并在超限时报错，同时校验真实工作区在预算内', () => {
        const root = mkdtempSync(resolve(tmpdir(), 'fluentread-reports-budget-'));
        tempRoots.push(root);

        // 目录缺失时为 0 字节且通过默认预算
        expect(measureDirectoryBytes(resolve(root, 'docs/reports'))).toBe(0);
        expect(() => assertDocsReportsWithinBudget(root)).not.toThrow();

        // 递归统计子目录文件并忽略符号链接
        mkdirSync(resolve(root, 'docs/reports/nested'), {recursive: true});
        const sampleFile = resolve(root, 'docs/reports/nested/summary.md');
        writeFileSync(sampleFile, '1234567890', 'utf8');
        symlinkSync(sampleFile, resolve(root, 'docs/reports/link.md'));

        expect(measureDirectoryBytes(resolve(root, 'docs/reports'))).toBe(10);
        expect(() => assertDocsReportsWithinBudget(root, 10)).not.toThrow();
        expect(() => assertDocsReportsWithinBudget(root, 9)).toThrowError(/docs\/reports 目录总体积 10 字节超过预算上限 9 字节/u);

        // 真实工作区 docs/reports 必须严格控制在默认 5 MB 预算内
        const actualBytes = measureDirectoryBytes(resolve(PROJECT_ROOT, 'docs/reports'));
        expect(actualBytes).toBeGreaterThan(0);
        expect(actualBytes).toBeLessThan(DEFAULT_DOCS_REPORTS_MAX_BYTES);
        expect(() => assertDocsReportsWithinBudget(PROJECT_ROOT)).not.toThrow();
    });
});
