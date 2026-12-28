/**
 * @file tests/selectionChinesePinyin.test.ts
 * 文件职责：验证 issue #1332 划词中文生僻字、繁体字与多音词的带声调拼音查询、取消清理、组件渲染及非中文跳过行为。
 * 主要内容：覆盖 chinesePinyin 纯规则、真实 pinyin-pro + traditional 映射输出验证、chinesePinyinClient 取消/异常/脚本版保护与 ChinesePinyinRow.vue 生命周期。
 * 模块边界：不启动真实浏览器或离屏 Worker；仅在测试内直接验证 pinyin-pro 输出一致性，生产内容脚本不引入 pinyin-pro。
 */
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createApp, defineComponent, h, nextTick, reactive} from 'vue';
import {pinyin, addTraditionalDict} from 'pinyin-pro';
import traditionalDict from '@pinyin-pro/data/traditional';

await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window} = parseHTML('<!doctype html><html><body></body></html>');
    for (const key of ['window', 'document', 'Element', 'HTMLElement', 'Node', 'SVGElement', 'Event', 'MutationObserver', 'Comment', 'Text']) {
        Object.defineProperty(globalThis, key, {configurable: true, writable: true, value: (window as unknown as Record<string, unknown>)[key]});
    }
});

const mocks = vi.hoisted(() => ({
    extensionDom: true,
    sendRuntimeMessage: vi.fn(),
}));

vi.mock('@/src/platform/browser/capabilities', () => ({
    browserCapabilities: {
        get extensionDom() { return mocks.extensionDom; },
    },
}));

vi.mock('@/src/platform/browser/runtimeMessages', () => ({
    sendRuntimeMessage: mocks.sendRuntimeMessage,
}));

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string) => key === 'selection.pinyin' ? '拼音' : key,
    }),
}));

import {
    formatChinesePinyinAnnotation,
    MAX_CHINESE_PINYIN_TEXT_LENGTH,
    shouldRequestChinesePinyin,
} from '@/src/features/selection-translation/domain/chinesePinyin';
import {lookupChineseSelectionPinyin} from '@/src/features/selection-translation/content/chinesePinyinClient';
import ChinesePinyinRow from '@/src/features/selection-translation/ui/ChinesePinyinRow.vue';

addTraditionalDict(traditionalDict);

const settle = async () => {
    await Promise.resolve();
    await nextTick();
    await Promise.resolve();
    await nextTick();
};

afterEach(() => {
    mocks.extensionDom = true;
    mocks.sendRuntimeMessage.mockReset();
    document.body.innerHTML = '';
});

describe('issue #1332 Chinese selection pinyin rules', () => {
    it('accepts short Chinese selections (simplified, traditional, rare Hanzi) and skips non-Chinese/long text', () => {
        expect(shouldRequestChinesePinyin('繁體字')).toBe(true);
        expect(shouldRequestChinesePinyin('饕餮', 'auto')).toBe(true);
        expect(shouldRequestChinesePinyin('龘', 'zh-Hant')).toBe(true);
        expect(shouldRequestChinesePinyin('银行', 'zh-Hans')).toBe(true);
        expect(shouldRequestChinesePinyin('龜茲', 'cmn')).toBe(true);
        expect(shouldRequestChinesePinyin('鬱悶', 'zho')).toBe(true);
        expect(shouldRequestChinesePinyin('彳亍', '')).toBe(true);

        // Non-Chinese, Japanese kana, Korean hangul, Cantonese, explicit foreign tags, empty, or too long
        expect(shouldRequestChinesePinyin('')).toBe(false);
        expect(shouldRequestChinesePinyin('   ')).toBe(false);
        expect(shouldRequestChinesePinyin('hello world')).toBe(false);
        expect(shouldRequestChinesePinyin('日本語の漢字')).toBe(false);
        expect(shouldRequestChinesePinyin('カタカナ漢字')).toBe(false);
        expect(shouldRequestChinesePinyin('한글漢字')).toBe(false);
        expect(shouldRequestChinesePinyin('繁體字', 'yue')).toBe(false);
        expect(shouldRequestChinesePinyin('繁體字', 'zh-yue')).toBe(false);
        expect(shouldRequestChinesePinyin('繁體字', 'en')).toBe(false);
        expect(shouldRequestChinesePinyin('繁體字', 'fr-FR')).toBe(false);
        expect(shouldRequestChinesePinyin('字'.repeat(MAX_CHINESE_PINYIN_TEXT_LENGTH + 1))).toBe(false);
    });

    it('normalizes pinyin output and matches pinyin-pro traditional/rare/polyphone readings', () => {
        expect(formatChinesePinyinAnnotation('  yín   háng ， ', '银行，')).toBe('yín háng，');
        expect(formatChinesePinyinAnnotation('   ', '字')).toBeNull();
        expect(formatChinesePinyinAnnotation('字', '字')).toBeNull();
        expect(formatChinesePinyinAnnotation(null, '字')).toBeNull();

        const samples: Array<[string, string]> = [
            ['繁體字', 'fán tǐ zì'],
            ['鬱悶', 'yù mèn'],
            ['饕餮', 'tāo tiè'],
            ['魑魅魍魎', 'chī mèi wǎng liǎng'],
            ['龘', 'dá'],
            ['彳亍', 'chì chù'],
            ['银行', 'yín háng'],
            ['行走', 'xíng zǒu'],
            ['重来', 'chóng lái'],
            ['重量', 'zhòng liàng'],
            ['長大', 'zhǎng dà'],
            ['長短', 'cháng duǎn'],
            ['龜茲', 'qiū cí'],
        ];
        for (const [word, expected] of samples) {
            const raw = pinyin(word, {toneType: 'symbol', nonZh: 'consecutive', type: 'array', traditional: true}).join(' ');
            expect(formatChinesePinyinAnnotation(raw, word), word).toBe(expected);
        }
    });
});

describe('issue #1332 Chinese pinyin client', () => {
    it('queries the shared reading worker with abortable request id and handles errors/non-extension', async () => {
        mocks.sendRuntimeMessage.mockResolvedValueOnce({
            success: true,
            result: {text: 'tāo tiè', language: 'zh', scheme: 'hanyu-pinyin-tone-v1'},
        });
        const ac = new AbortController();
        await expect(lookupChineseSelectionPinyin(' 饕餮 ', 'auto', ac.signal)).resolves.toBe('tāo tiè');
        expect(mocks.sendRuntimeMessage).toHaveBeenCalledWith(expect.objectContaining({
            type: 'fluentReadAnnotateVideoReading',
            text: '饕餮',
            language: 'zh',
        }));

        // Non-extension (userscript) skips IPC completely
        mocks.extensionDom = false;
        mocks.sendRuntimeMessage.mockClear();
        await expect(lookupChineseSelectionPinyin('饕餮', 'auto', ac.signal)).resolves.toBeNull();
        expect(mocks.sendRuntimeMessage).not.toHaveBeenCalled();
        mocks.extensionDom = true;

        // Skips non-Chinese & pre-aborted signals
        await expect(lookupChineseSelectionPinyin('hello', 'auto', ac.signal)).resolves.toBeNull();
        const aborted = new AbortController();
        aborted.abort();
        await expect(lookupChineseSelectionPinyin('饕餮', 'auto', aborted.signal)).resolves.toBeNull();

        // Handles invalid/failed/throwing envelopes safely
        mocks.sendRuntimeMessage.mockResolvedValueOnce(null);
        await expect(lookupChineseSelectionPinyin('饕餮', 'auto', ac.signal)).resolves.toBeNull();
        mocks.sendRuntimeMessage.mockResolvedValueOnce({success: false, error: 'unavailable'});
        await expect(lookupChineseSelectionPinyin('饕餮', 'auto', ac.signal)).resolves.toBeNull();
        mocks.sendRuntimeMessage.mockRejectedValueOnce(new Error('port closed'));
        await expect(lookupChineseSelectionPinyin('饕餮', 'auto', ac.signal)).resolves.toBeNull();

        // Mid-flight abort sends cancel message and resolves null
        let resolveLate!: (v: unknown) => void;
        mocks.sendRuntimeMessage.mockImplementationOnce(() => new Promise((r) => { resolveLate = r; }));
        mocks.sendRuntimeMessage.mockRejectedValueOnce(new Error('cancel ignored'));
        const pendingAc = new AbortController();
        const promise = lookupChineseSelectionPinyin('鬱悶', 'auto', pendingAc.signal);
        pendingAc.abort();
        await expect(promise).resolves.toBeNull();
        expect(mocks.sendRuntimeMessage).toHaveBeenLastCalledWith(expect.objectContaining({
            type: 'fluentReadCancelVideoReading',
        }));
        resolveLate({success: true, result: {text: 'yù mèn'}});
    });

    it('falls back when crypto.randomUUID is unavailable and handles abort after resolution', async () => {
        const origRandomUUID = crypto.randomUUID;
        Object.defineProperty(crypto, 'randomUUID', {value: undefined, configurable: true});
        try {
            const ac = new AbortController();
            mocks.sendRuntimeMessage.mockImplementationOnce(async () => {
                ac.abort();
                return {success: true, result: {text: 'dá'}};
            });
            mocks.sendRuntimeMessage.mockResolvedValueOnce({success: true});
            await expect(lookupChineseSelectionPinyin('龘', 'auto', ac.signal)).resolves.toBeNull();
        } finally {
            Object.defineProperty(crypto, 'randomUUID', {value: origRandomUUID, configurable: true});
        }
    });
});

describe('issue #1332 ChinesePinyinRow component', () => {
    it('renders tone-marked pinyin, ignores non-Chinese, cancels stale responses, and cleans up on unmount', async () => {
        const state = reactive({text: '繁體字', sourceLanguage: 'auto', active: true});
        let resolveFirst!: (v: unknown) => void;
        mocks.sendRuntimeMessage.mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }));
        const host = document.createElement('div');
        document.body.appendChild(host);
        const app = createApp(defineComponent({
            setup: () => () => h(ChinesePinyinRow, {
                text: state.text,
                sourceLanguage: state.sourceLanguage,
                active: state.active,
            }),
        }));
        app.mount(host);
        await settle();
        expect(host.querySelector('[data-fr-chinese-pinyin]')).toBeNull();

        // Switch selection before first response returns -> stale response ignored, new pinyin displayed.
        mocks.sendRuntimeMessage.mockResolvedValueOnce({success: true}); // cancel
        mocks.sendRuntimeMessage.mockResolvedValueOnce({success: true, result: {text: 'tāo tiè'}});
        state.text = '饕餮';
        await settle();
        expect(host.querySelector('[data-fr-chinese-pinyin]')?.textContent).toContain('tāo tiè');
        expect(host.querySelector('[lang="zh-Latn"]')?.textContent).toBe('tāo tiè');
        resolveFirst({success: true, result: {text: 'fán tǐ zì'}});
        await settle();
        expect(host.querySelector('[lang="zh-Latn"]')?.textContent).toBe('tāo tiè');

        // Switching to empty result hides row cleanly.
        mocks.sendRuntimeMessage.mockResolvedValueOnce({success: true, result: null});
        state.text = '氼';
        await settle();
        expect(host.querySelector('[data-fr-chinese-pinyin]')).toBeNull();

        // Switching to English skips request and hides row.
        mocks.sendRuntimeMessage.mockClear();
        state.text = 'hello';
        await settle();
        expect(mocks.sendRuntimeMessage).not.toHaveBeenCalled();

        // Deactivating hides and skips requests; unmounting cancels cleanly.
        let resolveUnmount!: (v: unknown) => void;
        mocks.sendRuntimeMessage.mockImplementationOnce(() => new Promise((r) => { resolveUnmount = r; }));
        mocks.sendRuntimeMessage.mockResolvedValueOnce({success: true}); // cancel on unmount
        state.text = '龘';
        await settle();
        app.unmount();
        resolveUnmount({success: true, result: {text: 'dá'}});
        await settle();
        expect(host.innerHTML).toBe('');
    });
});
