import './helpers/vueDomFixture';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {App} from 'vue';
import type {DriveSyncPreview, DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import type {CloudPassphraseStatus} from '@/src/services/config/cloudPassphraseStore';
import type {CloudAutoSyncStatus} from '@/src/services/config/cloudAutoSync';
import type {BrowserSyncQuotaStatus} from '@/src/services/config/browserSyncClient';
import type {GitHubGistConnectionSummary} from '@/src/services/config/githubGistSyncClient';

const dom = await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window, document} = parseHTML('<html><body></body></html>');
    for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'CustomEvent']) {
        Object.defineProperty(globalThis, name, {configurable: true, writable: true, value: (window as unknown as Record<string, unknown>)[name]});
    }
    return {window, document};
});

const mocks = vi.hoisted(() => ({
    success: vi.fn(),
    confirm: vi.fn(async (..._args: unknown[]) => 'confirm'),
    send: vi.fn(),
    errors: [] as unknown[],
    onedriveStatus: vi.fn(),
    dropboxStatus: vi.fn(),
    browserSyncStatus: vi.fn(),
    browserSyncQuota: vi.fn(),
    browserSyncPrepare: vi.fn(),
    browserSyncCommit: vi.fn(),
    browserSyncAutoSync: vi.fn(),
    gistStatus: vi.fn(),
    gistGetConnection: vi.fn(),
    gistTestConnection: vi.fn(),
    gistSaveConnection: vi.fn(),
    gistClearConnection: vi.fn(),
    gistPrepare: vi.fn(),
    gistCancel: vi.fn(async (..._args: unknown[]) => undefined),
    gistAutoSync: vi.fn(),
}));

import * as Vue from 'vue';
import CloudConfigBackup from '@/src/features/settings/ui/CloudConfigBackup.vue';
import GoogleDriveSync from '@/src/features/settings/ui/GoogleDriveSync.vue';
import WebDavBackup from '@/src/features/settings/ui/WebDavBackup.vue';
import OneDriveSync from '@/src/features/settings/ui/OneDriveSync.vue';
import DropboxSync from '@/src/features/settings/ui/DropboxSync.vue';
import GitHubGistSync from '@/src/features/settings/ui/GitHubGistSync.vue';
import BrowserSyncBackup from '@/src/features/settings/ui/BrowserSyncBackup.vue';
import CloudSyncStatusHero from '@/src/features/settings/ui/cloud-sync/CloudSyncStatusHero.vue';
import CloudSyncScopeSecurityBar from '@/src/features/settings/ui/cloud-sync/CloudSyncScopeSecurityBar.vue';
import CloudSyncAutoSyncCard from '@/src/features/settings/ui/cloud-sync/CloudSyncAutoSyncCard.vue';
import CloudSyncPreviewDialog from '@/src/features/settings/ui/cloud-sync/CloudSyncPreviewDialog.vue';
import {cloudSyncHubChineseMessages, cloudSyncHubMessages} from '@/src/core/i18n/messages/cloudSyncHub';
import {UI_LANGUAGE_OPTIONS} from '@/src/core/i18n/language';

vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: mocks.send}}}));
vi.mock('@/src/ui/i18n', () => ({
    useUiI18n: () => ({
        t: (key: string, params?: Record<string, string | number>) => {
            if (!params) return key;
            return `${key}:${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(',')}`;
        },
        translateLegacy: (text: string) => text,
        language: Vue.ref('zh-CN'),
    }),
}));
vi.mock('@element-plus/icons-vue', () => Object.fromEntries(
    ['ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'CircleCheck', 'Delete', 'Download', 'Lock', 'Switch', 'Upload', 'User', 'Warning']
        .map(name => [name, {render: () => null}]),
));
vi.mock('element-plus/es/components/alert/style/css', () => ({}));
vi.mock('element-plus/es/components/input/style/css', () => ({}));
vi.mock('element-plus/es/components/pagination/style/css', () => ({}));
vi.mock('element-plus/es/components/popover/style/css', () => ({}));
vi.mock('element-plus/es/components/switch/style/css', () => ({}));
vi.mock('element-plus/es/components/tooltip/style/css', () => ({}));
vi.mock('element-plus', () => ({
    ElMessage: {success: (...args: unknown[]) => mocks.success(...args)},
    ElMessageBox: {confirm: (...args: unknown[]) => mocks.confirm(...args)},
    ElAlert: {props: ['title', 'description'], setup: (props: Record<string, unknown>, {attrs}: any) => () => Vue.h('div', {...attrs, role: 'alert'}, [props.title as string, props.description as string])},
    ElIcon: {setup: (_: unknown, {slots}: any) => () => Vue.h('i', slots.default?.())},
    ElTooltip: {setup: (_: unknown, {slots}: any) => () => Vue.h('div', {'data-tooltip-wrap': ''}, [slots.default?.(), slots.content?.()])},
    ElInput: {
        props: ['modelValue', 'disabled'],
        emits: ['update:modelValue'],
        setup: (props: any, {attrs, emit}: any) => () => Vue.h('input', {
            ...attrs,
            value: props.modelValue,
            disabled: props.disabled,
            onInput: (event: Event) => emit('update:modelValue', (event.target as HTMLInputElement).value),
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
            'aria-checked': String(props.modelValue),
            onClick: () => {emit('update:modelValue', !props.modelValue); emit('change', !props.modelValue);},
        }),
    },
    ElPopover: {setup: (_: unknown, {slots}: any) => () => Vue.h('div', [slots.reference?.(), slots.default?.()])},
    ElPagination: {setup: () => () => Vue.h('div')},
}));

const defaultPassphrase: CloudPassphraseStatus = {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'};
const defaultAutoSync: CloudAutoSyncStatus = {
    enabled: true,
    intervalMinutes: 60,
    includeSensitive: false,
    learningScope: {includeVocabulary: false, includeVocabularyContext: false, includePersonalCorrections: false, includeReadingMaterials: false},
    state: 'synced',
    lastAttemptAt: 1000,
    lastSyncedAt: 1000,
    nextRetryAt: null,
    consecutiveFailures: 0,
    conflictCount: 0,
};

vi.mock('@/src/services/config/googleDriveSyncClient', () => ({
    googleDriveSyncClient: {
        status: vi.fn(async (): Promise<DriveSyncStatus> => ({available: true, reason: '', account: {id: 'g:1', email: 'drive@example.test'}, lastSyncedAt: 1000})),
        prepare: vi.fn(),
        commit: vi.fn(),
        cancel: vi.fn(async () => undefined),
        prepareDelete: vi.fn(),
        commitDelete: vi.fn(),
        passphraseStatus: vi.fn(async () => ({...defaultPassphrase})),
        configurePassphrase: vi.fn(async () => ({...defaultPassphrase})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
    },
}));

vi.mock('@/src/services/config/webDavBackupClient', () => ({
    webDavBackupClient: {
        status: vi.fn(async (): Promise<DriveSyncStatus> => ({available: false, reason: 'settings.webdav.error.missing', account: null, lastSyncedAt: null})),
        settings: vi.fn(async () => null),
        test: vi.fn(async () => undefined),
        save: vi.fn(),
        clear: vi.fn(async () => undefined),
        prepare: vi.fn(),
        commit: vi.fn(),
        cancel: vi.fn(async () => undefined),
        prepareDelete: vi.fn(),
        commitDelete: vi.fn(),
        passphraseStatus: vi.fn(async () => ({...defaultPassphrase})),
        configurePassphrase: vi.fn(async () => ({...defaultPassphrase})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
        autoSyncStatus: vi.fn(async () => ({...defaultAutoSync, enabled: false, state: 'idle'})),
        configureAutoSync: vi.fn(async () => ({...defaultAutoSync})),
        runAutoSyncNow: vi.fn(async () => ({...defaultAutoSync})),
    },
}));

vi.mock('@/src/services/config/oneDriveSyncClient', () => ({
    oneDriveSyncClient: {
        status: () => mocks.onedriveStatus(),
        prepare: vi.fn(),
        commit: vi.fn(),
        cancel: vi.fn(async () => undefined),
        prepareDelete: vi.fn(),
        commitDelete: vi.fn(),
        passphraseStatus: vi.fn(async () => ({...defaultPassphrase})),
        configurePassphrase: vi.fn(async () => ({...defaultPassphrase})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
    },
}));

vi.mock('@/src/services/config/dropboxSyncClient', () => ({
    dropboxSyncClient: {
        status: () => mocks.dropboxStatus(),
        prepare: vi.fn(),
        commit: vi.fn(),
        cancel: vi.fn(async () => undefined),
        prepareDelete: vi.fn(),
        commitDelete: vi.fn(),
        passphraseStatus: vi.fn(async () => ({...defaultPassphrase})),
        configurePassphrase: vi.fn(async () => ({...defaultPassphrase})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
    },
}));

vi.mock('@/src/services/config/browserSyncClient', () => ({
    browserSyncClient: {
        status: () => mocks.browserSyncStatus(),
        quotaStatus: () => mocks.browserSyncQuota(),
        prepare: (...args: unknown[]) => mocks.browserSyncPrepare(...args),
        commit: (...args: unknown[]) => mocks.browserSyncCommit(...args),
        cancel: vi.fn(async () => undefined),
        prepareDelete: vi.fn(),
        commitDelete: vi.fn(),
        passphraseStatus: vi.fn(async () => ({...defaultPassphrase})),
        configurePassphrase: vi.fn(async () => ({mode: 'custom', hasStoredPassphrase: true, storageScope: 'session'})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
        autoSyncStatus: () => mocks.browserSyncAutoSync(),
        configureAutoSync: vi.fn(async () => ({...defaultAutoSync})),
        runAutoSyncNow: vi.fn(async () => ({...defaultAutoSync})),
    },
}));

vi.mock('@/src/services/config/githubGistSyncClient', () => ({
    githubGistSyncClient: {
        status: () => mocks.gistStatus(),
        getConnection: () => mocks.gistGetConnection(),
        testConnection: (input: unknown) => mocks.gistTestConnection(input),
        saveConnection: (input: unknown) => mocks.gistSaveConnection(input),
        clearConnection: (rev?: string | null) => mocks.gistClearConnection(rev),
        prepare: (...args: unknown[]) => mocks.gistPrepare(...args),
        commit: vi.fn(),
        cancel: (...args: unknown[]) => mocks.gistCancel(...args),
        prepareDelete: vi.fn(),
        commitDelete: vi.fn(),
        passphraseStatus: vi.fn(async () => ({...defaultPassphrase})),
        configurePassphrase: vi.fn(async () => ({...defaultPassphrase})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
        autoSyncStatus: () => mocks.gistAutoSync(),
        configureAutoSync: vi.fn(async () => ({...defaultAutoSync})),
        runAutoSyncNow: vi.fn(async () => ({...defaultAutoSync})),
    },
}));

const apps = new Set<App>();
const storage = new Map<string, string>();

async function settle() {
    for (let i = 0; i < 16; i++) {
        await Promise.resolve();
        await Vue.nextTick();
    }
}

function mountComponent(component: Vue.Component, props: Record<string, unknown> = {}) {
    const host = dom.document.createElement('main');
    dom.document.body.append(host);
    const app = Vue.createApp({render: () => Vue.h(component, props)});
    app.component('el-button', {
        props: ['disabled'],
        setup: (p: any, {attrs, slots}: any) => () => Vue.h('button', {...attrs, type: 'button', disabled: p.disabled}, slots.default?.()),
    });
    app.component('el-dialog', {
        props: ['modelValue'],
        emits: ['closed', 'update:modelValue'],
        setup: (p: any, {attrs, slots}: any) => () => p.modelValue ? Vue.h('section', {...attrs, role: 'dialog'}, [slots.default?.(), slots.footer?.()]) : null,
    });
    app.component('el-icon', {setup: (_: unknown, {slots}: any) => () => Vue.h('i', slots.default?.())});
    app.config.warnHandler = () => {};
    app.config.errorHandler = error => mocks.errors.push(error);
    app.mount(host);
    apps.add(app);
    return host;
}

async function click(host: HTMLElement, selector: string) {
    const el = host.querySelector<HTMLButtonElement>(selector);
    expect(el, selector).not.toBeNull();
    expect(el!.disabled).toBe(false);
    el!.click();
    await settle();
}

async function typeInput(host: HTMLElement, selector: string, value: string) {
    const el = host.querySelector<HTMLInputElement>(selector);
    expect(el, selector).not.toBeNull();
    el!.value = value;
    el!.dispatchEvent(new dom.window.Event('input', {bubbles: true}));
    await settle();
}

beforeEach(() => {
    mocks.success.mockClear();
    mocks.confirm.mockResolvedValue('confirm');
    mocks.send.mockReset();
    mocks.errors.length = 0;
    storage.clear();
    dom.document.body.replaceChildren();
    vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
    });
    mocks.onedriveStatus.mockResolvedValue({available: false, reason: 'settings.onedrive.error.notConfigured', account: null, lastSyncedAt: null});
    mocks.dropboxStatus.mockResolvedValue({available: false, reason: 'settings.dropbox.error.notConfigured', account: null, lastSyncedAt: null});
    mocks.browserSyncStatus.mockResolvedValue({available: true, reason: '', account: {id: 'browser-sync:native', email: ''}, lastSyncedAt: 2000});
    mocks.browserSyncQuota.mockResolvedValue({available: true, hasRemote: true, modifiedTime: '2026-12-04T00:00:00Z', usedBytes: 24576, maxBytes: 92000, percent: 27, chunkCount: 4, fits: true} satisfies BrowserSyncQuotaStatus);
    mocks.browserSyncPrepare.mockReset();
    mocks.browserSyncCommit.mockReset();
    mocks.browserSyncAutoSync.mockResolvedValue({...defaultAutoSync});
    mocks.gistStatus.mockResolvedValue({available: false, reason: 'settings.githubGist.error.missing', account: null, lastSyncedAt: null});
    mocks.gistGetConnection.mockResolvedValue(null);
    mocks.gistTestConnection.mockReset();
    mocks.gistSaveConnection.mockReset();
    mocks.gistClearConnection.mockResolvedValue(undefined);
    mocks.gistPrepare.mockReset();
    mocks.gistCancel.mockClear();
    mocks.gistAutoSync.mockResolvedValue({...defaultAutoSync, enabled: false, state: 'idle'});
});

afterEach(async () => {
    const mounted = [...apps];
    apps.clear();
    for (const app of mounted) app.unmount();
    await settle();
    expect(mocks.errors).toEqual([]);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('Cloud Sync Hub 6-provider UI & modular i18n contracts', () => {
    it('provides complete, parity-checked 8-locale modular i18n messages in cloudSyncHub', () => {
        const refKeys = Object.keys(cloudSyncHubChineseMessages).sort();
        expect(refKeys.length).toBeGreaterThan(140);
        for (const {value: locale} of UI_LANGUAGE_OPTIONS) {
            const catalog = cloudSyncHubMessages[locale];
            expect(Object.keys(catalog).sort(), locale).toEqual(refKeys);
            for (const key of refKeys) {
                expect(catalog[key as keyof typeof catalog].trim(), `${locale}:${key}`).not.toBe('');
                const refParams = [...cloudSyncHubChineseMessages[key as keyof typeof cloudSyncHubChineseMessages].matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                const locParams = [...catalog[key as keyof typeof catalog].matchAll(/\{(\w+)\}/gu)].map(m => m[1]).sort();
                expect(locParams, `${locale}:${key}`).toEqual(refParams);
            }
        }
        expect(JSON.stringify(cloudSyncHubMessages['en-US'])).not.toMatch(/[\u3400-\u9fff]/u);
    });

    it('renders the 5 active providers in CloudConfigBackup (hiding unconfigured OneDrive), switches panels cleanly, persists selection, and updates privacy shield per provider', async () => {
        // Previously saved 'onedrive' selection safely falls back to default when OneDrive is hidden
        storage.set('fluentread-cloud-backup-method', 'onedrive');
        const host = mountComponent(CloudConfigBackup);
        await settle();

        expect(host.querySelector('[data-testid="cloud-method-onedrive"]')).toBeNull();
        for (const id of ['google-drive', 'dropbox', 'github-gist', 'browser-sync', 'webdav']) {
            expect(host.querySelector(`[data-testid="cloud-method-${id}"]`), id).not.toBeNull();
        }
        expect(host.querySelector('[data-testid="cloud-provider-tooltip-google-drive"]')?.textContent).toContain('settings.cloudHub.pill.chromiumDesktop');
        expect(host.querySelector('.cloud-provider-summary')).toBeNull();
        expect(host.querySelector('.cloud-pill')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-hub-recommendation"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent).toContain('settings.drive.privacyStorage');
        expect(host.querySelector('[data-testid="google-drive-sync"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-auto-sync-manual"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-sync-hero"] [data-testid="google-drive-sync-now"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-action-footer"] [data-testid="google-drive-sync-now"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-default-hint"]')?.textContent).toContain('settings.cloudHub.e2ee.defaultSubtleHint');
        expect(host.querySelector('[data-testid="cloud-e2ee-help"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-help-content"]')?.textContent).toContain('settings.cloudHub.e2ee.helpAlgoBody');

        const switchTo = async (id: string) => {
            const radio = host.querySelector<HTMLInputElement>(`[data-testid="cloud-method-${id}"]`)!;
            radio.checked = true;
            radio.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
            await settle();
        };

        await switchTo('browser-sync');
        expect(storage.get('fluentread-cloud-backup-method')).toBe('browser-sync');
        expect(host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent).toContain('settings.cloudHub.privacy.storage.browser-sync');
        expect(host.querySelector('[data-testid="browser-sync-sync"]')).not.toBeNull();

        await switchTo('github-gist');
        expect(host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent).toContain('settings.cloudHub.privacy.storage.github-gist');
        expect(host.querySelector('[data-testid="github-gist-sync"]')).not.toBeNull();

        await switchTo('dropbox');
        expect(host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent).toContain('settings.cloudHub.privacy.storage.dropbox');
        expect(host.querySelector('[data-testid="dropbox-unavailable"]')).not.toBeNull();

        await switchTo('webdav');
        expect(host.querySelector('[data-testid="cloud-privacy-content"]')?.textContent).toContain('settings.cloud.privacyWebDavStorage');
        expect(host.querySelector('[data-testid="webdav-sync"]')).not.toBeNull();
    });

    it('hydrates all 5 active provider status dots and badges on initial mount, skips polling hidden OneDrive, and distinguishes setup-needed from unavailable', async () => {
        mocks.send.mockImplementation(async (message: {type?: string; action?: string}) => {
            if (message.action !== 'status') return {success: false};
            switch (message.type) {
                case 'googleDriveEncryptedSync':
                    return {success: true, data: {available: true, reason: '', account: {id: 'g:1', email: 'drive@example.test'}, lastSyncedAt: 1000}};
                case 'dropboxEncryptedSync':
                    return {success: true, data: {available: false, reason: 'settings.dropbox.error.unsupported', account: null, lastSyncedAt: null}};
                case 'githubGistConfigSync':
                    return {success: true, data: {available: false, reason: '请先配置 GitHub Personal Access Token。', account: null, lastSyncedAt: null}};
                case 'browserNativeConfigSync':
                    return {success: true, data: {available: true, reason: '', account: {id: 'browser-sync:native', email: ''}, lastSyncedAt: 2000}};
                case 'webDavConfigBackup':
                    return {success: true, data: {available: false, reason: '请先设置 WebDAV 服务器和应用密码。', account: null, lastSyncedAt: null}};
                default:
                    return {success: false};
            }
        });

        const host = mountComponent(CloudConfigBackup);
        await settle();

        expect(mocks.send.mock.calls.some(([msg]) => (msg as {type?: string})?.type === 'oneDriveEncryptedSync')).toBe(false);

        // All 5 active status dots and semantic pills populated on initial mount without clicking other cards
        expect(host.querySelector('[data-testid="cloud-status-dot-google-drive"]')?.className).toContain('is-ready');
        expect(host.querySelector('[data-testid="cloud-status-pill-google-drive"]')?.textContent).toBe('settings.cloudHub.pill.connected');

        expect(host.querySelector('[data-testid="cloud-status-dot-dropbox"]')?.className).toContain('is-unavailable');
        expect(host.querySelector('[data-testid="cloud-status-pill-dropbox"]')?.textContent).toBe('settings.cloudHub.pill.unavailable');

        expect(host.querySelector('[data-testid="cloud-status-dot-github-gist"]')?.className).toContain('is-setup-needed');
        expect(host.querySelector('[data-testid="cloud-status-pill-github-gist"]')?.textContent).toBe('settings.cloudHub.pill.setupNeeded');

        expect(host.querySelector('[data-testid="cloud-status-dot-browser-sync"]')?.className).toContain('is-ready');
        expect(host.querySelector('[data-testid="cloud-status-pill-browser-sync"]')?.textContent).toBe('settings.cloudHub.pill.connected');

        expect(host.querySelector('[data-testid="cloud-status-dot-webdav"]')?.className).toContain('is-setup-needed');
        expect(host.querySelector('[data-testid="cloud-status-pill-webdav"]')?.textContent).toBe('settings.cloudHub.pill.setupNeeded');
    });

    it('renders BrowserSyncBackup quota progress bar, near-limit warning, and enforces custom E2EE gate for sensitive credentials', async () => {
        storage.set('fluentread-cloud-backup-include-sensitive', 'true');
        mocks.browserSyncQuota.mockResolvedValueOnce({
            available: true,
            hasRemote: true,
            modifiedTime: '2026-12-04T00:00:00Z',
            usedBytes: 86_016,
            maxBytes: 92_000,
            percent: 94,
            chunkCount: 12,
            fits: false,
        });

        const host = mountComponent(BrowserSyncBackup);
        await settle();

        expect(host.querySelector('[data-testid="browser-sync-quota-text"]')?.textContent).toBe('84.0 / 90 KB');
        expect(host.querySelector('[data-testid="browser-sync-quota-help"]')?.getAttribute('aria-label')).toContain('chunks=12');
        expect(host.querySelector('[data-testid="browser-sync-quota-bar"]')?.getAttribute('aria-valuenow')).toBe('94');
        expect(host.querySelector('[data-testid="browser-sync-quota-warning"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="browser-sync-hint"]')).toBeNull();

        // E2EE gate banner appears because sensitive is enabled while in default encryption mode
        expect(host.querySelector('[data-testid="cloud-e2ee-sensitive-gate"]')).not.toBeNull();
        // Clicking sync in bottom action footer blocks before calling client.prepare
        expect(host.querySelector('[data-testid="cloud-action-footer"] [data-testid="browser-sync-sync-now"]')).not.toBeNull();
        await click(host, '[data-testid="browser-sync-sync-now"]');
        expect(mocks.browserSyncPrepare).not.toHaveBeenCalled();
        expect(host.textContent).toContain('settings.cloudHub.e2eeGate.title');

        // Clicking one-click setup opens streamlined E2EE passphrase dialog with 6-char min validation and hover help tooltips
        await click(host, '[data-testid="cloud-e2ee-gate-setup"]');
        expect(host.querySelector('[data-testid="cloud-e2ee-modal-intro"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-passphrase-help"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-retention-help"]')).not.toBeNull();
        expect(host.querySelector('.e2ee-compare')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-passphrase"]')).not.toBeNull();

        // 5-char passphrase is rejected as too-short
        await typeInput(host, '[data-testid="cloud-e2ee-setup-passphrase"]', '12345');
        await typeInput(host, '[data-testid="cloud-e2ee-setup-confirm"]', '12345');
        const ack = host.querySelector<HTMLInputElement>('[data-testid="cloud-e2ee-setup-ack"]')!;
        ack.checked = true;
        ack.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
        await settle();
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-strength"]')?.textContent).toContain('settings.cloud.e2ee.strength.too-short');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="cloud-e2ee-setup-confirm-btn"]')!.disabled).toBe(true);

        // 6-char passphrase is accepted (app-bound E2EE v3)
        await typeInput(host, '[data-testid="cloud-e2ee-setup-passphrase"]', '123456');
        await typeInput(host, '[data-testid="cloud-e2ee-setup-confirm"]', '123456');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-strength"]')?.textContent).toContain('settings.cloud.e2ee.strength.weak');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="cloud-e2ee-setup-confirm-btn"]')!.disabled).toBe(false);
    });

    it('guides GitHubGistSync PAT setup, surfaces excessive scope warning, shows direct secret Gist link, and clears connection', async () => {
        const verifiedSummary: GitHubGistConnectionSummary = {
            username: 'octocat',
            gistId: '0123456789abcdef0123456789abcdef',
            gistUrl: 'https://gist.github.com/octocat/0123456789abcdef0123456789abcdef',
            hasToken: true,
            scopeWarning: 'Token includes repo scope',
            revision: 'rev-1',
        };
        mocks.gistTestConnection.mockResolvedValue(verifiedSummary);
        mocks.gistSaveConnection.mockResolvedValue(verifiedSummary);

        const host = mountComponent(GitHubGistSync);
        await settle();

        expect(host.querySelector('[data-testid="github-gist-unconfigured"]')).not.toBeNull();
        await click(host, '[data-testid="github-gist-setup"]');
        expect(host.querySelector('[data-testid="github-gist-token"]')).not.toBeNull();
        expect(host.querySelector<HTMLButtonElement>('[data-testid="github-gist-save"]')!.disabled).toBe(true);

        await typeInput(host, '[data-testid="github-gist-token"]', 'github_pat_synthetic_test_token_1234567890');
        await click(host, '[data-testid="github-gist-test"]');
        expect(mocks.gistTestConnection).toHaveBeenCalledWith(expect.objectContaining({
            token: 'github_pat_synthetic_test_token_1234567890',
        }));
        expect(host.querySelector('[data-testid="github-gist-test-success"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="github-gist-test-scope-warning"]')).not.toBeNull();

        mocks.gistGetConnection.mockResolvedValue(verifiedSummary);
        mocks.gistStatus.mockResolvedValue({available: true, reason: '', account: {id: 'github-gist:octocat:rev-1', email: '@octocat'}, lastSyncedAt: 5000});
        await click(host, '[data-testid="github-gist-save"]');
        expect(mocks.gistSaveConnection).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-testid="github-gist-open-link"]')?.getAttribute('href')).toBe(verifiedSummary.gistUrl);
        expect(host.querySelector('[data-testid="github-gist-scope-warning"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="github-gist-sync-now"]')).not.toBeNull();

        // Prepare succeeds when backend returns `github-gist:${username}:${revision}`
        mocks.gistPrepare.mockResolvedValueOnce({
            id: 'gist-preview-1',
            account: {id: 'github-gist:octocat:rev-1', email: '@octocat'},
            hasRemote: false,
            includeSensitive: false,
            remoteIncludesSensitive: false,
            hasBaseline: false,
            changes: [],
            expiresAt: Date.now() + 60_000,
        } satisfies DriveSyncPreview);
        await click(host, '[data-testid="github-gist-sync-now"]');
        expect(mocks.gistPrepare).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-testid="github-gist-confirm"]')).not.toBeNull();
        // Close preview via cancel button
        const cancelBtn = [...host.querySelectorAll('button')].find(btn => btn.textContent?.trim().startsWith('settings.drive.cancelSync'));
        expect(cancelBtn).toBeDefined();
        cancelBtn!.click();
        await settle();
        expect(mocks.gistCancel).toHaveBeenCalledWith('gist-preview-1');

        // Clear connection
        mocks.gistGetConnection.mockResolvedValueOnce(verifiedSummary).mockResolvedValue(null);
        mocks.gistStatus.mockResolvedValue({available: false, reason: 'settings.githubGist.error.missing', account: null, lastSyncedAt: null});
        await click(host, '[data-testid="github-gist-setup"]');
        await click(host, '[data-testid="github-gist-clear"]');
        expect(mocks.gistClearConnection).toHaveBeenCalledWith('rev-1');
        expect(mocks.success).toHaveBeenCalledWith('settings.cloudHub.gist.cleared');
    });

    it('renders OneDriveSync, DropboxSync, GoogleDriveSync, WebDavBackup, and decomposed cloud-sync child components cleanly', async () => {
        const odHost = mountComponent(OneDriveSync);
        const dbHost = mountComponent(DropboxSync);
        const gdHost = mountComponent(GoogleDriveSync);
        const wdHost = mountComponent(WebDavBackup);
        await settle();

        expect(odHost.querySelector('[data-testid="onedrive-unavailable"]')?.textContent).toContain('settings.cloudHub.oauth.unconfiguredTitle');
        expect(dbHost.querySelector('[data-testid="dropbox-unavailable"]')?.textContent).toContain('settings.cloudHub.oauth.unconfiguredTitle');
        expect(gdHost.querySelector('[data-testid="google-drive-sync-now"]')).not.toBeNull();
        expect(wdHost.querySelector('[data-testid="webdav-setup"]')).not.toBeNull();

        // Direct checks of decomposed child components
        const heroHost = mountComponent(CloudSyncStatusHero, {
            provider: 'GitHub Gist',
            available: true,
            accountText: '@octocat',
            locationText: 'Secret Gist',
            statusText: 'Synced',
            e2eeTone: 'unlocked',
        });
        expect(heroHost.querySelector('[data-testid="cloud-hero-e2ee-badge"]')?.textContent).toContain('settings.cloudHub.hero.e2eeZeroKnowledge');

        const scopeHost = mountComponent(CloudSyncScopeSecurityBar, {
            kind: 'browser-sync',
            busy: false,
            disabled: false,
            learningEnabled: false,
            includeSensitive: true,
            requireCustomPassphraseForSensitive: true,
            hasPassphraseSupport: true,
            passphraseState: {...defaultPassphrase},
            e2eeEnabled: false,
            e2eeStatusTone: 'legacy',
            e2eeStatusText: 'Legacy',
            showUnlockedBar: false,
            showEphemeralReadyBar: false,
            showUnlockBar: false,
            showAutoSyncRetentionNudge: false,
            justEnabledE2ee: false,
            e2eeValidationError: '',
            unlockDraft: '',
            unlockRemember: 'session',
            unlockLengthValid: false,
            e2eeSetupVisible: false,
            e2eeDisableVisible: false,
            setupPassphrase: '',
            setupConfirm: '',
            setupRemember: 'session',
            setupAcknowledged: false,
            setupStrength: 'too-short',
            setupStrengthLabel: 'Too short',
            setupLengthValid: false,
            setupMismatch: false,
            canSubmitSetup: false,
        });
        expect(scopeHost.querySelector('[data-testid="cloud-e2ee-sensitive-gate"]')).not.toBeNull();

        const autoHost = mountComponent(CloudSyncAutoSyncCard, {
            kind: 'github-gist',
            autoSyncState: {...defaultAutoSync, state: 'conflict', conflictCount: 2},
            disabled: false,
        });
        expect(autoHost.querySelector('[data-testid="cloud-auto-sync-badge"]')?.textContent).toBe('settings.cloudHub.autoSync.badgeConflict');

        const samplePreview: DriveSyncPreview = {
            id: 'prev-1',
            account: {id: 'g:1', email: 'u@example.test'},
            hasRemote: true,
            includeSensitive: true,
            remoteIncludesSensitive: true,
            hasBaseline: true,
            changes: [
                {id: 'c1', label: 'Theme', local: 'dark', remote: 'light', recommended: null, sensitive: false, conflict: true},
                {id: 'c2', label: 'API Key', local: '***', remote: '***', recommended: 'local', sensitive: true, conflict: false},
            ],
            expiresAt: Date.now() + 60_000,
        };
        const previewHost = mountComponent(CloudSyncPreviewDialog, {
            visible: true,
            kind: 'google-drive',
            provider: 'Google Drive',
            allowSwitchAccount: true,
            busy: false,
            switchingAccount: false,
            error: '',
            uploadUnverified: false,
            preview: samplePreview,
            direction: 'merge',
            step: 'review',
            choices: {c2: 'local'},
            identical: false,
        });
        await settle();
        expect(previewHost.querySelectorAll('.drive-change')).toHaveLength(2);
        await click(previewHost, '[data-testid="cloud-preview-filter-conflicts"]');
        expect(previewHost.querySelectorAll('.drive-change')).toHaveLength(1);
        await click(previewHost, '[data-testid="cloud-preview-filter-all"]');
        expect(previewHost.querySelectorAll('.drive-change')).toHaveLength(2);
    });
});
