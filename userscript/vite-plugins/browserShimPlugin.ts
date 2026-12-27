/**
 * @file userscript/vite-plugins/browserShimPlugin.ts
 * 文件职责：借助纯 AST 词法作用域解析识别未绑定的 `browser`/`chrome` 全局引用，并在构建期词法注入 `userscript/browser.ts` 兼容层。
 * 主要内容：提供快速词法预扫、零 TypeChecker 的 2-bit 位掩码词法作用域分析与 Vite `pre` 阶段 transform 插件，避免宿主页面或全局命名空间污染。
 * 模块边界：仅使用 `vite-userscript` 类型与 TypeScript AST 解析器（不创建 `ts.Program` / `TypeChecker`），不修改扩展构建。
 */
import {resolve} from 'node:path';
import ts from 'typescript';
import {normalizePath, type Plugin} from 'vite-userscript';

export type BrowserGlobal = 'browser' | 'chrome';

const BROWSER_BIT = 1;
const CHROME_BIT = 2;
const BOTH_BITS = BROWSER_BIT | CHROME_BIT;

function globalBitForName(name: string): number {
    if (name === 'browser') return BROWSER_BIT;
    if (name === 'chrome') return CHROME_BIT;
    return 0;
}

function hasDeclareModifier(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false;
    const modifiers = ts.getModifiers(node);
    if (!modifiers) return false;
    for (const modifier of modifiers) {
        if (modifier.kind === ts.SyntaxKind.DeclareKeyword) return true;
    }
    return false;
}

function isBlockScopedDeclarationList(list: ts.VariableDeclarationList): boolean {
    return (list.flags & ts.NodeFlags.BlockScoped) !== 0;
}

function collectPatternBindings(pattern: ts.BindingName): number {
    if (pattern.kind === ts.SyntaxKind.Identifier) {
        return globalBitForName((pattern as ts.Identifier).text);
    }
    let mask = 0;
    if (pattern.kind === ts.SyntaxKind.ObjectBindingPattern) {
        for (const element of (pattern as ts.ObjectBindingPattern).elements) {
            mask |= collectPatternBindings(element.name);
        }
    } else if (pattern.kind === ts.SyntaxKind.ArrayBindingPattern) {
        for (const element of (pattern as ts.ArrayBindingPattern).elements) {
            if (element.kind === ts.SyntaxKind.BindingElement) {
                mask |= collectPatternBindings((element as ts.BindingElement).name);
            }
        }
    }
    return mask;
}

function collectVarDeclListBindings(list: ts.VariableDeclarationList): number {
    let mask = 0;
    for (const declaration of list.declarations) {
        mask |= collectPatternBindings(declaration.name);
    }
    return mask;
}

function collectHoistedVars(node: ts.Node): number {
    switch (node.kind) {
        case ts.SyntaxKind.VariableStatement: {
            const stmt = node as ts.VariableStatement;
            if (hasDeclareModifier(stmt) || isBlockScopedDeclarationList(stmt.declarationList)) return 0;
            return collectVarDeclListBindings(stmt.declarationList);
        }
        case ts.SyntaxKind.Block: {
            let mask = 0;
            for (const stmt of (node as ts.Block).statements) {
                mask |= collectHoistedVars(stmt);
                if (mask === BOTH_BITS) return mask;
            }
            return mask;
        }
        case ts.SyntaxKind.IfStatement: {
            const stmt = node as ts.IfStatement;
            let mask = collectHoistedVars(stmt.thenStatement);
            if (mask !== BOTH_BITS && stmt.elseStatement) mask |= collectHoistedVars(stmt.elseStatement);
            return mask;
        }
        case ts.SyntaxKind.DoStatement:
        case ts.SyntaxKind.WhileStatement:
            return collectHoistedVars((node as ts.DoStatement | ts.WhileStatement).statement);
        case ts.SyntaxKind.ForStatement: {
            const stmt = node as ts.ForStatement;
            let mask = 0;
            if (stmt.initializer && stmt.initializer.kind === ts.SyntaxKind.VariableDeclarationList
                && !isBlockScopedDeclarationList(stmt.initializer as ts.VariableDeclarationList)) {
                mask |= collectVarDeclListBindings(stmt.initializer as ts.VariableDeclarationList);
            }
            return mask | collectHoistedVars(stmt.statement);
        }
        case ts.SyntaxKind.ForInStatement:
        case ts.SyntaxKind.ForOfStatement: {
            const stmt = node as ts.ForInStatement | ts.ForOfStatement;
            let mask = 0;
            if (stmt.initializer.kind === ts.SyntaxKind.VariableDeclarationList
                && !isBlockScopedDeclarationList(stmt.initializer as ts.VariableDeclarationList)) {
                mask |= collectVarDeclListBindings(stmt.initializer as ts.VariableDeclarationList);
            }
            return mask | collectHoistedVars(stmt.statement);
        }
        case ts.SyntaxKind.SwitchStatement: {
            let mask = 0;
            for (const clause of (node as ts.SwitchStatement).caseBlock.clauses) {
                for (const stmt of clause.statements) {
                    mask |= collectHoistedVars(stmt);
                    if (mask === BOTH_BITS) return mask;
                }
            }
            return mask;
        }
        case ts.SyntaxKind.TryStatement: {
            const stmt = node as ts.TryStatement;
            let mask = collectHoistedVars(stmt.tryBlock);
            if (mask !== BOTH_BITS && stmt.catchClause) mask |= collectHoistedVars(stmt.catchClause.block);
            if (mask !== BOTH_BITS && stmt.finallyBlock) mask |= collectHoistedVars(stmt.finallyBlock);
            return mask;
        }
        case ts.SyntaxKind.LabeledStatement:
            return collectHoistedVars((node as ts.LabeledStatement).statement);
        case ts.SyntaxKind.WithStatement:
            return collectHoistedVars((node as ts.WithStatement).statement);
        default:
            return 0;
    }
}

function collectImportBindings(stmt: ts.ImportDeclaration): number {
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) return 0;
    let mask = 0;
    if (clause.name) mask |= globalBitForName(clause.name.text);
    const namedBindings = clause.namedBindings;
    if (namedBindings) {
        if (namedBindings.kind === ts.SyntaxKind.NamespaceImport) {
            mask |= globalBitForName((namedBindings as ts.NamespaceImport).name.text);
        } else if (namedBindings.kind === ts.SyntaxKind.NamedImports) {
            for (const element of (namedBindings as ts.NamedImports).elements) {
                if (!element.isTypeOnly) mask |= globalBitForName(element.name.text);
            }
        }
    }
    return mask;
}

function collectStatementsScopeBindings(statements: readonly ts.Statement[], includeVars: boolean): number {
    let mask = 0;
    for (const stmt of statements) {
        if (mask === BOTH_BITS) return mask;
        switch (stmt.kind) {
            case ts.SyntaxKind.VariableStatement: {
                const varStmt = stmt as ts.VariableStatement;
                if (hasDeclareModifier(varStmt)) break;
                if (includeVars || isBlockScopedDeclarationList(varStmt.declarationList)) {
                    mask |= collectVarDeclListBindings(varStmt.declarationList);
                }
                break;
            }
            case ts.SyntaxKind.FunctionDeclaration: {
                const fn = stmt as ts.FunctionDeclaration;
                if (!hasDeclareModifier(fn) && fn.name) mask |= globalBitForName(fn.name.text);
                break;
            }
            case ts.SyntaxKind.ClassDeclaration: {
                const cls = stmt as ts.ClassDeclaration;
                if (!hasDeclareModifier(cls) && cls.name) mask |= globalBitForName(cls.name.text);
                break;
            }
            case ts.SyntaxKind.EnumDeclaration: {
                const en = stmt as ts.EnumDeclaration;
                if (!hasDeclareModifier(en)) mask |= globalBitForName(en.name.text);
                break;
            }
            case ts.SyntaxKind.ModuleDeclaration: {
                const mod = stmt as ts.ModuleDeclaration;
                if (!hasDeclareModifier(mod) && mod.body && mod.name.kind === ts.SyntaxKind.Identifier) {
                    mask |= globalBitForName(mod.name.text);
                }
                break;
            }
            case ts.SyntaxKind.ImportDeclaration:
                mask |= collectImportBindings(stmt as ts.ImportDeclaration);
                break;
            case ts.SyntaxKind.ImportEqualsDeclaration: {
                const imp = stmt as ts.ImportEqualsDeclaration;
                if (!imp.isTypeOnly) mask |= globalBitForName(imp.name.text);
                break;
            }
            default:
                if (includeVars) mask |= collectHoistedVars(stmt);
                break;
        }
    }
    return mask;
}

function collectParameterBindings(parameters: readonly ts.ParameterDeclaration[]): number {
    let mask = 0;
    for (const param of parameters) {
        mask |= collectPatternBindings(param.name);
        if (mask === BOTH_BITS) return mask;
    }
    return mask;
}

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
 * 纯 AST 词法作用域解析查找真正未绑定的 browser/chrome 标识符；
 * 属性名、标签名、类型引用和纯类型导入不触发注入，避免对普通业务对象产生误改写。
 */
export function findFreeBrowserGlobals(code: string, id: string, _root: string): BrowserGlobal[] {
    // 没有候选时不解析 AST；仅 \u 才可能构成标识符 Unicode 转义。
    if (!code.includes('browser') && !code.includes('chrome') && !code.includes('\\u')) return [];
    if (!hasCandidateBrowserGlobalToken(code)) return [];
    const sourceFile = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, false);
    let foundMask = 0;

    const visitPropertyName = (name: ts.PropertyName, boundMask: number): void => {
        if (name.kind === ts.SyntaxKind.ComputedPropertyName) {
            visit((name as ts.ComputedPropertyName).expression, boundMask);
        }
    };

    const visitBindingName = (name: ts.BindingName, boundMask: number): void => {
        if (foundMask === BOTH_BITS) return;
        if (name.kind === ts.SyntaxKind.ObjectBindingPattern) {
            for (const element of (name as ts.ObjectBindingPattern).elements) {
                if (foundMask === BOTH_BITS) return;
                if (element.propertyName) visitPropertyName(element.propertyName, boundMask);
                visitBindingName(element.name, boundMask);
                if (element.initializer) visit(element.initializer, boundMask);
            }
        } else if (name.kind === ts.SyntaxKind.ArrayBindingPattern) {
            for (const element of (name as ts.ArrayBindingPattern).elements) {
                if (foundMask === BOTH_BITS) return;
                if (element.kind === ts.SyntaxKind.BindingElement) {
                    const binding = element as ts.BindingElement;
                    visitBindingName(binding.name, boundMask);
                    if (binding.initializer) visit(binding.initializer, boundMask);
                }
            }
        }
    };

    const visitDecorators = (node: ts.Node, boundMask: number): void => {
        if (!ts.canHaveDecorators(node)) return;
        const decorators = ts.getDecorators(node);
        if (!decorators) return;
        for (const decorator of decorators) {
            visit(decorator.expression, boundMask);
        }
    };

    const visitParameters = (parameters: readonly ts.ParameterDeclaration[], boundMask: number): void => {
        for (const param of parameters) {
            if (foundMask === BOTH_BITS) return;
            visitDecorators(param, boundMask);
            visitBindingName(param.name, boundMask);
            if (param.initializer) visit(param.initializer, boundMask);
        }
    };

    const visitFunctionLike = (
        node: ts.FunctionLikeDeclarationBase,
        outerMask: number,
        ownNameMask: number,
    ): void => {
        // Parameter default expressions only see outer bindings and parameters, not body declarations.
        const paramMask = outerMask | ownNameMask | collectParameterBindings(node.parameters);
        visitParameters(node.parameters, paramMask);
        const body = node.body;
        if (!body || foundMask === BOTH_BITS) return;
        if (body.kind === ts.SyntaxKind.Block) {
            const statements = (body as ts.Block).statements;
            visitStatements(statements, paramMask | collectStatementsScopeBindings(statements, true));
        } else {
            visit(body, paramMask);
        }
    };

    const visitClassLike = (node: ts.ClassLikeDeclarationBase, outerMask: number, ownNameMask: number): void => {
        if (hasDeclareModifier(node)) return;
        const classMask = outerMask | ownNameMask;
        visitDecorators(node, outerMask);
        if (node.heritageClauses) {
            for (const clause of node.heritageClauses) {
                if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
                for (const typeExpr of clause.types) {
                    visit(typeExpr.expression, classMask);
                }
            }
        }
        for (const member of node.members) {
            if (foundMask === BOTH_BITS) return;
            if (hasDeclareModifier(member)) continue;
            switch (member.kind) {
                case ts.SyntaxKind.PropertyDeclaration: {
                    const prop = member as ts.PropertyDeclaration;
                    visitDecorators(prop, classMask);
                    visitPropertyName(prop.name, classMask);
                    if (prop.initializer) visit(prop.initializer, classMask);
                    break;
                }
                case ts.SyntaxKind.MethodDeclaration:
                case ts.SyntaxKind.GetAccessor:
                case ts.SyntaxKind.SetAccessor: {
                    const method = member as ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration;
                    visitDecorators(method, classMask);
                    visitPropertyName(method.name, classMask);
                    visitFunctionLike(method, classMask, 0);
                    break;
                }
                case ts.SyntaxKind.Constructor:
                    visitFunctionLike(member as ts.ConstructorDeclaration, classMask, 0);
                    break;
                case ts.SyntaxKind.ClassStaticBlockDeclaration: {
                    const block = (member as ts.ClassStaticBlockDeclaration).body;
                    const staticMask = classMask | collectStatementsScopeBindings(block.statements, true);
                    visitStatements(block.statements, staticMask);
                    break;
                }
                default:
                    break;
            }
        }
    };

    const visitStatements = (statements: readonly ts.Statement[], boundMask: number): void => {
        for (const stmt of statements) {
            if (foundMask === BOTH_BITS) return;
            visit(stmt, boundMask);
        }
    };

    const visitJsxTagName = (tagName: ts.JsxTagNameExpression, boundMask: number): void => {
        if (tagName.kind === ts.SyntaxKind.Identifier) {
            const text = (tagName as ts.Identifier).text;
            // JSX intrinsic tags starting with lowercase (e.g. <browser>) are element names, not variable references.
            if (text.length > 0 && text.charCodeAt(0) >= 97 && text.charCodeAt(0) <= 122) return;
        }
        visit(tagName, boundMask);
    };

    const visit = (node: ts.Node, boundMask: number): void => {
        if (foundMask === BOTH_BITS) return;
        switch (node.kind) {
            case ts.SyntaxKind.Identifier: {
                const bit = globalBitForName((node as ts.Identifier).text);
                if (bit && !(boundMask & bit)) foundMask |= bit;
                return;
            }
            case ts.SyntaxKind.PropertyAccessExpression:
                visit((node as ts.PropertyAccessExpression).expression, boundMask);
                return;
            case ts.SyntaxKind.ElementAccessExpression: {
                const access = node as ts.ElementAccessExpression;
                visit(access.expression, boundMask);
                visit(access.argumentExpression, boundMask);
                return;
            }
            case ts.SyntaxKind.Block: {
                const statements = (node as ts.Block).statements;
                visitStatements(statements, boundMask | collectStatementsScopeBindings(statements, false));
                return;
            }
            case ts.SyntaxKind.VariableStatement: {
                const stmt = node as ts.VariableStatement;
                if (hasDeclareModifier(stmt)) return;
                for (const declaration of stmt.declarationList.declarations) {
                    if (foundMask === BOTH_BITS) return;
                    visitBindingName(declaration.name, boundMask);
                    if (declaration.initializer) visit(declaration.initializer, boundMask);
                }
                return;
            }
            case ts.SyntaxKind.VariableDeclaration: {
                const decl = node as ts.VariableDeclaration;
                visitBindingName(decl.name, boundMask);
                if (decl.initializer) visit(decl.initializer, boundMask);
                return;
            }
            case ts.SyntaxKind.VariableDeclarationList:
                for (const decl of (node as ts.VariableDeclarationList).declarations) {
                    if (foundMask === BOTH_BITS) return;
                    visitBindingName(decl.name, boundMask);
                    if (decl.initializer) visit(decl.initializer, boundMask);
                }
                return;
            case ts.SyntaxKind.FunctionDeclaration: {
                const fn = node as ts.FunctionDeclaration;
                if (hasDeclareModifier(fn) || !fn.body) return;
                // FunctionDeclaration name is already collected in its enclosing scope.
                visitFunctionLike(fn, boundMask, 0);
                return;
            }
            case ts.SyntaxKind.FunctionExpression: {
                const fn = node as ts.FunctionExpression;
                visitFunctionLike(fn, boundMask, fn.name ? globalBitForName(fn.name.text) : 0);
                return;
            }
            case ts.SyntaxKind.ArrowFunction:
                visitFunctionLike(node as ts.ArrowFunction, boundMask, 0);
                return;
            case ts.SyntaxKind.ClassDeclaration:
                // ClassDeclaration name is already collected in its enclosing scope.
                visitClassLike(node as ts.ClassDeclaration, boundMask, 0);
                return;
            case ts.SyntaxKind.ClassExpression: {
                const cls = node as ts.ClassExpression;
                visitClassLike(cls, boundMask, cls.name ? globalBitForName(cls.name.text) : 0);
                return;
            }
            case ts.SyntaxKind.ObjectLiteralExpression:
                for (const prop of (node as ts.ObjectLiteralExpression).properties) {
                    if (foundMask === BOTH_BITS) return;
                    switch (prop.kind) {
                        case ts.SyntaxKind.PropertyAssignment: {
                            const assign = prop as ts.PropertyAssignment;
                            visitPropertyName(assign.name, boundMask);
                            visit(assign.initializer, boundMask);
                            break;
                        }
                        case ts.SyntaxKind.ShorthandPropertyAssignment: {
                            const shorthand = prop as ts.ShorthandPropertyAssignment;
                            visit(shorthand.name, boundMask);
                            if (shorthand.objectAssignmentInitializer) {
                                visit(shorthand.objectAssignmentInitializer, boundMask);
                            }
                            break;
                        }
                        case ts.SyntaxKind.SpreadAssignment:
                            visit((prop as ts.SpreadAssignment).expression, boundMask);
                            break;
                        case ts.SyntaxKind.MethodDeclaration:
                        case ts.SyntaxKind.GetAccessor:
                        case ts.SyntaxKind.SetAccessor: {
                            const method = prop as ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration;
                            visitPropertyName(method.name, boundMask);
                            visitFunctionLike(method, boundMask, 0);
                            break;
                        }
                        default:
                            break;
                    }
                }
                return;
            case ts.SyntaxKind.ForStatement: {
                const stmt = node as ts.ForStatement;
                let loopMask = boundMask;
                if (stmt.initializer && stmt.initializer.kind === ts.SyntaxKind.VariableDeclarationList
                    && isBlockScopedDeclarationList(stmt.initializer as ts.VariableDeclarationList)) {
                    loopMask |= collectVarDeclListBindings(stmt.initializer as ts.VariableDeclarationList);
                }
                if (stmt.initializer) visit(stmt.initializer, loopMask);
                if (stmt.condition) visit(stmt.condition, loopMask);
                if (stmt.incrementor) visit(stmt.incrementor, loopMask);
                visit(stmt.statement, loopMask);
                return;
            }
            case ts.SyntaxKind.ForInStatement:
            case ts.SyntaxKind.ForOfStatement: {
                const stmt = node as ts.ForInStatement | ts.ForOfStatement;
                let loopMask = boundMask;
                if (stmt.initializer.kind === ts.SyntaxKind.VariableDeclarationList
                    && isBlockScopedDeclarationList(stmt.initializer as ts.VariableDeclarationList)) {
                    loopMask |= collectVarDeclListBindings(stmt.initializer as ts.VariableDeclarationList);
                }
                visit(stmt.initializer, loopMask);
                visit(stmt.expression, loopMask);
                visit(stmt.statement, loopMask);
                return;
            }
            case ts.SyntaxKind.SwitchStatement: {
                const stmt = node as ts.SwitchStatement;
                visit(stmt.expression, boundMask);
                let caseMask = boundMask;
                for (const clause of stmt.caseBlock.clauses) {
                    caseMask |= collectStatementsScopeBindings(clause.statements, false);
                }
                for (const clause of stmt.caseBlock.clauses) {
                    if (foundMask === BOTH_BITS) return;
                    if (clause.kind === ts.SyntaxKind.CaseClause) {
                        visit((clause as ts.CaseClause).expression, caseMask);
                    }
                    visitStatements(clause.statements, caseMask);
                }
                return;
            }
            case ts.SyntaxKind.CatchClause: {
                const clause = node as ts.CatchClause;
                let catchMask = boundMask;
                if (clause.variableDeclaration) {
                    catchMask |= collectPatternBindings(clause.variableDeclaration.name);
                }
                catchMask |= collectStatementsScopeBindings(clause.block.statements, false);
                if (clause.variableDeclaration) {
                    visitBindingName(clause.variableDeclaration.name, catchMask);
                }
                visitStatements(clause.block.statements, catchMask);
                return;
            }
            case ts.SyntaxKind.LabeledStatement:
                visit((node as ts.LabeledStatement).statement, boundMask);
                return;
            case ts.SyntaxKind.BreakStatement:
            case ts.SyntaxKind.ContinueStatement:
                return;
            case ts.SyntaxKind.EnumDeclaration: {
                const en = node as ts.EnumDeclaration;
                if (hasDeclareModifier(en)) return;
                let enumMask = boundMask | globalBitForName(en.name.text);
                for (const member of en.members) {
                    if (member.name.kind === ts.SyntaxKind.Identifier) {
                        enumMask |= globalBitForName((member.name as ts.Identifier).text);
                    }
                }
                for (const member of en.members) {
                    if (foundMask === BOTH_BITS) return;
                    visitPropertyName(member.name, enumMask);
                    if (member.initializer) visit(member.initializer, enumMask);
                }
                return;
            }
            case ts.SyntaxKind.ModuleDeclaration: {
                const mod = node as ts.ModuleDeclaration;
                if (hasDeclareModifier(mod) || !mod.body) return;
                const modMask = mod.name.kind === ts.SyntaxKind.Identifier
                    ? boundMask | globalBitForName(mod.name.text)
                    : boundMask;
                if (mod.body.kind === ts.SyntaxKind.ModuleBlock) {
                    const statements = (mod.body as ts.ModuleBlock).statements;
                    visitStatements(statements, modMask | collectStatementsScopeBindings(statements, true));
                } else {
                    visit(mod.body, modMask);
                }
                return;
            }
            case ts.SyntaxKind.ExportDeclaration: {
                const exp = node as ts.ExportDeclaration;
                if (exp.isTypeOnly || exp.moduleSpecifier || !exp.exportClause) return;
                if (exp.exportClause.kind === ts.SyntaxKind.NamedExports) {
                    for (const spec of (exp.exportClause as ts.NamedExports).elements) {
                        if (spec.isTypeOnly) continue;
                        visit(spec.propertyName ?? spec.name, boundMask);
                    }
                }
                return;
            }
            case ts.SyntaxKind.ExportAssignment:
                visit((node as ts.ExportAssignment).expression, boundMask);
                return;
            case ts.SyntaxKind.ImportDeclaration:
            case ts.SyntaxKind.ImportEqualsDeclaration:
            case ts.SyntaxKind.TypeAliasDeclaration:
            case ts.SyntaxKind.InterfaceDeclaration:
            case ts.SyntaxKind.EmptyStatement:
            case ts.SyntaxKind.DebuggerStatement:
            case ts.SyntaxKind.MetaProperty:
            case ts.SyntaxKind.PrivateIdentifier:
            case ts.SyntaxKind.StringLiteral:
            case ts.SyntaxKind.NumericLiteral:
            case ts.SyntaxKind.BigIntLiteral:
            case ts.SyntaxKind.RegularExpressionLiteral:
            case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
            case ts.SyntaxKind.TemplateHead:
            case ts.SyntaxKind.TemplateMiddle:
            case ts.SyntaxKind.TemplateTail:
            case ts.SyntaxKind.NullKeyword:
            case ts.SyntaxKind.TrueKeyword:
            case ts.SyntaxKind.FalseKeyword:
            case ts.SyntaxKind.ThisKeyword:
            case ts.SyntaxKind.SuperKeyword:
                return;
            case ts.SyntaxKind.AsExpression:
            case ts.SyntaxKind.SatisfiesExpression:
            case ts.SyntaxKind.TypeAssertionExpression:
                visit((node as ts.AsExpression | ts.SatisfiesExpression | ts.TypeAssertion).expression, boundMask);
                return;
            case ts.SyntaxKind.NonNullExpression:
                visit((node as ts.NonNullExpression).expression, boundMask);
                return;
            case ts.SyntaxKind.CallExpression: {
                const call = node as ts.CallExpression;
                visit(call.expression, boundMask);
                for (const arg of call.arguments) visit(arg, boundMask);
                return;
            }
            case ts.SyntaxKind.NewExpression: {
                const expr = node as ts.NewExpression;
                visit(expr.expression, boundMask);
                if (expr.arguments) {
                    for (const arg of expr.arguments) visit(arg, boundMask);
                }
                return;
            }
            case ts.SyntaxKind.TaggedTemplateExpression: {
                const expr = node as ts.TaggedTemplateExpression;
                visit(expr.tag, boundMask);
                visit(expr.template, boundMask);
                return;
            }
            case ts.SyntaxKind.JsxAttribute: {
                const attr = node as ts.JsxAttribute;
                if (attr.initializer) visit(attr.initializer, boundMask);
                return;
            }
            case ts.SyntaxKind.JsxOpeningElement: {
                const el = node as ts.JsxOpeningElement;
                visitJsxTagName(el.tagName, boundMask);
                visit(el.attributes, boundMask);
                return;
            }
            case ts.SyntaxKind.JsxSelfClosingElement: {
                const el = node as ts.JsxSelfClosingElement;
                visitJsxTagName(el.tagName, boundMask);
                visit(el.attributes, boundMask);
                return;
            }
            case ts.SyntaxKind.JsxClosingElement:
                visitJsxTagName((node as ts.JsxClosingElement).tagName, boundMask);
                return;
            case ts.SyntaxKind.JsxNamespacedName:
                return;
            default:
                if (ts.isTypeNode(node)) return;
                ts.forEachChild(node, (child) => visit(child, boundMask));
                return;
        }
    };

    const rootMask = collectStatementsScopeBindings(sourceFile.statements, true);
    visitStatements(sourceFile.statements, rootMask);

    if (foundMask === 0) return [];
    const result: BrowserGlobal[] = [];
    if (foundMask & BROWSER_BIT) result.push('browser');
    if (foundMask & CHROME_BIT) result.push('chrome');
    return result;
}

const SCRIPT_MODULE_ID_RE = /\.[cm]?[jt]sx?(?:\?|$)/u;

export function injectUserscriptBrowserImports(code: string, id: string, root: string): string | null {
    if (!code.includes('browser') && !code.includes('chrome') && !code.includes('\\u')) return null;
    if (!SCRIPT_MODULE_ID_RE.test(id) && !(id.includes('.vue?') && id.includes('type=script'))) return null;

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
