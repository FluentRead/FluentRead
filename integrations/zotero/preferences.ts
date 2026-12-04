/**
 * @file integrations/zotero/preferences.ts
 * 文件职责：挂载 Zotero 原生偏好设置页（PreferencePanes）中的 FluentRead 配置界面。
 * 主要内容：提供引擎配置与连接测试、语言与导出选项、阅读辅助开关（双语悬停高亮、智能信息高亮、阅读焦点尺）、学术术语表与字体缓存管理，保存后实时广播到所有阅读器标签与侧栏。
 * 模块边界：仅通过 Zotero.FluentReadBridge.host 读写配置，不直接触碰文件系统或创建独立队列。
 */
import {createApp, h, ref} from 'vue';
import {translationLanguageOptions} from '../../src/core/language/catalog';
import {INFORMATION_HIGHLIGHT_PALETTES} from '../../src/features/information-highlight/domain/public';
import {getErrorMessage, installZoteroRuntimeCompat, resolveZoteroLocale, zoteroText} from './compat';
import type {ConnectionTestResult, ReadingHighlightColor, TranslationSettings, ZoteroHost, ZoteroServiceId} from './contracts';
import {
    getZoteroServiceDefinition,
    serviceIsAi,
    serviceSupportsApiKey,
    ZOTERO_SERVICE_GROUPS,
    ZOTERO_SERVICES,
} from './serviceCatalog';
import {
    applyServiceSelection,
    defaultSettings,
    GLOSSARY_DOMAIN_PRESETS,
    mergeGlossaryPreset,
    normalizeServiceEndpoint,
    normalizeSettings,
} from './settings';
import {parseZoteroGlossary, testZoteroTranslationConnection} from './translation';
import preferencesInlineCss from './preferences.css?inline';

installZoteroRuntimeCompat();

interface PreferencesBridge {
    host: ZoteroHost;
    locale?: string;
    openQueue?: () => void;
    testConnection?: (settings: TranslationSettings, signal?: AbortSignal) => Promise<ConnectionTestResult>;
    getCacheStats?: () => {entries: number};
    clearTranslationCache?: () => Promise<boolean>;
}

const SWATCHES: readonly ReadingHighlightColor[] = ['rose', 'amber', 'mint', 'blue', 'violet', 'slate'];

function injectLivePreferencesStyles(doc: Document): void {
    const id = 'fluentread-preferences-live-css';
    if (doc.getElementById(id) || typeof preferencesInlineCss !== 'string' || !preferencesInlineCss) return;
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = preferencesInlineCss;
    (doc.head ?? doc.documentElement)?.appendChild(style);
}

function resolvePreferencesBridge(explicitBridge?: PreferencesBridge): PreferencesBridge | undefined {
    if (explicitBridge?.host) return explicitBridge;
    const readBridge = (getter: () => unknown): PreferencesBridge | undefined => {
        try {
            const value = getter() as PreferencesBridge | undefined;
            return value?.host ? value : undefined;
        } catch {
            return undefined;
        }
    };
    return readBridge(() => (globalThis as any).Zotero?.FluentReadBridge)
        ?? readBridge(() => typeof window !== 'undefined' ? (window.parent as any)?.Zotero?.FluentReadBridge : undefined)
        ?? readBridge(() => typeof window !== 'undefined' ? (window.top as any)?.Zotero?.FluentReadBridge : undefined)
        ?? readBridge(() => typeof window !== 'undefined' ? (window.opener as any)?.Zotero?.FluentReadBridge : undefined);
}

export async function mountZoteroPreferences(
    mountEl: HTMLElement | null,
    explicitBridge?: PreferencesBridge,
): Promise<{unmount(): void} | undefined> {
    if (!mountEl || mountEl.dataset.frMounted === '1') return undefined;
    const bridge = resolvePreferencesBridge(explicitBridge);
    if (!bridge?.host) {
        mountEl.textContent = 'FluentRead runtime is initializing…';
        return undefined;
    }
    mountEl.dataset.frMounted = '1';
    injectLivePreferencesStyles(mountEl.ownerDocument);
    const {host} = bridge;
    const uiLocale = resolveZoteroLocale(bridge.locale ?? host.locale);
    const t = (zh: string, en: string) => zoteroText(uiLocale, zh, en);
    mountEl.ownerDocument.documentElement.lang = uiLocale === 'en' ? 'en' : 'zh-CN';

    const initialSettings = normalizeSettings(await host.loadSettings().catch(() => defaultSettings));
    const settings = ref<TranslationSettings>(initialSettings);
    let persistedSettings: TranslationSettings = {...initialSettings};
    const showKey = ref(false);
    const showCustomEndpoint = ref(Boolean(initialSettings.endpoint));
    const showCustomPrompt = ref(Boolean(initialSettings.customPrompt));
    const testing = ref(false);
    const statusText = ref('');
    const statusError = ref(false);
    const glossarySaved = ref(false);
    const fontCached = ref(false);
    const fontBytes = ref<number | undefined>();
    const cacheEntries = ref<number>(bridge.getCacheStats?.().entries ?? 0);
    const draftServiceKeys = new Map<ZoteroServiceId, string>();
    let serviceSwitchGeneration = 0;
    let unmounted = false;
    let statusTimer: ReturnType<typeof setTimeout> | undefined;
    let glossarySavedTimer: ReturnType<typeof setTimeout> | undefined;

    const clearStatusTimer = () => {
        clearTimeout(statusTimer);
        statusTimer = undefined;
    };
    const clearGlossarySavedTimer = () => {
        clearTimeout(glossarySavedTimer);
        glossarySavedTimer = undefined;
    };

    const refreshFontStatus = async () => {
        const st = await host.fontCacheStatus?.().catch(() => undefined);
        if (unmounted) return;
        fontCached.value = Boolean(st?.cached);
        fontBytes.value = st?.bytes;
    };
    const refreshCacheStatus = () => {
        if (unmounted) return;
        if (typeof bridge.getCacheStats === 'function') {
            cacheEntries.value = Math.max(0, Number(bridge.getCacheStats().entries) || 0);
        }
    };
    void refreshFontStatus();
    refreshCacheStatus();

    const setStatus = (msg: string, err = false, persistent = false) => {
        clearStatusTimer();
        statusText.value = msg;
        statusError.value = err;
        if (msg && !err && !persistent && !unmounted) {
            statusTimer = setTimeout(() => {
                statusTimer = undefined;
                if (!unmounted && statusText.value === msg && !statusError.value) {
                    statusText.value = '';
                }
            }, 2500);
        }
    };

    const validateServiceDraft = (draft: TranslationSettings) => {
        const def = getZoteroServiceDefinition(draft.service);
        if (def.requiresEndpoint && !draft.endpoint.trim()) {
            throw new Error(t('请填写有效的翻译接口地址', 'Please enter a valid API endpoint'));
        }
        if (def.supportsCustomEndpoint && draft.endpoint.trim()) {
            normalizeServiceEndpoint(draft.service, draft.endpoint);
        }
        if (def.supportsModel) {
            const effectiveModel = draft.model.trim() || def.defaultModel;
            if (!effectiveModel || /[\u0000-\u001f]/u.test(effectiveModel)) {
                throw new Error(t('请填写有效的模型名称', 'Please enter a valid model name'));
            }
        }
        if (def.requiresApiKey && !draft.apiKey.trim()) {
            throw new Error(t('请先填写该服务的 API 密钥', 'Please enter an API key for this service'));
        }
    };

    const persist = async (announceMessage?: string) => {
        try {
            const draft = {...settings.value};
            validateServiceDraft(draft);
            parseZoteroGlossary(draft.glossary);
            const normalized = normalizeSettings(draft);
            settings.value = normalized;
            if (serviceSupportsApiKey(normalized.service)) {
                draftServiceKeys.set(normalized.service, normalized.apiKey);
            }
            await host.saveSettings(normalized);
            persistedSettings = {...normalized};
            if (announceMessage !== '') {
                setStatus(announceMessage ?? t('设置已保存', 'Settings saved'));
            }
        } catch (error) {
            setStatus(getErrorMessage(error, t('保存失败', 'Failed to save')), true);
        }
    };

    const selectService = (nextService: ZoteroServiceId) => {
        if (settings.value.service === nextService) return;
        if (serviceSupportsApiKey(settings.value.service)) {
            draftServiceKeys.set(settings.value.service, settings.value.apiKey);
        }
        const generation = ++serviceSwitchGeneration;
        const cachedKey = draftServiceKeys.get(nextService) ?? '';
        const nextState = applyServiceSelection(settings.value, nextService, cachedKey);
        settings.value = nextState;
        showKey.value = false;
        showCustomEndpoint.value = Boolean(nextState.endpoint);
        if (serviceSupportsApiKey(nextService) && !draftServiceKeys.has(nextService) && host.loadServiceKey) {
            void host.loadServiceKey(nextService, nextState.endpoint || undefined)
                .then(savedKey => {
                    if (unmounted || generation !== serviceSwitchGeneration || settings.value.service !== nextService) return;
                    if (!settings.value.apiKey && savedKey) {
                        settings.value = {...settings.value, apiKey: savedKey};
                        draftServiceKeys.set(nextService, savedKey);
                    }
                })
                .catch(() => undefined);
        }
    };

    const persistAutoField = async <K extends keyof TranslationSettings>(key: K, value: TranslationSettings[K]) => {
        try {
            const merged = normalizeSettings({...persistedSettings, [key]: value});
            await host.saveSettings(merged);
            persistedSettings = {...merged};
        } catch (error) {
            setStatus(getErrorMessage(error, t('保存失败', 'Failed to save')), true);
        }
    };

    const persistGlossary = async () => {
        try {
            const rawGlossary = settings.value.glossary;
            parseZoteroGlossary(rawGlossary);
            const merged = normalizeSettings({...persistedSettings, glossary: rawGlossary});
            await host.saveSettings(merged);
            persistedSettings = {...merged};
            if (!unmounted && settings.value.glossary === rawGlossary) {
                settings.value = {...settings.value, glossary: merged.glossary};
            }
            glossarySaved.value = true;
            clearGlossarySavedTimer();
            glossarySavedTimer = setTimeout(() => {
                glossarySavedTimer = undefined;
                if (!unmounted) glossarySaved.value = false;
            }, 2500);
        } catch (error) {
            setStatus(getErrorMessage(error, t('保存术语表失败', 'Failed to save glossary')), true);
        }
    };

    const runTest = async () => {
        if (testing.value) return;
        testing.value = true;
        setStatus(t('正在测试连接…', 'Testing connection…'), false, true);
        try {
            const draft = {...settings.value};
            validateServiceDraft(draft);
            let sample: string;
            if (bridge.testConnection) {
                const res = await bridge.testConnection(draft);
                if (!res.ok) throw new Error(res.error || t('连接失败', 'Connection failed'));
                sample = res.sample || t('正常', 'OK');
            } else {
                sample = await testZoteroTranslationConnection(draft);
            }
            if (!unmounted) setStatus(t(`连接成功：${sample}`, `Connection OK: ${sample}`));
        } catch (error) {
            if (!unmounted) setStatus(getErrorMessage(error, t('连接失败', 'Connection failed')), true);
        } finally {
            testing.value = false;
        }
    };

    const clearFonts = async () => {
        const removed = await host.clearFontCache?.().catch(() => false);
        await refreshFontStatus();
        if (!unmounted) {
            setStatus(removed ? t('已清理本地字体缓存', 'Cleared local font cache') : t('当前无缓存字体', 'No cached font to clear'));
        }
    };

    const clearTranslationCache = async () => {
        const cleared = await (bridge.clearTranslationCache
            ? bridge.clearTranslationCache()
            : host.clearTranslationCache?.() ?? Promise.resolve(false)).catch(() => false);
        cacheEntries.value = 0;
        refreshCacheStatus();
        if (!unmounted) {
            setStatus(cleared
                ? t('已清理本地翻译缓存', 'Cleared local translation cache')
                : t('当前无翻译缓存可清理', 'No translation cache to clear'));
        }
    };

    const applyGlossaryPreset = async (presetId: string, presetLabel: string) => {
        const res = mergeGlossaryPreset(settings.value.glossary, presetId);
        if (res.added === 0) {
            setStatus(t(`「${presetLabel}」预设术语已全部存在`, `All "${presetLabel}" terms are already in glossary`));
            return;
        }
        settings.value = {...settings.value, glossary: res.glossary};
        await persistGlossary();
        if (!unmounted) {
            setStatus(t(`已追加 ${res.added} 条「${presetLabel}」术语`, `Added ${res.added} "${presetLabel}" terms`));
        }
    };

    const update = <K extends keyof TranslationSettings>(key: K, value: TranslationSettings[K], immediateSave = false) => {
        settings.value = {...settings.value, [key]: value};
        if (key === 'apiKey' && typeof value === 'string' && serviceSupportsApiKey(settings.value.service)) {
            draftServiceKeys.set(settings.value.service, value);
        }
        if (key === 'glossary') {
            clearGlossarySavedTimer();
            glossarySaved.value = false;
        }
        if (immediateSave) void persistAutoField(key, value);
    };

    const countGlossary = () => {
        try {return parseZoteroGlossary(settings.value.glossary).length;} catch {return -1;}
    };

    const prefSwitch = (labelText: string, checked: boolean, onChange: (value: boolean) => void) =>
        h('label', {class: 'fr-pref-toggle'}, [
            h('span', labelText),
            h('span', {class: 'fr-pref-switch'}, [
                h('input', {
                    type: 'checkbox',
                    checked,
                    onChange: (e: Event) => onChange((e.target as HTMLInputElement).checked),
                }),
                h('span', {class: 'fr-pref-track', 'aria-hidden': 'true'}, [h('span', {class: 'fr-pref-thumb'})]),
            ]),
        ]);

    const app = createApp({
        render() {
            const s = settings.value;
            const glossaryCount = countGlossary();
            const glossaryDirty = s.glossary !== persistedSettings.glossary;
            return h('div', {class: 'fr-pref-root'}, [
                h('header', {class: 'fr-pref-head'}, [
                    h('div', {class: 'fr-pref-brand'}, [
                        h('img', {src: 'chrome://fluentread/content/icons/48.png', width: 30, height: 30, alt: ''}),
                        h('div', [
                            h('strong', t('流畅阅读 · Zotero', 'FluentRead · Zotero')),
                            h('small', t('本地 PDF 解析 · 双语阅读与障碍辅助', 'Local PDF parsing · Bilingual reading & accessibility')),
                        ]),
                    ]),
                    bridge.openQueue ? h('div', {class: 'fr-pref-row'}, [
                        h('button', {type: 'button', class: 'fr-pref-btn', onClick: () => bridge.openQueue?.()},
                            t('打开任务队列', 'Open Queue')),
                    ]) : null,
                ]),
                statusText.value ? h('div', {class: ['fr-pref-status', statusError.value ? 'is-error' : ''], role: statusError.value ? 'alert' : 'status'}, statusText.value) : null,

                // 1. 翻译引擎
                (() => {
                    const activeDef = getZoteroServiceDefinition(s.service);
                    const suggestedModels = Array.from(new Set(activeDef.suggestedModels.filter(Boolean)));
                    const showDirectEndpoint = activeDef.requiresEndpoint || activeDef.id === 'deeplx' || activeDef.id === 'ollama';
                    const showCollapsibleProxy = activeDef.supportsCustomEndpoint && !showDirectEndpoint;
                    const badge = uiLocale === 'en' ? activeDef.badgeEn : activeDef.badgeZh;
                    return h('section', {class: 'fr-pref-group'}, [
                        h('div', {class: 'fr-pref-group-title'}, [
                            h('span', t('翻译引擎', 'Translation Engine')),
                            badge ? h('span', {class: 'fr-pref-badge'}, badge) : null,
                        ]),
                        h('div', {class: 'fr-pref-grid'}, [
                            h('label', {class: 'fr-pref-field is-wide'}, [
                                h('span', t('翻译服务', 'Service')),
                                h('select', {
                                    onChange: (e: Event) => selectService((e.target as HTMLSelectElement).value as ZoteroServiceId),
                                }, ZOTERO_SERVICE_GROUPS.map(group => h('optgroup', {
                                    key: group.id,
                                    label: uiLocale === 'en' ? group.labelEn : group.labelZh,
                                }, ZOTERO_SERVICES.filter(def => def.group === group.id).map(def => {
                                    const label = uiLocale === 'en' ? def.labelEn : def.labelZh;
                                    const optBadge = uiLocale === 'en' ? def.badgeEn : def.badgeZh;
                                    return h('option', {
                                        key: def.id,
                                        value: def.id,
                                        selected: s.service === def.id,
                                    }, optBadge ? `${label} · ${optBadge}` : label);
                                })))),
                            ]),
                            h('div', {class: 'fr-pref-hint is-wide'}, uiLocale === 'en' ? activeDef.hintEn : activeDef.hintZh),
                            ...(showDirectEndpoint ? [
                                h('label', {class: 'fr-pref-field is-wide'}, [
                                    h('span', activeDef.requiresEndpoint
                                        ? t('接口地址（HTTPS 或本机回环）', 'API Endpoint (HTTPS or localhost)')
                                        : t('接口地址（留空使用默认）', 'Endpoint URL (optional)')),
                                    h('input', {
                                        type: 'url', value: s.endpoint, placeholder: activeDef.defaultEndpoint || 'https://api.openai.com/v1',
                                        onInput: (e: Event) => update('endpoint', (e.target as HTMLInputElement).value),
                                    }),
                                ]),
                            ] : []),
                            ...(activeDef.supportsModel ? [
                                h('label', {class: 'fr-pref-field'}, [
                                    h('span', t('模型名称', 'Model Name')),
                                    h('input', {
                                        type: 'text', value: s.model, placeholder: activeDef.defaultModel || 'gpt-4o-mini / deepseek-chat',
                                        onInput: (e: Event) => update('model', (e.target as HTMLInputElement).value),
                                    }),
                                ]),
                                ...(activeDef.supportsThinkingEffort ? [
                                    h('label', {class: 'fr-pref-field'}, [
                                        h('span', t('思考深度', 'Thinking Effort')),
                                        h('select', {
                                            onChange: (e: Event) => update('thinkingEffort', (e.target as HTMLSelectElement).value as TranslationSettings['thinkingEffort']),
                                        }, [
                                            h('option', {value: 'auto', selected: (s.thinkingEffort ?? 'auto') === 'auto'}, t('自动', 'Auto')),
                                            h('option', {value: 'off', selected: s.thinkingEffort === 'off'}, t('关闭', 'Off')),
                                            h('option', {value: 'low', selected: s.thinkingEffort === 'low'}, t('低', 'Low')),
                                            h('option', {value: 'medium', selected: s.thinkingEffort === 'medium'}, t('中', 'Medium')),
                                            h('option', {value: 'high', selected: s.thinkingEffort === 'high'}, t('高', 'High')),
                                        ]),
                                    ]),
                                ] : []),
                                ...(suggestedModels.length ? [
                                    h('div', {class: 'fr-pref-chips is-wide', 'aria-label': t('推荐模型', 'Suggested models')}, suggestedModels.map(modelId => h('button', {
                                        key: modelId,
                                        type: 'button',
                                        class: ['fr-pref-chip', (s.model || activeDef.defaultModel) === modelId ? 'is-active' : ''],
                                        onClick: () => update('model', modelId),
                                    }, modelId))),
                                ] : []),
                            ] : []),
                            ...(serviceSupportsApiKey(activeDef.id) ? [
                                h('label', {class: 'fr-pref-field is-wide'}, [
                                    h('span', activeDef.optionalApiKey && activeDef.id !== 'compatible'
                                        ? t('API 密钥（可选，仅保存在本机）', 'API Key (optional, local only)')
                                        : t('API 密钥（仅保存在本机）', 'API Key (local only)')),
                                    h('div', {class: 'fr-pref-row'}, [
                                        h('input', {
                                            style: {flex: '1', minWidth: '0'},
                                            type: showKey.value ? 'text' : 'password',
                                            value: s.apiKey,
                                            onInput: (e: Event) => update('apiKey', (e.target as HTMLInputElement).value),
                                        }),
                                        h('button', {
                                            type: 'button', class: 'fr-pref-btn',
                                            onClick: () => {showKey.value = !showKey.value;},
                                        }, showKey.value ? t('隐藏', 'Hide') : t('显示', 'Show')),
                                    ]),
                                ]),
                            ] : []),
                            ...(showCollapsibleProxy ? [
                                h('div', {class: 'fr-pref-proxy is-wide'}, [
                                    h('button', {
                                        type: 'button',
                                        class: 'fr-pref-proxy-toggle',
                                        'aria-expanded': showCustomEndpoint.value || Boolean(s.endpoint),
                                        onClick: () => {showCustomEndpoint.value = !showCustomEndpoint.value;},
                                    }, (showCustomEndpoint.value || Boolean(s.endpoint))
                                        ? t('▾ 收起自定义代理地址', '▾ Hide custom proxy URL')
                                        : t('▸ 自定义代理地址（可选）', '▸ Custom proxy URL (optional)')),
                                    (showCustomEndpoint.value || Boolean(s.endpoint))
                                        ? h('label', {class: 'fr-pref-field'}, [
                                            h('span', t('自定义代理地址（留空使用官方地址）', 'Custom Proxy URL (leave blank for official)')),
                                            h('input', {
                                                type: 'url', value: s.endpoint, placeholder: activeDef.defaultEndpoint,
                                                onInput: (e: Event) => update('endpoint', (e.target as HTMLInputElement).value),
                                            }),
                                        ])
                                        : null,
                                ]),
                            ] : []),
                        ]),
                        h('div', {class: 'fr-pref-section-footer'}, [
                            h('button', {type: 'button', class: 'fr-pref-btn', disabled: testing.value, onClick: runTest},
                                testing.value ? t('测试中…', 'Testing…') : t('测试连接', 'Test Connection')),
                            h('button', {type: 'button', class: 'fr-pref-btn is-primary', onClick: () => void persist()},
                                t('保存设置', 'Save Settings')),
                        ]),
                    ]);
                })(),

                // 2. 学术翻译优化
                h('section', {class: 'fr-pref-group'}, [
                    h('div', {class: 'fr-pref-group-title'}, [
                        h('span', t('学术翻译优化', 'Academic Optimization')),
                        h('span', {class: 'fr-pref-muted'}, t('即时生效', 'Auto-saved')),
                    ]),
                    h('div', {class: 'fr-pref-grid'}, [
                        h('label', {class: 'fr-pref-field'}, [
                            h('span', t('翻译风格', 'Translation Style')),
                            h('select', {
                                onChange: (e: Event) => update('translationStyle', (e.target as HTMLSelectElement).value as TranslationSettings['translationStyle'], true),
                            }, [
                                h('option', {value: 'academic', selected: (s.translationStyle ?? 'academic') === 'academic'}, t('学术论文', 'Academic')),
                                h('option', {value: 'faithful', selected: s.translationStyle === 'faithful'}, t('忠实直译', 'Faithful')),
                                h('option', {value: 'fluent', selected: s.translationStyle === 'fluent'}, t('自然流畅', 'Fluent')),
                            ]),
                        ]),
                        h('label', {class: 'fr-pref-field'}, [
                            h('span', t('并发速度', 'Concurrency')),
                            h('select', {
                                onChange: (e: Event) => {
                                    const raw = (e.target as HTMLSelectElement).value;
                                    update('concurrency', (raw === 'auto' ? 'auto' : Number(raw)) as TranslationSettings['concurrency'], true);
                                },
                            }, [
                                h('option', {value: 'auto', selected: (s.concurrency ?? 'auto') === 'auto'}, t('自动', 'Auto')),
                                h('option', {value: '2', selected: s.concurrency === 2}, t('2 路 · 稳健', '2 · Balanced')),
                                h('option', {value: '3', selected: s.concurrency === 3}, t('3 路 · 推荐', '3 · Fast')),
                                h('option', {value: '5', selected: s.concurrency === 5}, t('5 路 · 极速', '5 · Turbo')),
                            ]),
                        ]),
                    ]),
                    ...(serviceIsAi(s.service) ? [
                        h('div', {class: 'fr-pref-toggles'}, [
                            prefSwitch(t('篇章术语一致性（参考上下文术语，提升整篇论文用词统一性）', 'Discourse term consistency (uses surrounding paper context)'), s.enableDiscourseContext !== false, v => update('enableDiscourseContext', v, true)),
                        ]),
                        h('div', {class: 'fr-pref-proxy'}, [
                            h('button', {
                                type: 'button',
                                class: 'fr-pref-proxy-toggle',
                                'aria-expanded': showCustomPrompt.value || Boolean(s.customPrompt),
                                onClick: () => {showCustomPrompt.value = !showCustomPrompt.value;},
                            }, (showCustomPrompt.value || Boolean(s.customPrompt))
                                ? t('▾ 收起自定义学术提示词', '▾ Hide custom academic prompt')
                                : t('▸ 自定义学术提示词（可选）', '▸ Custom academic prompt (optional)')),
                            (showCustomPrompt.value || Boolean(s.customPrompt))
                                ? h('label', {class: 'fr-pref-field'}, [
                                    h('span', t(
                                        `附加提示词（${(s.customPrompt ?? '').length}/1000）`,
                                        `Additional Prompt (${(s.customPrompt ?? '').length}/1000)`,
                                    )),
                                    h('textarea', {
                                        rows: 2,
                                        maxlength: 1000,
                                        value: s.customPrompt ?? '',
                                        placeholder: t('例：保留所有数学变量与缩写原貌，使用计算机顶会惯用中文术语', 'e.g. Preserve math symbols & acronyms; follow CS conference phrasing'),
                                        onInput: (e: Event) => update('customPrompt', (e.target as HTMLTextAreaElement).value.slice(0, 1000)),
                                        onBlur: () => {
                                            if ((settings.value.customPrompt ?? '') !== (persistedSettings.customPrompt ?? '')) {
                                                void persistAutoField('customPrompt', settings.value.customPrompt ?? '');
                                            }
                                        },
                                    }),
                                ])
                                : null,
                        ]),
                    ] : []),
                ]),

                // 3. 默认语言与 PDF 排版
                h('section', {class: 'fr-pref-group'}, [
                    h('div', {class: 'fr-pref-group-title'}, [
                        h('span', t('语言与排版', 'Languages & PDF Layout')),
                        h('span', {class: 'fr-pref-muted'}, t('即时生效', 'Auto-saved')),
                    ]),
                    h('div', {class: 'fr-pref-grid'}, [
                        h('label', {class: 'fr-pref-field'}, [
                            h('span', t('源语言', 'Source Language')),
                            h('select', {
                                onChange: (e: Event) => update('sourceLanguage', (e.target as HTMLSelectElement).value, true),
                            }, [
                                h('option', {value: 'auto', selected: s.sourceLanguage === 'auto'}, t('自动检测', 'Auto Detect')),
                                ...translationLanguageOptions.map(opt => h('option', {key: opt.value, value: opt.value, selected: s.sourceLanguage === opt.value}, opt.label)),
                            ]),
                        ]),
                        h('label', {class: 'fr-pref-field'}, [
                            h('span', t('目标语言', 'Target Language')),
                            h('select', {
                                onChange: (e: Event) => update('targetLanguage', (e.target as HTMLSelectElement).value, true),
                            }, translationLanguageOptions.map(opt => h('option', {key: opt.value, value: opt.value, selected: s.targetLanguage === opt.value}, opt.label))),
                        ]),
                        h('label', {class: 'fr-pref-field'}, [
                            h('span', t('默认输出格式', 'Default Output')),
                            h('select', {
                                onChange: (e: Event) => update('output', (e.target as HTMLSelectElement).value as TranslationSettings['output'], true),
                            }, [
                                h('option', {value: 'bilingual', selected: s.output === 'bilingual'}, t('双语对照 PDF', 'Bilingual PDF')),
                                h('option', {value: 'translated', selected: s.output === 'translated'}, t('仅译文 PDF', 'Translation-Only PDF')),
                            ]),
                        ]),
                        h('label', {class: 'fr-pref-field'}, [
                            h('span', t('PDF 排版模式', 'PDF Layout Mode')),
                            h('select', {
                                onChange: (e: Event) => update('pdfPresentation', (e.target as HTMLSelectElement).value as TranslationSettings['pdfPresentation'], true),
                            }, [
                                h('option', {value: 'layout', selected: (s.pdfPresentation ?? 'layout') === 'layout'}, t('原版排版（推荐）', 'Preserve Layout')),
                                h('option', {value: 'readable', selected: s.pdfPresentation === 'readable'}, t('流畅重排', 'Readable Reflow')),
                            ]),
                        ]),
                        h('label', {class: 'fr-pref-field is-wide'}, [
                            h('span', t('PDF 导出质量', 'PDF Export Quality')),
                            h('select', {
                                onChange: (e: Event) => update('pdfQualityPreset', (e.target as HTMLSelectElement).value as TranslationSettings['pdfQualityPreset'], true),
                            }, [
                                h('option', {value: 'compact', selected: s.pdfQualityPreset === 'compact'}, t('轻量省空间', 'Compact')),
                                h('option', {value: 'balanced', selected: (s.pdfQualityPreset ?? 'balanced') === 'balanced'}, t('均衡（推荐）', 'Balanced (Recommended)')),
                                h('option', {value: 'high-fidelity', selected: s.pdfQualityPreset === 'high-fidelity'}, t('高保真', 'High Fidelity')),
                            ]),
                        ]),
                    ]),
                ]),

                // 3. 阅读辅助与无障碍
                h('section', {class: 'fr-pref-group'}, [
                    h('div', {class: 'fr-pref-group-title'}, [
                        h('span', t('阅读辅助与无障碍', 'Reading Assist & Accessibility')),
                        h('span', {class: 'fr-pref-muted'}, t('即时生效', 'Auto-saved')),
                    ]),
                    h('div', {class: 'fr-pref-toggles'}, [
                        prefSwitch(t('翻译完成后自动打开译文 PDF', 'Auto-open translated PDF when finished'), s.autoOpen, v => update('autoOpen', v, true)),
                        prefSwitch(t('阅读器划词时自动内联翻译（无需二次点击）', 'Auto-translate selections inline in reader'), s.autoTranslateSelection !== false, v => update('autoTranslateSelection', v, true)),
                        prefSwitch(t('双语对照悬停逐句高亮（鼠标划过同步点亮对应句）', 'Bilingual hover sentence sync highlight'), Boolean(s.hoverSentenceHighlight), v => update('hoverSentenceHighlight', v, true)),
                        prefSwitch(t('智能信息高亮（本地标出专业词与信息焦点，辅助扫读）', 'Smart information highlight (local keyword focus)'), Boolean(s.informationHighlight), v => update('informationHighlight', v, true)),
                        ...(s.informationHighlight ? [
                            h('div', {class: 'fr-pref-subpanel'}, [
                                h('div', {class: 'fr-pref-grid'}, [
                                    h('label', {class: 'fr-pref-field'}, [
                                        h('span', t('高亮密度', 'Density')),
                                        h('select', {
                                            onChange: (e: Event) => update('informationHighlightDensity', (e.target as HTMLSelectElement).value as TranslationSettings['informationHighlightDensity'], true),
                                        }, [
                                            h('option', {value: 'low', selected: s.informationHighlightDensity === 'low'}, t('少（核心重点）', 'Low')),
                                            h('option', {value: 'medium', selected: (s.informationHighlightDensity ?? 'medium') === 'medium'}, t('适中（推荐）', 'Medium')),
                                            h('option', {value: 'high', selected: s.informationHighlightDensity === 'high'}, t('多（完整层次）', 'High')),
                                        ]),
                                    ]),
                                    h('label', {class: 'fr-pref-field'}, [
                                        h('span', t('高亮样式', 'Style')),
                                        h('select', {
                                            onChange: (e: Event) => update('informationHighlightStyle', (e.target as HTMLSelectElement).value as TranslationSettings['informationHighlightStyle'], true),
                                        }, [
                                            h('option', {value: 'heatmap', selected: (s.informationHighlightStyle ?? 'heatmap') === 'heatmap'}, t('深浅渐层', 'Heatmap')),
                                            h('option', {value: 'background', selected: s.informationHighlightStyle === 'background'}, t('柔和底色', 'Soft Background')),
                                            h('option', {value: 'underline', selected: s.informationHighlightStyle === 'underline'}, t('细下划线', 'Underline')),
                                        ]),
                                    ]),
                                    h('div', {class: 'fr-pref-field is-wide'}, [
                                        h('span', t('高亮色板', 'Color Palette')),
                                        h('div', {class: 'fr-pref-swatches'}, SWATCHES.map(color => h('button', {
                                            key: color, type: 'button',
                                            class: ['fr-pref-swatch', (s.informationHighlightColor ?? 'rose') === color ? 'is-active' : ''],
                                            style: {background: INFORMATION_HIGHLIGHT_PALETTES[color].swatch},
                                            title: color,
                                            'aria-label': color,
                                            onClick: () => update('informationHighlightColor', color, true),
                                        }))),
                                    ]),
                                ]),
                            ]),
                        ] : []),
                        prefSwitch(t('阅读焦点尺（跟随光标柔光聚焦当前阅读行，减轻视觉干扰）', 'Reading focus ruler (dyslexia/focus line guide)'), Boolean(s.readingRuler), v => update('readingRuler', v, true)),
                    ]),
                ]),

                // 5. 学术术语表
                h('section', {class: 'fr-pref-group'}, [
                    h('div', {class: 'fr-pref-group-title'}, [
                        h('span', t('学术术语表', 'Academic Glossary')),
                        h('span', {class: ['fr-pref-muted', glossaryCount < 0 ? 'is-error-text' : '']}, glossaryCount >= 0
                            ? t(`${glossaryCount} 条规则`, `${glossaryCount} rules`)
                            : t('格式有误', 'Invalid syntax')),
                    ]),
                    h('div', {class: 'fr-pref-chips', 'aria-label': t('领域术语预设', 'Domain glossary presets')}, [
                        h('span', {class: 'fr-pref-muted'}, t('快速追加：', 'Quick add:')),
                        ...GLOSSARY_DOMAIN_PRESETS.map(preset => {
                            const presetLabel = uiLocale === 'en' ? preset.labelEn : preset.labelZh;
                            return h('button', {
                                key: preset.id,
                                type: 'button',
                                class: 'fr-pref-chip',
                                title: uiLocale === 'en' ? preset.descriptionEn : preset.descriptionZh,
                                onClick: () => void applyGlossaryPreset(preset.id, presetLabel),
                            }, `+ ${presetLabel}`);
                        }),
                    ]),
                    h('label', {class: 'fr-pref-field'}, [
                        h('span', t('每行一条：原文 = 译文（留空译文可保留原词，如 BERT =）', 'One per line: Source = Target (leave target empty to preserve original)')),
                        h('textarea', {
                            rows: 4, value: s.glossary,
                            placeholder: 'large language model = 大语言模型\nTransformer =',
                            onInput: (e: Event) => update('glossary', (e.target as HTMLTextAreaElement).value),
                            onBlur: () => {
                                if (s.glossary !== persistedSettings.glossary && glossaryCount >= 0) {
                                    void persistGlossary();
                                }
                            },
                        }),
                    ]),
                    h('div', {class: 'fr-pref-section-footer'}, [
                        h('span', {
                            class: [
                                'fr-pref-muted',
                                glossaryCount < 0 ? 'is-error-text' : glossarySaved.value ? 'is-saved-text' : '',
                            ],
                        }, glossaryCount < 0
                            ? t('每行请使用「原文 = 译文」格式', 'Use "Source = Target" per line')
                            : glossarySaved.value
                                ? t('✓ 术语表已保存', '✓ Glossary saved')
                                : glossaryDirty
                                    ? t('有未保存修改', 'Unsaved changes')
                                    : t('失焦或点击保存生效', 'Saves on blur or click')),
                        h('button', {
                            type: 'button',
                            class: 'fr-pref-btn is-primary',
                            disabled: glossaryCount < 0,
                            onClick: persistGlossary,
                        }, t('保存术语表', 'Save Glossary')),
                    ]),
                ]),

                // 6. 本地存储与隐私
                h('section', {class: 'fr-pref-group'}, [
                    h('div', {class: 'fr-pref-group-title'}, t('缓存与隐私', 'Cache & Privacy')),
                    h('div', {class: 'fr-pref-cache-row'}, [
                        h('span', {class: 'fr-pref-muted'}, fontCached.value
                            ? t(`导出字体已缓存${fontBytes.value ? ` (${(fontBytes.value / 1024 / 1024).toFixed(1)} MB)` : ''}`,
                                `Export font cached${fontBytes.value ? ` (${(fontBytes.value / 1024 / 1024).toFixed(1)} MB)` : ''}`)
                            : t('PDF 导出字体将在首次矢量导出时按需缓存', 'PDF export font downloads on demand once')),
                        fontCached.value ? h('button', {type: 'button', class: 'fr-pref-btn', onClick: clearFonts}, t('清理缓存', 'Clear Cache')) : null,
                    ]),
                    h('div', {class: 'fr-pref-cache-row'}, [
                        h('span', {class: 'fr-pref-muted'}, cacheEntries.value > 0
                            ? t(`本地译文缓存：${cacheEntries.value} 条（划词 / 标题与摘要）`, `Local translation cache: ${cacheEntries.value} entries`)
                            : t('本地译文缓存：暂无缓存条目（划词 / 摘要自动持久化）', 'Local translation cache: 0 entries (auto-persisted)')),
                        h('button', {
                            type: 'button',
                            class: 'fr-pref-btn',
                            onClick: clearTranslationCache,
                        }, t('清理翻译缓存', 'Clear Translation Cache')),
                    ]),
                    h('div', {class: 'fr-pref-muted'}, t(
                        'PDF 全程在本机解析，仅发送待译文本至所选服务；密钥独立保存在本地配置目录（credentials.json），不上传遥测。',
                        'PDFs are parsed locally; only text to translate is sent to your chosen service. Keys are stored locally with zero telemetry.',
                    )),
                ]),
            ]);
        },
    });
    app.mount(mountEl);
    const cleanup = () => {
        unmounted = true;
        clearStatusTimer();
        clearGlossarySavedTimer();
        app.unmount();
        delete mountEl.dataset.frMounted;
    };
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('unload', cleanup, {once: true});
    }
    return {unmount: cleanup};
}

if (typeof window !== 'undefined') {
    (window as any).FluentReadPreferences = {mount: mountZoteroPreferences};
    if (document.readyState === 'complete' || document.readyState === 'interactive') {
        const root = document.getElementById('fluentread-preferences-root');
        if (root) void mountZoteroPreferences(root);
    } else {
        document.addEventListener('DOMContentLoaded', () => {
            const root = document.getElementById('fluentread-preferences-root');
            if (root) void mountZoteroPreferences(root);
        }, {once: true});
    }
}
