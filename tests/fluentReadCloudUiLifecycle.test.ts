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
}));

import * as Vue from 'vue';
import FluentReadCloudSync from '@/src/features/settings/ui/FluentReadCloudSync.vue';
import CloudConfigBackup from '@/src/features/settings/ui/CloudConfigBackup.vue';
import ZkPipelineGraphic from '@/src/features/settings/ui/cloud/ZkPipelineGraphic.vue';
import PassphraseFuseIcon from '@/src/features/settings/ui/cloud/PassphraseFuseIcon.vue';
import SyncStateBadge from '@/src/features/settings/ui/cloud/SyncStateBadge.vue';
import {
    FLUENTREAD_CLOUD_DEV_API_URL,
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
            sendMessage: vi.fn(async () => ({success: true, data: makeSnapshot()})),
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
            autoSyncEnabled: true,
            autoSyncIntervalMinutes: 15,
            includeCredentials: false,
            syncVocabulary: true,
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
    checkHealth: ReturnType<typeof vi.fn>;
    requestOtp: ReturnType<typeof vi.fn>;
    verifyOtp: ReturnType<typeof vi.fn>;
    logout: ReturnType<typeof vi.fn>;
    setupVault: ReturnType<typeof vi.fn>;
    unlockVault: ReturnType<typeof vi.fn>;
    syncNow: ReturnType<typeof vi.fn>;
    resolveConflict: ReturnType<typeof vi.fn>;
    rotatePassphrase: ReturnType<typeof vi.fn>;
    resetVault: ReturnType<typeof vi.fn>;
    lockDevice: ReturnType<typeof vi.fn>;
    updatePreferences: ReturnType<typeof vi.fn>;
} {
    const state = makeSnapshot(initial);
    const bridge = {
        state,
        getStatus: vi.fn(async () => structuredClone(bridge.state)),
        checkHealth: vi.fn(async () => ({ok: true, env: 'development'})),
        requestOtp: vi.fn(async () => ({expiresInSec: 60})),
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
                    maxStorageBytes: 10 * 1024 * 1024,
                    maxPayloadBytes: 2_621_440,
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
    it('keeps identical key sets and placeholder parameters across all 8 locales and formats parameters with fallback', () => {
        const baseKeys = Object.keys(fluentReadCloudChineseMessages).sort();
        expect(baseKeys.length).toBeGreaterThan(80);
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
        expect(formatFluentReadCloudMessage('provider.name', 'zh-CN')).toBe('FluentRead 云');
        expect(formatFluentReadCloudMessage('provider.shortName', 'zh-CN')).toBe('官方云');
        expect(formatFluentReadCloudMessage('provider.name', 'en-US')).toBe('FluentRead Cloud');
        expect(formatFluentReadCloudMessage('provider.shortName', 'en-US')).toBe('Cloud');
        expect(formatFluentReadCloudMessage('otp.resendIn', 'en-US', {seconds: 45})).toBe('45s');
        expect(formatFluentReadCloudMessage('otp.resendIn', 'en-US', {})).toBe('{seconds}s');
        expect(formatFluentReadCloudMessage('otp.codeSent', 'unknown' as UiLanguage, {email: 'a@b.c'})).toBe('已发至 a@b.c');
    });
});

describe('CloudConfigBackup provider switcher integration', () => {
    it('renders concise FluentRead Cloud tile label with full tooltip, persists choice, updates privacy shield, and locks switching when busy', async () => {
        const {host} = mountHost(() => Vue.h(CloudConfigBackup));
        await settle();

        expect(host.querySelector('[data-testid="cloud-provider-grid"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-method-fluentread-cloud"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-method-google-drive"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-method-webdav"]')).not.toBeNull();
        // Tile displays concise label while hover tooltip preserves full brand name
        expect(host.querySelector('[data-provider="fluentread-cloud"] .cloud-provider-title')?.textContent).toBe('官方云');
        expect(host.querySelector('[data-testid="cloud-provider-tooltip-fluentread-cloud"]')?.textContent).toContain('FluentRead 云');
        // Preserves existing default for Google Drive browser tests
        expect(host.querySelector('[data-testid="google-drive-stub"]')).not.toBeNull();

        const selectProvider = async (id: string) => {
            const radio = host.querySelector<HTMLInputElement>(`[data-testid="cloud-method-${id}"]`);
            expect(radio, id).not.toBeNull();
            expect(radio!.disabled, `${id} disabled`).toBe(false);
            radio!.checked = true;
            radio!.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
            await settle();
        };

        await selectProvider('webdav');
        expect(host.querySelector('[data-testid="webdav-stub"]')).not.toBeNull();
        expect(storage.get('fluentread-cloud-backup-method')).toBe('webdav');

        await selectProvider('fluentread-cloud');
        expect(host.querySelector('[data-testid="fluentread-cloud-sync"]')).not.toBeNull();
        expect(storage.get('fluentread-cloud-backup-method')).toBe('fluentread-cloud');
        expect(host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent).toContain('仅你掌握加密密钥');

        // Switching back to Google Drive and emitting busy locks provider switch radios
        await selectProvider('google-drive');
        await click(host, '[data-testid="google-drive-stub-busy"]');
        expect(host.querySelector<HTMLInputElement>('[data-testid="cloud-method-fluentread-cloud"]')!.disabled).toBe(true);
        expect(host.querySelector<HTMLInputElement>('[data-testid="cloud-method-webdav"]')!.disabled).toBe(true);
    });
});

describe('FluentReadCloudSync UI lifecycle', () => {
    it('renders ultra-clean logged-out view and opens dev/test/custom endpoint dialog only via gear trigger', async () => {
        const bridge = createMockBridge();
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge}));
        await settle();

        expect(host.querySelector('[data-testid="fr-cloud-logged-out"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="zk-pipeline-graphic"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="zk-pipeline-graphic"]')?.textContent).toContain('本地加盐');
        expect(host.querySelector('[data-testid="fr-cloud-quota-chip"]')?.textContent).toContain('10 MB');
        // No bulky inline endpoint disclosure on the logged-out surface
        expect(host.querySelector('[data-testid="fr-cloud-env-disclosure"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-env-dialog"]')).toBeNull();

        await click(host, '[data-testid="fluentread-cloud-env-trigger"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-dialog"]')).not.toBeNull();

        await click(host, '[data-testid="fr-cloud-env-test"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({apiBaseUrl: FLUENTREAD_CLOUD_TEST_API_URL});

        await click(host, '[data-testid="fr-cloud-env-custom"]');
        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'not-a-url');
        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(host.querySelector('[data-testid="fr-cloud-env-health"]')?.textContent).toContain('http');

        await typeInput(host, '[data-testid="fr-cloud-env-custom-input"]', 'https://sync.fluentread.example/');
        await click(host, '[data-testid="fr-cloud-env-apply"]');
        expect(bridge.updatePreferences).toHaveBeenLastCalledWith({apiBaseUrl: 'https://sync.fluentread.example'});

        await click(host, '[data-testid="fr-cloud-env-check"]');
        expect(bridge.checkHealth).toHaveBeenCalledWith('https://sync.fluentread.example');
        expect(host.querySelector('[data-testid="fr-cloud-env-health"]')?.textContent).toContain('development');
    });

    it('completes OTP login, hides ghost dashboard in needs-setup state, and sets up key without redundant callouts or retention quiz', async () => {
        const bridge = createMockBridge();
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge}));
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
        // Product logic fix: needs-setup hides all ghost dashboard rows
        expect(host.querySelector('[data-testid="fr-cloud-needs-setup-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-auto-sync"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-quota-bar"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-advanced"]')).toBeNull();

        // Automatically opens streamlined first-time encryption key setup dialog
        const setupDialog = host.querySelector('[data-testid="fr-cloud-setup-dialog"]');
        expect(setupDialog).not.toBeNull();
        // No redundant yellow warning callout and no 3-way retention quiz in first-time setup
        expect(setupDialog!.querySelector('.fr-cloud-callout.is-warning')).toBeNull();
        expect(setupDialog!.querySelector('[data-testid="fr-cloud-retention-device"]')).toBeNull();

        const submitBtn = () => host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-setup-submit"]')!;
        expect(submitBtn().disabled).toBe(true);

        // Short passphrase validation
        await typeInput(host, '[data-testid="fr-cloud-setup-passphrase"]', 'short');
        expect(host.querySelector('[data-testid="fr-cloud-setup-strength"]')?.textContent).toContain('12');
        expect(submitBtn().disabled).toBe(true);

        // Valid passphrase + mismatch
        await typeInput(host, '[data-testid="fr-cloud-setup-passphrase"]', 'StrongPassphrase!2026');
        await typeInput(host, '[data-testid="fr-cloud-setup-confirm"]', 'OtherPassphrase!2026');
        expect(host.querySelector('[data-testid="fr-cloud-setup-mismatch"]')).not.toBeNull();
        expect(submitBtn().disabled).toBe(true);

        // Matching passphrase still requires unrecoverable ack checkbox
        await typeInput(host, '[data-testid="fr-cloud-setup-confirm"]', 'StrongPassphrase!2026');
        expect(host.querySelector('[data-testid="fr-cloud-setup-mismatch"]')).toBeNull();
        expect(submitBtn().disabled).toBe(true);

        await setCheckbox(host, '[data-testid="fr-cloud-setup-ack"]', true);
        expect(submitBtn().disabled).toBe(false);

        await click(host, '[data-testid="fr-cloud-setup-submit"]');
        // Silently defaults retention to 'device'
        expect(bridge.setupVault).toHaveBeenCalledWith('StrongPassphrase!2026', 'device');
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-user-email"]')?.textContent).toBe('alice@example.com');
        expect(host.querySelector('[data-testid="fr-cloud-e2ee-shield"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-lock-chip"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-quota-bar"]')?.getAttribute('data-tone')).toBe('normal');
        // Below 80% quota: no noisy inline warning percentage; snapshot count stays in tooltip
        expect(host.querySelector('[data-testid="fr-cloud-quota-percent"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-quota-readout"]')?.textContent).toContain('640.0 KB / 10 MB');
        expect(host.querySelector('[data-testid="fr-cloud-quota-readout"]')?.textContent).not.toContain('快照');
        // Only a single sync button exists (in Row 1 Hero, no duplicate bottom footer)
        expect(host.querySelectorAll('[data-testid="fr-cloud-sync-now"]')).toHaveLength(1);
        // Collapsed More disclosure has zero subtitle
        expect(host.querySelector('[data-testid="fr-cloud-advanced"] .settings-disclosure-copy small')).toBeNull();
    });

    it('renders compact unlocked dashboard, hides dashboard on lock, and handles wrong-key, conflict, quota warning/danger, rotation, and reset', async () => {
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
                activeBytes: 8_200_000,
                snapshotBytes: 400_000,
                totalBytes: 8_600_000,
                maxStorageBytes: 10_000_000,
                maxPayloadBytes: 2_621_440,
                slotCount: 2,
                maxSlots: 4,
                snapshotCount: 6,
                maxSnapshotsPerSlot: 5,
            },
        });
        const {host} = mountHost(() => Vue.h(FluentReadCloudSync, {bridge}));
        await settle();

        // 86% quota shows amber warning tone and inline alert percentage
        expect(host.querySelector('[data-testid="fr-cloud-quota-bar"]')?.getAttribute('data-tone')).toBe('warning');
        expect(host.querySelector('[data-testid="fr-cloud-quota-percent"]')?.textContent).toContain('86%');

        // Auto-sync and scope checkboxes
        await click(host, '[data-testid="fr-cloud-auto-sync"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({autoSyncEnabled: false});
        await setCheckbox(host, '[data-testid="fr-cloud-scope-creds"]', true);
        expect(bridge.updatePreferences).toHaveBeenCalledWith({includeCredentials: true});

        // Retention & endpoint check inside More disclosure
        await click(host, '[data-testid="fr-cloud-retention-session"]');
        expect(bridge.updatePreferences).toHaveBeenCalledWith({retentionMode: 'session'});
        await click(host, '[data-testid="fr-cloud-adv-env-check"]');
        expect(bridge.checkHealth).toHaveBeenCalled();

        // Rotate passphrase modal
        await click(host, '[data-testid="fr-cloud-open-rotate"]');
        await typeInput(host, '[data-testid="fr-cloud-rotate-current"]', 'OldPassphrase!2026');
        await typeInput(host, '[data-testid="fr-cloud-rotate-new"]', 'NewPassphrase!2026');
        await typeInput(host, '[data-testid="fr-cloud-rotate-confirm"]', 'NewPassphrase!2026');
        await click(host, '[data-testid="fr-cloud-rotate-submit"]');
        expect(bridge.rotatePassphrase).toHaveBeenCalledWith('OldPassphrase!2026', 'NewPassphrase!2026', 'session');

        // Lock device -> focused unlock card ONLY (hides dimmed dashboard rows below!)
        await click(host, '[data-testid="fr-cloud-lock-now"]');
        expect(bridge.lockDevice).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-testid="fr-cloud-unlock-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-auto-sync"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-quota-bar"]')).toBeNull();

        bridge.unlockVault.mockRejectedValueOnce(new FluentReadCloudError('WRONG_PASSPHRASE', 'wrong key'));
        await typeInput(host, '[data-testid="fr-cloud-unlock-passphrase"]', 'WrongPassphrase!999');
        await click(host, '[data-testid="fr-cloud-unlock-submit"]');
        expect(host.querySelector('[data-testid="fr-cloud-unlock-error"]')?.textContent).toBe('密钥不正确，本机数据未受影响。');
        expect(host.querySelector('[data-testid="passphrase-fuse-icon"]')?.getAttribute('data-state')).toBe('error');

        await typeInput(host, '[data-testid="fr-cloud-unlock-passphrase"]', 'NewPassphrase!2026');
        await click(host, '[data-testid="fr-cloud-unlock-submit"]');
        expect(host.querySelector('[data-testid="fr-cloud-unlock-strip"]')).toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).not.toBeNull();

        // 412 Conflict strip + >=95% danger tone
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
                activeBytes: 9_600_000,
                snapshotBytes: 100_000,
                totalBytes: 9_700_000,
                maxStorageBytes: 10_000_000,
                maxPayloadBytes: 2_621_440,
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
        expect(host.querySelector('[data-testid="fr-cloud-conflict-strip"]')).toBeNull();

        // 507 quota-exceeded notice
        bridge.state = makeSnapshot({...bridge.state, authState: 'unlocked', syncState: 'quota-exceeded'});
        bridge.syncNow.mockResolvedValueOnce(structuredClone(bridge.state));
        await click(host, '[data-testid="fr-cloud-sync-now"]');
        expect(host.querySelector('[data-testid="fr-cloud-quota-full"]')).not.toBeNull();

        // Lost-key reset vault modal requires typed confirmation ("清空" or "RESET") and returns to focused needs-setup card
        await click(host, '[data-testid="fr-cloud-open-reset"]');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-reset-submit"]')!.disabled).toBe(true);
        await typeInput(host, '[data-testid="fr-cloud-reset-input"]', 'wrong');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-reset-submit"]')!.disabled).toBe(true);
        await typeInput(host, '[data-testid="fr-cloud-reset-input"]', '清空');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="fr-cloud-reset-submit"]')!.disabled).toBe(false);
        await click(host, '[data-testid="fr-cloud-reset-submit"]');
        expect(bridge.resetVault).toHaveBeenCalledWith('清空');
        expect(host.querySelector('[data-testid="fr-cloud-needs-setup-strip"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="fr-cloud-dashboard"]')).toBeNull();
    });

    it('honors reduced-motion preference, animation toggle, and cleans up timers on unmount', async () => {
        vi.useFakeTimers();
        mocks.reducedMotion = true;

        const reduced = mountHost(() => Vue.h(ZkPipelineGraphic, {
            label: 'pipeline',
            localLabel: 'Local Salt',
            cipherLabel: 'Ciphertext',
            serverLabel: 'Blind Cloud',
            animated: true,
        }));
        await settle();
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-graphic"]')?.classList.contains('is-static')).toBe(true);
        expect(reduced.host.querySelector('[data-testid="zk-pipeline-graphic"]')?.classList.contains('is-playing')).toBe(false);

        mocks.reducedMotion = false;
        const active = mountHost(() => Vue.h(ZkPipelineGraphic, {
            label: 'pipeline',
            localLabel: 'Local Salt',
            cipherLabel: 'Ciphertext',
            serverLabel: 'Blind Cloud',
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
});
