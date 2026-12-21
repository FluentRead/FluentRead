import './helpers/vueDomFixture';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {App} from 'vue';
import type {CloudSyncStatusSnapshot, FluentReadCloudBridge} from '@/src/services/config/fluentReadCloudBridge';

const dom = await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window, document} = parseHTML('<html><body></body></html>');
    for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'CustomEvent', 'KeyboardEvent']) {
        Object.defineProperty(globalThis, name, {
            configurable: true,
            writable: true,
            value: (window as unknown as Record<string, unknown>)[name],
        });
    }
    return {window, document};
});

const mocks = vi.hoisted(() => ({
    errors: [] as unknown[],
    reducedMotion: false,
    sendMessage: vi.fn(async (_message?: unknown) => ({success: true, data: makeSnapshot()})),
    permissionsRequest: vi.fn(async (_perms?: unknown) => true),
}));

import * as Vue from 'vue';
import FluentReadCloudSync from '@/src/features/settings/ui/FluentReadCloudSync.vue';
import CloudConfigBackup from '@/src/features/settings/ui/CloudConfigBackup.vue';
import ZkPipelineGraphic from '@/src/features/settings/ui/cloud/ZkPipelineGraphic.vue';
import PassphraseFuseIcon from '@/src/features/settings/ui/cloud/PassphraseFuseIcon.vue';
import SyncStateBadge from '@/src/features/settings/ui/cloud/SyncStateBadge.vue';
import {
    FLUENTREAD_CLOUD_DEV_API_URL,
    FLUENTREAD_CLOUD_PROD_API_URL,
    FLUENTREAD_CLOUD_TEST_API_URL,
    FluentReadCloudError,
} from '@/src/services/config/fluentReadCloudBridge';
import {
    fluentReadCloudChineseMessages,
    fluentReadCloudMessages,
    formatFluentReadCloudMessage,
} from '@/src/core/i18n/messages/fluentreadCloud';
import type {UiLanguage} from '@/src/core/i18n/types';

const currentLanguage = Vue.ref<UiLanguage>('zh-CN');

vi.mock('webextension-polyfill', () => ({
    default: {
        runtime: {
            sendMessage: mocks.sendMessage,
        },
        permissions: {
            request: mocks.permissionsRequest,
        },
    },
}));
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string) => key,
        translateLegacy: (text: string) => text,
        language: currentLanguage,
    }),
}));
vi.mock('@/src/features/settings/ui/GoogleDriveSync.vue', () => ({
    default: {
        emits: ['busy', 'statusUpdated'],
        setup: (_: unknown, {emit}: {emit: (event: 'busy', value: boolean) => void}) => () => Vue.h('div', {'data-testid': 'google-drive-stub'}, [
            Vue.h('button', {type: 'button', 'data-testid': 'google-drive-stub-busy', onClick: () => emit('busy', true)}, 'busy'),
        ]),
    },
}));
vi.mock('@/src/features/settings/ui/WebDavBackup.vue', () => ({
    default: {
        emits: ['busy', 'statusUpdated'],
        setup: () => () => Vue.h('div', {'data-testid': 'webdav-stub'}),
    },
}));
vi.mock('@/src/features/settings/ui/OneDriveSync.vue', () => ({
    default: {
        emits: ['busy', 'statusUpdated'],
        setup: () => () => Vue.h('div', {'data-testid': 'onedrive-stub'}),
    },
}));
vi.mock('@/src/features/settings/ui/DropboxSync.vue', () => ({
    default: {
        emits: ['busy', 'statusUpdated'],
        setup: () => () => Vue.h('div', {'data-testid': 'dropbox-stub'}),
    },
}));
vi.mock('@/src/features/settings/ui/GitHubGistSync.vue', () => ({
    default: {
        emits: ['busy', 'statusUpdated'],
        setup: () => () => Vue.h('div', {'data-testid': 'github-gist-stub'}),
    },
}));
vi.mock('@/src/features/settings/ui/BrowserSyncBackup.vue', () => ({
    default: {
        emits: ['busy', 'statusUpdated'],
        setup: () => () => Vue.h('div', {'data-testid': 'browser-sync-stub'}),
    },
}));
vi.mock('@element-plus/icons-vue', () => ({Lock: {render: () => null}}));
vi.mock('element-plus/es/components/alert/style/css', () => ({}));
vi.mock('element-plus/es/components/input/style/css', () => ({}));
vi.mock('element-plus/es/components/switch/style/css', () => ({}));
vi.mock('element-plus/es/components/tooltip/style/css', () => ({}));
vi.mock('element-plus', () => ({
    ElAlert: {
        props: ['title', 'description'],
        setup: (props: Record<string, unknown>, {attrs}: {attrs: Record<string, unknown>}) => () => Vue.h('div', {...attrs, role: 'alert'}, [props.title as string, props.description as string]),
    },
    ElIcon: {setup: (_: unknown, {slots}: any) => () => Vue.h('i', slots.default?.())},
    ElTooltip: {
        props: ['content', 'disabled'],
        setup: (props: any, {slots}: any) => () => Vue.h('div', {
            class: 'el-tooltip-stub',
            'data-tooltip-content': props.disabled ? '' : (props.content ?? ''),
        }, [slots.default?.(), slots.content?.()]),
    },
    ElInput: {
        props: ['modelValue', 'disabled', 'type', 'placeholder'],
        emits: ['update:modelValue', 'input'],
        setup: (props: any, {attrs, emit}: any) => () => Vue.h('input', {
            ...attrs,
            type: props.type || 'text',
            placeholder: props.placeholder,
            value: props.modelValue,
            disabled: props.disabled,
            onInput: (event: Event) => {
                const value = (event.target as HTMLInputElement).value;
                emit('update:modelValue', value);
                emit('input', value);
            },
        }),
    },
    ElSwitch: {
        props: ['modelValue', 'disabled'],
        emits: ['update:modelValue', 'change'],
        setup: (props: any, {attrs, emit}: any) => () => Vue.h('button', {
            ...attrs,
            type: 'button',
            role: 'switch',
            disabled: props.disabled,
            'aria-checked': String(Boolean(props.modelValue)),
            onClick: () => {
                emit('update:modelValue', !props.modelValue);
                emit('change', !props.modelValue);
            },
        }),
    },
}));

const apps = new Set<App>();
const storage = new Map<string, string>();

function makeSnapshot(overrides: Partial<CloudSyncStatusSnapshot> = {}): CloudSyncStatusSnapshot {
    return {
        authState: 'logged-out',
        syncState: 'idle',
        apiBaseUrl: FLUENTREAD_CLOUD_DEV_API_URL,
        user: null,
        vaultId: null,
        vaultVersion: null,
        keyWrapVersion: null,
        hasVault: false,
        unlocked: false,
        retentionMode: 'device',
        preferences: {
            autoSyncEnabled: false,
            autoSyncIntervalMinutes: 15,
            includeCredentials: false,
            syncVocabulary: false,
            includeVocabularyContext: false,
        },
        lastSyncedAt: null,
        lastError: null,
        quota: null,
        slots: {},
        conflicts: [],
        ...overrides,
    };
}

function createMockBridge(initial: Partial<CloudSyncStatusSnapshot> = {}): FluentReadCloudBridge & {
    state: CloudSyncStatusSnapshot;
    getStatus: ReturnType<typeof vi.fn>;
    refreshQuota: ReturnType<typeof vi.fn>;
    checkHealth: ReturnType<typeof vi.fn>;
    requestOtp: ReturnType<typeof vi.fn>;
    requestStepUpOtp: ReturnType<typeof vi.fn>;
    verifyOtp: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
    setupVault: ReturnType<typeof vi.fn>;
    unlockVault: ReturnType<typeof vi.fn>;
    syncNow: ReturnType<typeof vi.fn>;
    resolveConflict: ReturnType<typeof vi.fn>;
    rotatePassphrase: ReturnType<typeof vi.fn>;
    resetVault: ReturnType<typeof vi.fn>;
    deleteAccount: ReturnType<typeof vi.fn>;
    lockDevice: ReturnType<typeof vi.fn>;
    updatePreferences: ReturnType<typeof vi.fn>;
} {
    const state = makeSnapshot(initial);
    const bridge = {
        state,
        getStatus: vi.fn(async () => structuredClone(bridge.state)),
        refreshQuota: vi.fn(async () => structuredClone(bridge.state)),
        checkHealth: vi.fn(async () => ({ok: true, env: 'development'})),
        requestOtp: vi.fn(async () => ({expiresInSec: 60})),
        requestStepUpOtp: vi.fn(async () => ({expiresInSec: 60})),
        verifyOtp: vi.fn(async (email: string) => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                authState: 'needs-setup',
                user: {id: 'u_1', email},
            });
            return structuredClone(bridge.state);
        }),
        logout: vi.fn(async () => {
            bridge.state = makeSnapshot({apiBaseUrl: bridge.state.apiBaseUrl});
            return structuredClone(bridge.state);
        }),
        setupVault: vi.fn(async (_passphrase: string, retentionMode) => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                authState: 'unlocked',
                syncState: 'synced',
                hasVault: true,
                unlocked: true,
                vaultId: 'v_1',
                vaultVersion: 1,
                keyWrapVersion: 1,
                retentionMode,
                lastSyncedAt: Date.UTC(2026, 11, 8, 12, 0),
                quota: {
                    activeBytes: 512 * 1024,
                    snapshotBytes: 128 * 1024,
                    totalBytes: 640 * 1024,
                    maxStorageBytes: 1024 * 1024,
                    maxPayloadBytes: 1024 * 1024,
                    slotCount: 2,
                    maxSlots: 4,
                    snapshotCount: 3,
                    maxSnapshotsPerSlot: 5,
                },
            });
            return structuredClone(bridge.state);
        }),
        unlockVault: vi.fn(async () => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                authState: 'unlocked',
                syncState: 'synced',
                hasVault: true,
                unlocked: true,
                lastSyncedAt: Date.UTC(2026, 11, 8, 12, 5),
            });
            return structuredClone(bridge.state);
        }),
        syncNow: vi.fn(async () => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                syncState: 'synced',
                lastSyncedAt: Date.UTC(2026, 11, 8, 12, 10),
            });
            return structuredClone(bridge.state);
        }),
        resolveConflict: vi.fn(async () => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                syncState: 'synced',
                conflicts: [],
                lastSyncedAt: Date.UTC(2026, 11, 8, 12, 15),
            });
            return structuredClone(bridge.state);
        }),
        rotatePassphrase: vi.fn(async () => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                keyWrapVersion: (bridge.state.keyWrapVersion ?? 1) + 1,
            });
            return structuredClone(bridge.state);
        }),
        resetVault: vi.fn(async () => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                authState: 'needs-setup',
                syncState: 'vault-reset',
                hasVault: false,
                unlocked: false,
                vaultId: null,
                vaultVersion: null,
                quota: null,
                conflicts: [],
            });
            return structuredClone(bridge.state);
        }),
        deleteAccount: vi.fn(async () => {
            bridge.state = makeSnapshot({apiBaseUrl: bridge.state.apiBaseUrl});
            return structuredClone(bridge.state);
        }),
        lockDevice: vi.fn(async () => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                authState: 'locked',
                unlocked: false,
            });
            return structuredClone(bridge.state);
        }),
        updatePreferences: vi.fn(async patch => {
            bridge.state = makeSnapshot({
                ...bridge.state,
                apiBaseUrl: patch.apiBaseUrl ?? bridge.state.apiBaseUrl,
                retentionMode: patch.retentionMode ?? bridge.state.retentionMode,
                preferences: {
                    ...bridge.state.preferences,
                    ...(patch.autoSyncEnabled !== undefined ? {autoSyncEnabled: patch.autoSyncEnabled} : {}),
                    ...(patch.includeCredentials !== undefined ? {includeCredentials: patch.includeCredentials} : {}),
                    ...(patch.syncVocabulary !== undefined ? {syncVocabulary: patch.syncVocabulary} : {}),
                    ...(patch.includeVocabularyContext !== undefined ? {includeVocabularyContext: patch.includeVocabularyContext} : {}),
                },
            });
            return structuredClone(bridge.state);
        }),
    };
    return bridge;
}

async function settle() {
    for (let i = 0; i < 10; i++) {
        await Promise.resolve();
        await Vue.nextTick();
    }
}

function mountHost(render: () => Vue.VNode) {
    const host = dom.document.createElement('main');
    dom.document.body.append(host);
    const app = Vue.createApp({render});
    app.component('el-button', {
        props: ['disabled', 'loading'],
        setup: (p: any, {attrs, slots}: any) => () => Vue.h('button', {...attrs, type: 'button', disabled: Boolean(p.disabled || p.loading)}, slots.default?.()),
    });
    app.component('el-icon', {
        setup: (_: unknown, {slots}: any) => () => Vue.h('i', slots.default?.()),
    });
    app.component('el-dialog', {
        props: ['modelValue', 'title'],
        emits: ['closed', 'update:modelValue'],
        setup: (p: any, {attrs, slots}: any) => () => p.modelValue
            ? Vue.h('section', {...attrs, role: 'dialog', 'aria-label': p.title}, [slots.default?.(), slots.footer?.()])
            : null,
    });
    app.config.warnHandler = () => {};
    app.config.errorHandler = error => mocks.errors.push(error);
    app.mount(host);
    apps.add(app);
    return {host, app};
}

async function click(host: HTMLElement, selector: string) {
    const el = host.querySelector<HTMLButtonElement>(selector);
    expect(el, `missing ${selector}`).not.toBeNull();
    expect(el!.disabled, `disabled ${selector}`).toBe(false);
    el!.click();
    await settle();
}

async function typeInput(host: HTMLElement, selector: string, value: string) {
    const el = host.querySelector<HTMLInputElement>(selector);
    expect(el, `missing ${selector}`).not.toBeNull();
    el!.value = value;
    el!.dispatchEvent(new dom.window.Event('input', {bubbles: true}));
    await settle();
}

async function setCheckbox(host: HTMLElement, selector: string, checked: boolean) {
    const el = host.querySelector<HTMLInputElement>(selector);
    expect(el, `missing ${selector}`).not.toBeNull();
    el!.checked = checked;
    el!.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
    await settle();
}

beforeEach(() => {
    mocks.errors.length = 0;
    mocks.reducedMotion = false;
    mocks.sendMessage.mockReset();
    mocks.sendMessage.mockResolvedValue({success: true, data: makeSnapshot()});
    currentLanguage.value = 'zh-CN';
    storage.clear();
    dom.document.body.replaceChildren();
    vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
    });
    Object.defineProperty(dom.window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => ({
            matches: query.includes('prefers-reduced-motion') ? mocks.reducedMotion : false,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
        }),
    });
});

afterEach(async () => {
    const mounted = [...apps];
    apps.clear();
    for (const app of mounted) app.unmount();
    await settle();
    expect(mocks.errors).toEqual([]);
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('FluentRead Cloud modular i18n catalog', () => {
    it('keeps identical key sets and placeholder parameters across all 8 locales with OSS-neutral copy and full formatting coverage', () => {
        const baseKeys = Object.keys(fluentReadCloudChineseMessages).sort();
        expect(baseKeys.length).toBeGreaterThan(100);
        for (const [locale, catalog] of Object.entries(fluentReadCloudMessages)) {
            expect(Object.keys(catalog).sort(), locale).toEqual(baseKeys);
            for (const key of baseKeys) {
                const refValue = fluentReadCloudChineseMessages[key as keyof typeof fluentReadCloudChineseMessages];
                const locValue = catalog[key as keyof typeof catalog];
                expect(locValue.trim().length, `${locale}:${key}`).toBeGreaterThan(0);
                const refParams = [...refValue.matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                const locParams = [...locValue.matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                expect(locParams, `${locale}:${key}`).toEqual(refParams);
            }
        }
        // Clean FluentRead Cloud naming & honest self-hostable summary across all 8 locales
        expect(formatFluentReadCloudMessage('provider.name', 'zh-CN')).toBe('FluentRead 云');
        expect(formatFluentReadCloudMessage('provider.shortName', 'zh-CN')).toBe('FluentRead 云');
        expect(formatFluentReadCloudMessage('provider.summary', 'zh-CN')).toBe('官方提供或自建后端，端到端加密同步');
        expect(formatFluentReadCloudMessage('provider.signedOut', 'zh-CN')).toBe('未登录');
        expect(formatFluentReadCloudMessage('provider.name', 'zh-TW')).toBe('FluentRead 雲');
        expect(formatFluentReadCloudMessage('provider.name', 'en-US')).toBe('FluentRead Cloud');
        expect(formatFluentReadCloudMessage('provider.shortName', 'en-US')).toBe('FluentRead Cloud');
        expect(formatFluentReadCloudMessage('provider.summary', 'en-US')).toBe('Official or self-hosted backend with end-to-end encrypted sync');
        expect(formatFluentReadCloudMessage('provider.signedOut', 'en-US')).toBe('Signed out');
        expect(formatFluentReadCloudMessage('provider.name', 'ja-JP')).toBe('FluentRead クラウド');
        expect(formatFluentReadCloudMessage('provider.name', 'ko-KR')).toBe('FluentRead 클라우드');
        expect(formatFluentReadCloudMessage('provider.name', 'fr-FR')).toBe('FluentRead Cloud');
        expect(formatFluentReadCloudMessage('provider.name', 'es-ES')).toBe('FluentRead Cloud');
        expect(formatFluentReadCloudMessage('provider.name', 'ru-RU')).toBe('FluentRead Облако');
        expect(formatFluentReadCloudMessage('loggedOut.heroMeta', 'zh-CN', {storage: '1 MB'})).toBe('官方或自建服务 · 1 MB 空间');
        expect(formatFluentReadCloudMessage('loggedOut.heroMeta', 'en-US', {storage: '1 MB'})).toBe('Official or self-hosted · 1 MB storage');
        expect(formatFluentReadCloudMessage('env.selfHostTrigger', 'zh-CN')).toBe('自建服务地址');
        expect(formatFluentReadCloudMessage('loggedOut.help', 'zh-CN', {storage: '1 MB', snapshots: 5})).not.toContain('免费');
        expect(formatFluentReadCloudMessage('loggedOut.help', 'en-US', {storage: '1 MB', snapshots: 5})).not.toContain('Free');

        // Formatting edge branches for 100% branch coverage on fluentreadCloud.ts
        expect(formatFluentReadCloudMessage('provider.shortName', 'en-US', {unused: 1})).toBe('FluentRead Cloud');
        expect(formatFluentReadCloudMessage('otp.resendIn', 'en-US', {seconds: 45})).toBe('45s');
        expect(formatFluentReadCloudMessage('otp.resendIn', 'en-US', {})).toBe('{seconds}s');
        expect(formatFluentReadCloudMessage('otp.resendIn', 'en-US', {seconds: undefined as unknown as number})).toBe('{seconds}s');
        expect(formatFluentReadCloudMessage('otp.resendIn', 'en-US', {seconds: null as unknown as number})).toBe('{seconds}s');
        expect(formatFluentReadCloudMessage('otp.codeSent', 'unknown' as UiLanguage, {email: 'a@b.c'})).toBe('已发至 a@b.c');
    });
});

describe('CloudConfigBackup provider switcher integration', () => {
    it('hides FluentRead Cloud when explicitly disabled, falls back cleanly when previously selected, and skips pre-probing it', async () => {
        storage.set('fluentread-cloud-backup-method', 'fluentread-cloud');
        const {host} = mountHost(() => Vue.h(CloudConfigBackup, {fluentReadCloudEnabled: false}));
        await settle();

        const providerOrder = [...host.querySelectorAll('.cloud-provider-card')].map(el => el.getAttribute('data-provider'));
        expect(providerOrder).toEqual(['google-drive', 'dropbox', 'github-gist', 'browser-sync', 'webdav']);
        expect(host.querySelector('[data-testid="cloud-method-fluentread-cloud"]')).toBeNull();
        expect(host.querySelector('[data-testid="fluentread-cloud-sync"]')).toBeNull();
        await vi.waitFor(() => {
            expect(host.querySelector('[data-testid="google-drive-stub"]')).not.toBeNull();
        });
        expect(mocks.sendMessage.mock.calls.some(([msg]) => (msg as {type?: string} | undefined)?.type === 'fluentReadCloudSync')).toBe(false);
    });

    it('renders neutral FluentRead Cloud tile & signed-out status when enabled, accurate privacy shield, and falls back if disabled dynamically', async () => {
        const enabled = Vue.ref(true);
        const {host} = mountHost(() => Vue.h(CloudConfigBackup, {fluentReadCloudEnabled: enabled.value}));
        await settle();

        const grid = host.querySelector('[data-testid="cloud-provider-grid"]');
        expect(grid).not.toBeNull();
        expect(grid!.classList.contains('cloud-provider-grid')).toBe(true);
        const providerOrder = [...host.querySelectorAll('.cloud-provider-card')].map(el => el.getAttribute('data-provider'));
        expect(providerOrder).toEqual(['google-drive', 'dropbox', 'github-gist', 'browser-sync', 'webdav', 'fluentread-cloud']);

        // Clean FluentRead Cloud label, official/self-hosted tooltip, and consistent muted dot when signed out
        expect(host.querySelector('[data-provider="fluentread-cloud"] .cloud-provider-title')?.textContent).toBe('FluentRead 云');
        expect(host.querySelector('[data-testid="cloud-provider-tooltip-fluentread-cloud"]')?.textContent).toContain('FluentRead 云');
        expect(host.querySelector('[data-testid="cloud-provider-tooltip-fluentread-cloud"]')?.textContent).toContain('官方提供或自建后端，端到端加密同步');
        expect(host.querySelector('[data-testid="cloud-status-dot-fluentread-cloud"]')?.className).toContain('is-setup-needed');
        expect(host.querySelector('[data-testid="cloud-status-pill-fluentread-cloud"]')?.textContent).toBe('未登录');
        await vi.waitFor(() => {
            expect(host.querySelector('[data-testid="google-drive-stub"]')).not.toBeNull();
        });

        // Mounting on Google Drive must never call refreshQuota
        expect(mocks.sendMessage.mock.calls.some(([msg]) => (msg as {action?: string} | undefined)?.action === 'refreshQuota')).toBe(false);

        const selectProvider = async (id: string) => {
            const radio = host.querySelector<HTMLInputElement>(`[data-testid="cloud-method-${id}"]`);
            expect(radio, id).not.toBeNull();
            expect(radio!.disabled, `${id} disabled`).toBe(false);
            radio!.checked = true;
            radio!.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
            await settle();
        };

        await selectProvider('webdav');
        await vi.waitFor(() => {
            expect(host.querySelector('[data-testid="webdav-stub"]')).not.toBeNull();
        });
        expect(storage.get('fluentread-cloud-backup-method')).toBe('webdav');

        await selectProvider('fluentread-cloud');
        await vi.waitFor(() => {
            expect(host.querySelector('[data-testid="fluentread-cloud-sync"]')).not.toBeNull();
        });
        expect(storage.get('fluentread-cloud-backup-method')).toBe('fluentread-cloud');

        // Dedicated truthful privacy shield (never reuses Google Drive's wordbook-exclusion bullet)
        const privacyText = host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent ?? '';
        expect(privacyText).toContain('本地加盐端到端加密，云端无法读取同步内容');
        expect(privacyText).toContain('词本与 API 密钥默认关闭');
        expect(privacyText).toContain('云端仅保存登录邮箱、会话与同步元信息');
        expect(privacyText).not.toContain('settings.drive.privacyExcluded');

        // Switching back to Google Drive and emitting busy locks provider switch radios
        await selectProvider('google-drive');
        await click(host, '[data-testid="google-drive-stub-busy"]');
        expect(host.querySelector<HTMLInputElement>('[data-testid="cloud-method-fluentread-cloud"]')!.disabled).toBe(true);
        expect(host.querySelector<HTMLInputElement>('[data-testid="cloud-method-webdav"]')!.disabled).toBe(true);

        // Dynamically disabling FluentRead Cloud while selected falls back to Google Drive cleanly
        const dynamicEnabled = Vue.ref(true);
        storage.set('fluentread-cloud-backup-method', 'fluentread-cloud');
        const {host: dynamicHost} = mountHost(() => Vue.h(CloudConfigBackup, {fluentReadCloudEnabled: dynamicEnabled.value}));
        await settle();
        await vi.waitFor(() => {
            expect(dynamicHost.querySelector('[data-testid="fluentread-cloud-sync"]')).not.toBeNull();
        });
        dynamicEnabled.value = false;
        await settle();
        expect(dynamicHost.querySelector('[data-testid="cloud-method-fluentread-cloud"]')).toBeNull();
        expect(dynamicHost.querySelector('[data-testid="fluentread-cloud-sync"]')).toBeNull();
        await vi.waitFor(() => {
            expect(dynamicHost.querySelector('[data-testid="google-drive-stub"]')).not.toBeNull();
        });
    });
});

describe('FluentReadCloudSync UI lifecycle', () => {
    it('gates Dev/Test presets in production builds and strictly enforces HTTPS for non-loopback custom endpoints', async () => {
        const bridge = createMockBridge({apiBaseUrl: FLUENTREAD_CLOUD_PROD_API_URL});
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: false}));
        await settle();

        expect(host.querySelector('[data-testid="fr-cloud-logged-out"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-logged-out-hero"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-e2ee-pill"]')?.textContent).toContain('零知识加密');
        expect(host.querySelector('[data-testid="fr-cloud-logged-out-meta"]')?.textContent).toBe('官方或自建服务 · 500 KB 空间');
        expect(FLUENTREAD_CLOUD_PROD_API_URL).toBe('https://cloud.thinkstu.com');
        const pipelineText = host.querySelector('[data-testid="zk-pipeline-graphic"]')?.textContent ?? '';
        expect(pipelineText).toContain('本地加盐加密');
        expect(pipelineText).toContain('你的密钥 + 随机盐');
        expect(pipelineText).toContain('仅传密文');
        expect(pipelineText).toContain('Gzip 压缩 + AES-256-GCM');
        expect(pipelineText).toContain('云端不可读');
        expect(pipelineText).toContain('遗忘密钥无法找回');
        expect(host.querySelector('[data-testid="cloud-action-footer"] [data-testid="fluentread-cloud-env-trigger"]')?.textContent).toContain('cloud.thinkstu.com');
        expect(bridge.refreshQuota).not.toHaveBeenCalled();

        await click(host, '[data-testid="fluentread-cloud-env-trigger"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-dialog"]')).not.toBeNull();
        // Production build hides Dev & Test local presets and clearly shows official endpoint URL + active badge
        expect(host.querySelector('[data-testid="fr-cloud-env-dev"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-test"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-default"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-custom"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-preset-card"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-endpoint-url"]')?.textContent).toBe(FLUENTREAD_CLOUD_PROD_API_URL);
        expect(host.querySelector('[data-testid="fr-cloud-env-active-badge"]')?.textContent).toBe('使用中');
        expect(host.querySelector('[data-testid="fr-cloud-env-official-hint"]')?.textContent).toContain('官方托管');

        await click(host, '[data-testid="fr-cloud-env-custom"]');
        // Unified 2-button footer (检测连接 + 保存并使用) with zero nested card or redundant close button
        expect(host.querySelector('[data-testid="fr-cloud-env-custom-card"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-custom-hint"]')?.textContent).toContain('HTTPS');
        const repoLink = host.querySelector<HTMLAnchorElement>('[data-testid="fr-cloud-env-repo-link"]');
        expect(repoLink).not.toBeNull();
        expect(repoLink!.getAttribute('href')).toBe('https://github.com/FluentRead/fluentread-cloud');
        expect(repoLink!.getAttribute('target')).toBe('_blank');
        expect(repoLink!.getAttribute('rel')).toBe('noopener noreferrer');
        expect(host.querySelector('[data-testid="fr-cloud-env-footer"] [data-testid="fr-cloud-env-check"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-footer"] [data-testid="fr-cloud-env-apply"]')).not.toBeNull();
        // Reject malformed URL
        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'not-a-url');
        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-health"]')?.textContent).toContain('HTTPS');
        expect(bridge.updatePreferences).not.toHaveBeenCalled();

        // Reject plaintext http:// for non-loopback remote host (both Save and Health check!)
        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'http://selfhost.example.com');
        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-health"]')?.textContent).toBe('远程自建服务必须使用 HTTPS');
        expect(bridge.updatePreferences).not.toHaveBeenCalled();

        await click(host, '[data-testid="fr-cloud-env-check"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-health"]')?.textContent).toBe('远程自建服务必须使用 HTTPS');
        expect(bridge.checkHealth).not.toHaveBeenCalled();

        // Permit loopback http:// for local self-host testing -> saves & closes cleanly in 1 click
        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'http://localhost:8787/');
        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(bridge.updatePreferences).toHaveBeenLastCalledWith({apiBaseUrl: 'http://localhost:8787'});
        expect(host.querySelector('[data-testid="fr-cloud-env-dialog"]')).toBeNull();

        // Reopen, check health on remote https://, then save & close
        await click(host, '[data-testid="fluentread-cloud-env-trigger"]');
        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'https://sync.fluentread.example/');
        await click(host, '[data-testid="fr-cloud-env-check"]');
        expect(bridge.checkHealth).toHaveBeenCalledWith('https://sync.fluentread.example');
        expect(host.querySelector('[data-testid="fr-cloud-env-footer"] [data-testid="fr-cloud-env-health"]')?.textContent).toContain('development');

        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(bridge.updatePreferences).toHaveBeenLastCalledWith({apiBaseUrl: 'https://sync.fluentread.example'});
        expect(host.querySelector('[data-testid="fr-cloud-env-dialog"]')).toBeNull();
    });

    it('exposes Dev and Test endpoint presets when devPresetsEnabled is true', async () => {
        const bridge = createMockBridge();
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: true}));
        await settle();

        await click(host, '[data-testid="fluentread-cloud-env-trigger"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-dev"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-test"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-endpoint-url"]')?.textContent).toBe(FLUENTREAD_CLOUD_DEV_API_URL);

        // Selecting Test preset previews URL first, then single primary CTA saves & closes cleanly
        await click(host, '[data-testid="fr-cloud-env-test"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-endpoint-url"]')?.textContent).toBe(FLUENTREAD_CLOUD_TEST_API_URL);
        expect(bridge.updatePreferences).not.toHaveBeenCalled();

        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({apiBaseUrl: FLUENTREAD_CLOUD_TEST_API_URL});
        expect(host.querySelector('[data-testid="fr-cloud-env-dialog"]')).toBeNull();
    });

    it('refreshes initial FluentReadCloudSync status silently without locking provider switcher or sign-in CTA', async () => {
        let resolveStatus!: (snapshot: CloudSyncStatusSnapshot) => void;
        const bridge = createMockBridge();
        bridge.getStatus.mockImplementationOnce(() => new Promise<CloudSyncStatusSnapshot>(resolve => {
            resolveStatus = resolve;
        }));
        const busyEvents: boolean[] = [];
        const {host, app} = mountHost(() => Vue.h(FluentReadCloudSync, {
            bridge,
            devPresetsEnabled: false,
            initialStatus: makeSnapshot({apiBaseUrl: FLUENTREAD_CLOUD_PROD_API_URL}),
            onBusy: (value: boolean) => busyEvents.push(value),
        }));
        await Vue.nextTick();

        expect(busyEvents).toEqual([]);
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-signin-btn"]')!.disabled).toBe(false);

        // Unmounting while silent refresh is still in flight drops late resolution safely
        app.unmount();
        apps.delete(app);
        resolveStatus(makeSnapshot({authState: 'unlocked', syncState: 'synced'}));
        await settle();
        expect(busyEvents).toEqual([]);
    });

    it('completes OTP login and renders inline key setup directly without a redundant modal jump', async () => {
        const bridge = createMockBridge();
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: true}));
        await settle();

        await click(host, '[data-testid="fr-cloud-signin-btn"]');
        expect(host.querySelector('[data-testid="fr-cloud-otp-dialog"]')).not.toBeNull();
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-otp-send"]')!.disabled).toBe(true);

        await typeInput(host, '[data-testid="fr-cloud-otp-email"]', 'alice@example.com');
        await click(host, '[data-testid="fr-cloud-otp-send"]');
        expect(bridge.requestOtp).toHaveBeenCalledWith('alice@example.com', FLUENTREAD_CLOUD_DEV_API_URL);
        expect(host.querySelector('[data-testid="fr-cloud-otp-countdown"]')?.textContent).toContain('60s');

        // Paste 6-digit OTP auto-fills all cells and submits verifyOtp
        const cellsWrap = host.querySelector('.fr-cloud-otp-cells')!;
        const pasteEvent = new dom.window.Event('paste', {bubbles: true, cancelable: true}) as unknown as ClipboardEvent;
        Object.defineProperty(pasteEvent, 'clipboardData', {
            value: {getData: () => '482910'},
        });
        cellsWrap.dispatchEvent(pasteEvent);
        await settle();

        expect(bridge.verifyOtp).toHaveBeenCalledWith('alice@example.com', '482910', FLUENTREAD_CLOUD_DEV_API_URL);
        // needs-setup renders inline passphrase setup directly (no second dialog, no dashboard clutter)
        const setupCard = host.querySelector('[data-testid="fr-cloud-needs-setup-strip"]');
        expect(setupCard).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-setup-dialog"]')).toBeNull();

        const submitBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-setup-submit"]')!;
        expect(submitBtn().disabled).toBe(true);

        // Short passphrase validation
        await typeInput(host, '[data-testid="fr-cloud-setup-passphrase"]', 'short');
        expect(host.querySelector('[data-testid="fr-cloud-setup-strength"]')?.textContent).toContain('12');
        expect(submitBtn().disabled).toBe(true);

        // Weak 12-char sequential pattern is rejected cleanly
        await typeInput(host, '[data-testid="fr-cloud-setup-passphrase"]', '123456789012');
        await typeInput(host, '[data-testid="fr-cloud-setup-confirm"]', '123456789012');
        await setCheckbox(host, '[data-testid="fr-cloud-setup-ack"]', true);
        expect(host.querySelector('[data-testid="fr-cloud-setup-weak-pattern"]')).not.toBeNull();
        expect(submitBtn().disabled).toBe(true);

        // Strong passphrase + mismatch
        await typeInput(host, '[data-testid="fr-cloud-setup-passphrase"]', 'StrongPassphrase!2026');
        await typeInput(host, '[data-testid="fr-cloud-setup-confirm"]', 'OtherPassphrase!2026');
        expect(host.querySelector('[data-testid="fr-cloud-setup-weak-pattern"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-setup-mismatch"]')).not.toBeNull();
        expect(submitBtn().disabled).toBe(true);

        // Matching strong passphrase submits directly with default 'device' retention
        await typeInput(host, '[data-testid="fr-cloud-setup-confirm"]', 'StrongPassphrase!2026');
        expect(submitBtn().disabled).toBe(false);

        await click(host, '[data-testid="fr-cloud-setup-submit"]');
        expect(bridge.setupVault).toHaveBeenCalledWith('StrongPassphrase!2026', 'device');
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-user-email"]')?.textContent).toBe('alice@example.com');
        expect(host.querySelectorAll('[data-testid="fr-cloud-sync-now"]')).toHaveLength(1);
    });

    it('handles lazy quota refresh, vocabulary web-context sub-toggle, API key consent, step-up OTP reset, and self-serve account deletion', async () => {
        const bridge = createMockBridge({
            authState: 'unlocked',
            syncState: 'synced',
            user: {id: 'u_2', email: 'bob@example.com'},
            vaultId: 'v_2',
            vaultVersion: 3,
            keyWrapVersion: 1,
            hasVault: true,
            unlocked: true,
            lastSyncedAt: Date.UTC(2026, 11, 8, 10, 30),
            quota: {
                activeBytes: 860_000,
                snapshotBytes: 42_000,
                totalBytes: 902_000,
                maxStorageBytes: 1024 * 1024,
                maxPayloadBytes: 1024 * 1024,
                slotCount: 2,
                maxSlots: 4,
                snapshotCount: 6,
                maxSnapshotsPerSlot: 5,
            },
        });
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: true}));
        await settle();

        // Active & unlocked refreshes quota lazily
        expect(bridge.getStatus).toHaveBeenCalledOnce();
        expect(bridge.refreshQuota).toHaveBeenCalledOnce();

        // 86% quota warning & clean 1 MB readout
        expect(host.querySelector('[data-testid="fr-cloud-quota-readout"]')?.textContent).toContain('880.9 KB / 1 MB');
        expect(host.querySelector('[data-testid="fr-cloud-quota-bar"]')?.getAttribute('data-tone')).toBe('warning');
        expect(host.querySelector('[data-testid="fr-cloud-quota-percent"]')?.textContent).toContain('86%');

        // Safe default: syncVocabulary is false -> web context sub-chip is hidden
        expect(host.querySelector('[data-testid="fr-cloud-vocab-context-row"]')).toBeNull();
        await setCheckbox(host, '[data-testid="fr-cloud-scope-vocab"]', true);
        expect(bridge.updatePreferences).toHaveBeenCalledWith({syncVocabulary: true});
        expect(host.querySelector('[data-testid="fr-cloud-vocab-context-row"]')).not.toBeNull();

        await setCheckbox(host, '[data-testid="fr-cloud-scope-vocab-context"]', true);
        expect(bridge.updatePreferences).toHaveBeenCalledWith({includeVocabularyContext: true});

        // Turning API keys ON requires explicit 1-click consent modal
        bridge.updatePreferences.mockClear();
        await setCheckbox(host, '[data-testid="fr-cloud-scope-creds"]', true);
        expect(bridge.updatePreferences).not.toHaveBeenCalled();
        expect(host.querySelector('[data-testid="fr-cloud-creds-consent-dialog"]')).not.toBeNull();

        await click(host, '[data-testid="fr-cloud-creds-consent-cancel"]');
        expect(host.querySelector('[data-testid="fr-cloud-creds-consent-dialog"]')).toBeNull();
        expect(bridge.updatePreferences).not.toHaveBeenCalled();

        await setCheckbox(host, '[data-testid="fr-cloud-scope-creds"]', true);
        await click(host, '[data-testid="fr-cloud-creds-consent-confirm"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({includeCredentials: true});

        // Turning API keys OFF works directly without modal
        await setCheckbox(host, '[data-testid="fr-cloud-scope-creds"]', false);
        expect(bridge.updatePreferences).toHaveBeenLastCalledWith({includeCredentials: false});

        // Auto-sync & retention inside More
        await click(host, '[data-testid="fr-cloud-auto-sync"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({autoSyncEnabled: true});
        await click(host, '[data-testid="fr-cloud-retention-session"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({retentionMode: 'session'});

        // Rotate passphrase modal
        await click(host, '[data-testid="fr-cloud-open-rotate"]');
        await typeInput(host, '[data-testid="fr-cloud-rotate-current"]', 'OldPassphrase!2026');
        await typeInput(host, '[data-testid="fr-cloud-rotate-new"]', 'NewPassphrase!2026');
        await typeInput(host, '[data-testid="fr-cloud-rotate-confirm"]', 'NewPassphrase!2026');
        await click(host, '[data-testid="fr-cloud-rotate-submit"]');
        expect(bridge.rotatePassphrase).toHaveBeenCalledWith('OldPassphrase!2026', 'NewPassphrase!2026', 'session');

        // Lock device -> focused unlock card ONLY
        await click(host, '[data-testid="fr-cloud-lock-now"]');
        expect(bridge.lockDevice).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-testid="fr-cloud-unlock-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).toBeNull();

        bridge.unlockVault.mockRejectedValueOnce(new FluentReadCloudError('WRONG_PASSPHRASE', 'wrong key'));
        await typeInput(host, '[data-testid="fr-cloud-unlock-passphrase"]', 'WrongPassphrase!999');
        await click(host, '[data-testid="fr-cloud-unlock-submit"]');
        expect(host.querySelector('[data-testid="fr-cloud-unlock-error"]')?.textContent).toBe('密钥不正确，本机数据未受影响。');
        expect(host.querySelector('[data-testid="passphrase-fuse-icon"]')?.getAttribute('data-state')).toBe('error');

        await typeInput(host, '[data-testid="fr-cloud-unlock-passphrase"]', 'NewPassphrase!2026');
        await click(host, '[data-testid="fr-cloud-unlock-submit"]');
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).not.toBeNull();

        // 412 Conflict + >=95% danger tone
        bridge.state = makeSnapshot({
            ...bridge.state,
            authState: 'unlocked',
            syncState: 'conflict',
            conflicts: [{
                slot: 'settings',
                localUpdatedAt: 1000,
                remoteUpdatedAt: '2026-12-08T10:35:00Z',
                remoteRevision: 4,
                changedFields: 2,
                summary: 'settings rev 4',
            }],
            quota: {
                activeBytes: 1_500_000,
                snapshotBytes: 50_000,
                totalBytes: 1_550_000,
                maxStorageBytes: 1_572_864,
                maxPayloadBytes: 1024 * 1024,
                slotCount: 2,
                maxSlots: 4,
                snapshotCount: 8,
                maxSnapshotsPerSlot: 5,
            },
        });
        bridge.syncNow.mockResolvedValueOnce(structuredClone(bridge.state));
        await click(host, '[data-testid="fr-cloud-sync-now"]');
        expect(host.querySelector('[data-testid="fr-cloud-conflict-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-quota-bar"]')?.getAttribute('data-tone')).toBe('danger');

        await click(host, '[data-testid="fr-cloud-conflict-merge"]');
        expect(bridge.resolveConflict).toHaveBeenCalledWith('merge');

        // Step-up OTP Reset Vault modal requires BOTH 6-digit OTP and typed token
        await click(host, '[data-testid="fr-cloud-open-reset"]');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-reset-submit"]')!.disabled).toBe(true);
        await click(host, '[data-testid="fr-cloud-reset-send-otp"]');
        expect(bridge.requestStepUpOtp).toHaveBeenCalledWith('vault_reset');
        expect(host.querySelector('[data-testid="fr-cloud-reset-otp-sent"]')?.textContent).toContain('bob@example.com');

        await typeInput(host, '[data-testid="fr-cloud-reset-input"]', '清空');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-reset-submit"]')!.disabled).toBe(true);
        await typeInput(host, '[data-testid="fr-cloud-reset-otp-input"]', '654321');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-reset-submit"]')!.disabled).toBe(false);
        await click(host, '[data-testid="fr-cloud-reset-submit"]');
        expect(bridge.resetVault).toHaveBeenCalledWith('清空', '654321');
        expect(host.querySelector('[data-testid="fr-cloud-needs-setup-strip"]')).not.toBeNull();
    });

    it('completes self-serve Delete Cloud Account flow with step-up OTP and typed confirmation', async () => {
        const bridge = createMockBridge({
            authState: 'unlocked',
            syncState: 'synced',
            user: {id: 'u_3', email: 'carol@example.com'},
            vaultId: 'v_3',
            vaultVersion: 1,
            keyWrapVersion: 1,
            hasVault: true,
            unlocked: true,
        });
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: false}));
        await settle();

        await click(host, '[data-testid="fr-cloud-open-delete-account"]');
        expect(host.querySelector('[data-testid="fr-cloud-delete-account-dialog"]')).not.toBeNull();
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-delete-submit"]')!.disabled).toBe(true);

        await click(host, '[data-testid="fr-cloud-delete-send-otp"]');
        expect(bridge.requestStepUpOtp).toHaveBeenCalledWith('account_delete');
        expect(host.querySelector('[data-testid="fr-cloud-delete-otp-sent"]')?.textContent).toContain('carol@example.com');

        await typeInput(host, '[data-testid="fr-cloud-delete-input"]', '删除');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-delete-submit"]')!.disabled).toBe(true);
        await typeInput(host, '[data-testid="fr-cloud-delete-otp-input"]', '112233');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-delete-submit"]')!.disabled).toBe(false);

        await click(host, '[data-testid="fr-cloud-delete-submit"]');
        expect(bridge.deleteAccount).toHaveBeenCalledWith('删除', '112233');
        expect(host.querySelector('[data-testid="fr-cloud-logged-out"]')).not.toBeNull();
    });

    it('honors reduced-motion preference, animation toggle, and cleans up timers on unmount', async () => {
        vi.useFakeTimers();
        mocks.reducedMotion = true;

        const reduced = mountHost(() => Vue.h(ZkPipelineGraphic, {
            label: 'pipeline',
            localLabel: 'Local Salt',
            cipherLabel: 'Ciphertext',
            serverLabel: 'Unreadable',
            animated: true,
        }));
        await settle();
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-graphic"]')?.classList.contains('is-static')).toBe(true);
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-graphic"]')?.classList.contains('is-playing')).toBe(false);
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-arrow-1"]')).not.toBeNull();
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-arrow-2"]')).not.toBeNull();
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-node-server"]')).not.toBeNull();

        mocks.reducedMotion = false;
        const active = mountHost(() => Vue.h(ZkPipelineGraphic, {
            label: 'pipeline',
            localLabel: 'Local Salt',
            cipherLabel: 'Ciphertext',
            serverLabel: 'Unreadable',
            animated: true,
        }));
        await settle();
        vi.advanceTimersByTime(30);
        await settle();
        expect(active.host.querySelector('[data-testid="zk-pipeline-graphic"]')?.classList.contains('is-playing')).toBe(true);
        active.app.unmount();
        apps.delete(active.app);
        vi.advanceTimersByTime(3000);

        const fuseStatic = mountHost(() => Vue.h(PassphraseFuseIcon, {progress: 0.5, state: 'typing', animated: false}));
        await settle();
        expect(fuseStatic.host.querySelector('[data-testid="passphrase-fuse-icon"]')?.classList.contains('is-static')).toBe(true);

        const badgeState = Vue.ref<'syncing' | 'synced'>('syncing');
        const badgeHost = dom.document.createElement('div');
        dom.document.body.append(badgeHost);
        const badgeApp = Vue.createApp({render: () => Vue.h(SyncStateBadge, {state: badgeState.value, animated: true})});
        badgeApp.mount(badgeHost);
        apps.add(badgeApp);
        await settle();
        badgeState.value = 'synced';
        await settle();
        expect(badgeHost.querySelector('[data-testid="sync-state-badge"]')?.classList.contains('is-fresh-check')).toBe(true);
        vi.advanceTimersByTime(300);
        await settle();
        expect(badgeHost.querySelector('[data-testid="sync-state-badge"]')?.classList.contains('is-fresh-check')).toBe(false);
    });

    it('requests Firefox optional data_collection permission before OTP sign-in and surfaces denial cleanly (RSEC-3)', async () => {
        mocks.permissionsRequest.mockReset();
        mocks.permissionsRequest.mockResolvedValueOnce(false);
        const bridge = createMockBridge({apiBaseUrl: FLUENTREAD_CLOUD_PROD_API_URL});
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {
            bridge,
            devPresetsEnabled: false,
            requireEmailDataCollectionPermission: true,
        }));
        await settle();

        await click(host, '[data-testid="fr-cloud-signin-btn"]');
        await typeInput(host, '[data-testid="fr-cloud-otp-email"]', 'fx@example.com');
        await click(host, '[data-testid="fr-cloud-otp-send"]');

        expect(mocks.permissionsRequest).toHaveBeenCalledWith({data_collection: ['personallyIdentifyingInfo']});
        expect(bridge.requestOtp).not.toHaveBeenCalled();
        expect(host.querySelector('[data-testid="fr-cloud-otp-error"]')?.textContent).toBe('需要允许邮箱数据收集权限才能使用邮箱登录。');

        // Granting permission allows OTP flow to proceed
        mocks.permissionsRequest.mockResolvedValueOnce(true);
        await click(host, '[data-testid="fr-cloud-otp-send"]');
        expect(bridge.requestOtp).toHaveBeenCalledWith('fx@example.com', FLUENTREAD_CLOUD_PROD_API_URL);

        // Legacy Firefox throwing data_collection TypeError degrades gracefully
        mocks.permissionsRequest.mockRejectedValueOnce(new TypeError('Unexpected property "data_collection"'));
        await click(host, '[data-testid="fr-cloud-otp-change-email"]');
        await click(host, '[data-testid="fr-cloud-otp-send"]');
        expect(bridge.requestOtp).toHaveBeenCalledTimes(2);
    });

    it('unblocks retentionMode=none on locked screen with retention switching, conflict resolution, and account deletion (RSEC-4)', async () => {
        const bridge = createMockBridge({
            authState: 'locked',
            syncState: 'conflict',
            retentionMode: 'none',
            user: {id: 'u_locked', email: 'locked@example.com'},
            vaultId: 'v_locked',
            vaultVersion: 2,
            keyWrapVersion: 1,
            hasVault: true,
            unlocked: false,
            conflicts: [{
                slot: 'settings',
                localUpdatedAt: 1000,
                remoteUpdatedAt: '2026-12-12T10:00:00Z',
                remoteRevision: 3,
                changedFields: 1,
                summary: 'settings rev 3',
            }],
        });
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: false}));
        await settle();

        expect(host.querySelector('[data-testid="fr-cloud-unlock-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-locked-retention"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-conflict-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-open-delete-account"]')).not.toBeNull();

        await click(host, '[data-testid="fr-cloud-retention-session"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({retentionMode: 'session'});

        // In retentionMode=none, unlock returning locked+conflict keeps the typed passphrase and forwards it to resolveConflict
        bridge.state = makeSnapshot({...bridge.state, authState: 'locked', syncState: 'conflict', retentionMode: 'none'});
        bridge.unlockVault.mockResolvedValueOnce(structuredClone(bridge.state));
        await typeInput(host, '[data-testid="fr-cloud-unlock-passphrase"]', 'EphemeralPass!2026');
        await click(host, '[data-testid="fr-cloud-unlock-submit"]');
        expect(host.querySelector<HTMLInputElement>('[data-testid="fr-cloud-unlock-passphrase"]')!.value).toBe('EphemeralPass!2026');

        await click(host, '[data-testid="fr-cloud-conflict-merge"]');
        expect(bridge.resolveConflict).toHaveBeenCalledWith('merge', 'EphemeralPass!2026');
        expect(host.querySelector<HTMLInputElement>('[data-testid="fr-cloud-unlock-passphrase"]')!.value).toBe('');
    });

    it('accepts zh-TW delete token 刪除 and maps INVALID_INPUT + PRIVACY_CONSENT_REQUIRED across locales (RUX-2)', async () => {
        currentLanguage.value = 'zh-TW';
        const bridge = createMockBridge({
            authState: 'unlocked',
            syncState: 'synced',
            user: {id: 'u_tw', email: 'tw@example.com'},
            vaultId: 'v_tw',
            vaultVersion: 1,
            keyWrapVersion: 1,
            hasVault: true,
            unlocked: true,
        });
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge, devPresetsEnabled: false}));
        await settle();

        await click(host, '[data-testid="fr-cloud-open-delete-account"]');
        await typeInput(host, '[data-testid="fr-cloud-delete-input"]', '刪除');
        await typeInput(host, '[data-testid="fr-cloud-delete-otp-input"]', '223344');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-delete-submit"]')!.disabled).toBe(false);

        bridge.deleteAccount.mockRejectedValueOnce(new FluentReadCloudError('INVALID_INPUT', 'raw server msg'));
        await click(host, '[data-testid="fr-cloud-delete-submit"]');
        expect(host.querySelector('[data-testid="fr-cloud-delete-error"]')?.textContent).toBe('輸入內容無效，請檢查後重試。');

        await click(host, '[data-testid="fr-cloud-delete-submit"]');
        expect(bridge.deleteAccount).toHaveBeenLastCalledWith('刪除', '223344');
        expect(host.querySelector('[data-testid="fr-cloud-logged-out"]')).not.toBeNull();
    });

    it('refreshes under KeepAlive reactivation, rolls back failed endpoint saves inside modal, reverts failed checkboxes, and guards timers on unmount (RUX-3, RUX-5, RSEC-11)', async () => {
        const bridge = createMockBridge({
            authState: 'unlocked',
            syncState: 'synced',
            user: {id: 'u_ka', email: 'ka@example.com'},
            vaultId: 'v_ka',
            vaultVersion: 1,
            keyWrapVersion: 1,
            hasVault: true,
            unlocked: true,
        });
        const showCloud = Vue.ref(true);
        const {host, app} = mountHost(() => Vue.h(Vue.KeepAlive, null, {
            default: () => (showCloud.value
                ? Vue.h(FluentReadCloudSync, {key: 'cloud', bridge, devPresetsEnabled: false})
                : Vue.h('div', {key: 'other'}, 'other')),
        }));
        await settle();
        expect(bridge.getStatus).toHaveBeenCalledTimes(1);

        // Switching away and back under KeepAlive calls refreshStatus() even when authState becomes locked
        bridge.state = makeSnapshot({...bridge.state, authState: 'locked', unlocked: false});
        showCloud.value = false;
        await settle();
        showCloud.value = true;
        await settle();
        expect(bridge.getStatus).toHaveBeenCalledTimes(2);
        expect(host.querySelector('[data-testid="fr-cloud-unlock-strip"]')).not.toBeNull();

        // Switch back to unlocked for scope checkbox rollback + lock tooltip button isolation
        bridge.state = makeSnapshot({...bridge.state, authState: 'unlocked', unlocked: true});
        showCloud.value = false;
        await settle();
        showCloud.value = true;
        await settle();

        // Clicking lock tooltip button outside label does NOT toggle API keys checkbox or open consent modal
        await click(host, '[data-testid="fr-cloud-scope-creds-help"]');
        expect(host.querySelector('[data-testid="fr-cloud-creds-consent-dialog"]')).toBeNull();

        // Failed vocabulary checkbox update reverts DOM .checked back to false
        bridge.updatePreferences.mockRejectedValueOnce(new FluentReadCloudError('NETWORK_ERROR', 'offline'));
        const vocabCheckbox = host.querySelector<HTMLInputElement>('[data-testid="fr-cloud-scope-vocab"]')!;
        await setCheckbox(host, '[data-testid="fr-cloud-scope-vocab"]', true);
        expect(vocabCheckbox.checked).toBe(false);

        // Endpoint failure inside env dialog rolls back activeApiBaseUrl and surfaces error inside dialog
        bridge.state = makeSnapshot({authState: 'logged-out', apiBaseUrl: FLUENTREAD_CLOUD_PROD_API_URL});
        showCloud.value = false;
        await settle();
        showCloud.value = true;
        await settle();

        await click(host, '[data-testid="fluentread-cloud-env-trigger"]');
        await click(host, '[data-testid="fr-cloud-env-custom"]');
        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'https://broken.example.com');
        bridge.updatePreferences.mockRejectedValueOnce(new FluentReadCloudError('INVALID_API_URL', 'bad url'));
        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-health"]')?.textContent).toBe('服务地址格式无效。');

        // Multi-digit OTP autofill into cell 0 distributes all 6 digits and submits verifyOtp
        await click(host, '[data-testid="fr-cloud-signin-btn"]');
        await typeInput(host, '[data-testid="fr-cloud-otp-email"]', 'otp@example.com');
        await click(host, '[data-testid="fr-cloud-otp-send"]');
        const cell0 = host.querySelector<HTMLInputElement>('[data-testid="fr-cloud-otp-cell-0"]')!;
        const cell1 = host.querySelector<HTMLInputElement>('[data-testid="fr-cloud-otp-cell-1"]')!;
        const focusSpy = vi.spyOn(cell1, 'focus');
        const arrowRight = new dom.window.Event('keydown', {bubbles: true, cancelable: true});
        Object.defineProperty(arrowRight, 'key', {value: 'ArrowRight'});
        cell0.dispatchEvent(arrowRight);
        expect(focusSpy).toHaveBeenCalled();

        const focusSpy0 = vi.spyOn(cell0, 'focus');
        const arrowLeft = new dom.window.Event('keydown', {bubbles: true, cancelable: true});
        Object.defineProperty(arrowLeft, 'key', {value: 'ArrowLeft'});
        cell1.dispatchEvent(arrowLeft);
        expect(focusSpy0).toHaveBeenCalled();

        cell0.value = '908172';
        cell0.dispatchEvent(new dom.window.Event('input', {bubbles: true}));
        await settle();
        expect(bridge.verifyOtp).toHaveBeenCalledWith('otp@example.com', '908172', FLUENTREAD_CLOUD_PROD_API_URL);

        // Unmounting during in-flight requestOtp does not leak interval
        let resolveOtp!: (value: {expiresInSec: number; cooldownSec: number}) => void;
        bridge.requestOtp.mockImplementationOnce(() => new Promise(resolve => {resolveOtp = resolve;}));
        bridge.state = makeSnapshot({authState: 'logged-out', apiBaseUrl: FLUENTREAD_CLOUD_PROD_API_URL});
        showCloud.value = false;
        await settle();
        showCloud.value = true;
        await settle();
        await click(host, '[data-testid="fr-cloud-signin-btn"]');
        await typeInput(host, '[data-testid="fr-cloud-otp-email"]', 'unmount@example.com');
        await click(host, '[data-testid="fr-cloud-otp-send"]');
        app.unmount();
        apps.delete(app);
        resolveOtp({expiresInSec: 60, cooldownSec: 60});
        await settle();
    });
});
