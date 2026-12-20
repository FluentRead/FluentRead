import './helpers/vueDomFixture';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {App} from 'vue';
import type {DriveSyncPreview, DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import type {CloudPassphraseStatus} from '@/src/services/config/cloudPassphraseStore';
import type {CloudAutoSyncStatus} from '@/src/services/config/cloudAutoSync';

const dom = await vi.hoisted(async () => {
    const {parseHTML} = await import('linkedom');
    const {window, document} = parseHTML('<html><body></body></html>');
    for (const name of ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event', 'CustomEvent']) {
        Object.defineProperty(globalThis, name, {configurable: true, writable: true, value: (window as unknown as Record<string, unknown>)[name]});
    }
    return {window, document};
});
const mocks = vi.hoisted(() => ({success: vi.fn(), send: vi.fn(), errors: [] as unknown[]}));

import * as Vue from 'vue';
import RemoteConfigSync from '@/src/features/settings/ui/RemoteConfigSync.vue';
import {CloudBackupRequestError} from '@/src/services/config/cloudBackupClient';
import {googleDriveSyncClient} from '@/src/services/config/googleDriveSyncClient';
import {webDavBackupClient} from '@/src/services/config/webDavBackupClient';

vi.mock('webextension-polyfill', () => ({default: {runtime: {sendMessage: mocks.send}}}));
vi.mock('@/src/ui/i18n', () => ({useUiI18n: () => ({t: (key: string) => key, translateLegacy: (text: string) => text, language: Vue.ref('zh-CN')})}));
vi.mock('@element-plus/icons-vue', () => Object.fromEntries(['ArrowDown', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'CircleCheck', 'Delete', 'Download', 'Switch', 'Upload', 'User', 'Warning'].map(name => [name, {render: () => null}])));
vi.mock('element-plus/es/components/alert/style/css', () => ({}));
vi.mock('element-plus/es/components/input/style/css', () => ({}));
vi.mock('element-plus/es/components/pagination/style/css', () => ({}));
vi.mock('element-plus/es/components/popover/style/css', () => ({}));
vi.mock('element-plus/es/components/switch/style/css', () => ({}));
vi.mock('element-plus/es/components/tooltip/style/css', () => ({}));
vi.mock('element-plus', () => ({
    ElMessage: {success: (...args: unknown[]) => mocks.success(...args)},
    ElAlert: {props: ['title', 'description'], setup: (props: Record<string, unknown>) => () => Vue.h('div', {role: 'alert'}, [props.title as string, props.description as string])},
    ElIcon: {setup: (_: unknown, {slots}: any) => () => Vue.h('i', slots.default?.())},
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
    ElTooltip: {props: ['content'], setup: (props: any, {slots}: any) => () => Vue.h('div', {'data-tooltip-content': props.content}, [slots.default?.(), slots.content?.()])},
    ElPagination: {setup: () => () => Vue.h('div')},
}));

const apps = new Set<App>();
const storage = new Map<string, string>();

async function settle() {
    for (let i = 0; i < 12; i++) {
        await Promise.resolve();
        await Vue.nextTick();
    }
}

beforeEach(() => {
    mocks.success.mockClear();
    mocks.send.mockReset();
    mocks.errors.length = 0;
    storage.clear();
    dom.document.body.replaceChildren();
    vi.stubGlobal('localStorage', {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
    });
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

async function mountRemote(
    client: Record<string, unknown>,
    kind: 'webdav' | 'google-drive' = 'webdav',
    slots?: Record<string, (...args: unknown[]) => unknown>,
) {
    const host = dom.document.createElement('main');
    dom.document.body.append(host);
    let exposed: {refreshStatus?: () => Promise<void>} | null = null;
    const app = Vue.createApp({
        render: () => Vue.h(
            RemoteConfigSync,
            {
                client: client as never,
                kind,
                provider: kind === 'webdav' ? 'WebDAV' : 'Google Drive',
                ref: (value: unknown) => {exposed = value as {refreshStatus?: () => Promise<void>} | null;},
            },
            slots,
        ),
    });
    app.component('el-button', {props: ['disabled'], setup: (props: any, {attrs, slots}: any) => () => Vue.h('button', {...attrs, type: 'button', disabled: props.disabled}, slots.default?.())});
    app.component('el-dialog', {
        props: ['modelValue'],
        emits: ['closed', 'update:modelValue'],
        setup: (props: any, {attrs, slots}: any) => () => props.modelValue ? Vue.h('section', {...attrs, role: 'dialog'}, [slots.default?.(), slots.footer?.()]) : null,
    });
    const {ElSwitch} = await import('element-plus');
    app.component('el-switch', ElSwitch);
    app.config.warnHandler = () => {};
    app.config.errorHandler = error => mocks.errors.push(error);
    app.mount(host);
    apps.add(app);
    await settle();
    expect(mocks.errors).toEqual([]);
    Object.defineProperty(host, '__exposed', {configurable: true, value: () => exposed});
    return host as HTMLElement & {__exposed: () => {refreshStatus?: () => Promise<void>} | null};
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

function fullClient() {
    const account = {id: 'webdav:rev-1', email: 'u · dav.example.test'};
    const statusValue: DriveSyncStatus = {available: true, reason: '', account, lastSyncedAt: 1000};
    let passState: CloudPassphraseStatus = {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'};
    let autoState: CloudAutoSyncStatus = {
        enabled: false,
        intervalMinutes: 60,
        includeSensitive: false,
        learningScope: {includeVocabulary: false, includeVocabularyContext: false, includePersonalCorrections: false, includeReadingMaterials: false},
        state: 'idle',
        lastAttemptAt: null,
        lastSyncedAt: null,
        nextRetryAt: null,
        consecutiveFailures: 0,
        conflictCount: 0,
    };
    const previewValue: DriveSyncPreview = {
        id: 'preview-upgrade-1',
        account,
        hasRemote: true,
        includeSensitive: false,
        remoteIncludesSensitive: false,
        hasBaseline: true,
        keyMode: 'custom',
        remoteKeyMode: 'app',
        learningSummary: {
            vocabulary: {enabled: true, remoteAvailable: true, localCount: 3, remoteCount: 4, addedFromRemote: 2, updatedFromRemote: 1, addedToRemote: 1, updatedToRemote: 0, hasChanges: true},
            personalCorrections: {enabled: true, remoteAvailable: true, localCount: 2, remoteCount: 2, addedFromRemote: 0, updatedFromRemote: 0, addedToRemote: 0, updatedToRemote: 0, hasChanges: false},
            readingMaterials: {enabled: false, remoteAvailable: false, localCount: 0, remoteCount: 0, addedFromRemote: 0, updatedFromRemote: 0, addedToRemote: 0, updatedToRemote: 0, hasChanges: false},
            hasAnyChanges: true,
        },
        changes: [],
        expiresAt: Date.now() + 60_000,
    };
    return {
        status: vi.fn(async () => ({...statusValue})),
        prepare: vi.fn(async () => structuredClone(previewValue)),
        commit: vi.fn(async () => ({...statusValue})),
        cancel: vi.fn(async () => undefined),
        prepareDelete: vi.fn(async () => ({id: 'del-1', account, hasRemote: true, canDelete: true, expiresAt: Date.now() + 60_000})),
        commitDelete: vi.fn(async () => ({...statusValue, deleted: true})),
        passphraseStatus: vi.fn(async () => ({...passState})),
        configurePassphrase: vi.fn(async input => {
            passState = input.mode === 'app'
                ? {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'}
                : {mode: 'custom', hasStoredPassphrase: input.rememberScope !== 'none', storageScope: input.rememberScope ?? 'session'};
            return {...passState};
        }),
        clearPassphrase: vi.fn(async () => {
            passState = {mode: passState.mode, hasStoredPassphrase: false, storageScope: 'none'};
            return {...passState};
        }),
        autoSyncStatus: vi.fn(async () => ({...autoState})),
        configureAutoSync: vi.fn(async patch => {
            autoState = {...autoState, ...patch, learningScope: {...autoState.learningScope, ...(patch.learningScope ?? {})}};
            return {...autoState};
        }),
        runAutoSyncNow: vi.fn(async () => {
            autoState = {...autoState, state: 'synced', lastSyncedAt: 2000};
            return {...autoState};
        }),
    };
}

describe('RemoteConfigSync upgraded E2EE, learning sync, and auto-sync UI & client contracts', () => {
    it('guides custom E2EE setup via dialog, supports unlocked retention switch, lock, inline unlock, and disable confirmation', async () => {
        const client = fullClient();
        const host = await mountRemote(client);

        // Default compatible mode is a single compact switch row
        expect(host.querySelector('[data-testid="cloud-e2ee-status"]')?.textContent).toBe('settings.cloud.e2ee.badgeLegacy');
        expect(host.querySelector('[data-testid="cloud-e2ee-toggle"]')?.getAttribute('aria-checked')).toBe('false');
        expect(host.querySelector('[data-testid="cloud-e2ee-unlocked"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-unlock-bar"]')).toBeNull();

        // Turning on opens setup dialog; cancelling leaves compatible mode untouched
        await click(host, '[data-testid="cloud-e2ee-toggle"]');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-passphrase"]')).not.toBeNull();
        await click(host, '[data-testid="cloud-e2ee-setup-cancel"]');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-passphrase"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-toggle"]')?.getAttribute('aria-checked')).toBe('false');

        // Reopen setup dialog -> validate strength, confirm hint, mismatch, risk ack -> enable
        await click(host, '[data-testid="cloud-e2ee-toggle"]');
        await typeInput(host, '[data-testid="cloud-e2ee-setup-passphrase"]', 'short');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-strength"]')?.textContent).toBe('settings.cloud.e2ee.strength.too-short');
        expect(host.querySelector<HTMLButtonElement>('[data-testid="cloud-e2ee-setup-confirm-btn"]')!.disabled).toBe(true);

        await typeInput(host, '[data-testid="cloud-e2ee-setup-passphrase"]', 'StrongPassphrase!2026');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-strength"]')?.textContent).toBe('settings.cloud.e2ee.strength.strong');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-confirm-hint"]')?.textContent).toBe('settings.cloud.e2ee.confirmPlaceholder');
        await typeInput(host, '[data-testid="cloud-e2ee-setup-confirm"]', 'DifferentPassphrase!2026');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-mismatch"]')).not.toBeNull();
        expect(host.querySelector<HTMLButtonElement>('[data-testid="cloud-e2ee-setup-confirm-btn"]')!.disabled).toBe(true);

        await typeInput(host, '[data-testid="cloud-e2ee-setup-confirm"]', 'StrongPassphrase!2026');
        expect(host.querySelector('[data-testid="cloud-e2ee-setup-mismatch"]')).toBeNull();
        // Still disabled until risk acknowledgment checkbox is ticked
        expect(host.querySelector<HTMLButtonElement>('[data-testid="cloud-e2ee-setup-confirm-btn"]')!.disabled).toBe(true);
        const ack = host.querySelector<HTMLInputElement>('[data-testid="cloud-e2ee-setup-ack"]')!;
        ack.checked = true;
        ack.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
        await settle();

        await click(host, '[data-testid="cloud-e2ee-setup-confirm-btn"]');
        expect(client.configurePassphrase).toHaveBeenCalledWith({
            mode: 'custom',
            rememberScope: 'session',
            passphrase: 'StrongPassphrase!2026',
        });
        expect(host.querySelector('[data-testid="cloud-e2ee-status"]')?.textContent).toBe('settings.cloud.e2ee.rememberSessionTitle');
        expect(host.querySelector('[data-testid="cloud-e2ee-unlocked"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-upgrade-hint"]')).not.toBeNull();

        // Adaptive sensitive consent dialog reflects custom E2EE protection
        await click(host, '[data-testid="cloud-include-sensitive"]');
        expect(host.querySelector('[data-testid="cloud-consent-risk-text"]')?.textContent).toBe('settings.cloud.e2ee.consentRisk');
        await click(host, '[data-testid="cloud-consent-cancel"]');

        // WebDAV auto-sync enabled while on session retention shows nudge with one-click switch to device
        await click(host, '[data-testid="cloud-auto-sync-enabled"]');
        expect(host.querySelector('[data-testid="cloud-e2ee-autosync-nudge"]')).not.toBeNull();
        await click(host, '[data-testid="cloud-e2ee-autosync-fix"]');
        expect(client.configurePassphrase).toHaveBeenLastCalledWith({mode: 'custom', rememberScope: 'device'});
        expect(host.querySelector('[data-testid="cloud-e2ee-status"]')?.textContent).toBe('settings.cloud.e2ee.rememberDeviceTitle');
        expect(host.querySelector('[data-testid="cloud-e2ee-autosync-nudge"]')).toBeNull();

        // Lock clears stored passphrase -> inline single-input unlock bar appears
        await click(host, '[data-testid="cloud-e2ee-forget"]');
        expect(client.clearPassphrase).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-testid="cloud-e2ee-status"]')?.textContent).toBe('settings.cloud.e2ee.badgeLocked');
        expect(host.querySelector('[data-testid="cloud-e2ee-unlock-bar"]')).not.toBeNull();

        // Clicking sync while locked with empty input blocks network call and shows inline validation
        await click(host, '[data-testid="webdav-sync-now"]');
        expect(client.prepare).not.toHaveBeenCalled();
        expect(host.querySelector('[data-testid="cloud-e2ee-validation-error"]')?.textContent).toBe('settings.cloud.e2ee.passphraseRequired');

        // Direct sync from inline unlock bar verifies and auto-persists chosen retention on commit
        await typeInput(host, '[data-testid="cloud-e2ee-passphrase"]', 'StrongPassphrase!2026');
        await click(host, '[data-testid="webdav-sync-now"]');
        expect(client.prepare).toHaveBeenCalledWith(false, expect.objectContaining({
            keyMode: 'custom',
            passphrase: 'StrongPassphrase!2026',
        }));
        await click(host, '[data-testid="webdav-confirm"]');
        expect(client.configurePassphrase).toHaveBeenLastCalledWith({
            mode: 'custom',
            rememberScope: 'device',
            passphrase: 'StrongPassphrase!2026',
        });
        expect(host.querySelector('[data-testid="cloud-e2ee-unlocked"]')).not.toBeNull();

        // Toggling switch off opens disable confirmation dialog; confirm atomically switches back to legacy mode
        await click(host, '[data-testid="cloud-e2ee-toggle"]');
        expect(host.querySelector('[data-testid="cloud-e2ee-disable-confirm"]')).not.toBeNull();
        await click(host, '[data-testid="cloud-e2ee-disable-confirm"]');
        expect(client.configurePassphrase).toHaveBeenLastCalledWith({mode: 'app'});
        expect(host.querySelector('[data-testid="cloud-e2ee-status"]')?.textContent).toBe('settings.cloud.e2ee.badgeLegacy');

        // Passphrase-required error when syncing in legacy mode automatically opens inline single-input unlock bar
        client.prepare.mockRejectedValueOnce(new CloudBackupRequestError('locked', 'settings.cloud.e2ee.passphraseRequired'));
        await click(host, '[data-testid="webdav-sync-now"]');
        expect(host.querySelector('[data-testid="cloud-e2ee-toggle"]')?.getAttribute('aria-checked')).toBe('true');
        expect(host.querySelector('[data-testid="cloud-e2ee-unlock-bar"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-unlock-hint"]')?.textContent).toBe('settings.cloud.e2ee.passphraseRequired');
    });

    it('merges learning assets into a single toggle placed right after basic settings, and controls WebDAV auto-sync', async () => {
        const client = fullClient();
        const host = await mountRemote(client);

        // Scope order: basic settings -> merged learning data -> sensitive settings
        const scopeSwitchIds = [...host.querySelectorAll('[data-testid="cloud-sync-scope"] [role="switch"]')]
            .map(el => el.getAttribute('data-testid'));
        expect(scopeSwitchIds).toEqual([
            'cloud-include-settings',
            'cloud-include-learning',
            'cloud-include-sensitive',
        ]);

        // Merged learning toggle defaults OFF; enabling includes all 3 categories plus vocabulary contexts with no separate context sub-toggle
        expect(host.querySelector('[data-testid="cloud-include-vocabulary-context"]')).toBeNull();
        await click(host, '[data-testid="cloud-include-learning"]');
        expect(host.querySelector('[data-testid="cloud-include-vocabulary-context"]')).toBeNull();

        // Sync now sends all 3 learning categories plus vocabulary contexts enabled and shows per-category diff + E2EE upgrade banner in preview dialog
        await click(host, '[data-testid="webdav-sync-now"]');
        expect(client.prepare).toHaveBeenCalledWith(false, expect.objectContaining({
            learningScope: {
                includeVocabulary: true,
                includeVocabularyContext: true,
                includePersonalCorrections: true,
                includeReadingMaterials: true,
            },
        }));
        expect(host.querySelector('[data-testid="cloud-e2ee-upgrade-notice"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-learning-diff-vocabulary"]')?.textContent).toContain('settings.cloud.learning.diffMerge');
        expect(host.querySelector('[data-testid="cloud-learning-diff-corrections"]')?.textContent).toContain('settings.cloud.learning.noChanges');
        await click(host, '[data-testid="webdav-confirm"]');
        expect(client.commit).toHaveBeenCalledWith('preview-upgrade-1', 'merge', {}, {keyMode: 'app'});

        // Turning merged learning toggle off clears all learning flags including vocabulary context
        await click(host, '[data-testid="cloud-include-learning"]');
        expect(JSON.parse(storage.get('fluentread-cloud-backup-learning-scope')!)).toEqual({
            includeVocabulary: false,
            includeVocabularyContext: false,
            includePersonalCorrections: false,
            includeReadingMaterials: false,
        });

        // Legacy saved learning preference with includeVocabularyContext: false automatically enables context when learning is on
        storage.set('fluentread-cloud-backup-learning-scope', JSON.stringify({
            includeVocabulary: true,
            includeVocabularyContext: false,
            includePersonalCorrections: true,
            includeReadingMaterials: true,
        }));
        const upgradedClient = fullClient();
        const upgradedHost = await mountRemote(upgradedClient);
        await click(upgradedHost, '[data-testid="webdav-sync-now"]');
        expect(upgradedClient.prepare).toHaveBeenCalledWith(false, expect.objectContaining({
            learningScope: {
                includeVocabulary: true,
                includeVocabularyContext: true,
                includePersonalCorrections: true,
                includeReadingMaterials: true,
            },
        }));
        await click(upgradedHost, '[data-testid="webdav-confirm"]');
        storage.delete('fluentread-cloud-backup-learning-scope');

        // WebDAV auto-sync toggle, segmented interval change, and manual safe merge trigger
        await click(host, '[data-testid="cloud-auto-sync-enabled"]');
        expect(client.configureAutoSync).toHaveBeenCalledWith(expect.objectContaining({enabled: true}));
        await click(host, '[data-testid="cloud-auto-sync-interval-360"]');
        expect(client.configureAutoSync).toHaveBeenLastCalledWith({intervalMinutes: 360});
        await click(host, '[data-testid="cloud-auto-sync-run-now"]');
        expect(client.runAutoSyncNow).toHaveBeenCalledOnce();
        expect(host.querySelector('[data-testid="cloud-auto-sync-status"]')?.textContent).toBe('settings.cloud.autoSync.statusSynced');

        // Google Drive UI (without auto-sync) shows no-auto-sync device retention hint and supports one-time setup
        const driveClient = fullClient();
        delete (driveClient as Partial<typeof driveClient>).autoSyncStatus;
        delete (driveClient as Partial<typeof driveClient>).configureAutoSync;
        delete (driveClient as Partial<typeof driveClient>).runAutoSyncNow;
        const driveHost = await mountRemote(driveClient, 'google-drive');
        await click(driveHost, '[data-testid="cloud-e2ee-toggle"]');
        await click(driveHost, '[data-testid="cloud-e2ee-setup-remember-device"]');
        expect(driveHost.querySelector('[data-testid="cloud-e2ee-setup-remember-hint"]')?.textContent).toBe('settings.cloud.e2ee.rememberDeviceHint');
        await click(driveHost, '[data-testid="cloud-e2ee-setup-remember-none"]');
        await typeInput(driveHost, '[data-testid="cloud-e2ee-setup-passphrase"]', 'StrongPassphrase!2026');
        await typeInput(driveHost, '[data-testid="cloud-e2ee-setup-confirm"]', 'StrongPassphrase!2026');
        const driveAck = driveHost.querySelector<HTMLInputElement>('[data-testid="cloud-e2ee-setup-ack"]')!;
        driveAck.checked = true;
        driveAck.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
        await settle();
        await click(driveHost, '[data-testid="cloud-e2ee-setup-confirm-btn"]');
        expect(driveClient.configurePassphrase).toHaveBeenCalledWith({mode: 'custom', rememberScope: 'none'});
        expect(driveHost.querySelector('[data-testid="cloud-e2ee-ephemeral-ready"]')).not.toBeNull();
        expect(driveHost.querySelector('[data-testid="cloud-e2ee-status"]')?.textContent).toBe('settings.cloud.e2ee.rememberNoneTitle');
    });

    it('hides scope, E2EE, and auto-sync switches before storage is configured and omits redundant record fallback for custom record slots', async () => {
        const client = fullClient();
        let configured = false;
        client.status.mockImplementation(async () => (
            configured
                ? {available: true, reason: '', account: {id: 'webdav:rev-1', email: 'u · dav.example.test'}, lastSyncedAt: 1000}
                : {available: false, reason: '请先设置 WebDAV 服务器和应用密码。', account: null, lastSyncedAt: null}
        ));

        // WebDAV-style consumer supplies an empty #record slot while unconfigured:
        // no scope switches, no E2EE switch, no auto-sync switch, no delete entry, and no fallback reason text next to setup button.
        const host = await mountRemote(client, 'webdav', {
            connection: () => (configured ? null : Vue.h('div', {class: 'webdav-connection'}, '尚未设置 WebDAV')),
            actions: () => Vue.h('button', {type: 'button', 'data-testid': 'webdav-setup'}, '设置 WebDAV'),
            record: () => (configured ? Vue.h('div', {class: 'webdav-record'}, 'u') : null),
        });
        expect(host.querySelector('[data-testid="cloud-sync-scope"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-section"]')).toBeNull();
        expect(host.querySelector('[data-testid="cloud-auto-sync-enabled"]')).toBeNull();
        expect(host.querySelector('[data-testid="webdav-delete-backup"]')).toBeNull();
        expect(host.querySelector('.drive-record')).toBeNull();
        expect(host.textContent).not.toContain('请先设置 WebDAV 服务器和应用密码。');
        expect(host.querySelector('[data-testid="webdav-setup"]')).not.toBeNull();

        // Once WebDAV is configured and status refreshes, all sync controls and switches appear cleanly.
        configured = true;
        await host.__exposed()?.refreshStatus?.();
        await settle();
        expect(host.querySelector('[data-testid="cloud-sync-scope"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-e2ee-section"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="cloud-auto-sync-enabled"]')).not.toBeNull();
        expect(host.querySelector('[data-testid="webdav-delete-backup"]')).not.toBeNull();
        expect(host.querySelector('.webdav-record')?.textContent).toBe('u');

        // Without a custom #record slot (e.g. unavailable Google Drive), switches stay hidden while the unavailability reason remains visible.
        const unavailableDrive = fullClient();
        unavailableDrive.status.mockResolvedValue({available: false, reason: '当前浏览器暂不支持 Google Drive 授权', account: null, lastSyncedAt: null});
        const driveHost = await mountRemote(unavailableDrive, 'google-drive');
        expect(driveHost.querySelector('[data-testid="cloud-sync-scope"]')).toBeNull();
        expect(driveHost.querySelector('[data-testid="cloud-e2ee-section"]')).toBeNull();
        expect(driveHost.querySelector('.drive-record')?.textContent).toContain('当前浏览器暂不支持 Google Drive 授权');
    });

    it('sends extended passphrase, learningScope, and autoSync messages from typed clients', async () => {
        mocks.send.mockResolvedValue({success: true, data: {ok: true}});
        await googleDriveSyncClient.passphraseStatus();
        await googleDriveSyncClient.configurePassphrase({mode: 'custom', passphrase: 'StrongPassphrase!2026', rememberScope: 'session'});
        await googleDriveSyncClient.clearPassphrase();
        await googleDriveSyncClient.prepare(false, {
            keyMode: 'custom',
            passphrase: 'StrongPassphrase!2026',
            learningScope: {includeVocabulary: true, includeVocabularyContext: false, includePersonalCorrections: false, includeReadingMaterials: false},
        });
        await googleDriveSyncClient.commit('p1', 'merge', {'0': 'local'}, {keyMode: 'custom', passphrase: 'StrongPassphrase!2026'});
        await webDavBackupClient.autoSyncStatus();
        await webDavBackupClient.configureAutoSync({enabled: true, intervalMinutes: 30});
        await webDavBackupClient.runAutoSyncNow();

        expect(mocks.send.mock.calls.map(([msg]) => msg.action)).toEqual([
            'passphraseStatus',
            'configurePassphrase',
            'clearPassphrase',
            'prepare',
            'commit',
            'autoSyncStatus',
            'configureAutoSync',
            'runAutoSyncNow',
        ]);
    });

    it('refreshes autoSyncStatus after commit, passphrase updates, and deletion, and keeps valid status on partial refresh failure', async () => {
        const client = fullClient();
        let currentAutoState: CloudAutoSyncStatus = {
            enabled: true,
            intervalMinutes: 60,
            includeSensitive: false,
            learningScope: {includeVocabulary: false, includeVocabularyContext: false, includePersonalCorrections: false, includeReadingMaterials: false},
            state: 'conflict',
            lastAttemptAt: 1000,
            lastSyncedAt: 900,
            nextRetryAt: null,
            consecutiveFailures: 0,
            conflictCount: 2,
        };
        client.autoSyncStatus.mockImplementation(async () => ({...currentAutoState}));
        client.commit.mockImplementation(async () => {
            currentAutoState = {...currentAutoState, state: 'synced', conflictCount: 0};
            return {available: true, reason: '', account: {id: 'webdav:rev-1', email: 'u · dav.example.test'}, lastSyncedAt: 2000};
        });
        client.configurePassphrase.mockImplementation(async input => {
            if (currentAutoState.state === 'passphrase-locked') currentAutoState = {...currentAutoState, state: 'idle'};
            return input.mode === 'app'
                ? {mode: 'app', hasStoredPassphrase: false, storageScope: 'none'}
                : {mode: 'custom', hasStoredPassphrase: input.rememberScope !== 'none', storageScope: input.rememberScope ?? 'session'};
        });
        client.commitDelete.mockImplementation(async () => {
            currentAutoState = {...currentAutoState, state: 'idle', conflictCount: 0};
            return {available: true, reason: '', account: null, lastSyncedAt: null, deleted: true};
        });

        const host = await mountRemote(client);
        expect(host.querySelector('[data-testid="cloud-auto-sync-badge"]')?.textContent).toBe('settings.cloudHub.autoSync.badgeConflict');

        // Manual commit refreshes autoSyncStatus -> conflict clears to synced
        await click(host, '[data-testid="webdav-sync-now"]');
        await click(host, '[data-testid="webdav-confirm"]');
        expect(host.querySelector('[data-testid="cloud-auto-sync-badge"]')?.textContent).toBe('settings.cloudHub.autoSync.badgeSynced');

        // Passphrase setup clears passphrase-locked autoSync state
        currentAutoState = {...currentAutoState, state: 'passphrase-locked'};
        await host.__exposed()?.refreshStatus?.();
        await settle();
        expect(host.querySelector('[data-testid="cloud-auto-sync-badge"]')?.textContent).toBe('settings.cloudHub.autoSync.badgeLocked');
        await click(host, '[data-testid="cloud-e2ee-toggle"]');
        await typeInput(host, '[data-testid="cloud-e2ee-setup-passphrase"]', 'Secret123456');
        await typeInput(host, '[data-testid="cloud-e2ee-setup-confirm"]', 'Secret123456');
        const ack = host.querySelector<HTMLInputElement>('[data-testid="cloud-e2ee-setup-ack"]')!;
        ack.checked = true;
        ack.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
        await settle();
        await click(host, '[data-testid="cloud-e2ee-setup-confirm-btn"]');
        expect(host.querySelector('[data-testid="cloud-auto-sync-badge"]')?.textContent).toBe('settings.cloudHub.autoSync.badgeIdle');

        // Commit delete also refreshes autoSyncStatus
        currentAutoState = {...currentAutoState, state: 'conflict', conflictCount: 1};
        await host.__exposed()?.refreshStatus?.();
        await settle();
        await click(host, '[data-testid="webdav-delete-backup"]');
        await typeInput(host, '#webdav-delete-verification', 'settings.cloud.deletePhrase');
        await click(host, '[data-testid="cloud-delete-confirm"]');
        expect(host.querySelector('[data-testid="cloud-auto-sync-badge"]')?.textContent).toBe('settings.cloudHub.autoSync.badgeIdle');

        // Transient autoSyncStatus failure preserves valid status.available=true instead of showing unavailable
        client.autoSyncStatus.mockRejectedValueOnce(new Error('auto sync transient failure'));
        await host.__exposed()?.refreshStatus?.();
        await settle();
        expect(host.querySelector('[data-testid="webdav-sync-now"]')).not.toBeNull();
        expect(host.textContent).toContain('auto sync transient failure');

        // Transient passphraseStatus failure also preserves valid status.available=true
        client.passphraseStatus.mockRejectedValueOnce(new Error('passphrase transient failure'));
        await host.__exposed()?.refreshStatus?.();
        await settle();
        expect(host.querySelector('[data-testid="webdav-sync-now"]')).not.toBeNull();
        expect(host.textContent).toContain('passphrase transient failure');
    });

    it('isolates scope preferences per provider with legacy fallback, reconciles autoSync scope, resets learning on storage clear, and surfaces autoSync patch failures', async () => {
        // Explicit webdav=false while backend autoSync still has includeSensitive=true -> reconciles backend down to false
        storage.set('fluentread-cloud-backup-include-sensitive', 'false');
        storage.set('fluentread-cloud-backup-learning-scope', JSON.stringify({
            includeVocabulary: true,
            includeVocabularyContext: false,
            includePersonalCorrections: false,
            includeReadingMaterials: false,
        }));
        const webdavClient = fullClient();
        const enabledAuto: CloudAutoSyncStatus = {
            enabled: true,
            intervalMinutes: 60,
            includeSensitive: true,
            learningScope: {includeVocabulary: true, includeVocabularyContext: true, includePersonalCorrections: false, includeReadingMaterials: false},
            state: 'synced',
            lastAttemptAt: 1000,
            lastSyncedAt: 1000,
            nextRetryAt: null,
            consecutiveFailures: 0,
            conflictCount: 0,
        };
        let webdavAutoState: CloudAutoSyncStatus = {...enabledAuto};
        webdavClient.autoSyncStatus.mockImplementation(async () => ({...webdavAutoState}));
        webdavClient.configureAutoSync.mockImplementation(async patch => {
            webdavAutoState = {...webdavAutoState, ...patch, learningScope: {...webdavAutoState.learningScope, ...(patch.learningScope ?? {})}};
            return {...webdavAutoState};
        });
        const host = await mountRemote(webdavClient, 'webdav');
        expect(webdavClient.configureAutoSync).toHaveBeenCalledWith({
            includeSensitive: false,
            learningScope: {
                includeVocabulary: true,
                includeVocabularyContext: true,
                includePersonalCorrections: true,
                includeReadingMaterials: true,
            },
        });

        // Storage clear event (key: null) resets learningScope back to false
        storage.clear();
        const clearEvent = new dom.window.Event('storage');
        Object.assign(clearEvent, {storageArea: localStorage, key: null, newValue: null});
        dom.window.dispatchEvent(clearEvent);
        await settle();
        expect(host.querySelector('[data-testid="cloud-include-learning"]')?.getAttribute('aria-checked')).toBe('false');

        // Surfacing configureAutoSync patch error instead of swallowing it
        webdavClient.configureAutoSync.mockRejectedValueOnce(new Error('auto sync patch failed'));
        await click(host, '[data-testid="cloud-include-learning"]');
        expect(host.textContent).toContain('auto sync patch failed');

        // When localStorage has no explicit keys but backend autoSync has includeSensitive=true & learning enabled, UI reflects actual backend scope
        storage.clear();
        const adoptedClient = fullClient();
        adoptedClient.autoSyncStatus.mockResolvedValue({
            ...enabledAuto,
            includeSensitive: true,
            learningScope: {includeVocabulary: true, includeVocabularyContext: true, includePersonalCorrections: true, includeReadingMaterials: true},
        });
        const adoptedHost = await mountRemote(adoptedClient, 'webdav');
        expect(adoptedHost.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('true');
        expect(adoptedHost.querySelector('[data-testid="cloud-include-learning"]')?.getAttribute('aria-checked')).toBe('true');

        // Non-webdav provider falls back to legacy key on read, writes to per-provider key without clobbering webdav, and handles legacy storage events
        storage.set('fluentread-cloud-backup-include-sensitive', 'true');
        const driveClient = fullClient();
        delete (driveClient as Partial<typeof driveClient>).autoSyncStatus;
        delete (driveClient as Partial<typeof driveClient>).configureAutoSync;
        delete (driveClient as Partial<typeof driveClient>).runAutoSyncNow;
        const driveHost = await mountRemote(driveClient, 'google-drive');
        expect(driveHost.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('true');
        await click(driveHost, '[data-testid="cloud-include-sensitive"]');
        expect(storage.get('fluentread-cloud-backup-include-sensitive:google-drive')).toBe('false');
        expect(storage.get('fluentread-cloud-backup-include-sensitive')).toBe('true');

        // Legacy storage events ignore throwing localStorage.getItem without crashing or mutating state
        const throwingStorage = {
            getItem: () => { throw new Error('storage blocked'); },
            setItem: (key: string, value: string) => storage.set(key, value),
        };
        vi.stubGlobal('localStorage', throwingStorage);
        const legacySensitiveEvent = new dom.window.Event('storage');
        Object.assign(legacySensitiveEvent, {storageArea: throwingStorage, key: 'fluentread-cloud-backup-include-sensitive', newValue: 'true'});
        const legacyLearningEvent = new dom.window.Event('storage');
        Object.assign(legacyLearningEvent, {storageArea: throwingStorage, key: 'fluentread-cloud-backup-learning-scope', newValue: JSON.stringify({includeVocabulary: true})});
        dom.window.dispatchEvent(legacySensitiveEvent);
        dom.window.dispatchEvent(legacyLearningEvent);
        await settle();
        expect(driveHost.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('false');
        expect(driveHost.querySelector('[data-testid="cloud-include-learning"]')?.getAttribute('aria-checked')).toBe('false');

        // When per-provider key is absent, legacy sensitive storage event updates state cleanly
        const normalStorage = {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
        };
        vi.stubGlobal('localStorage', normalStorage);
        storage.delete('fluentread-cloud-backup-include-sensitive:google-drive');
        Object.assign(legacySensitiveEvent, {storageArea: normalStorage});
        dom.window.dispatchEvent(legacySensitiveEvent);
        await settle();
        expect(driveHost.querySelector('[data-testid="cloud-include-sensitive"]')?.getAttribute('aria-checked')).toBe('true');
    });

    it('clears sensitive passphrase drafts and detaches storage listener on KeepAlive deactivation, and suppresses late error statusUpdated after unmount', async () => {
        const addedStorage: unknown[] = [];
        const removedStorage: unknown[] = [];
        vi.stubGlobal('window', {
            addEventListener: (type: string, listener: unknown) => {
                if (type === 'storage') addedStorage.push(listener);
            },
            removeEventListener: (type: string, listener: unknown) => {
                if (type === 'storage') removedStorage.push(listener);
            },
        });
        {
            const client = fullClient();
            const active = Vue.ref(true);
            const emittedStatuses: DriveSyncStatus[] = [];
            const {ElSwitch} = await import('element-plus');
            const registerUi = (app: App) => {
                app.component('el-button', {props: ['disabled'], setup: (props: any, {attrs, slots}: any) => () => Vue.h('button', {...attrs, type: 'button', disabled: props.disabled}, slots.default?.())});
                app.component('el-dialog', {
                    props: ['modelValue'],
                    emits: ['closed', 'update:modelValue'],
                    setup: (props: any, {attrs, slots}: any) => () => props.modelValue ? Vue.h('section', {...attrs, role: 'dialog'}, [slots.default?.(), slots.footer?.()]) : null,
                });
                app.component('el-switch', ElSwitch);
                app.config.warnHandler = () => {};
                app.config.errorHandler = error => mocks.errors.push(error);
            };

            const host = dom.document.createElement('div');
            dom.document.body.appendChild(host);
            const app = Vue.createApp({
                setup: () => () => Vue.h(Vue.KeepAlive, null, {
                    default: () => (active.value
                        ? Vue.h(RemoteConfigSync, {
                            key: 'webdav',
                            client,
                            provider: 'WebDAV',
                            kind: 'webdav',
                            onStatusUpdated: (next: DriveSyncStatus) => emittedStatuses.push(next),
                        })
                        : null),
                }),
            });
            registerUi(app);
            app.mount(host);
            apps.add(app);
            await settle();

            expect(addedStorage).toHaveLength(1);
            expect(removedStorage).toHaveLength(0);
            expect(emittedStatuses).toHaveLength(1);

            // Configure one-time (ephemeral) E2EE passphrase so ephemeralReadyPassphrase is held in memory
            await click(host, '[data-testid="cloud-e2ee-toggle"]');
            await click(host, '[data-testid="cloud-e2ee-setup-remember-none"]');
            await typeInput(host, '[data-testid="cloud-e2ee-setup-passphrase"]', 'TransientSecret!2026');
            await typeInput(host, '[data-testid="cloud-e2ee-setup-confirm"]', 'TransientSecret!2026');
            const ack = host.querySelector<HTMLInputElement>('[data-testid="cloud-e2ee-setup-ack"]')!;
            ack.checked = true;
            ack.dispatchEvent(new dom.window.Event('change', {bubbles: true}));
            await settle();
            await click(host, '[data-testid="cloud-e2ee-setup-confirm-btn"]');
            expect(host.querySelector('[data-testid="cloud-e2ee-ephemeral-ready"]')).not.toBeNull();

            // Deactivate via KeepAlive -> storage listener detached and ephemeral passphrase cleared
            active.value = false;
            await settle();
            expect(removedStorage).toHaveLength(1);

            // Reactivate -> storage listener reattached, ephemeral ready bar is gone and unlock prompt is empty
            active.value = true;
            await settle();
            expect(addedStorage).toHaveLength(2);
            expect(host.querySelector('[data-testid="cloud-e2ee-ephemeral-ready"]')).toBeNull();
            expect(host.querySelector('[data-testid="cloud-e2ee-unlock-bar"]')).not.toBeNull();
            expect(host.querySelector<HTMLInputElement>('[data-testid="cloud-e2ee-unlock-input"]')?.value ?? '').toBe('');

            apps.delete(app);
            app.unmount();
            host.remove();
            expect(removedStorage).toHaveLength(2);

            // Unmounting while refreshStatus is in flight must not emit fallback statusUpdated on rejection
            let rejectStatus!: (error: Error) => void;
            const lateClient = fullClient();
            lateClient.status.mockImplementationOnce(() => new Promise((_resolve, reject) => {
                rejectStatus = reject;
            }));
            const lateStatuses: DriveSyncStatus[] = [];
            const lateHost = dom.document.createElement('div');
            dom.document.body.appendChild(lateHost);
            const lateApp = Vue.createApp({
                setup: () => () => Vue.h(RemoteConfigSync, {
                    client: lateClient,
                    provider: 'WebDAV',
                    kind: 'webdav',
                    onStatusUpdated: (next: DriveSyncStatus) => lateStatuses.push(next),
                }),
            });
            registerUi(lateApp);
            lateApp.mount(lateHost);
            await settle();
            lateApp.unmount();
            lateHost.remove();
            rejectStatus(new Error('network lost after unmount'));
            await settle();
            expect(lateStatuses).toEqual([]);
        }
    });
});
