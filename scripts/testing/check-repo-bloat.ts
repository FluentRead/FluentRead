/**
 * @file scripts/testing/check-repo-bloat.ts
 * 文件职责：校验 userscript/languages 目录的语言包引用一致性与 docs/reports 目录总体积预算，防止未引用历史快照、截图与原始日志重新堆积导致仓库体积膨胀。
 * 主要内容：使用 TypeScript AST 解析 userscript/languageBundles.ts 的静态导入和 src/core/i18n/remoteLanguagePacks.ts 的远程基线路径，汇总所有活跃 .json 及其配对 .d.json.ts 声明文件，提供孤儿文件列表查询、目录字节统计与严格断言门禁。
 * 模块边界：仅做只读静态文件扫描与语法树分析，供测试套件与仓库清洁门禁调用；不删除或改写任何工作区文件，也不参与扩展或用户脚本构建与运行时执行。
 */

import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {resolve} from 'node:path';
import ts from 'typescript';

const USERSCRIPT_BUNDLES_PATH = 'userscript/languageBundles.ts';
const REMOTE_PACKS_PATH = 'src/core/i18n/remoteLanguagePacks.ts';
const USERSCRIPT_LANGUAGES_DIR = 'userscript/languages';
const DOCS_REPORTS_DIR = 'docs/reports';

/** docs/reports 目录默认体积预算上限（5 MB），防止每次本地验证截图与全量日志再度进入主分支。 */
export const DEFAULT_DOCS_REPORTS_MAX_BYTES = 5_000_000;

const RELATIVE_LANGUAGE_IMPORT = /^\.\/languages\/([^/]+\.json)$/u;
const REPO_LANGUAGE_PATH = /^userscript\/languages\/([^/]+\.json)$/u;
const TRACKED_LANGUAGE_FILE = /\.(?:json|d\.json\.ts)$/u;

function recordLanguageAsset(referenced: Set<string>, jsonFileName: string): void {
    referenced.add(jsonFileName);
    referenced.add(jsonFileName.replace(/\.json$/u, '.d.json.ts'));
}

function collectFromUserscriptBundles(filePath: string, referenced: Set<string>): void {
    const source = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    for (const statement of source.statements) {
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const match = RELATIVE_LANGUAGE_IMPORT.exec(statement.moduleSpecifier.text);
        if (match) recordLanguageAsset(referenced, match[1]);
    }
}

function collectFromRemoteLanguagePacks(filePath: string, referenced: Set<string>): void {
    const source = ts.createSourceFile(filePath, readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
        if (ts.isStringLiteralLike(node)) {
            const match = REPO_LANGUAGE_PATH.exec(node.text);
            if (match) recordLanguageAsset(referenced, match[1]);
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
}

/** 收集 userscript/languageBundles.ts 与 src/core/i18n/remoteLanguagePacks.ts 引用的语言 JSON 及配对 .d.json.ts 文件名。 */
export function collectReferencedUserscriptLanguageFiles(projectRoot: string): ReadonlySet<string> {
    const referenced = new Set<string>();
    collectFromUserscriptBundles(resolve(projectRoot, USERSCRIPT_BUNDLES_PATH), referenced);
    collectFromRemoteLanguagePacks(resolve(projectRoot, REMOTE_PACKS_PATH), referenced);
    return referenced;
}

/** 返回 userscript/languages 中未被当前代码引用的 .json 与 .d.json.ts 文件名（按字典序升序）。 */
export function findOrphanUserscriptLanguageFiles(projectRoot: string): string[] {
    const referenced = collectReferencedUserscriptLanguageFiles(projectRoot);
    const languagesDir = resolve(projectRoot, USERSCRIPT_LANGUAGES_DIR);
    if (!existsSync(languagesDir)) return [];
    const orphans: string[] = [];
    for (const entry of readdirSync(languagesDir, {withFileTypes: true})) {
        if (entry.isFile() && TRACKED_LANGUAGE_FILE.test(entry.name) && !referenced.has(entry.name)) {
            orphans.push(entry.name);
        }
    }
    return orphans.sort();
}

/** 断言 userscript/languages 不包含任何未被引用的历史快照或孤儿类型声明文件。 */
export function assertNoOrphanUserscriptLanguageFiles(projectRoot: string): void {
    const orphans = findOrphanUserscriptLanguageFiles(projectRoot);
    if (orphans.length === 0) return;
    throw new Error(
        `发现 ${orphans.length} 个未被引用的 userscript/languages 孤儿文件：\n${orphans.map(name => `- ${USERSCRIPT_LANGUAGES_DIR}/${name}`).join('\n')}`,
    );
}

/** 递归统计指定目录内全部常规文件的字节总数；目录不存在时返回 0。 */
export function measureDirectoryBytes(dirPath: string): number {
    if (!existsSync(dirPath)) return 0;
    let total = 0;
    for (const entry of readdirSync(dirPath, {withFileTypes: true})) {
        const fullPath = resolve(dirPath, entry.name);
        if (entry.isDirectory()) {
            total += measureDirectoryBytes(fullPath);
        } else if (entry.isFile()) {
            total += statSync(fullPath).size;
        }
    }
    return total;
}

/** 断言 docs/reports 目录总字节数不超过预算上限，防止临时运行截图与原始日志重新堆积。 */
export function assertDocsReportsWithinBudget(
    projectRoot: string,
    maxBytes = DEFAULT_DOCS_REPORTS_MAX_BYTES,
): void {
    const totalBytes = measureDirectoryBytes(resolve(projectRoot, DOCS_REPORTS_DIR));
    if (totalBytes <= maxBytes) return;
    throw new Error(
        `docs/reports 目录总体积 ${totalBytes} 字节超过预算上限 ${maxBytes} 字节，请将单次运行截图与原始日志留存在 CI 产物或 Git 历史中。`,
    );
}
