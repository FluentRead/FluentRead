/**
 * @file userscript/settingsDataPlugin.ts
 * 文件职责：在 userscript 构建时无损压缩固定设置数据，完整设置版再压缩学习、完整多语及英文目标语言标签、词库、导航、诊断提示、SVG、固定提示词和同步字段等静态目录。
 * 主要内容：只从指定 const 的字面量 AST 读取 JSON 类型，拒绝计算、重复键和特殊原型键；以既有 ASCII85 或 standalone 的 Base91 保存完整 gzip 字节；AI 超时目录只接受已登记的中文 const 引用，分别压缩两份字面量并在还原聚合表时接回同一中文对象；原地替换初始化值，同步还原所有文本、类型和顺序；皮肤与字体注册表通过同一插件校验两个具名导出数组，保留文件注释、既有 Map 与函数。
 * 模块边界：不执行源模块、不压缩可执行逻辑，不改远程语言资源；标准版只压缩完整消费的样式与界面注册表，避免目录表示阻止原有裁剪；沿用 pako，消费函数保持原实现，Greasy Fork 保留可读数据。
 */
import {resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {gzipLargeStandaloneUserscriptData, gzipUserscriptBuildData} from './buildGzip';
import {encodeUserscriptDataCompact, encodeUserscriptData} from './buildDataEncoding';
import ts from 'typescript';
import {normalizePath, type Plugin} from 'vite-userscript';

type Json = string | number | boolean | null | Json[] | {[key: string]: Json};

function literal(node: ts.Expression, allowNumericKeys = true): Json {
    if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) return literal(node.expression, allowNumericKeys);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) {
        const value = Number(node.text);
        if (Number.isFinite(value)) return value;
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(element => literal(element, allowNumericKeys));
    if (ts.isObjectLiteralExpression(node)) {
        const result: {[key: string]: Json} = {};
        for (const property of node.properties) {
            if (!ts.isPropertyAssignment(property)
                || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || allowNumericKeys && ts.isNumericLiteral(property.name))) {
                throw new Error('Standalone settings data requires literal object properties');
            }
            const key = ts.isNumericLiteral(property.name) ? String(Number(property.name.text)) : property.name.text;
            if (key === '__proto__' || Object.prototype.hasOwnProperty.call(result, key)) {
                throw new Error('Standalone settings data contains a duplicate or prototype key');
            }
            Object.defineProperty(result, key, {value: literal(property.initializer, allowNumericKeys), enumerable: true});
        }
        return result;
    }
    throw new Error('Standalone settings data requires JSON literals');
}

export function createUserscriptSettingsDataPlugin(root: string, enabled: boolean, fullOptions = true, groupStandalone = false): Plugin {
    const targets = new Map<string, {names: readonly string[]; appearance?: boolean;
        sharedLocale?: {table: string; key: string; reference: string}}>([
        [normalizePath(resolve(root, 'src/core/config/translationAppearance.ts')), {names: ['TRANSLATION_STYLE_PRESETS']}],
        [normalizePath(resolve(root, 'src/core/config/interfaceAppearance.ts')), {names: ['interfaceSkinOptions', 'interfaceFontOptions', ...(fullOptions ? ['popupModuleOptions', 'popupQuickFeatureOptions'] : [])], appearance: true}],
    ]);
    if (fullOptions) {
        targets.set(normalizePath(resolve(root, 'src/core/config/translationAppearance.ts')), {
            names: ['TRANSLATION_STYLE_PRESETS', 'TRANSLATION_STYLE_LEGACY_GROUPS', 'TRANSLATION_STYLE_CATEGORIES'],
        });
        targets.set(normalizePath(resolve(root, 'src/core/harness/promptLocales.ts')), {names: ['HARNESS_TRANSLATED_PROMPTS']});
        targets.set(normalizePath(resolve(root, 'src/core/config/catalog/targetLanguageLabels.ts')), {
            names: ['localizedTargetLanguageLabels', 'multilingualTargetLanguageLabels', 'englishTargetLanguageLabels'],
        });
        targets.set(normalizePath(resolve(root, 'src/core/config/catalog/models.ts')), {names: ['currentModelIds']});
        targets.set(normalizePath(resolve(root, 'src/core/config/catalog/services.ts')), {names: ['cloudCredentialLabels']});
        targets.set(normalizePath(resolve(root, 'src/core/config/featureServices.ts')), {names: ['featureServiceDefinitions']});
        targets.set(normalizePath(resolve(root, 'src/core/glossary/builtins.ts')), {names: ['BUILTIN_GLOSSARIES']});
        targets.set(normalizePath(resolve(root, 'src/core/config/videoSubtitleAppearance.ts')), {names: ['VIDEO_SUBTITLE_SKINS']});
        targets.set(normalizePath(resolve(root, 'src/core/i18n/messages/privacyProtection.ts')), {
            names: ['privacyProtectionChineseMessages', 'privacyProtectionEnglishMessages', 'privacyProtectionMessages'],
            sharedLocale: {table: 'privacyProtectionMessages', key: 'zh-CN', reference: 'privacyProtectionChineseMessages'},
        });
        targets.set(normalizePath(resolve(root, 'src/core/i18n/messages/aiRequestTimeout.ts')), {
            names: ['aiRequestTimeoutChineseMessages', 'aiRequestTimeoutMessages'],
            sharedLocale: {table: 'aiRequestTimeoutMessages', key: 'zh-CN', reference: 'aiRequestTimeoutChineseMessages'},
        });
        targets.set(normalizePath(resolve(root, 'src/features/settings/model/navigation.ts')), {names: ['settingsPagePanels', 'settingsSearchTargets', 'STATIC_NAVIGATION_GROUPS']});
        targets.set(normalizePath(resolve(root, 'src/core/config/translationLoadingStyle.ts')), {names: ['translationLoadingStyleOptions']});
        targets.set(normalizePath(resolve(root, 'src/core/config/freeTranslation.ts')), {names: ['FREE_TRANSLATION_PROVIDERS']});
        targets.set(normalizePath(resolve(root, 'src/core/language/catalog.ts')), {names: ['translationLanguageOptions']});
        targets.set(normalizePath(resolve(root, 'src/core/language/partOfSpeech.ts')), {names: ['PARTS']});
        targets.set(normalizePath(resolve(root, 'src/core/config/sentenceHighlight.ts')), {names: ['SENTENCE_HIGHLIGHT_STYLES']});
        targets.set(normalizePath(resolve(root, 'src/core/config/selectionTts.ts')), {names: ['SELECTION_TTS_VOICE_OPTIONS']});
        targets.set(normalizePath(resolve(root, 'src/features/full-page-translation/ui/translationIndicators.ts')), {names: ['iconPaths']});
        targets.set(normalizePath(resolve(root, 'src/providers/translation/aliyun-translation.ts')), {names: ['aliyunErrorHints']});
        targets.set(normalizePath(resolve(root, 'src/core/i18n/language.ts')), {names: ['localizedUiLanguageLabels']});
        targets.set(normalizePath(resolve(root, 'src/features/reading-assistant/sentenceAnalysis.ts')), {names: ['ROLES']});
        targets.set(normalizePath(resolve(root, 'src/core/harness/promptDefaults.ts')), {names: ['GRAMMAR_CARD_FORMAT']});
        targets.set(normalizePath(resolve(root, 'src/services/diagnostics/index.ts')), {names: ['diagnosticUiKeys']});
        targets.set(normalizePath(resolve(root, 'src/core/language/codes.ts')), {names: ['LANGUAGE_ALIASES', 'DEFAULT_SCRIPTS']});
        targets.set(normalizePath(resolve(root, 'src/ui/translationLoadingIndicator.ts')), {names: ['HOST_IMPORTANT_STYLES']});
        targets.set(normalizePath(resolve(root, 'src/core/config/localTts.ts')), {names: ['LOCAL_TTS_MODE_OPTIONS', 'LOCAL_TTS_VOICE_OPTIONS']});
    }
    // 这些表已被完整设置页使用；其余表仍独立压缩，避免把可裁剪的数据重新引入。
    // 仅 standalone 合并，首次消费时同步还原并缓存 JSON 文本；每个声明独立解析，保持 query 模块的对象隔离。
    const groupedNames = new Set([
        'TRANSLATION_STYLE_PRESETS', 'interfaceSkinOptions', 'interfaceFontOptions',
        'TRANSLATION_STYLE_LEGACY_GROUPS', 'TRANSLATION_STYLE_CATEGORIES',
        'HARNESS_TRANSLATED_PROMPTS', 'localizedTargetLanguageLabels', 'BUILTIN_GLOSSARIES',
        'multilingualTargetLanguageLabels', 'englishTargetLanguageLabels',
        'currentModelIds', 'cloudCredentialLabels', 'featureServiceDefinitions',
        'VIDEO_SUBTITLE_SKINS', 'settingsPagePanels', 'settingsSearchTargets', 'STATIC_NAVIGATION_GROUPS',
        'translationLoadingStyleOptions', 'FREE_TRANSLATION_PROVIDERS', 'translationLanguageOptions',
        'PARTS', 'SENTENCE_HIGHLIGHT_STYLES', 'SELECTION_TTS_VOICE_OPTIONS',
        'LOCAL_TTS_MODE_OPTIONS', 'LOCAL_TTS_VOICE_OPTIONS',
    ]);
    const groupEnabled = enabled && fullOptions && groupStandalone;
    const groupValuesJson: string[] = [];
    const groupIndices = new Map<string, number>();
    interface GroupedFileMeta {
        digest: string;
        insertion: number;
        allGrouped: boolean;
        spans: Array<{name: string; index: number; start: number; end: number}>;
        spansByName: Map<string, {index: number; start: number; end: number}>;
    }
    const groupFileMeta = new Map<string, GroupedFileMeta>();
    const hasMarkerConflict = (sourceText: string) =>
        sourceText.includes('__fluentreadInflateSettingsData')
        || sourceText.includes('__fluentreadDecodeSettingsData')
        || sourceText.includes('__fluentreadGetSettingsData');
    const refreshGroup = () => {
        groupValuesJson.length = 0;
        groupIndices.clear();
        groupFileMeta.clear();
        if (!groupEnabled) return;
        for (const [path, target] of targets) {
            const selected = target.names.filter(name => groupedNames.has(name));
            if (!selected.length) continue;
            const raw = readFileSync(path, 'utf8');
            const digest = createHash('sha256').update(raw).digest('hex');
            const source = ts.createSourceFile(path, raw, ts.ScriptTarget.Latest, true);
            if ((source as ts.SourceFile & {parseDiagnostics: readonly ts.Diagnostic[]}).parseDiagnostics.length) {
                throw new Error('Standalone settings data source has syntax errors');
            }
            const spans: Array<{name: string; index: number; start: number; end: number}> = [];
            const spansByName = new Map<string, {index: number; start: number; end: number}>();
            let validForFastPath = !hasMarkerConflict(raw);
            for (const name of selected) {
                const matches = source.statements.filter(ts.isVariableStatement)
                    .flatMap(statement => [...statement.declarationList.declarations]
                        .filter(declaration => ts.isIdentifier(declaration.name) && declaration.name.text === name)
                        .map(declaration => ({
                            declaration,
                            constant: Boolean(statement.declarationList.flags & ts.NodeFlags.Const),
                            exported: Boolean(statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)),
                        })));
                if (matches.length !== 1 || !matches[0].constant || !matches[0].declaration.initializer) {
                    throw new Error(`Standalone settings data declaration changed: ${name}`);
                }
                const {declaration, exported} = matches[0];
                const initializer = declaration.initializer!;
                const data = literal(initializer, !target.appearance);
                if (target.appearance && (!exported || !Array.isArray(data) || !data.length)) {
                    validForFastPath = false;
                }
                const index = groupValuesJson.length;
                groupIndices.set(`${path}\0${name}`, index);
                groupValuesJson.push(JSON.stringify(data));
                const span = {name, index, start: initializer.getStart(source), end: initializer.end};
                spans.push(span);
                spansByName.set(name, {index, start: span.start, end: span.end});
            }
            if (validForFastPath) {
                spans.sort((left, right) => right.start - left.start);
                const insertion = target.appearance ? source.statements[0].getStart(source) : 0;
                groupFileMeta.set(path, {
                    digest,
                    insertion,
                    allGrouped: selected.length === target.names.length,
                    spans,
                    spansByName,
                });
            }
        }
    };
    refreshGroup();
    const virtualId = '\0fluentread:standalone-settings-data';
    const publicId = 'virtual:fluentread-standalone-settings-data';
    return {
        name: 'standalone-settings-data', enforce: 'pre',
        buildStart() { refreshGroup(); },
        resolveId(id) { if (groupEnabled && id === publicId) return virtualId; },
        async load(id) {
            if (!groupEnabled || id !== virtualId) return null;
            for (const [path, target] of targets) if (target.names.some(name => groupedNames.has(name))) this.addWatchFile(path);
            // JSON.stringify 会转义值中的换行；每行保存一个值，省去字符串的二次转义。
            const input = Buffer.from(groupValuesJson.join('\n'));
            const bytes = await gzipLargeStandaloneUserscriptData(input, root);
            const encoded = encodeUserscriptDataCompact(bytes);
            return "import {inflateWithPako} from '@/userscript/pakoRuntime';\n"
                + "import {decodeUserscriptData} from '@/userscript/dataEncoding';\n"
                + 'let values;\n'
                + `export function getSettingsData(index) { values ||= inflateWithPako(decodeUserscriptData(${JSON.stringify(encoded)})).split("\\n"); return JSON.parse(values[index]); }`;
        },
        transform(code, id) {
            if (!enabled || (!id.endsWith('.ts') && !id.includes('.ts?'))) return null;
            const hasQuery = id.includes('?');
            const cleanId = normalizePath(hasQuery ? id.split('?', 1)[0] : id);
            const target = targets.get(cleanId);
            if (!target) return null;
            // 注册表只接受唯一物理模块；保留其它既有设置表的 query-id 契约。
            if (target.appearance && hasQuery) return null;
            const meta = !hasQuery && groupEnabled ? groupFileMeta.get(cleanId) : undefined;
            const digestMatches = meta !== undefined && createHash('sha256').update(code).digest('hex') === meta.digest;
            if (digestMatches && meta.allGrouped) {
                let transformed = code;
                for (const span of meta.spans) {
                    transformed = transformed.slice(0, span.start)
                        + `/* @__PURE__ */ __fluentreadGetSettingsData(${span.index})` + transformed.slice(span.end);
                }
                const importCode = "import {inflateWithPako as __fluentreadInflateSettingsData} from '@/userscript/pakoRuntime';\n"
                    + "import {decodeUserscriptData as __fluentreadDecodeSettingsData} from '@/userscript/dataEncoding';\n"
                    + `import {getSettingsData as __fluentreadGetSettingsData} from '${publicId}';\n`;
                return {code: transformed.slice(0, meta.insertion) + importCode + transformed.slice(meta.insertion), map: null};
            }
            const unsupported = () => new Error('Userscript appearance registries must be unique exported const literal arrays');
            try {
                const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true);
                // TypeScript 会恢复部分错误语法；先拒绝诊断，不能把损坏源码重新编码成合法数据。
                if ((source as ts.SourceFile & {parseDiagnostics: readonly ts.Diagnostic[]}).parseDiagnostics.length) {
                    throw new Error('Standalone settings data source has syntax errors');
                }
                const declarations = source.statements.filter(ts.isVariableStatement)
                    .flatMap(statement => [...statement.declarationList.declarations]
                        .filter(declaration => ts.isIdentifier(declaration.name) && target.names.includes(declaration.name.text))
                        .map(declaration => ({declaration, constant: Boolean(statement.declarationList.flags & ts.NodeFlags.Const),
                            exported: Boolean(statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword))})));
                if (hasMarkerConflict(code)
                    || target.names.some(name => declarations.filter(entry => entry.declaration.name.getText(source) === name).length !== 1)
                    || declarations.some(entry => !entry.constant || !entry.declaration.initializer || target.appearance && !entry.exported)) {
                    throw new Error(`Standalone settings data declaration changed: ${target.names.join(', ')}`);
                }
                let transformed = code;
                let usesGroup = false;
                for (const entry of [...declarations].sort((left, right) => right.declaration.pos - left.declaration.pos)) {
                    const entryName = entry.declaration.name.getText(source);
                    const initializer = entry.declaration.initializer!;
                    if (digestMatches) {
                        const groupedSpan = meta.spansByName.get(entryName);
                        if (groupedSpan !== undefined) {
                            usesGroup = true;
                            transformed = transformed.slice(0, groupedSpan.start)
                                + `/* @__PURE__ */ __fluentreadGetSettingsData(${groupedSpan.index})` + transformed.slice(groupedSpan.end);
                            continue;
                        }
                    }
                    const shared = target.sharedLocale?.table === entryName ? target.sharedLocale : undefined;
                    let data: Json;
                    if (shared) {
                        const reference = declarations.find(item => item.declaration.name.getText(source) === shared.reference)!;
                        const referenceData = literal(reference.declaration.initializer!);
                        if (!reference.exported || reference.declaration.pos >= entry.declaration.pos || !referenceData
                            || typeof referenceData !== 'object' || Array.isArray(referenceData) || !ts.isObjectLiteralExpression(initializer)) {
                            throw new Error('Standalone shared locale requires an earlier exported const JSON object');
                        }
                        let references = 0;
                        const properties = initializer.properties.map(property => {
                            if (!ts.isPropertyAssignment(property) || !ts.isStringLiteral(property.name) || property.name.text !== shared.key) return property;
                            if (!ts.isIdentifier(property.initializer) || property.initializer.text !== shared.reference) {
                                throw new Error('Standalone shared locale reference changed');
                            }
                            references += 1;
                            return ts.factory.updatePropertyAssignment(property, property.name, ts.factory.createNull());
                        });
                        if (references !== 1) throw new Error('Standalone shared locale reference changed');
                        // literal 仍拒绝任意标识符与可执行表达式；只有上面逐字核对的已知引用改为占位。
                        data = literal(ts.factory.updateObjectLiteralExpression(initializer, properties));
                    } else data = literal(initializer, !target.appearance);
                    if (target.appearance && (!Array.isArray(data) || !data.length)) throw unsupported();
                    const json = JSON.stringify(data);
                    const groupIndex = hasQuery ? undefined
                        : groupIndices.get(`${cleanId}\0${entryName}`);
                    if (groupIndex !== undefined) {
                        if (groupValuesJson[groupIndex] !== json) throw new Error('Standalone grouped settings data changed during build');
                        usesGroup = true;
                        transformed = transformed.slice(0, initializer.getStart(source))
                            + `/* @__PURE__ */ __fluentreadGetSettingsData(${groupIndex})` + transformed.slice(initializer.end);
                        continue;
                    }
                    const compressed = gzipUserscriptBuildData(Buffer.from(json), undefined, fullOptions);
                    if (target.appearance && JSON.stringify(JSON.parse(gunzipSync(compressed).toString('utf8'))) !== json) throw unsupported();
                    // 和原字面量一样，未被消费的表不应触发还原；整个闭包只还原固定数据，无外部写入。
                    const encoded = fullOptions ? encodeUserscriptDataCompact(compressed) : encodeUserscriptData(compressed);
                    const decoded = `JSON.parse(__fluentreadInflateSettingsData(__fluentreadDecodeSettingsData(${JSON.stringify(encoded)})))`;
                    const value = shared
                        ? `/* @__PURE__ */ (() => {const data = ${decoded}; data[${JSON.stringify(shared.key)}] = ${shared.reference}; return data;})()`
                        : `/* @__PURE__ */ (() => ${decoded})()`;
                    transformed = transformed.slice(0, initializer.getStart(source)) + value + transformed.slice(initializer.end);
                }
                const importCode = "import {inflateWithPako as __fluentreadInflateSettingsData} from '@/userscript/pakoRuntime';\n"
                    + "import {decodeUserscriptData as __fluentreadDecodeSettingsData} from '@/userscript/dataEncoding';\n"
                    + (usesGroup ? `import {getSettingsData as __fluentreadGetSettingsData} from '${publicId}';\n` : '');
                const insertion = target.appearance ? source.statements[0].getStart(source) : 0;
                return {code: transformed.slice(0, insertion) + importCode + transformed.slice(insertion), map: null};
            } catch (error) {
                if (target.appearance) throw unsupported();
                throw error;
            }
        },
    };
}
