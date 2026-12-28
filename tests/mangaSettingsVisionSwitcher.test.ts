import {beforeEach, describe, expect, it, vi} from 'vitest';
import {createRenderer, defineComponent, h, nextTick, reactive} from 'vue';
import {Config} from '@/src/core/config/model';

const mocks = vi.hoisted(() => {
    const configState = {
        service: 'openai',
        imageTranslationService: '',
        imageTranslationOcrEngine: 'hybrid' as 'paddle' | 'hybrid' | 'vision',
        model: {openai: 'gpt-4.1-mini', deepseek: 'deepseek-v4-pro'} as Record<string, string>,
        customModel: {} as Record<string, string>,
        featureModels: {} as Record<string, Record<string, string>>,
        modelVision: {} as Record<string, Record<string, boolean>>,
        customOpenAIProviders: [] as Array<{id: string; name: string; endpoint: string; models: string[]}>,
    };
    const subscribers = new Set<(snapshot: typeof configState) => void>();
    return {
        configState,
        subscribers,
        requestConfigPatch: vi.fn(async (patch: Partial<typeof configState>) => {
            Object.assign(configState, patch);
            subscribers.forEach(listener => listener(configState));
        }),
        sendMessage: vi.fn(async () => ({success: true})),
        uiLanguage: {value: 'zh-CN'},
    };
});

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {sendMessage: mocks.sendMessage},
    },
}));

vi.mock('@/src/services/config/store', () => ({
    config: mocks.configState,
    requestConfigPatch: mocks.requestConfigPatch,
    subscribeConfig: (listener: (snapshot: typeof mocks.configState) => void) => {
        mocks.subscribers.add(listener);
        return () => mocks.subscribers.delete(listener);
    },
}));

vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string) => key,
        translateLegacy: (key: string) => key,
        language: mocks.uiLanguage,
    }),
}));

vi.mock('@/src/ui/components/UiSelect.vue', () => ({
    default: defineComponent({
        name: 'UiSelect',
        props: ['modelValue', 'disabled', 'ariaLabel'],
        emits: ['update:modelValue'],
        setup(props, {slots, emit}) {
            return () => h('select', {
                value: String(props.modelValue ?? ''),
                disabled: props.disabled,
                'aria-label': props.ariaLabel,
                onSelect: (value: string) => emit('update:modelValue', value),
            }, slots.default?.());
        },
    }),
}));

vi.mock('@/src/ui/components/FeatureEnableCard.vue', () => ({
    default: defineComponent({
        name: 'FeatureEnableCard',
        props: ['modelValue', 'title', 'description', 'disabled'],
        emits: ['update:modelValue'],
        setup(props) {
            return () => h('div', {'data-feature-card': props.title});
        },
    }),
}));

vi.mock('@/src/features/settings/public', () => ({
    SettingsGroup: defineComponent({setup: (_, {slots}) => () => h('section', slots.default?.())}),
    SettingsDisclosure: defineComponent({setup: (_, {slots}) => () => h('details', slots.default?.())}),
    SettingsItem: defineComponent({
        props: ['label', 'description', 'disabled'],
        setup: (props, {slots}) => () => h('div', {'data-settings-item': props.label}, [
            h('span', props.label),
            slots.default?.(),
        ]),
    }),
}));

vi.mock('@/src/features/image-translation/ui/MangaModelSettings.vue', () => ({
    default: defineComponent({setup: () => () => h('div', {'data-testid': 'manga-model-stub'})}),
}));

import MangaSettings from '@/src/features/image-translation/ui/MangaSettings.vue';

interface HostNode {
    tag: string;
    text: string;
    props: Record<string, unknown>;
    children: HostNode[];
    parent: HostNode | null;
    addEventListener: () => void;
    removeEventListener: () => void;
    dispatchEvent: () => boolean;
}

const makeNode = (tag: string, text = ''): HostNode => ({
    tag, text, props: {}, children: [], parent: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    dispatchEvent: () => false,
});
const detach = (child: HostNode) => {
    if (!child.parent) return;
    const index = child.parent.children.indexOf(child);
    if (index >= 0) child.parent.children.splice(index, 1);
    child.parent = null;
};

const renderer = createRenderer<HostNode, HostNode>({
    createElement: tag => makeNode(tag),
    createText: text => makeNode('#text', text),
    createComment: text => makeNode('#comment', text),
    setText: (node, text) => { node.text = text; },
    setElementText: (node, text) => { node.children = []; node.text = text; },
    parentNode: node => node.parent,
    nextSibling: node => {
        if (!node.parent) return null;
        const index = node.parent.children.indexOf(node);
        return index >= 0 ? node.parent.children[index + 1] ?? null : null;
    },
    insert: (child, parent, anchor) => {
        detach(child);
        child.parent = parent;
        const index = anchor ? parent.children.indexOf(anchor) : -1;
        if (index >= 0) parent.children.splice(index, 0, child);
        else parent.children.push(child);
    },
    remove: child => detach(child),
    patchProp: (el, key, _prev, next) => { el.props[key] = next; },
});

function findAll(root: HostNode, predicate: (node: HostNode) => boolean): HostNode[] {
    const out: HostNode[] = [];
    if (predicate(root)) out.push(root);
    for (const child of root.children) out.push(...findAll(child, predicate));
    return out;
}

function textOf(node: HostNode): string {
    return `${node.text}${node.children.map(textOf).join('')}`;
}

function mountMangaSettings(options: {settings: Config; imageEnabled: boolean; available?: boolean}) {
    const root = makeNode('root');
    const app = renderer.createApp(MangaSettings, {
        settings: options.settings,
        imageEnabled: options.imageEnabled,
        available: options.available ?? true,
    });
    app.component('el-option', defineComponent({
        name: 'el-option',
        props: ['value', 'label'],
        setup: (props) => () => h('option', {value: String(props.value)}, String(props.label)),
    }));
    app.component('el-switch', defineComponent({
        name: 'el-switch',
        props: ['modelValue', 'disabled'],
        emits: ['update:modelValue'],
        setup: (props) => () => h('input', {type: 'checkbox', checked: Boolean(props.modelValue), disabled: props.disabled}),
    }));
    app.mount(root);
    return {
        root,
        unmount: () => app.unmount(),
    };
}

describe('MangaSettings Vision LLM engine switcher', () => {
    beforeEach(() => {
        mocks.subscribers.clear();
        mocks.requestConfigPatch.mockClear();
        mocks.uiLanguage.value = 'zh-CN';
        mocks.configState.service = 'openai';
        mocks.configState.imageTranslationService = '';
        mocks.configState.imageTranslationOcrEngine = 'hybrid';
        mocks.configState.model = {openai: 'gpt-4.1-mini', deepseek: 'deepseek-v4-pro'};
        mocks.configState.customModel = {};
        mocks.configState.featureModels = {};
        mocks.configState.modelVision = {};
        mocks.configState.customOpenAIProviders = [];
    });

    it('exposes the OCR engine switcher and Vision readiness/cost notice inside Manga settings when imageEnabled is false', async () => {
        const settings = reactive(new Config());
        settings.imageTranslationMangaEnabled = true;
        settings.imageTranslationOcrEngine = 'hybrid';
        settings.service = 'openai';
        settings.model = {openai: 'gpt-4.1-mini'};

        const mounted = mountMangaSettings({settings, imageEnabled: false});
        await nextTick();

        expect(findAll(mounted.root, n => n.props['data-testid'] === 'manga-only-ocr-engine-item')).toHaveLength(1);
        const selects = findAll(mounted.root, n => n.tag === 'select' && n.props['aria-label'] === '识别引擎');
        expect(selects).toHaveLength(1);

        const status = findAll(mounted.root, n => n.props['data-testid'] === 'manga-vision-status')[0]!;
        expect(status.props['data-capability']).toBe('supported');
        const statusText = textOf(status);
        expect(statusText).toContain('OpenAI');
        expect(statusText).toContain('gpt-4.1-mini');
        expect(statusText).toContain('额度');

        (selects[0].props.onSelect as (value: string) => void)('vision');
        await nextTick();
        await Promise.resolve();
        expect(mocks.requestConfigPatch).toHaveBeenCalledWith({imageTranslationOcrEngine: 'vision'}, expect.any(Function));
        expect(settings.imageTranslationOcrEngine).toBe('vision');

        // Switching to offline paddle hides cloud Vision notice
        (selects[0].props.onSelect as (value: string) => void)('paddle');
        await nextTick();
        await Promise.resolve();
        await nextTick();
        expect(findAll(mounted.root, n => n.props['data-testid'] === 'manga-vision-status')).toHaveLength(0);

        mounted.unmount();
        expect(mocks.subscribers.size).toBe(0);
    });

    it('renders exactly one engine switcher when both image and manga are enabled and displays unknown/unsupported/custom provider states', async () => {
        const settings = reactive(new Config());
        settings.imageTranslationMangaEnabled = true;
        settings.imageTranslationOcrEngine = 'vision';
        settings.service = 'deepseek';
        settings.model = {deepseek: 'deepseek-v4-pro'};
        mocks.configState.imageTranslationOcrEngine = 'vision';

        const mounted = mountMangaSettings({settings, imageEnabled: true});
        await nextTick();

        expect(findAll(mounted.root, n => n.props['data-testid'] === 'manga-only-ocr-engine-item')).toHaveLength(0);
        const selects = findAll(mounted.root, n => n.tag === 'select' && n.props['aria-label'] === '识别引擎');
        expect(selects).toHaveLength(1);
        expect(findAll(mounted.root, n => n.props['data-testid'] === 'manga-vision-status')[0]?.props['data-capability']).toBe('unsupported');

        // Unknown model on vision-capable custom OpenAI provider
        settings.customOpenAIProviders = [{id: 'custom:demo', name: 'My Vision Proxy', endpoint: 'https://example.com/v1', models: ['custom-vl-1']}];
        settings.imageTranslationService = 'custom:demo';
        settings.model = {...settings.model, 'custom:demo': 'custom-vl-1'};
        await nextTick();
        const customStatus = findAll(mounted.root, n => n.props['data-testid'] === 'manga-vision-status')[0]!;
        expect(customStatus.props['data-capability']).toBe('unknown');
        expect(textOf(customStatus)).toContain('My Vision Proxy');
        expect(textOf(customStatus)).toContain('custom-vl-1');

        // Save error surfaces inline alert without crashing
        mocks.requestConfigPatch.mockRejectedValueOnce(new Error('save failed'));
        (selects[0].props.onSelect as (value: string) => void)('hybrid');
        await nextTick();
        await Promise.resolve();
        await nextTick();
        const alert = findAll(mounted.root, n => n.props.role === 'alert' && String(n.props.class ?? '').includes('manga-engine-error'))[0];
        expect(textOf(alert!)).toContain('切换失败');

        // Empty model shows localized fallback label
        settings.imageTranslationService = 'openai';
        settings.model = {};
        settings.customModel = {};
        mocks.uiLanguage.value = 'en-US';
        await nextTick();
        expect(textOf(findAll(mounted.root, n => n.props['data-testid'] === 'manga-vision-status')[0]!)).toContain('no model selected');

        mounted.unmount();
    });
});
