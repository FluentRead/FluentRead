<!--
@file src/features/settings/ui/CloudConfigBackup.vue
文件职责：作为 FluentRead 多供应商云同步（Google Drive、Dropbox、GitHub Gist、浏览器原生同步、WebDAV、FluentRead 云及按构建开启的 OneDrive）的克制统一入口中心，提供零抖动卡片切换与动态隐私安全说明。
主要内容：展示极简定高的供应商图标瓷砖网格（品牌 SVG 图标、名称、状态圆点与单行克制状态文案），将零知识端到端加密的 FluentRead 云与其他多供应商统一呈现；Safari 隐藏依赖浏览器 OAuth 的供应商并默认选中 WebDAV，完整能力标签与简介收敛至悬停气泡；顶部隐私盾牌浮层随所选供应商动态说明加密保障、存储位置与权限边界；静态导入全部供应商面板并通过 KeepAlive 与预探测状态缓存消除切换闪烁与高度抖动，油猴构建编译期裁剪全部同步面板，持久化上次选择并在忙碌时锁定切换。
模块边界：只持有供应商选择、最近观测状态缓存与忙碌锁状态；各供应商凭据、OAuth 授权、零知识保险库与同步事务均由独立包装组件及后台客户端执行。
-->
<template>
  <section class="cloud-backup" aria-labelledby="cloud-backup-title" data-testid="cloud-config-backup">
    <header class="settings-card-heading">
      <div class="settings-card-heading-copy">
        <h2 id="cloud-backup-title">{{ t('settings.cloud.title') }}</h2>
        <p class="cloud-description">{{ t('settings.cloud.description') }}</p>
      </div>
      <el-tooltip effect="light" placement="bottom-end" :show-after="150" :trigger="['hover', 'focus']">
        <template #content>
          <div class="cloud-privacy-help" data-testid="cloud-privacy-content">
            <strong>{{ t('settings.drive.privacyTitle') }}</strong>
            <ul v-if="selected === 'fluentread-cloud'">
              <li>{{ tc('privacy.e2ee') }}</li>
              <li>{{ tc('privacy.scope') }}</li>
              <li>{{ tc('privacy.metadata') }}</li>
            </ul>
            <ul v-else>
              <li>{{ t('settings.cloud.privacyEncryption') }}</li>
              <li>{{ t(privacyStorageKey) }}</li>
              <li>{{ t(privacyAuthKey) }}</li>
              <li>{{ t('settings.drive.privacyExcluded') }}</li>
            </ul>
          </div>
        </template>
        <button type="button" class="cloud-privacy" :aria-label="t('settings.drive.privacyTitle')" data-testid="cloud-backup-privacy">
          <el-icon><Lock /></el-icon>{{ t('settings.drive.privacyBadge') }}
        </button>
      </el-tooltip>
    </header>

    <template v-if="hasExtensionBackground && providers.length > 1">
      <div
        class="cloud-methods cloud-provider-grid"
        :class="{'is-quad': providers.length === 4}"
        role="radiogroup"
        :aria-label="t('settings.cloud.method')"
        data-testid="cloud-provider-grid"
      >
        <el-tooltip
          v-for="item in providers"
          :key="item.id"
          effect="light"
          placement="top"
          :show-after="200"
        >
          <template #content>
            <div class="cloud-provider-tooltip" :data-testid="`cloud-provider-tooltip-${item.id}`">
              <strong>{{ item.label }}</strong>
              <p>{{ item.summary }}</p>
              <span class="cloud-provider-tooltip-tags">{{ item.pills.map(pill => t(pill)).join(' · ') }}</span>
            </div>
          </template>
          <label
            class="cloud-provider-card"
            :class="{'is-selected': selected === item.id, 'is-disabled': busy}"
            :data-provider="item.id"
          >
            <input
              v-model="selected"
              type="radio"
              name="cloud-backup-method"
              :value="item.id"
              :disabled="busy"
              :data-testid="`cloud-method-${item.id}`"
            />
            <span class="cloud-provider-head">
              <span class="cloud-provider-icon" aria-hidden="true">
                <svg v-if="item.id === 'fluentread-cloud'" viewBox="0 0 20 20" fill="none">
                  <path d="M6.4 15.2H5.6a3.4 3.4 0 01-.3-6.8A4.8 4.8 0 0114.6 7a3 3 0 011.2 5.7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                  <rect x="8.2" y="12.2" width="5.6" height="4.4" rx="1.1" stroke="currentColor" stroke-width="1.4" />
                  <path d="M9.6 12.2v-1.3a1.4 1.4 0 012.8 0v1.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                </svg>
                <svg v-else-if="item.id === 'google-drive'" viewBox="0 0 20 20" fill="none">
                  <path d="M6.8 3.2h6.4l4.5 7.8-3.2 5.5H5.5l-3.2-5.5 4.5-7.8z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
                  <path d="M6.8 3.2l6.4 11.1M2.3 11h15.4" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                </svg>
                <svg v-else-if="item.id === 'onedrive'" viewBox="0 0 20 20" fill="none">
                  <path d="M6.4 15.2h8.2a3.2 3.2 0 00.5-6.4A4.6 4.6 0 006.3 7.5a3.5 3.5 0 00.1 7.7z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" />
                </svg>
                <svg v-else-if="item.id === 'dropbox'" viewBox="0 0 20 20" fill="none">
                  <path d="M6 3.5L10 6l-4 2.5L2 6l4-2.5zm8 0L18 6l-4 2.5L10 6l4-2.5zM2 11l4-2.5L10 11l-4 2.5L2 11zm12-2.5L18 11l-4 2.5L10 11l4-2.5zM6 15.2l4-2.5 4 2.5-4 2.3-4-2.3z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                </svg>
                <svg v-else-if="item.id === 'github-gist'" viewBox="0 0 20 20" fill="none">
                  <path d="M7.2 6.5L3.5 10l3.7 3.5M12.8 6.5L16.5 10l-3.7 3.5M11.2 4.5L8.8 15.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <svg v-else-if="item.id === 'browser-sync'" viewBox="0 0 20 20" fill="none">
                  <path d="M15.6 8.3A6 6 0 005.2 6.2M4.4 11.7a6 6 0 0010.4 2.1" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
                  <path d="M15.8 5.2v3.2h-3.2M4.2 14.8v-3.2h3.2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <svg v-else viewBox="0 0 20 20" fill="none">
                  <rect x="3" y="4" width="14" height="4.8" rx="1.4" stroke="currentColor" stroke-width="1.5" />
                  <rect x="3" y="11.2" width="14" height="4.8" rx="1.4" stroke="currentColor" stroke-width="1.5" />
                  <circle cx="6.2" cy="6.4" r="0.8" fill="currentColor" />
                  <circle cx="6.2" cy="13.6" r="0.8" fill="currentColor" />
                </svg>
              </span>
              <span class="cloud-provider-title">{{ item.shortLabel ?? item.label }}</span>
              <span
                class="cloud-provider-dot"
                :class="providerDotClass(item.id)"
                :aria-hidden="true"
                :data-testid="`cloud-status-dot-${item.id}`"
              />
            </span>
            <span
              class="cloud-provider-caption"
              :class="providerCaption(item.id).toneClass"
              :data-testid="`cloud-status-pill-${item.id}`"
            >{{ providerCaption(item.id).label }}</span>
          </label>
        </el-tooltip>
      </div>
    </template>
    <el-alert v-if="!hasExtensionBackground" :title="t('settings.cloud.unavailable')" type="info" :closable="false" show-icon />
    <div v-else class="cloud-workspace" data-testid="cloud-provider-workspace">
      <KeepAlive>
        <FluentReadCloudSync
          v-if="selected === 'fluentread-cloud'"
          key="fluentread-cloud"
          :animated="props.animated"
          @busy="busy = $event"
          @cloud-status-updated="recordCloudStatus"
        />
        <component
          :is="activeRemotePanel"
          v-else
          :key="selected"
          :initial-status="observedStatuses[selected]"
          @busy="busy = $event"
          @status-updated="statusHandlers[selected]"
        />
      </KeepAlive>
    </div>
  </section>
</template>

<script setup lang="ts">
import {computed, onMounted, onUnmounted, reactive, ref, watch, type Component} from 'vue';
import browser from 'webextension-polyfill';
import {ElAlert, ElTooltip} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/tooltip/style/css';
import {Lock} from '@element-plus/icons-vue';
import {CLOUD_SYNC_PROVIDER_IDS, isCloudSyncProviderId, type CloudSyncProviderId} from '@/src/core/config/cloudSync';
import {formatFluentReadCloudMessage, type FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import {ONEDRIVE_CLIENT_ID_PATTERN} from '@/src/platform/onedrive/constants';
import type {CloudSyncStatusSnapshot} from '@/src/services/config/fluentReadCloudBridge';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import {useUiI18n} from '@/src/ui/i18n';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import FluentReadCloudSync from './FluentReadCloudSync.vue';
import GoogleDriveSync from './GoogleDriveSync.vue';
import WebDavBackup from './WebDavBackup.vue';
import OneDriveSync from './OneDriveSync.vue';
import DropboxSync from './DropboxSync.vue';
import GitHubGistSync from './GitHubGistSync.vue';
import BrowserSyncBackup from './BrowserSyncBackup.vue';

declare const __FLUENTREAD_ONEDRIVE_CLIENT_ID__: string | undefined;

type CloudHubProviderId = 'fluentread-cloud' | CloudSyncProviderId;

const props = withDefaults(defineProps<{animated?: boolean}>(), {animated: true});
const i18n = useUiI18n();
const t = i18n.t;
const hasExtensionBackground = import.meta.env.BROWSER !== 'userscript';
const isSafari = browserCapabilities.browser === 'safari' || import.meta.env.BROWSER === 'safari';
const oneDriveEnabled = typeof __FLUENTREAD_ONEDRIVE_CLIENT_ID__ === 'string'
  && ONEDRIVE_CLIENT_ID_PATTERN.test(__FLUENTREAD_ONEDRIVE_CLIENT_ID__.trim());
const safariUnsupportedProviders = new Set<CloudSyncProviderId>(['google-drive', 'onedrive', 'dropbox']);

function tc(key: FluentReadCloudMessageKey): string {
  return formatFluentReadCloudMessage(key, i18n.language?.value ?? 'zh-CN');
}

function isCloudHubProviderId(value: unknown): value is CloudHubProviderId {
  return value === 'fluentread-cloud' || isCloudSyncProviderId(value);
}

const remotePanelComponents: Readonly<Record<CloudSyncProviderId, Component>> = {
  'google-drive': GoogleDriveSync,
  onedrive: OneDriveSync,
  dropbox: DropboxSync,
  'github-gist': GitHubGistSync,
  'browser-sync': BrowserSyncBackup,
  webdav: WebDavBackup,
};

const providerBrandNames: Readonly<Record<CloudSyncProviderId, string>> = {
  'google-drive': 'Google Drive',
  onedrive: 'Microsoft OneDrive',
  dropbox: 'Dropbox',
  'github-gist': 'GitHub Gist',
  'browser-sync': '',
  webdav: 'WebDAV',
};

const providerPillsMap: Readonly<Record<CloudHubProviderId, readonly string[]>> = {
  'fluentread-cloud': ['settings.cloudHub.pill.crossBrowser', 'settings.cloudHub.pill.autoSync'],
  'google-drive': ['settings.cloudHub.pill.chromiumDesktop'],
  onedrive: ['settings.cloudHub.pill.crossBrowser'],
  dropbox: ['settings.cloudHub.pill.crossBrowser'],
  'github-gist': ['settings.cloudHub.pill.crossBrowser', 'settings.cloudHub.pill.autoSync'],
  'browser-sync': ['settings.cloudHub.pill.zeroConfig', 'settings.cloudHub.pill.autoSync'],
  webdav: ['settings.cloudHub.pill.crossBrowser', 'settings.cloudHub.pill.autoSync'],
};

const providerStatusMessageTypes: Readonly<Record<CloudSyncProviderId, string>> = {
  'google-drive': 'googleDriveEncryptedSync',
  onedrive: 'oneDriveEncryptedSync',
  dropbox: 'dropboxEncryptedSync',
  'github-gist': 'githubGistConfigSync',
  'browser-sync': 'browserNativeConfigSync',
  webdav: 'webDavConfigBackup',
};

const visibleRemoteProviderIds = CLOUD_SYNC_PROVIDER_IDS.filter(id => (
  (id !== 'onedrive' || oneDriveEnabled)
  && (!isSafari || !safariUnsupportedProviders.has(id))
));

const visibleProviderIds: readonly CloudHubProviderId[] = [...visibleRemoteProviderIds, 'fluentread-cloud'];

const providers = computed(() => visibleProviderIds.map(id => {
  if (id === 'fluentread-cloud') {
    return {
      id,
      label: tc('provider.name'),
      shortLabel: tc('provider.shortName'),
      summary: tc('provider.summary'),
      pills: providerPillsMap[id],
    };
  }
  return {
    id,
    label: id === 'browser-sync' ? t('settings.cloudHub.provider.browser-sync.name') : providerBrandNames[id],
    shortLabel: undefined,
    summary: t(`settings.cloudHub.provider.${id}.summary`),
    pills: providerPillsMap[id],
  };
}));

const selected = ref<CloudHubProviderId>(isSafari ? 'webdav' : 'google-drive');
const busy = ref(false);
const observedStatuses = reactive<Partial<Record<CloudSyncProviderId, DriveSyncStatus>>>({});
const observedCloudStatus = ref<CloudSyncStatusSnapshot | null>(null);

try {
  const saved = localStorage.getItem('fluentread-cloud-backup-method');
  if (isCloudHubProviderId(saved) && visibleProviderIds.includes(saved)) selected.value = saved;
} catch { /* 存储受限时仍可使用默认选择。 */ }

watch(selected, value => {
  try {localStorage.setItem('fluentread-cloud-backup-method', value);} catch { /* 选择仍对本次页面有效。 */ }
});

const activeRemotePanel = computed(() => remotePanelComponents[selected.value === 'fluentread-cloud' ? 'google-drive' : selected.value]);
const privacyStorageKey = computed(() => (
  selected.value === 'google-drive'
    ? 'settings.drive.privacyStorage'
    : selected.value === 'webdav'
      ? 'settings.cloud.privacyWebDavStorage'
      : `settings.cloudHub.privacy.storage.${selected.value}`
));
const privacyAuthKey = computed(() => (
  selected.value === 'google-drive'
    ? 'settings.drive.privacyAuthorization'
    : selected.value === 'webdav'
      ? 'settings.cloud.privacyWebDavConnection'
      : `settings.cloudHub.privacy.auth.${selected.value}`
));

function recordStatus(providerId: CloudSyncProviderId, nextStatus: DriveSyncStatus) {
  observedStatuses[providerId] = nextStatus;
}

const statusHandlers = Object.fromEntries(
  CLOUD_SYNC_PROVIDER_IDS.map(id => [id, (nextStatus: DriveSyncStatus) => recordStatus(id, nextStatus)]),
) as Readonly<Record<CloudSyncProviderId, (nextStatus: DriveSyncStatus) => void>>;

const SETUP_NEEDED_REASONS: Readonly<Partial<Record<CloudSyncProviderId, ReadonlySet<string>>>> = {
  'github-gist': new Set(['settings.githubGist.error.missing', '请先配置 GitHub Personal Access Token。']),
  webdav: new Set(['settings.webdav.error.missing', 'settings.webdav.notConfigured', '请先设置 WebDAV 服务器和应用密码。']),
};

function recordCloudStatus(nextStatus: CloudSyncStatusSnapshot) {
  observedCloudStatus.value = nextStatus;
}

function isSetupNeededReason(providerId: CloudSyncProviderId, reason: string): boolean {
  return Boolean(SETUP_NEEDED_REASONS[providerId]?.has(reason));
}

function isBuildUnconfiguredReason(reason: string): boolean {
  return reason === 'settings.onedrive.error.notConfigured' || reason === 'settings.dropbox.error.notConfigured';
}

function providerDotClass(providerId: CloudHubProviderId): string {
  if (providerId === 'fluentread-cloud') {
    const cloud = observedCloudStatus.value;
    if (cloud?.authState === 'unlocked') return 'is-ready';
    return 'is-setup-needed';
  }
  const state = observedStatuses[providerId];
  if (!state) return '';
  if (state.available) return 'is-ready';
  if (isSetupNeededReason(providerId, state.reason) || isBuildUnconfiguredReason(state.reason)) return 'is-setup-needed';
  return 'is-unavailable';
}

function providerCaption(providerId: CloudHubProviderId): {label: string; toneClass: string} {
  if (providerId === 'fluentread-cloud') {
    const cloud = observedCloudStatus.value;
    if (cloud?.authState === 'unlocked') {
      return {label: t('settings.cloudHub.pill.connected'), toneClass: 'is-connected'};
    }
    if (cloud && cloud.authState !== 'logged-out') {
      return {label: t('settings.cloudHub.pill.setupNeeded'), toneClass: ''};
    }
    return {label: tc('provider.signedOut'), toneClass: ''};
  }
  const state = observedStatuses[providerId];
  if (state) {
    if (!state.available) {
      if (isSetupNeededReason(providerId, state.reason)) {
        return {label: t('settings.cloudHub.pill.setupNeeded'), toneClass: ''};
      }
      if (isBuildUnconfiguredReason(state.reason)) {
        return {label: t('settings.cloudHub.pill.unconfigured'), toneClass: ''};
      }
      return {label: t('settings.cloudHub.pill.unavailable'), toneClass: 'is-unavailable'};
    }
    if (state.account?.email || state.lastSyncedAt) {
      return {label: t('settings.cloudHub.pill.connected'), toneClass: 'is-connected'};
    }
    return {
      label: t(providerId === 'browser-sync' ? 'settings.cloudHub.pill.zeroConfig' : 'settings.cloudHub.provider.statusReady'),
      toneClass: '',
    };
  }
  if (providerId === 'browser-sync') {
    return {label: t('settings.cloudHub.pill.zeroConfig'), toneClass: ''};
  }
  if (providerId === 'github-gist' || providerId === 'webdav') {
    return {label: t('settings.cloudHub.pill.setupNeeded'), toneClass: ''};
  }
  return {label: t('settings.cloudHub.provider.statusReady'), toneClass: ''};
}

let alive = true;
onMounted(() => {
  if (!hasExtensionBackground) return;
  const sendMessage = browser?.runtime?.sendMessage;
  if (typeof sendMessage !== 'function') return;
  const probeClientId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : 'cloud-hub-probe';
  const probeRemoteProviderIds = visibleRemoteProviderIds.filter(id => id !== selected.value);
  const probeTasks: Array<Promise<void>> = [];
  if (selected.value !== 'fluentread-cloud') {
    probeTasks.push((async () => {
      const response = await sendMessage.call(browser.runtime, {
        type: 'fluentReadCloudSync',
        action: 'getStatus',
      }) as {success?: boolean; data?: CloudSyncStatusSnapshot} | undefined;
      if (alive && !observedCloudStatus.value && response?.success && response.data && typeof response.data.authState === 'string') {
        observedCloudStatus.value = response.data;
      }
    })());
  }
  for (const id of probeRemoteProviderIds) {
    probeTasks.push((async () => {
      const response = await sendMessage.call(browser.runtime, {
        type: providerStatusMessageTypes[id],
        action: 'status',
        clientId: probeClientId,
      }) as {success?: boolean; data?: DriveSyncStatus} | undefined;
      if (alive && !observedStatuses[id] && response?.success && response.data && typeof response.data.available === 'boolean') {
        observedStatuses[id] = response.data;
      }
    })());
  }
  void Promise.allSettled(probeTasks);
});
onUnmounted(() => {
  alive = false;
});
</script>

<style scoped>
.cloud-backup {
  padding: var(--fr-space-5, 20px) var(--fr-space-6, 24px);
  margin-bottom: var(--fr-space-6, 24px);
  border: 1px solid var(--line, var(--el-border-color));
  border-radius: 16px;
  background: var(--surface, var(--el-bg-color));
  color: var(--ink, var(--el-text-color-primary));
}
.cloud-backup > header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin: -20px -24px 16px;
  padding: 12px 24px;
  border-bottom: 1px solid var(--line);
  border-radius: 15px 15px 0 0;
}
.cloud-backup h2 {
  font-size: 16px;
  margin: 0;
}
.cloud-description {
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  color: var(--muted);
  margin: 0;
}
.cloud-privacy {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  color: var(--muted, var(--el-text-color-secondary));
  white-space: nowrap;
  border: 0;
  border-radius: var(--fr-radius-full, 9999px);
  padding: 5px 11px;
  background: var(--surface-soft, var(--el-fill-color-light));
  cursor: help;
}
.cloud-privacy:hover,
.cloud-privacy:focus {
  color: var(--fr-success, var(--el-color-success));
  background: var(--fr-success-soft, var(--el-color-success-light-9));
}
.cloud-privacy:focus-visible {
  outline: 2px solid var(--fr-success, var(--el-color-success));
  outline-offset: 3px;
}
.cloud-privacy-help {
  width: min(320px, calc(100vw - 64px));
  font-size: var(--fr-text-base, 13px);
  line-height: 1.7;
  color: var(--ink, var(--el-text-color-regular));
}
.cloud-privacy-help strong {
  color: var(--ink, var(--el-text-color-primary));
}
.cloud-privacy-help ul {
  margin: 8px 0 0;
  padding-left: 18px;
}
.cloud-privacy-help li + li {
  margin-top: 6px;
}
.cloud-provider-tooltip {
  display: grid;
  gap: 3px;
  max-width: 240px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
  color: var(--ink, var(--el-text-color-regular));
}
.cloud-provider-tooltip strong {
  font-weight: 600;
  color: var(--ink, var(--el-text-color-primary));
}
.cloud-provider-tooltip p {
  margin: 0;
  color: var(--muted, var(--el-text-color-secondary));
}
.cloud-provider-tooltip-tags {
  font-size: var(--fr-text-xs, 11px);
  color: var(--brand-strong, var(--el-color-primary));
}
.cloud-methods,
.cloud-provider-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  padding-bottom: 14px;
  margin-bottom: 14px;
  border-bottom: 1px solid var(--line, var(--el-border-color-lighter));
}
.cloud-provider-grid.is-quad {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}
.cloud-provider-card {
  position: relative;
  display: grid;
  align-content: space-between;
  gap: 4px;
  min-height: 50px;
  padding: 8px 11px;
  border: 1px solid var(--line, var(--el-border-color));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface, var(--el-bg-color));
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.cloud-provider-card:hover:not(.is-disabled) {
  border-color: var(--fr-color-line-strong, var(--el-border-color-darker));
  background: var(--surface-soft, var(--el-fill-color-light));
}
.cloud-provider-card.is-selected {
  border-color: var(--brand-strong, var(--el-color-primary));
  background: var(--brand-soft, var(--el-color-primary-light-9));
}
.cloud-provider-card:has(input:focus-visible) {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--el-color-primary));
  outline-offset: 2px;
}
.cloud-provider-card input {
  position: absolute;
  opacity: 0;
  width: 1px;
  height: 1px;
  margin: 0;
  pointer-events: none;
}
.cloud-provider-card.is-disabled {
  opacity: 0.65;
  cursor: wait;
}
.cloud-provider-head {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.cloud-provider-icon {
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface-soft, var(--el-fill-color-light));
  color: var(--ink, var(--el-text-color-primary));
  flex-shrink: 0;
}
.cloud-provider-card.is-selected .cloud-provider-icon {
  background: var(--surface, var(--el-bg-color));
  color: var(--brand-strong, var(--el-color-primary));
}
.cloud-provider-icon svg {
  width: 14px;
  height: 14px;
}
.cloud-provider-title {
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  color: var(--ink, var(--el-text-color-primary));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cloud-provider-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--fr-radius-full, 9999px);
  margin-inline-start: auto;
  background: transparent;
  flex-shrink: 0;
}
.cloud-provider-dot.is-ready {
  background: var(--fr-success-indicator, var(--el-color-success));
}
.cloud-provider-dot.is-setup-needed {
  background: var(--el-text-color-placeholder);
}
.cloud-provider-dot.is-unavailable {
  background: var(--fr-danger, var(--el-color-danger));
}
.cloud-provider-caption {
  padding-inline-start: 29px;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
  color: var(--muted, var(--el-text-color-secondary));
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.cloud-provider-caption.is-connected {
  color: var(--fr-success, var(--el-color-success));
  font-weight: 500;
}
.cloud-provider-caption.is-unavailable {
  color: var(--fr-danger, var(--el-color-danger));
}
.cloud-workspace {
  min-height: 240px;
}
@media (max-width: 680px) {
  .cloud-methods,
  .cloud-provider-grid,
  .cloud-provider-grid.is-quad {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 600px) {
  .cloud-backup {
    padding: 16px;
  }
  .cloud-backup > header {
    margin: -16px -16px 14px;
    padding: 12px 16px;
  }
  .cloud-workspace {
    min-height: 0;
  }
}
@media (max-width: 440px) {
  .cloud-methods,
  .cloud-provider-grid,
  .cloud-provider-grid.is-quad {
    grid-template-columns: 1fr;
  }
}
@media (prefers-reduced-motion: reduce) {
  .cloud-provider-card {
    transition: none;
  }
}
@media (forced-colors: active) {
  .cloud-provider-card.is-selected {
    border: 2px solid Highlight;
  }
}
@media (any-pointer: coarse) {
  .cloud-provider-card {
    min-height: 52px;
  }
}
</style>
