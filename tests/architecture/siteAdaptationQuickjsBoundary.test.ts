import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, relative, resolve, sep} from 'node:path';
import ts from 'typescript';
import {describe, expect, it} from 'vitest';

const PROJECT_ROOT = resolve(__dirname, '../..');

function projectPath(...parts: string[]): string {
    return resolve(PROJECT_ROOT, ...parts);
}

function relativePath(filePath: string): string {
    return relative(PROJECT_ROOT, filePath).split(sep).join('/');
}

function listTsFiles(directory: string): string[] {
    const root = projectPath(directory);
    if (!existsSync(root)) return [];
    const files: string[] = [];
    const visit = (current: string) => {
        for (const entry of readdirSync(current, {withFileTypes: true})) {
            const absolute = resolve(current, entry.name);
            if (entry.isDirectory()) {
                visit(absolute);
            } else if (/\.(?:cts|mts|ts|tsx)$/u.test(entry.name) && !entry.name.endsWith('.d.ts')) {
                files.push(absolute);
            }
        }
    };
    visit(root);
    return files.sort();
}

function extractImportSpecifiers(filePath: string): string[] {
    const source = readFileSync(filePath, 'utf8');
    const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const imports = new Set<string>();
    const add = (node: ts.Node | undefined) => {
        if (node && ts.isStringLiteralLike(node)) imports.add(node.text);
    };
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
            add(node.moduleSpecifier);
        } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
            add(node.arguments[0]);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
            add(node.argument.literal);
        }
        ts.forEachChild(node, visit);
    };
    visit(ast);
    return [...imports];
}

function resolveLocalImport(fromFile: string, specifier: string): string | null {
    let base: string;
    if (specifier.startsWith('@/')) {
        base = projectPath(specifier.slice(2));
    } else if (specifier.startsWith('.')) {
        base = resolve(dirname(fromFile), specifier);
    } else {
        return null;
    }
    for (const candidate of [
        base,
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.cts`,
        resolve(base, 'index.ts'),
        resolve(base, 'index.tsx'),
    ]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
    return null;
}

const FORBIDDEN_PACKAGES = [
    'quickjs-emscripten-core',
    '@jitl/quickjs-wasmfile-release-sync',
];

const FORBIDDEN_LOCAL_TARGETS = new Set([
    'src/features/selection-translation/dictionary/script.ts',
]);

describe('site-adaptation QuickJS & pure-domain architecture boundary', () => {
    it('site-adaptation 与 site-rules 绝不直接或传递导入 quickjs-emscripten-core 或词典脚本沙箱', () => {
        const entryFiles = [
            ...listTsFiles('src/core/site-adaptation'),
            ...listTsFiles('src/core/site-rules'),
            ...listTsFiles('src/services/site-adaptation'),
        ];
        expect(entryFiles.length).toBeGreaterThan(0);

        const violations: string[] = [];
        for (const rootFile of entryFiles) {
            const visited = new Set<string>();
            const queue: Array<{file: string; chain: string[]}> = [{file: rootFile, chain: [relativePath(rootFile)]}];
            while (queue.length > 0) {
                const current = queue.shift()!;
                if (visited.has(current.file)) continue;
                visited.add(current.file);
                for (const specifier of extractImportSpecifiers(current.file)) {
                    if (FORBIDDEN_PACKAGES.some((pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`))) {
                        violations.push(`${current.chain.join(' -> ')} -> ${specifier}`);
                        continue;
                    }
                    const target = resolveLocalImport(current.file, specifier);
                    if (!target) continue;
                    const rel = relativePath(target);
                    if (FORBIDDEN_LOCAL_TARGETS.has(rel)) {
                        violations.push(`${current.chain.join(' -> ')} -> ${rel}`);
                        continue;
                    }
                    if (!visited.has(target)) {
                        queue.push({file: target, chain: [...current.chain, rel]});
                    }
                }
            }
        }

        expect(violations).toEqual([]);
    });

    it('site-adaptation 声明式核心绝不使用 eval 或 new Function', () => {
        const files = [
            ...listTsFiles('src/core/site-adaptation'),
            ...listTsFiles('src/core/site-rules'),
        ];
        const violations: string[] = [];
        for (const filePath of files) {
            const source = readFileSync(filePath, 'utf8');
            const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
            const visit = (node: ts.Node) => {
                if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'eval') {
                    violations.push(`${relativePath(filePath)}: eval()`);
                }
                if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') {
                    violations.push(`${relativePath(filePath)}: new Function()`);
                }
                ts.forEachChild(node, visit);
            };
            visit(ast);
        }
        expect(violations).toEqual([]);
    });

    it('domSnapshot 纯算法不直接访问全局 window、document 或 getComputedStyle', () => {
        const filePath = projectPath('src/core/site-adaptation/domSnapshot.ts');
        expect(existsSync(filePath)).toBe(true);
        const source = readFileSync(filePath, 'utf8');
        const ast = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const forbiddenGlobals = new Set(['window', 'document', 'getComputedStyle']);
        const violations: string[] = [];

        const isPropertyNameOrTypeOnly = (node: ts.Identifier): boolean => {
            const parent = node.parent;
            if (!parent) return false;
            if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
            if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
            if (ts.isPropertySignature(parent) && parent.name === node) return true;
            if (ts.isTypeReferenceNode(parent)) return true;
            if (ts.isParameter(parent) && parent.name === node) return true;
            if (ts.isVariableDeclaration(parent) && parent.name === node) return true;
            if (ts.isBindingElement(parent) && parent.name === node) return true;
            return false;
        };

        const visit = (node: ts.Node) => {
            if (ts.isIdentifier(node) && forbiddenGlobals.has(node.text) && !isPropertyNameOrTypeOnly(node)) {
                violations.push(node.text);
            }
            ts.forEachChild(node, visit);
        };
        visit(ast);
        expect(violations).toEqual([]);
    });
});
