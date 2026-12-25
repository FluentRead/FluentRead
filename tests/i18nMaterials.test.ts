import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import ts from 'typescript';
import {describe, expect, it, vi} from 'vitest';
import * as Vue from 'vue';
import {compileTemplate, parse} from 'vue/compiler-sfc';
import {renderToString} from 'vue/server-renderer';
import {parseHTML} from 'linkedom';
import {translateLegacyText} from '@/src/core/i18n';
import {registerAllUiLanguageBundles} from './helpers/uiLanguageBundles';
import {learningMaterialLegacyText} from '@/src/core/i18n/messages/learningMaterials';
import {getLearningCenterMessages} from '@/src/core/i18n/messages/learningCenter';
import {configureUiI18nRuntimePorts, createUiI18nPlugin} from '@/src/ui/i18n';
import {MaterialBackupExportError} from '@/src/features/vocabulary/materialBackupExportClient';
import MaterialListItem from '@/src/features/vocabulary/ui/MaterialListItem.vue';
import MaterialDetailPane from '@/src/features/vocabulary/ui/MaterialDetailPane.vue';
import MaterialReferenceCard from '@/src/features/vocabulary/ui/MaterialReferenceCard.vue';

vi.mock('element-plus', () => {
    const passThrough = {setup: (_: unknown, {slots}: any) => () => Vue.h('span', slots.default?.())};
    return {ElTooltip: passThrough};
});
vi.mock('@/src/features/reading-assistant/ui/answer/public', () => ({ReadingAnswer: {render: () => null}}));

vi.mock('@/src/services/config/store', () => ({
    config: {uiLanguage: 'en-US'}, configReady: Promise.resolve(), getConfigRevision: () => 0,
    subscribeConfig: () => () => {}, requestConfigPatch: async () => {},
}));
vi.mock('@/src/platform/i18n/uiLanguageBundles', () => ({ensureUiLanguageBundle: async () => true}));
vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: async () => ({success: true})}}}));

configureUiI18nRuntimePorts({
    getUiLanguage: () => 'en-US',
    configReady: Promise.resolve(),
    getConfigRevision: () => 0,
    subscribeConfig: () => () => undefined,
    requestConfigPatch: async () => undefined,
    ensureUiLanguageBundle: async () => true,
});
registerAllUiLanguageBundles();
const languages = ['en-US', 'ja-JP', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const;

describe('学习材料旧模板本地化', () => {
    it('大备份临时存储、未知下载状态和释放重试均有六语提示',()=>{
        for(const source of ['正在为下载准备备份。较大备份需要临时存储，请确保有足够空间。','无法确认下载是否开始，请检查浏览器下载。','下载已发起，关闭页面可能中断下载。','请先确认浏览器下载完成，再释放临时数据。','无法确认下载是否开始，请检查浏览器下载。 请先确认浏览器下载完成，再释放临时数据。','下载已发起，关闭页面可能中断下载。 请先确认浏览器下载完成，再释放临时数据。','重新下载','当前浏览器无法为大备份创建临时文件。请使用支持直接保存或私有文件存储的浏览器重试，原材料未更改。','已取消清理。','临时文件清理失败，请重试。','临时存储空间不足，请释放设备空间，或使用支持直接保存文件的浏览器重试。原材料未更改。','无法确认下载是否开始，请检查浏览器下载后重试或释放临时数据。'])for(const language of languages){
            const catalog:Readonly<Record<string,string>>=learningMaterialLegacyText[language],translated=translateLegacyText(source,language);expect(translated).toBe(catalog[source]);expect(translated).not.toBe(source);
        }
    });
    it('六种词典完整接入运行时，界面与恢复错误均有实际译文', () => {
        const sources = Object.keys(learningMaterialLegacyText['en-US']);
        expect(sources.length).toBeGreaterThan(100);
        for (const language of languages) {
            const catalog: Readonly<Record<string, string>> = learningMaterialLegacyText[language];
            expect(Object.keys(catalog).sort(), language).toEqual([...sources].sort());
            for (const source of sources) {
                const translated = translateLegacyText(source, language);
                expect(catalog[source].trim(), `${language}: ${source}`).not.toBe('');
                expect(translated, `${language}: ${source}`).toBe(catalog[source]);
                expect(translated, `${language}: ${source}`).not.toBe(source);
                if (language !== 'ja-JP') expect(translated).not.toMatch(/[\u3400-\u9fff]/u);
            }
        }
    });

    it('材料模型、仓库、后台与客户端抛出的中文错误没有遗漏', () => {
        const errors = new Set<string>();
        for (const file of ['materialModel.ts', 'materialRepository.ts', 'materialBackground.ts', 'materialClient.ts', 'materialContent.ts']) {
            const path = join(process.cwd(), 'src/features/vocabulary', file);
            const ast = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
            const visit = (node: ts.Node) => {
                if (ts.isNewExpression(node) && ts.isIdentifier(node.expression)
                    && ['MaterialError', 'MaterialClientError', 'Error'].includes(node.expression.text)) {
                    const message = node.arguments?.[node.expression.text === 'Error' ? 0 : 1];
                    if (message && ts.isStringLiteral(message) && /[\u3400-\u9fff]/u.test(message.text)) errors.add(message.text);
                }
                ts.forEachChild(node, visit);
            };
            visit(ast);
        }
        expect(errors.size).toBeGreaterThan(35);
        for (const error of errors) {
            for (const language of languages) {
                const catalog: Readonly<Record<string, string>> = learningMaterialLegacyText[language];
                expect(catalog[error], `${language}: ${error}`).toBeTruthy();
                expect(translateLegacyText(error, language), `${language}: ${error}`).toBe(catalog[error]);
            }
        }
    });

    it('分页读取和隐私备份错误在每种界面语言中均有译文', () => {
        const messages = [
            '材料已发生变化，请重新读取。', '材料筛选或分页无效。', '材料读取繁忙，请稍后重试。',
            '材料内容或数量超出当前读取限制。', '本地材料暂时不可用，请重试。', '这份材料已不存在。',
            '材料分页数据无效，请重试。', '材料分页数据过大，请重试。', '无痕窗口不读取学习材料。',
            '无法在隐私浏览或无法确认隐私状态时使用材料备份，请稍后重试',
        ];
        const pageSource = readFileSync('src/features/vocabulary/materialPageClient.ts', 'utf8');
        for (const message of messages.slice(0, -1)) expect(pageSource).toContain(`'${message}'`);
        expect(readFileSync('src/features/vocabulary/materialBackupBrowserSave.ts', 'utf8')).toContain(`'${messages.at(-1)}'`);
        for (const language of languages) for (const message of messages) {
            const translated = translateLegacyText(message, language);
            expect(translated, `${language}: ${message}`).toBe((learningMaterialLegacyText[language] as Readonly<Record<string, string>>)[message]);
            expect(translated).not.toBe(message);
            if (language !== 'ja-JP') expect(translated).not.toMatch(/[\u3400-\u9fff]/u);
        }
    });

    it('备份导出的公开错误和传输诊断均有六种译文', () => {
        const messages = [
            '材料在导出期间已发生变化，请重试', '材料备份导出失败，请重试', '材料备份统计无效',
            '材料备份传输包含多余数据', '材料备份传输不完整', '材料备份传输格式无效',
            '材料备份分片长度无效', '材料备份过大', '材料备份错误代码无效',
        ];
        // 安全计数由导出客户端调用的公共计数模块负责，错误文案仍须进入本地化检查。
        const source = ['src/features/vocabulary/materialBackupExportClient.ts',
            'src/features/vocabulary/materialBackupSafeCount.ts'].map(file => readFileSync(file, 'utf8')).join('\n');
        for (const message of messages) {
            expect(source).toContain(`'${message}'`);
            for (const language of languages) {
                const translated = translateLegacyText(message, language);
                expect(translated, `${language}: ${message}`).not.toBe(message);
                if (language !== 'ja-JP') expect(translated).not.toMatch(/[\u3400-\u9fff]/u);
            }
        }
    });

    it('备份清理失败提示在六种界面语言中都有译文', () => {
        const message = '材料备份未完成，清理失败，请检查保存位置是否存在不完整文件';
        expect(readFileSync('src/features/vocabulary/ui/MaterialBackupDialog.vue', 'utf8')).toContain(`'${message}'`);
        for (const language of languages) {
            const translated = translateLegacyText(message, language);
            expect(translated, language).toBe((learningMaterialLegacyText[language] as Readonly<Record<string, string>>)[message]);
            expect(translated, language).not.toBe(message);
        }
    });

    it('数量、页码、时间和导入汇总使用真实参数，不固定扫描器的数字占位', () => {
        for (const language of languages) {
            for (const count of [0, 1, 12, 125]) {
                const sources = [
                    `${count} 条学习内容`,
                    `显示更多材料（${count} / 527）`,
                    `继续第 ${count} 页`,
                    `上次看到 ${count}:09`,
                    `没有恢复材料，跳过 ${count} 条无效、冲突或较旧的记录。`,
                    `已恢复 ${count} 份材料（新增 3 · 更新 17 · 跳过 29）。`,
                ];
                for (const source of sources) {
                    const translated = translateLegacyText(source, language);
                    expect(translated, `${language}: ${source}`).not.toBe(source);
                    expect(translated.match(/\d+/gu), `${language}: ${source}`).toEqual(source.match(/\d+/gu));
                    expect(translated).not.toMatch(/\{\d+\}/u);
                    if (language !== 'ja-JP') expect(translated).not.toMatch(/[\u3400-\u9fff]/u);
                }
            }
        }
    });

    it('不以材料关键词或数字猜测改写未登记的用户正文', () => {
        for (const language of languages) {
            for (const source of ['我的材料研究标题 125', '阅读这份材料让我想到下一步计划', '上次看到的原文是第 12 页的一段话', '笔记：已恢复 3 份材料']) {
                expect(translateLegacyText(source, language)).toBe(source);
            }
        }
    });

    it.each([false, true])('实际下载状态模板翻译拼接后的完整提示 uncertain=%s', async (fallbackDownloadUncertain) => {
        const filename = 'src/features/vocabulary/ui/MaterialBackupAlerts.vue';
        const {descriptor} = parse(readFileSync(filename, 'utf8'), {filename});
        const feedback = descriptor.template!.content.match(/<p v-if="fallbackDownloadPending"[\s\S]*?<\/p>/u)![0];
        const compiled = compileTemplate({source: `<div>${feedback}</div>`, filename, id: 'material-download-status-i18n', compilerOptions: {mode: 'function'}});
        expect(compiled.errors).toEqual([]);
        const render = new Function('Vue', compiled.code)(Vue);
        const html = await renderToString(Vue.h({setup: () => ({fallbackDownloadPending: true, fallbackDownloadUncertain, fallbackReleasing: false, emit: () => {}}), render}));
        const {document, window} = parseHTML(`<html><body>${html}</body></html>`);
        const root = document.body.firstElementChild as unknown as HTMLElement;
        for (const [name, value] of Object.entries({document, Node: window.Node, MutationObserver: window.MutationObserver, NodeFilter: {SHOW_TEXT: 4}})) vi.stubGlobal(name, value);
        let directive: any;
        const app = {config: {globalProperties: {}}, provide: () => {}, directive: (_name: string, value: unknown) => {directive = value;}, mixin: () => {}, unmount: () => {}};
        const plugin = createUiI18nPlugin();
        if (typeof plugin.install !== 'function') throw new Error('UI i18n plugin must expose install');
        try {
            plugin.install(app as any); directive.mounted(root);
            const expected = (fallbackDownloadUncertain
                ? 'Unable to confirm whether the download started. Check your browser downloads.'
                : 'The download has started. Closing this page may interrupt it.')
                + ' Confirm the download has finished in your browser before releasing temporary data.';
            await vi.waitFor(() => expect(root.querySelector('[role="status"] > span')?.textContent?.trim()).toBe(expected));
            const labels = Array.from(root.querySelectorAll('button'), button => button.textContent?.trim());
            expect(labels).toEqual(fallbackDownloadUncertain ? ['Download again', 'Download complete, release temporary data'] : ['Download complete, release temporary data']);
        } finally {app.unmount(); vi.unstubAllGlobals();}
    });

    it.each([
        ['stale-operation', 'Materials changed during export. Try again.'],
        ['storage-error', 'Could not export the material backup. Try again.'],
    ] as const)('实际错误提示模板在英文界面翻译导出错误 %s', async (code, expected) => {
        const filename = 'src/features/vocabulary/ui/MaterialWorkspace.vue';
        const {descriptor} = parse(readFileSync(filename, 'utf8'), {filename});
        const feedback = descriptor.template!.content.match(/<p v-if="error"[\s\S]*?<\/p>/u)![0];
        const compiled = compileTemplate({source: `<div>${feedback}</div>`, filename, id: 'material-export-feedback-i18n', compilerOptions: {mode: 'function'}});
        expect(compiled.errors).toEqual([]);
        const render = new Function('Vue', compiled.code)(Vue), error = new MaterialBackupExportError(code).message;
        const lc = getLearningCenterMessages('en-US');
        const html = await renderToString(Vue.h({setup: () => ({error, busy: false, lc, reload: () => {}}), render}));
        const {document, window} = parseHTML(`<html><body>${html}</body></html>`);
        const root = document.body.firstElementChild as unknown as HTMLElement;
        for (const [name, value] of Object.entries({document, Node: window.Node, MutationObserver: window.MutationObserver, NodeFilter: {SHOW_TEXT: 4}})) vi.stubGlobal(name, value);
        let directive: any;
        const app = {config: {globalProperties: {}}, provide: () => {}, directive: (_name: string, value: unknown) => {directive = value;}, mixin: () => {}, unmount: () => {}};
        const plugin = createUiI18nPlugin();
        if (typeof plugin.install !== 'function') throw new Error('UI i18n plugin must expose install');
        try {
            plugin.install(app as any); directive.mounted(root);
            await vi.waitFor(() => expect(root.querySelector('[role="alert"] > span')?.textContent?.trim()).toBe(expected));
            expect(root.querySelector('button')?.textContent?.trim()).toBe('Retry');
        } finally {app.unmount(); vi.unstubAllGlobals();}
    });

    it('实际材料子组件模板与共享指令翻译位置、来源回退和问答标签，同时保留用户原文、章节和问题', async () => {
        const lc = getLearningCenterMessages('en-US');
        const kindLabels = {article: lc['materials.kindArticle'], video: lc['materials.kindVideo'], document: lc['materials.kindDocument']} as const;
        for (const [kind, source, locator, position, sourceText] of [
            ['article', {kind: 'article', url: 'https://example.test/original'}, {kind: 'text'}, 'Last read passage', 'example.test'],
            ['video', {kind: 'video', url: 'https://example.test/video'}, {kind: 'video', startMs: 129000}, 'Last watched at 2:09', 'example.test'],
            ['document', {kind: 'document'}, {kind: 'document', page: 7, section: '阅读材料'}, 'Page 7', 'Local file'],
            ['article', {kind: 'article', url: 'invalid source'}, {kind: 'text'}, 'Last read passage', 'Source needs recovery'],
        ] as const) {
            for (const question of ['', '删除笔记']) {
                const sessionRef = {kind: 'session' as const, id: 's-1'};
                const material = {
                    id: 'mat-1',
                    kind,
                    title: '加入学习材料',
                    source,
                    locator: {...locator, quote: '加入学习材料'},
                    topics: [],
                    createdAt: 1,
                    updatedAt: 2,
                    lastReadAt: 2,
                    archivedAt: null,
                    references: [sessionRef],
                };
                const summaryItem = {
                    id: 'mat-1',
                    kind,
                    title: '加入学习材料',
                    sourceUrl: 'url' in source ? source.url : '',
                    topics: [],
                    referenceCount: 1,
                    lastReadAt: 2,
                    updatedAt: 2,
                    archivedAt: null,
                    preview: '',
                };
                const resolved = {
                    'session:s-1': {
                        session: {
                            id: 's-1',
                            text: '加入学习材料',
                            context: '',
                            intent: 'meaning' as const,
                            createdAt: 1,
                            updatedAt: 1,
                            turns: [{id: 't-1', question, answer: 'Answer', intent: 'meaning' as const, status: 'completed' as const, createdAt: 1, service: 'test', model: 'test'}],
                        },
                    },
                };
                const html = await renderToString(Vue.h('div', [
                    Vue.h(MaterialListItem, {
                        item: summaryItem,
                        dateLabel: '12/05',
                        kindLabel: kindLabels[kind],
                        itemCountLabel: '1 items',
                        localFileLabel: lc['materials.localFile'],
                        sourceMissingLabel: lc['materials.sourceMissing'],
                    }),
                    Vue.h(MaterialDetailPane, {
                        material: material as any,
                        resolved,
                        resume: {},
                        archived: false,
                        busy: false,
                        editing: false,
                        draft: {title: '', topics: '', url: ''},
                        topics: [],
                        note: '',
                        editingNoteId: '',
                        detailLoading: false,
                        detailError: '',
                        referenceNext: null,
                        messages: lc,
                    }),
                    Vue.h(MaterialReferenceCard, {
                        reference: sessionRef,
                        resolved: resolved['session:s-1'],
                        kindLabel: lc['materials.refSession'],
                        missingTip: lc['materials.missingRefTip'],
                        editLabel: lc['common.edit'],
                        deleteLabel: lc['common.delete'],
                    }),
                ]));
                const {document, window} = parseHTML(`<html><body>${html}</body></html>`);
                const root = document.body.firstElementChild as unknown as HTMLElement;
                for (const [name, value] of Object.entries({document, Node: window.Node, MutationObserver: window.MutationObserver, NodeFilter: {SHOW_TEXT: 4}})) vi.stubGlobal(name, value);
                let directive: any;
                const app = {config: {globalProperties: {}}, provide: () => {}, directive: (_name: string, value: unknown) => {directive = value;}, mixin: () => {}, unmount: () => {}};
                const plugin = createUiI18nPlugin();
                if (typeof plugin.install !== 'function') throw new Error('UI i18n plugin must expose install');
                try {
                    plugin.install(app as any); directive.mounted(root);
                    await vi.waitFor(() => expect(root.querySelector('.fr-material-quote footer')?.firstChild?.textContent?.trim()).toBe(position));
                    expect(root.querySelector('.fr-material-quote > span')?.textContent).toBe('加入学习材料');
                    if (kind === 'document') expect(root.querySelector('.fr-material-quote footer > span')?.textContent).toBe(' · 阅读材料');
                    expect(root.querySelector('.fr-material-turn summary')?.textContent?.trim()).toBe(question || 'Reading explanation');
                    expect(root.querySelector('.fr-material-detail-kind > span')?.textContent).toBe(kindLabels[kind]);
                    expect(root.querySelector('.fr-material-detail-host')?.textContent).toBe(sourceText);
                    expect(root.querySelector('.fr-material-host')?.textContent).toBe(sourceText);
                    expect(root.querySelector('.fr-material-detail-host')?.hasAttribute('data-i18n-ignore')).toBe(sourceText === 'example.test');
                    expect(root.querySelector('.fr-material-host')?.hasAttribute('data-i18n-ignore')).toBe(sourceText === 'example.test');
                    const walker = document.createTreeWalker(root as any, 4);
                    let node = walker.nextNode();
                    while (node) {
                        if (!node.parentElement?.closest('[data-i18n-ignore]')) expect(node.textContent).not.toMatch(/[\u3400-\u9fff]/u);
                        node = walker.nextNode();
                    }
                } finally {app.unmount(); vi.unstubAllGlobals();}
            }
        }
    });
});
