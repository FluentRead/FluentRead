import './helpers/vueDomFixture';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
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
    gistCommit: vi.fn(),
    gistPrepareDelete: vi.fn(),
    gistCommitDelete: vi.fn(),
    gistCancel: vi.fn(async (..._args: unknown[]) => undefined),
    gistAutoSync: vi.fn(),
    gistRunAutoSyncNow: vi.fn(),
    gistPassphraseStatus: vi.fn(),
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
import cloudBackupZhCn from '@/src/core/i18n/messages/cloud-backup/zh-CN.json';
import cloudBackupZhTw from '@/src/core/i18n/messages/cloud-backup/zh-TW.json';
import cloudBackupEnUs from '@/src/core/i18n/messages/cloud-backup/en-US.json';
import cloudBackupJaJp from '@/src/core/i18n/messages/cloud-backup/ja-JP.json';
import cloudBackupKoKr from '@/src/core/i18n/messages/cloud-backup/ko-KR.json';
import cloudBackupFrFr from '@/src/core/i18n/messages/cloud-backup/fr-FR.json';
import cloudBackupEsEs from '@/src/core/i18n/messages/cloud-backup/es-ES.json';
import cloudBackupRuRu from '@/src/core/i18n/messages/cloud-backup/ru-RU.json';
import googleDriveZhCn from '@/src/core/i18n/messages/google-drive/zh-CN.json';
import googleDriveZhTw from '@/src/core/i18n/messages/google-drive/zh-TW.json';
import googleDriveEnUs from '@/src/core/i18n/messages/google-drive/en-US.json';
import googleDriveJaJp from '@/src/core/i18n/messages/google-drive/ja-JP.json';
import googleDriveKoKr from '@/src/core/i18n/messages/google-drive/ko-KR.json';
import googleDriveFrFr from '@/src/core/i18n/messages/google-drive/fr-FR.json';
import googleDriveEsEs from '@/src/core/i18n/messages/google-drive/es-ES.json';
import googleDriveRuRu from '@/src/core/i18n/messages/google-drive/ru-RU.json';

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
        commit: (...args: unknown[]) => mocks.gistCommit(...args),
        cancel: (...args: unknown[]) => mocks.gistCancel(...args),
        prepareDelete: (...args: unknown[]) => mocks.gistPrepareDelete(...args),
        commitDelete: (...args: unknown[]) => mocks.gistCommitDelete(...args),
        passphraseStatus: () => mocks.gistPassphraseStatus(),
        configurePassphrase: vi.fn(async () => ({...defaultPassphrase})),
        clearPassphrase: vi.fn(async () => ({...defaultPassphrase})),
        autoSyncStatus: () => mocks.gistAutoSync(),
        configureAutoSync: vi.fn(async () => ({...defaultAutoSync})),
        runAutoSyncNow: () => mocks.gistRunAutoSyncNow(),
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
        setup: (p: any, {attrs, slots, emit}: any) => {
            Vue.watch(() => p.modelValue, (next, prev) => {
                if (prev && !next) emit('closed');
            });
            return () => p.modelValue ? Vue.h('section', {...attrs, role: 'dialog'}, [slots.default?.(), slots.footer?.()]) : null;
        },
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
    mocks.gistCommit.mockReset();
    mocks.gistPrepareDelete.mockReset();
    mocks.gistCommitDelete.mockReset();
    mocks.gistCancel.mockClear();
    mocks.gistPassphraseStatus.mockResolvedValue({...defaultPassphrase});
    mocks.gistAutoSync.mockResolvedValue({...defaultAutoSync, enabled: false, state: 'idle'});
    mocks.gistRunAutoSyncNow.mockResolvedValue({...defaultAutoSync});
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

    it('renders the 5 active providers in CloudConfigBackup (hiding unconfigured OneDrive and disabled FluentRead Cloud), switches panels cleanly, persists selection, and updates privacy shield per provider', async () => {
        // Previously saved 'onedrive' or 'fluentread-cloud' selection safely falls back to default when hidden
        storage.set('fluentread-cloud-backup-method', 'fluentread-cloud');
        const host = mountComponent(CloudConfigBackup);
        await settle();

        expect(host.querySelector('[data-testid="cloud-method-onedrive"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-method-fluentread-cloud"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-provider-grid"]')?.classList.contains('is-five')).toBe(true);
        const renderedOrder = [...host.querySelectorAll('.cloud-provider-card')].map(el => el.getAttribute('data-provider'));
        expect(renderedOrder).toEqual(['google-drive', 'dropbox', 'github-gist', 'browser-sync', 'webdav']);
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

    it('hydrates all 5 active provider status dots and badges on initial mount, skips polling hidden OneDrive and disabled FluentRead Cloud, and distinguishes setup-needed from unavailable', async () => {
        mocks.send.mockImplementation(async (message: {type?: string; action?: string}) => {
            if (message.type === 'fluentReadCloudSync' && message.action === 'getStatus') {
                return {success: true, data: {authState: 'logged-out', syncState: 'idle', apiBaseUrl: 'https://cloud.thinkstu.com', user: null, vaultId: null, vaultVersion: null, keyWrapVersion: null, hasVault: false, unlocked: false, retentionMode: 'device', preferences: {autoSyncEnabled: false, autoSyncIntervalMinutes: 15, includeCredentials: false, syncVocabulary: false, includeVocabularyContext: false}, lastSyncedAt: null, lastError: null, quota: null, slots: {}, conflicts: []}};
            }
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
        expect(mocks.send.mock.calls.some(([msg]) => (msg as {type?: string})?.type === 'googleDriveEncryptedSync')).toBe(false);
        expect(mocks.send.mock.calls.some(([msg]) => (msg as {type?: string})?.type === 'fluentReadCloudSync')).toBe(false);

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

        expect(host.querySelector('[data-testid="cloud-status-dot-fluentread-cloud"]')).toBeNull();

        // Runtime error mentioning GitHub/WebDAV is classified as unavailable, NOT setup-needed
        mocks.send.mockImplementation(async (message: {type?: string; action?: string}) => {
            if (message.action !== 'status') return {success: false};
            if (message.type === 'githubGistConfigSync') return {success: true, data: {available: false, reason: 'GitHub API unavailable', account: null, lastSyncedAt: null}};
            if (message.type === 'webDavConfigBackup') return {success: true, data: {available: false, reason: 'WebDAV server error', account: null, lastSyncedAt: null}};
            return {success: false};
        });
        const errHost = mountComponent(CloudConfigBackup);
        await settle();
        expect(errHost.querySelector('[data-testid="cloud-status-dot-github-gist"]')?.className).toContain('is-unavailable');
        expect(errHost.querySelector('[data-testid="cloud-status-dot-webdav"]')?.className).toContain('is-unavailable');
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
        expect(host.querySelector('[data-testid="github-gist-unconfigured"]')?.textContent).not.toContain('settings.cloudHub.gist.notConfigured');
        expect(host.querySelector('[data-testid="github-gist-unconfigured"] [data-testid="github-gist-setup"]')).not.toBeNull();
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

        // Mandatory E2EE gate blocks sync until a custom passphrase is configured
        expect(host.querySelector('[data-testid="cloud-e2ee-sensitive-gate"]')?.textContent).toContain('settings.cloudHub.e2eeRequired.title');
        await click(host, '[data-testid="github-gist-sync-now"]');
        expect(mocks.gistPrepare).not.toHaveBeenCalled();

        // Once custom E2EE passphrase is active, prepare succeeds when backend returns `github-gist:${username}:${revision}`
        mocks.gistPassphraseStatus.mockResolvedValue({mode: 'custom', storageScope: 'device', hasStoredPassphrase: true});
        await click(host, '[data-testid="github-gist-setup"]');
        await click(host, '[data-testid="github-gist-save"]');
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
        expect(wdHost.querySelector('[data-testid="webdav-unconfigured"]')).not.toBeNull();
        expect(wdHost.querySelector('[data-testid="webdav-unconfigured"]')?.textContent).not.toContain('settings.webdav.notConfigured');
        expect(wdHost.querySelector('[data-testid="webdav-unconfigured"] [data-testid="webdav-setup"]')).not.toBeNull();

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
        const lockedHero = mountComponent(CloudSyncStatusHero, {
            provider: 'GitHub Gist',
            available: true,
            statusText: 'Synced',
            e2eeTone: 'locked',
        });
        expect(lockedHero.querySelector('[data-testid="cloud-hero-e2ee-badge"]')?.textContent).toContain('settings.cloudHub.hero.e2eeLocked');
        const legacyHero = mountComponent(CloudSyncStatusHero, {
            provider: 'Browser Sync',
            available: true,
            statusText: 'Synced',
            e2eeTone: 'legacy',
        });
        expect(legacyHero.querySelector('[data-testid="cloud-hero-e2ee-badge"]')).toBeNull();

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

    it('enforces 8-locale parity and zero Han leaks across cloud-backup and google-drive catalogs, including new cross-track legacy errors', () => {
        const cloudBackupCatalogs = {
            'zh-CN': cloudBackupZhCn, 'zh-TW': cloudBackupZhTw, 'en-US': cloudBackupEnUs, 'ja-JP': cloudBackupJaJp,
            'ko-KR': cloudBackupKoKr, 'fr-FR': cloudBackupFrFr, 'es-ES': cloudBackupEsEs, 'ru-RU': cloudBackupRuRu,
        } as const;
        const googleDriveCatalogs = {
            'zh-CN': googleDriveZhCn, 'zh-TW': googleDriveZhTw, 'en-US': googleDriveEnUs, 'ja-JP': googleDriveJaJp,
            'ko-KR': googleDriveKoKr, 'fr-FR': googleDriveFrFr, 'es-ES': googleDriveEsEs, 'ru-RU': googleDriveRuRu,
        } as const;
        const nonCjk = new Set(['en-US', 'ko-KR', 'fr-FR', 'es-ES', 'ru-RU']);
        const cbMsgKeys = Object.keys(cloudBackupZhCn.messages).sort();
        const cbLegKeys = Object.keys(cloudBackupZhCn.legacy).sort();
        const gdMsgKeys = Object.keys(googleDriveZhCn.messages).sort();

        for (const {value: locale} of UI_LANGUAGE_OPTIONS) {
            const cb = cloudBackupCatalogs[locale];
            const gd = googleDriveCatalogs[locale];
            expect(Object.keys(cb.messages).sort(), `cb:${locale}`).toEqual(cbMsgKeys);
            expect(Object.keys(cb.legacy).sort(), `cb-legacy:${locale}`).toEqual(cbLegKeys);
            expect(Object.keys(gd.messages).sort(), `gd:${locale}`).toEqual(gdMsgKeys);
            if (nonCjk.has(locale)) {
                expect(JSON.stringify(cb.messages), `cb-han:${locale}`).not.toMatch(/[\u4e00-\u9fff]/u);
                expect(JSON.stringify(Object.values(cb.legacy)), `cb-leg-han:${locale}`).not.toMatch(/[\u4e00-\u9fff]/u);
                expect(JSON.stringify(gd.messages), `gd-han:${locale}`).not.toMatch(/[\u4e00-\u9fff]/u);
            }
        }
        // Key cross-track & previously unmapped backend error strings must have English translations
        for (const msg of [
            '云端备份由更新版本的 FluentRead 创建，请先升级扩展后再同步。',
            '浏览器同步写入过于频繁，请稍后重试。',
            '本机学习数据写入和配置恢复失败，请重新打开设置检查配置；云端保留本次加密快照。',
            '本机单词本超出 5000 条同步上限，请清理后再同步',
            'GitHub Gist 连接已变更，请重新生成同步预览。',
        ]) {
            const translated = (cloudBackupEnUs.legacy as Record<string, string>)[msg];
            expect(translated, msg).toBeTruthy();
            expect(translated).not.toMatch(/[\u4e00-\u9fff]/u);
        }
    });

    it('separates connection group vs masked badges, renders direction-aware learning diff, uses provider-neutral switch-account label, and syncs automatic toggle with filter pill', async () => {
        const learningSummary = {
            vocabulary: {enabled: true, remoteAvailable: true, localCount: 25, remoteCount: 10, addedFromRemote: 0, updatedFromRemote: 0, addedToRemote: 15, updatedToRemote: 0, hasChanges: true},
            personalCorrections: {enabled: true, remoteAvailable: true, localCount: 3, remoteCount: 5, addedFromRemote: 2, updatedFromRemote: 1, addedToRemote: 0, updatedToRemote: 0, hasChanges: true},
            readingMaterials: {enabled: true, remoteAvailable: true, localCount: 4, remoteCount: 4, addedFromRemote: 0, updatedFromRemote: 0, addedToRemote: 0, updatedToRemote: 0, hasChanges: false},
            hasAnyChanges: true,
        };
        const preview: DriveSyncPreview = {
            id: 'prev-accuracy',
            account: {id: 'dropbox:1', email: 'db@example.test'},
            hasRemote: true,
            includeSensitive: false,
            remoteIncludesSensitive: false,
            hasBaseline: true,
            learningSummary,
            changes: [
                {id: '0', label: '网站规则', local: '已设置（内容隐藏）', remote: '已设置（内容隐藏）', recommended: null, sensitive: true, conflict: true},
                {id: '1', label: '翻译连接与凭据（整组）', local: 'x', remote: 'y', recommended: 'local', sensitive: true, conflict: false, details: ['settings.cloud.changed.credentials']},
            ],
            expiresAt: Date.now() + 60_000,
        };

        // Dropbox uses provider-neutral changeAccount label (not Google-specific) and distinguishes siteAdaptation from credentials
        const dropboxHost = mountComponent(CloudSyncPreviewDialog, {
            visible: true, kind: 'dropbox', provider: 'Dropbox', allowSwitchAccount: true,
            busy: false, switchingAccount: false, error: '', uploadUnverified: false,
            preview, direction: 'merge', step: 'review', choices: {'1': 'local'}, identical: false,
        });
        await settle();
        expect(dropboxHost.querySelector('[data-testid="dropbox-switch-account"]')?.textContent?.trim()).toBe('settings.cloud.changeAccount:provider=Dropbox');
        const siteRow = dropboxHost.querySelector('[data-change-id="0"]')!;
        expect(siteRow.textContent).toContain('settings.cloudHub.preview.groupGeneral');
        expect(siteRow.textContent).toContain('settings.cloudHub.preview.maskedBadge');
        expect(siteRow.textContent).not.toContain('settings.cloudHub.preview.groupSensitive');
        const connRow = dropboxHost.querySelector('[data-change-id="1"]')!;
        expect(connRow.textContent).toContain('settings.cloudHub.preview.groupSensitive');
        expect(connRow.textContent).toContain('settings.cloudHub.preview.maskedBadge');
        expect(dropboxHost.querySelector('[data-testid="cloud-learning-diff-vocabulary"]')?.textContent).toContain('settings.cloud.learning.diffMerge');
        // Toggling automatic rows updates filter pill to match
        await click(dropboxHost, '.drive-details-toggle');
        expect(dropboxHost.querySelector('[data-testid="cloud-preview-filter-conflicts"]')?.getAttribute('aria-checked')).toBe('true');

        // Upload direction distinguishes outgoing-only vs cloud-replacing (remoteOnly > 0)
        const uploadHost = mountComponent(CloudSyncPreviewDialog, {
            visible: true, kind: 'google-drive', provider: 'Google Drive', allowSwitchAccount: true,
            busy: false, switchingAccount: false, error: '', uploadUnverified: false,
            preview, direction: 'upload', step: 'review', choices: {}, identical: false,
        });
        await settle();
        expect(uploadHost.querySelector('[data-testid="google-drive-switch-account"]')?.textContent?.trim()).toBe('settings.drive.switchAccount:provider=Google Drive');
        expect(uploadHost.querySelector('[data-testid="cloud-learning-diff-vocabulary"]')?.textContent).toContain('settings.cloud.learning.diffUpload');
        expect(uploadHost.querySelector('[data-testid="cloud-learning-diff-corrections"]')?.textContent).toContain('settings.cloud.learning.diffUploadReplace');

        // Download direction shows incoming pull summary
        const downloadHost = mountComponent(CloudSyncPreviewDialog, {
            visible: true, kind: 'onedrive', provider: 'Microsoft OneDrive', allowSwitchAccount: true,
            busy: false, switchingAccount: false, error: '', uploadUnverified: false,
            preview, direction: 'download', step: 'review', choices: {}, identical: false,
        });
        await settle();
        expect(downloadHost.querySelector('[data-testid="cloud-learning-diff-corrections"]')?.textContent).toContain('settings.cloud.learning.diffSummary');
    });

    it('hides E2EE pill on unavailable hero, hides unavailable BrowserSync quota & drops stale quota responses, gates BrowserSync auto-sync, and refreshes GitHubGist connection on commit/delete/auto-sync', async () => {
        // Hero hides E2EE pill when available !== true
        const unavailableHero = mountComponent(CloudSyncStatusHero, {
            provider: 'WebDAV', available: false, statusText: 'Not configured', e2eeTone: 'locked',
        });
        expect(unavailableHero.querySelector('[data-testid="cloud-hero-e2ee-badge"]')).toBeNull();

        // BrowserSync hides quota when available=false and drops stale out-of-order quota responses + blocks auto-sync when E2EE gate active
        let resolveFirstQuota!: (value: BrowserSyncQuotaStatus) => void;
        let resolveSecondQuota!: (value: BrowserSyncQuotaStatus) => void;
        mocks.browserSyncQuota
            .mockImplementationOnce(() => new Promise(resolve => {resolveFirstQuota = resolve;}))
            .mockImplementationOnce(() => new Promise(resolve => {resolveSecondQuota = resolve;}));
        mocks.browserSyncAutoSync.mockResolvedValue({...defaultAutoSync, enabled: false, state: 'idle'});
        storage.set('fluentread-cloud-backup-include-sensitive', 'true');
        const bsHost = mountComponent(BrowserSyncBackup);
        await settle();
        await click(bsHost, '[data-testid="cloud-auto-sync-enabled"]');
        expect(bsHost.textContent).toContain('settings.cloudHub.e2eeGate.title');

        resolveFirstQuota({available: false, hasRemote: false, modifiedTime: null, usedBytes: 0, maxBytes: 92_000, percent: 0, chunkCount: 0, fits: true});
        await settle();
        expect(bsHost.querySelector('[data-testid="browser-sync-quota"]')).toBeNull();

        // Out-of-order quota: trigger slow call #1 via CloudConfigBackup reactivation then fast call #2 via status update
        mocks.browserSyncQuota.mockReset();
        let resolveSlow!: (value: BrowserSyncQuotaStatus) => void;
        mocks.browserSyncQuota
            .mockImplementationOnce(() => new Promise(resolve => {resolveSlow = resolve;}))
            .mockResolvedValueOnce({available: true, hasRemote: true, modifiedTime: null, usedBytes: 10_240, maxBytes: 92_000, percent: 11, chunkCount: 2, fits: true});
        mocks.browserSyncAutoSync.mockResolvedValue({...defaultAutoSync, enabled: true, state: 'synced'});
        storage.clear();
        const bsRaceHost = mountComponent(BrowserSyncBackup);
        await settle();
        await click(bsRaceHost, '[data-testid="cloud-auto-sync-run-now"]');
        expect(bsRaceHost.querySelector('[data-testid="browser-sync-quota-text"]')?.textContent).toBe('10.0 / 90 KB');
        // Late resolution of slow first quota must NOT overwrite newer 10.0 KB reading
        resolveSlow({available: true, hasRemote: true, modifiedTime: null, usedBytes: 51_200, maxBytes: 92_000, percent: 56, chunkCount: 8, fits: true});
        await settle();
        expect(bsRaceHost.querySelector('[data-testid="browser-sync-quota-text"]')?.textContent).toBe('10.0 / 90 KB');
        void resolveSecondQuota;

        // GitHubGistSync: auto-created Gist link appears immediately after commit, stale lastSyncedAt resets on new Gist, and cancelled dialog clears error
        const initialConn: GitHubGistConnectionSummary = {username: 'octocat', gistId: null, gistUrl: null, hasToken: true, revision: 'rev-1'};
        const createdConn: GitHubGistConnectionSummary = {
            username: 'octocat',
            gistId: 'abcdef0123456789abcdef0123456789',
            gistUrl: 'https://gist.github.com/octocat/abcdef0123456789abcdef0123456789',
            hasToken: true,
            revision: 'rev-1',
        };
        mocks.gistGetConnection.mockResolvedValue(initialConn);
        mocks.gistPassphraseStatus.mockResolvedValue({mode: 'custom', storageScope: 'device', hasStoredPassphrase: true});
        mocks.gistStatus.mockResolvedValue({available: true, reason: '', account: {id: 'github-gist:octocat:other-gist', email: '@octocat'}, lastSyncedAt: 5000});
        const gistHost = mountComponent(GitHubGistSync);
        await settle();
        // Mismatched account.id does not display stale lastSyncedAt
        expect(gistHost.querySelector('[data-testid="cloud-hero-last-sync"]')?.textContent).toBe('settings.cloudHub.hero.notSyncedYet');
        expect(gistHost.querySelector('[data-testid="github-gist-open-link"]')).toBeNull();

        // First commit backfills gistId/gistUrl -> open link appears immediately
        mocks.gistPrepare.mockResolvedValueOnce({
            id: 'gist-p1',
            account: {id: 'github-gist:octocat:default', email: '@octocat'},
            hasRemote: false,
            includeSensitive: false,
            remoteIncludesSensitive: false,
            hasBaseline: false,
            changes: [],
            expiresAt: Date.now() + 60_000,
        } satisfies DriveSyncPreview);
        mocks.gistCommit.mockImplementationOnce(async () => {
            mocks.gistGetConnection.mockResolvedValue(createdConn);
            return {available: true, reason: '', account: {id: `github-gist:octocat:${createdConn.gistId}`, email: '@octocat'}, lastSyncedAt: 9000};
        });
        await click(gistHost, '[data-testid="github-gist-sync-now"]');
        await click(gistHost, '[data-testid="github-gist-confirm"]');
        expect(gistHost.querySelector('[data-testid="github-gist-open-link"]')?.getAttribute('href')).toBe(createdConn.gistUrl);

        // Cancelled connection dialog clears its error so it doesn't leak onto main panel
        mocks.gistTestConnection.mockRejectedValueOnce(new Error('bad pat'));
        await click(gistHost, '[data-testid="github-gist-setup"]');
        await click(gistHost, '[data-testid="github-gist-test"]');
        expect(gistHost.querySelector('[data-testid="github-gist-form-error"]')?.textContent).toContain('bad pat');
        await click(gistHost, '[data-testid="github-gist-cancel"]');
        expect(gistHost.querySelector('.gist-inline-error')).toBeNull();

        // commitDelete refreshes connection so cleared gistId hides open-link immediately
        mocks.gistPrepareDelete.mockResolvedValueOnce({
            id: 'gist-del-1',
            account: {id: `github-gist:octocat:${createdConn.gistId}`, email: '@octocat'},
            hasRemote: true,
            canDelete: true,
            expiresAt: Date.now() + 60_000,
        });
        mocks.gistCommitDelete.mockImplementationOnce(async () => {
            mocks.gistGetConnection.mockResolvedValue({...createdConn, gistId: null, gistUrl: null});
            return {available: true, reason: '', account: null, lastSyncedAt: null, deleted: true};
        });
        await click(gistHost, '[data-testid="github-gist-delete-backup"]');
        await typeInput(gistHost, '#github-gist-delete-verification', 'settings.cloud.deletePhrase:provider=GitHub Gist');
        await click(gistHost, '[data-testid="cloud-delete-confirm"]');
        expect(gistHost.querySelector('[data-testid="github-gist-open-link"]')).toBeNull();
    });

    it('keeps per-provider scope isolated across <KeepAlive> switches and refreshes state on reactivation', async () => {
        storage.set('fluentread-cloud-backup-include-sensitive', 'true');
        mocks.send.mockResolvedValue({success: true, data: {available: true, reason: '', account: null, lastSyncedAt: null}});
        const host = mountComponent(CloudConfigBackup);
        await settle();

        const switchTo = async (id: string) => {
            const radio = host.querySelector<HTMLInputElement>(`[data-testid="cloud-method-${id}"]`)!;
            radio.checked = true;
            radio.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
            await settle();
        };

        // Initially on google-drive with legacy fallback true
        expect(host.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('true');
        // Switch to browser-sync and turn sensitive OFF -> only browser-sync key becomes false
        await switchTo('browser-sync');
        await click(host, '[data-testid="cloud-include-sensitive"]');
        expect(storage.get('fluentread-cloud-backup-include-sensitive:browser-sync')).toBe('false');
        expect(storage.get('fluentread-cloud-backup-include-sensitive')).toBe('true');

        // Switch back to <KeepAlive>-cached google-drive -> reactivated cleanly and retains its own true state
        await switchTo('google-drive');
        expect(host.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('true');
        // Switch back to <KeepAlive>-cached browser-sync -> retains false and refreshes quota on activation
        const quotaCallsBefore = mocks.browserSyncQuota.mock.calls.length;
        await switchTo('browser-sync');
        expect(host.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('false');
        expect(mocks.browserSyncQuota.mock.calls.length).toBeGreaterThan(quotaCallsBefore);
    });

    it('keeps provider cards unlocked during silent background status refresh and suppresses tooltips on pointerdown', async () => {
        let resolveSlowStatus!: (value: DriveSyncStatus) => void;
        mocks.browserSyncStatus.mockImplementationOnce(() => new Promise<DriveSyncStatus>(resolve => {
            resolveSlowStatus = resolve;
        }));
        const host = mountComponent(CloudConfigBackup);
        await settle();

        const browserCard = host.querySelector<HTMLElement>('[data-provider="browser-sync"]')!;
        browserCard.dispatchEvent(new dom.window.Event('pointerdown', {bubbles: true}));
        const radio = host.querySelector<HTMLInputElement>('[data-testid="cloud-method-browser-sync"]')!;
        radio.checked = true;
        radio.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
        await vi.waitFor(() => {
            expect(resolveSlowStatus).toBeTypeOf('function');
        });

        // While browser-sync status refresh is still pending, provider tiles must NOT lock or dim
        expect(host.querySelector('.cloud-provider-card.is-disabled')).toBeNull();
        for (const id of ['google-drive', 'dropbox', 'github-gist', 'browser-sync', 'webdav']) {
            expect(host.querySelector<HTMLInputElement>(`[data-testid="cloud-method-${id}"]`)!.disabled, id).toBe(false);
        }

        // Pointer leave clears suppressed tooltip cleanly
        browserCard.dispatchEvent(new dom.window.Event('pointerleave', {bubbles: true}));
        host.querySelector<HTMLElement>('[data-provider="google-drive"]')!.dispatchEvent(new dom.window.Event('pointerleave', {bubbles: true}));

        resolveSlowStatus({available: true, reason: '', account: {id: 'browser-sync:native', email: ''}, lastSyncedAt: 2000});
        await settle();
        expect(host.querySelector('[data-testid="cloud-e2ee-gate-setup"]')).toBeNull();
    });

    it('renders required locked switches in active selected state rather than muted disabled gray', () => {
        const baseScopeProps = {
            kind: 'github-gist' as const,
            busy: false,
            disabled: false,
            learningEnabled: false,
            includeSensitive: false,
            requireCustomPassphraseForSensitive: true,
            requireCustomPassphrase: true,
            hasPassphraseSupport: true,
            passphraseState: {...defaultPassphrase},
            e2eeEnabled: true,
            e2eeStatusTone: 'unlocked' as const,
            e2eeStatusText: 'Unlocked',
            showUnlockedBar: true,
            showEphemeralReadyBar: false,
            showUnlockBar: false,
            showAutoSyncRetentionNudge: false,
            justEnabledE2ee: false,
            e2eeValidationError: '',
            unlockDraft: '',
            unlockRemember: 'session' as const,
            unlockLengthValid: false,
            e2eeSetupVisible: false,
            e2eeDisableVisible: false,
            setupPassphrase: '',
            setupConfirm: '',
            setupRemember: 'session' as const,
            setupAcknowledged: false,
            setupStrength: 'too-short' as const,
            setupStrengthLabel: 'Too short',
            setupLengthValid: false,
            setupMismatch: false,
            canSubmitSetup: false,
        };

        const scopeHost = mountComponent(CloudSyncScopeSecurityBar, baseScopeProps);
        const basicPill = scopeHost.querySelector('.cloud-scope-pill.is-locked');
        const basicSwitch = scopeHost.querySelector('[data-testid="cloud-include-settings"]');
        const e2eeSwitch = scopeHost.querySelector('[data-testid="cloud-e2ee-toggle"]');

        expect(basicPill?.classList.contains('is-active')).toBe(true);
        expect(basicSwitch?.classList.contains('cloud-switch-required')).toBe(true);
        expect(basicSwitch?.getAttribute('aria-checked')).toBe('true');
        expect(basicSwitch?.hasAttribute('disabled')).toBe(true);
        expect(e2eeSwitch?.classList.contains('cloud-switch-required')).toBe(true);
        expect(e2eeSwitch?.getAttribute('aria-checked')).toBe('true');
        expect(e2eeSwitch?.hasAttribute('disabled')).toBe(true);

        const optionalE2eeHost = mountComponent(CloudSyncScopeSecurityBar, {
            ...baseScopeProps,
            kind: 'browser-sync',
            requireCustomPassphrase: false,
            e2eeEnabled: false,
        });
        expect(optionalE2eeHost.querySelector('[data-testid="cloud-e2ee-toggle"]')?.classList.contains('cloud-switch-required')).toBe(false);

        const requiredOffE2eeHost = mountComponent(CloudSyncScopeSecurityBar, {
            ...baseScopeProps,
            requireCustomPassphrase: true,
            e2eeEnabled: false,
        });
        expect(requiredOffE2eeHost.querySelector('[data-testid="cloud-e2ee-toggle"]')?.classList.contains('cloud-switch-required')).toBe(false);

        const cloudSyncCss = readFileSync(resolve(process.cwd(), 'src/features/settings/ui/cloud-sync/cloud-sync.css'), 'utf8');
        expect(cloudSyncCss).toContain('.cloud-scope-pill.is-locked .el-switch.is-checked.is-disabled');
        expect(cloudSyncCss).toContain('--el-switch-on-color: var(--fr-color-brand, var(--brand));');
        expect(cloudSyncCss).toContain('opacity: 1;');
        expect(cloudSyncCss).toContain('cursor: not-allowed;');
        expect(cloudSyncCss).not.toContain('--el-switch-on-color: var(--fr-color-line-strong');
        expect(cloudSyncCss).not.toContain('.cloud-scope-pill.is-locked .cloud-scope-copy strong');

        const frCloudCss = readFileSync(resolve(process.cwd(), 'src/features/settings/ui/cloud-sync/fluent-read-cloud-sync.css'), 'utf8');
        expect(frCloudCss).toContain('.fr-cloud-scope-pill.is-locked .fr-cloud-scope-check:checked:disabled');
        expect(frCloudCss).toContain('background: var(--fr-color-brand, var(--brand));');
    });
});
