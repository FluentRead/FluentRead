/**
 * @file userscript/vite-plugins/browserShimPlugin.ts
 * 文件职责：借助 TypeScript 符号解析识别未绑定的 `browser`/`chrome` 全局引用，并在构建期词法注入 `userscript/browser.ts` 兼容层。
 * 主要内容：提供快速词法预扫、TypeScript 语义校验与 Vite `pre` 阶段 transform 插件，避免宿主页面或全局命名空间污染。
 * 模块边界：仅使用 `vite-userscript` 类型与 TypeScript 编译器 API，不修改扩展构建。
 */
import {resolve} from 'node:path';
import ts from 'typescript';
import {normalizePath, type Plugin} from 'vite-userscript';

export type BrowserGlobal = 'browser' | 'chrome';

function hasCandidateBrowserGlobalToken(code: string): boolean {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, code);
    const templateBraceDepths: number[] = [];
    let prevToken = ts.SyntaxKind.Unknown;
    while (true) {
        let token = scanner.scan();
        if (token === ts.SyntaxKind.EndOfFileToken) return false;
        if (token === ts.SyntaxKind.TemplateHead) {
            templateBraceDepths.push(0);
        } else if (token === ts.SyntaxKind.OpenBraceToken && templateBraceDepths.length > 0) {
            templateBraceDepths[templateBraceDepths.length - 1] += 1;
        } else if (token === ts.SyntaxKind.CloseBraceToken && templateBraceDepths.length > 0) {
            const top = templateBraceDepths[templateBraceDepths.length - 1];
            if (top === 0) {
                token = scanner.reScanTemplateToken(false);
                if (token === ts.SyntaxKind.TemplateTail) templateBraceDepths.pop();
            } else {
                templateBraceDepths[templateBraceDepths.length - 1] = top - 1;
            }
        }
        if (token === ts.SyntaxKind.Identifier) {
            const text = scanner.getTokenValue();
            if ((text === 'browser' || text === 'chrome')
                && prevToken !== ts.SyntaxKind.DotToken
                && prevToken !== ts.SyntaxKind.QuestionDotToken) {
                return true;
            }
        }
        prevToken = token;
    }
}

/**
 * 借助 TypeScript 符号解析查找真正未绑定的 browser/chrome 标识符；属性名和类型引用
 * 不应触发注入，避免对普通业务对象产生误改写。
 */
export function findFreeBrowserGlobals(code: string, id: string, root: string): BrowserGlobal[] {
    // 没有候选时不建立编译器 program；仅 \u 才可能构成标识符 Unicode 转义。
    if (!code.includes('browser') && !code.includes('chrome') && !code.includes('\\u')) return [];
    if (!hasCandidateBrowserGlobalToken(code)) return [];
    const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
    const options: ts.CompilerOptions = {
        allowJs: true,
        module: ts.ModuleKind.ESNext,
        noLib: true,
        noResolve: true,
        target: ts.ScriptTarget.Latest,
    };
    const host: ts.CompilerHost = {
        fileExists: (fileName) => fileName === id,
        getCanonicalFileName: (fileName) => fileName,
        getCurrentDirectory: () => root,
        getDefaultLibFileName: () => '',
        getNewLine: () => '\n',
        getSourceFile: (fileName) => fileName === id ? sourceFile : undefined,
        readFile: (fileName) => fileName === id ? code : undefined,
        useCaseSensitiveFileNames: () => true,
        writeFile: () => undefined,
    };
    const checker = ts.createProgram([id], options, host).getTypeChecker();
    const found = new Set<BrowserGlobal>();
    const visit = (node: ts.Node): void => {
        if (ts.isIdentifier(node) && (node.text === 'browser' || node.text === 'chrome')) {
            const parent = node.parent;
            const isPropertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
                || ((ts.isPropertyAssignment(parent)
                    || ts.isMethodDeclaration(parent)
                    || ts.isPropertyDeclaration(parent)
                    || ts.isPropertySignature(parent)
                    || ts.isMethodSignature(parent)) && parent.name === node);
            const isTypeOnlyReference = ts.isTypeReferenceNode(parent)
                || ts.isTypeQueryNode(parent)
                || ts.isQualifiedName(parent);
            if (!isPropertyName && !isTypeOnlyReference && !checker.getSymbolAtLocation(node)) {
                found.add(node.text);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    return (['browser', 'chrome'] as const).filter((name) => found.has(name));
}

export function injectUserscriptBrowserImports(code: string, id: string, root: string): string | null {
    const projectRoot = `${normalizePath(root)}/`;
    const browserShimPath = resolve(root, 'userscript/browser.ts');
    const [rawId, query = ''] = id.split('?', 2);
    const cleanId = normalizePath(rawId);
    const isScriptModule = /\.[cm]?[jt]sx?$/u.test(cleanId);
    const isVueScriptModule = cleanId.endsWith('.vue')
        && new URLSearchParams(query).get('type') === 'script';
    if (!cleanId.startsWith(projectRoot) || (!isScriptModule && !isVueScriptModule)) return null;

    const injected = findFreeBrowserGlobals(code, isVueScriptModule ? `${cleanId}.ts` : cleanId, root);
    if (injected.length === 0) return null;

    const specifiers = injected.map((name) => name === 'browser' ? 'default as browser' : 'chrome');
    return `import {${specifiers.join(', ')}} from ${JSON.stringify(browserShimPath)};\n${code}`;
}

/** 为项目内 TS/JS 与 Vue script 模块注入 userscript browser shim。 */
export function createUserscriptBrowserShimPlugin(root: string): Plugin {
    return {
        name: 'inject-userscript-browser-shim',
        enforce: 'pre',
        transform(code, id) {
            const transformed = injectUserscriptBrowserImports(code, id, root);
            return transformed ? {code: transformed, map: null} : null;
        },
    };
}
