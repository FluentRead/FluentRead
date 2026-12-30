<!--
@file src/features/settings/ui/CloudConfigBackup.vue
文件职责：作为 FluentRead 多供应商云同步（Google Drive、Dropbox、GitHub Gist、浏览器原生同步、WebDAV、FluentRead 云及按构建开启的 OneDrive）的克制统一入口中心，提供零抖动卡片切换与动态隐私安全说明。
主要内容：展示现代圆角方砖（Squircle）样式的 6 列均衡供应商网格，每张卡片内置居中柔彩底徽章与多色品牌识别 SVG（Google Drive 四色丝带、Dropbox 蓝钻、GitHub Octocat、青翠浏览器同步、靛蓝琥珀 WebDAV、天蓝双云 OneDrive、玫红加锁 FluentRead 云）、右上角状态圆点、完整不截断标题与单行状态副标；将零知识端到端加密的 FluentRead 云与其他多供应商统一呈现；Safari 隐藏依赖浏览器 OAuth 的供应商并默认选中 WebDAV，完整能力标签与简介收敛至悬停气泡；顶部隐私盾牌浮层随所选供应商动态说明加密保障、存储位置与权限边界；按需异步加载全部供应商面板并通过 KeepAlive 与预探测状态缓存消除切换闪烁与高度抖动，油猴构建编译期裁剪全部同步面板，持久化上次选择并在忙碌时锁定切换。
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
        :class="{'is-trio': providers.length === 3, 'is-quad': providers.length === 4, 'is-five': providers.length === 5}"
        role="radiogroup"
        :aria-label="t('settings.cloud.method')"
        data-testid="cloud-provider-grid"
      >
        <el-tooltip
          v-for="item in providers"
          :key="item.id"
          effect="light"
          placement="top"
          :show-after="450"
          :hide-after="0"
          :disabled="suppressedTooltipId === item.id"
        >
          <template #content>
            <div class="cloud-provider-tooltip" :data-testid="`cloud-provider-tooltip-${item.id}`">
              <strong>{{ item.label }}</strong>
              <p>{{ item.summary }}</p>
              <span class="cloud-provider-tooltip-tags">{{ item.pills.map(pill => t(pill)).join(' · ') }}</span>
            </div>
          </template>
          <label
            :ref="el => bindCardSpotlight(item.id, el)"
            class="cloud-provider-card fr-magic-card"
            :class="{'is-selected': selected === item.id, 'is-disabled': busy}"
            :data-provider="item.id"
            @pointerdown="suppressProviderTooltip(item.id)"
            @pointerleave="clearSuppressedTooltip(item.id)"
          >
            <input
              v-model="selected"
              type="radio"
              name="cloud-backup-method"
              :value="item.id"
              :disabled="busy"
              :data-testid="`cloud-method-${item.id}`"
            />
            <span
              class="cloud-provider-dot"
              :class="providerDotClass(item.id)"
              :aria-hidden="true"
              :data-testid="`cloud-status-dot-${item.id}`"
            />
            <span class="cloud-provider-icon" :class="`is-brand-${item.id}`" aria-hidden="true">
              <svg v-if="item.id === 'fluentread-cloud'" viewBox="0 0 24 24" fill="none">
                <path
                  d="M7.6 17.6H6.6a4.1 4.1 0 01-.35-8.18A5.7 5.7 0 0117.3 7.9a3.6 3.6 0 011.6 6.85"
                  fill="var(--fr-color-brand)"
                  fill-opacity="0.18"
                  stroke="var(--fr-color-brand-strong)"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
                <path
                  d="M11.3 14.3v-1.5a1.9 1.9 0 013.8 0v1.5"
                  stroke="var(--fr-color-brand-strong)"
                  stroke-width="1.75"
                  stroke-linecap="round"
                />
                <rect x="9.6" y="14.2" width="7.2" height="5.6" rx="1.6" fill="var(--fr-color-brand-strong)" />
                <circle cx="13.2" cy="17" r="0.95" fill="var(--fr-on-brand)" />
              </svg>
              <svg v-else-if="item.id === 'google-drive'" viewBox="-4 -8.65 95.3 95.3" fill="none">
                <path d="M6.6 66.85l3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8H0c0 1.55.4 3.1 1.2 4.5z" fill="var(--fr-cloud-gdrive-blue-deep)" />
                <path d="M43.65 25L29.9 1.2c-1.35.8-2.5 1.9-3.3 3.3L1.2 48.5C.4 49.9 0 51.45 0 53h27.5z" fill="var(--fr-cloud-gdrive-green)" />
                <path d="M73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5H59.8l5.85 11.5z" fill="var(--fr-cloud-gdrive-red)" />
                <path d="M43.65 25L57.4 1.2C56.05.4 54.5 0 52.9 0H34.4c-1.6 0-3.15.45-4.5 1.2z" fill="var(--fr-cloud-gdrive-green-deep)" />
                <path d="M59.8 53H27.5L13.75 76.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="var(--fr-cloud-gdrive-blue)" />
                <path d="M73.4 26.5l-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3L43.65 25 59.8 53h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="var(--fr-cloud-gdrive-yellow)" />
              </svg>
              <svg v-else-if="item.id === 'onedrive'" viewBox="0 0 24 24" fill="none">
                <path d="M10.4 10.6a4.8 4.8 0 019.1 1.4 3.4 3.4 0 01-.3 6.7h-6.8l-2-8.1z" fill="var(--fr-cloud-onedrive-deep)" />
                <path d="M6.4 18.7h11.6a3.1 3.1 0 00.4-6.17 4.7 4.7 0 00-8.7-1.23A3.85 3.85 0 006.4 18.7z" fill="var(--fr-cloud-onedrive-fg)" />
              </svg>
              <svg v-else-if="item.id === 'dropbox'" viewBox="0 0 24 24" fill="none">
                <path
                  d="M7 3L12 6.2 7 9.4 2 6.2 7 3zm10 0L22 6.2 17 9.4 12 6.2 17 3zM2 12.6L7 9.4 12 12.6 7 15.8 2 12.6zm15-3.2L22 12.6 17 15.8 12 12.6 17 9.4zm-5 5.2L17 17.8 12 21 7 17.8 12 14.6z"
                  fill="var(--fr-cloud-dropbox-fg)"
                />
              </svg>
              <svg v-else-if="item.id === 'github-gist'" viewBox="0 0 24 24" fill="none">
                <path
                  fill-rule="evenodd"
                  clip-rule="evenodd"
                  d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
                  fill="var(--fr-cloud-github-fg)"
                />
              </svg>
              <svg v-else-if="item.id === 'browser-sync'" viewBox="0 0 24 24" fill="none">
                <circle cx="12" cy="12" r="4.2" fill="var(--fr-cloud-browser-fg)" fill-opacity="0.16" />
                <circle cx="12" cy="12" r="2" fill="var(--fr-cloud-browser-fg)" />
                <path d="M19.5 10.2A7.7 7.7 0 006.1 6.7M4.5 13.8a7.7 7.7 0 0013.4 3.5" stroke="var(--fr-cloud-browser-fg)" stroke-width="2" stroke-linecap="round" />
                <path d="M19.8 6.2v4.2h-4.2M4.2 17.8v-4.2h4.2" stroke="var(--fr-cloud-browser-fg)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <svg v-else viewBox="0 0 24 24" fill="none">
                <rect x="3" y="4.2" width="18" height="6.4" rx="2" fill="var(--fr-cloud-webdav-fg)" fill-opacity="0.14" stroke="var(--fr-cloud-webdav-fg)" stroke-width="1.8" />
                <rect x="3" y="13.4" width="18" height="6.4" rx="2" fill="var(--fr-cloud-webdav-fg)" fill-opacity="0.14" stroke="var(--fr-cloud-webdav-fg)" stroke-width="1.8" />
                <circle cx="7" cy="7.4" r="1.35" fill="var(--fr-cloud-webdav-accent)" />
                <circle cx="7" cy="16.6" r="1.35" fill="var(--fr-cloud-webdav-accent)" />
                <path d="M11.2 7.4h6M11.2 16.6h6" stroke="var(--fr-cloud-webdav-fg)" stroke-width="1.8" stroke-linecap="round" />
              </svg>
            </span>
            <span class="cloud-provider-title">{{ item.shortLabel ?? item.label }}</span>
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
          v-if="props.fluentReadCloudEnabled && selected === 'fluentread-cloud'"
          key="fluentread-cloud"
          :animated="props.animated"
          :initial-status="observedCloudStatus"
          @busy="busy = $event"
          @cloud-status-updated="recordCloudStatus"
        />
        <component
          :is="activeRemotePanel"
          v-else
          :key="selectedRemoteProvider"
          :initial-status="observedStatuses[selectedRemoteProvider]"
          @busy="busy = $event"
          @status-updated="statusHandlers[selectedRemoteProvider]"
        />
      </KeepAlive>
    </div>
  </section>
</template>

<script setup lang="ts">
import '@/src/ui/styles/magic-craft.css';
import {computed, defineAsyncComponent, onMounted, onUnmounted, reactive, ref, watch, type Component, type ComponentPublicInstance} from 'vue';
import {createMagicSpotlightController, type MagicSpotlightController} from '@/src/ui/motion';
import browser from 'webextension-polyfill';
import {ElAlert, ElTooltip} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/tooltip/style/css';
import {Lock} from '@element-plus/icons-vue';
import {CLOUD_SYNC_PROVIDER_IDS, isCloudSyncProviderId, type CloudSyncProviderId} from '@/src/core/config/cloudSync';
import {formatFluentReadCloudMessage, type FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import {ONEDRIVE_CLIENT_ID_PATTERN} from '@/src/platform/onedrive/constants';
import {FLUENTREAD_CLOUD_SYNC_ENABLED, type CloudSyncStatusSnapshot} from '@/src/services/config/fluentReadCloudBridge';
import type {DriveSyncStatus} from '@/src/services/config/remoteConfigSync';
import {useUiI18n} from '@/src/ui/i18n';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
const FluentReadCloudSync = defineAsyncComponent(() => import('./FluentReadCloudSync.vue').then(module => module.default));
const GoogleDriveSync = defineAsyncComponent(() => import('./GoogleDriveSync.vue').then(module => module.default));
const WebDavBackup = defineAsyncComponent(() => import('./WebDavBackup.vue').then(module => module.default));
const OneDriveSync = defineAsyncComponent(() => import('./OneDriveSync.vue').then(module => module.default));
const DropboxSync = defineAsyncComponent(() => import('./DropboxSync.vue').then(module => module.default));
const GitHubGistSync = defineAsyncComponent(() => import('./GitHubGistSync.vue').then(module => module.default));
const BrowserSyncBackup = defineAsyncComponent(() => import('./BrowserSyncBackup.vue').then(module => module.default));

declare const __FLUENTREAD_ONEDRIVE_CLIENT_ID__: string | undefined;

type CloudHubProviderId = 'fluentread-cloud' | CloudSyncProviderId;

const props = withDefaults(defineProps<{
  animated?: boolean;
  /** 控制「FluentRead 云」卡片与面板是否可见；默认跟随 FLUENTREAD_CLOUD_SYNC_ENABLED（标准发行构建默认关闭，可经 VITE_FLUENTREAD_CLOUD_ENABLED=true 开启）。 */
  fluentReadCloudEnabled?: boolean;
}>(), {
  animated: true,
  fluentReadCloudEnabled: () => FLUENTREAD_CLOUD_SYNC_ENABLED,
});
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

const visibleProviderIds = computed<readonly CloudHubProviderId[]>(() => (
  props.fluentReadCloudEnabled
    ? [...visibleRemoteProviderIds, 'fluentread-cloud']
    : [...visibleRemoteProviderIds]
));

const providers = computed(() => visibleProviderIds.value.map(id => {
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

const defaultRemoteProviderId: CloudSyncProviderId = isSafari ? 'webdav' : 'google-drive';
const selected = ref<CloudHubProviderId>(defaultRemoteProviderId);
const busy = ref(false);
const suppressedTooltipId = ref<CloudHubProviderId | null>(null);
const observedStatuses = reactive<Partial<Record<CloudSyncProviderId, DriveSyncStatus>>>({});
const observedCloudStatus = ref<CloudSyncStatusSnapshot | null>(null);

function suppressProviderTooltip(providerId: CloudHubProviderId) {
  suppressedTooltipId.value = providerId;
}

function clearSuppressedTooltip(providerId: CloudHubProviderId) {
  if (suppressedTooltipId.value === providerId) suppressedTooltipId.value = null;
}

try {
  const saved = localStorage.getItem('fluentread-cloud-backup-method');
  if (isCloudHubProviderId(saved) && visibleProviderIds.value.includes(saved)) selected.value = saved;
} catch { /* 存储受限时仍可使用默认选择。 */ }

watch(visibleProviderIds, list => {
  if (!list.includes(selected.value)) selected.value = list[0] ?? defaultRemoteProviderId;
});

watch(selected, value => {
  suppressedTooltipId.value = value;
  try {localStorage.setItem('fluentread-cloud-backup-method', value);} catch { /* 选择仍对本次页面有效。 */ }
});

const selectedRemoteProvider = computed<CloudSyncProviderId>(() => (
  selected.value === 'fluentread-cloud' ? defaultRemoteProviderId : selected.value
));
const activeRemotePanel = computed(() => remotePanelComponents[selectedRemoteProvider.value]);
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

const spotlightControllers = new Map<string, MagicSpotlightController>();
function bindCardSpotlight(providerId: CloudHubProviderId, target: Element | ComponentPublicInstance | null) {
  const prev = spotlightControllers.get(providerId);
  if (prev) {
    prev.dispose();
    spotlightControllers.delete(providerId);
  }
  if (target instanceof HTMLElement) {
    spotlightControllers.set(providerId, createMagicSpotlightController(target));
  }
}

let alive = true;
onMounted(() => {
  if (!hasExtensionBackground) return;
  const sendMessage = browser?.runtime?.sendMessage;
  if (typeof sendMessage !== 'function') return;
  const probeClientId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : 'cloud-hub-probe';
  const probeRemoteProviderIds = visibleRemoteProviderIds.filter(id => id !== selected.value);
  const probeTasks: Array<Promise<void>> = [];
  if (props.fluentReadCloudEnabled && selected.value !== 'fluentread-cloud') {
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
  for (const controller of spotlightControllers.values()) controller.dispose();
  spotlightControllers.clear();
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
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 10px;
  padding-bottom: 16px;
  margin-bottom: 16px;
  border-bottom: 1px solid var(--line, var(--el-border-color-lighter));
}
.cloud-provider-grid.is-five {
  grid-template-columns: repeat(5, minmax(0, 1fr));
}
.cloud-provider-grid.is-quad {
  grid-template-columns: repeat(4, minmax(0, 156px));
}
.cloud-provider-grid.is-trio {
  grid-template-columns: repeat(3, minmax(0, 156px));
}
.cloud-provider-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  gap: 6px;
  min-height: 114px;
  padding: 14px 8px 12px;
  border: 1px solid var(--line, var(--el-border-color));
  border-radius: var(--fr-radius-xl, 16px);
  background: var(--surface, var(--el-bg-color));
  box-shadow: var(--fr-shadow-xs);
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
  box-shadow: 0 0 0 1px var(--brand-strong, var(--el-color-primary));
}
.cloud-provider-card.is-selected:hover:not(.is-disabled) {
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
.cloud-provider-icon {
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  margin-bottom: 2px;
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface-soft, var(--el-fill-color-light));
  flex-shrink: 0;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.cloud-provider-icon.is-brand-google-drive {
  background: var(--fr-cloud-gdrive-bg);
}
.cloud-provider-icon.is-brand-dropbox {
  background: var(--fr-cloud-dropbox-bg);
}
.cloud-provider-icon.is-brand-github-gist {
  background: var(--fr-cloud-github-bg);
}
.cloud-provider-icon.is-brand-browser-sync {
  background: var(--fr-cloud-browser-bg);
}
.cloud-provider-icon.is-brand-webdav {
  background: var(--fr-cloud-webdav-bg);
}
.cloud-provider-icon.is-brand-onedrive {
  background: var(--fr-cloud-onedrive-bg);
}
.cloud-provider-icon.is-brand-fluentread-cloud {
  background: var(--fr-color-brand-soft);
}
.cloud-provider-card.is-selected .cloud-provider-icon {
  box-shadow: var(--fr-shadow-xs);
}
.cloud-provider-card.is-selected .cloud-provider-icon.is-brand-fluentread-cloud {
  background: var(--surface, var(--el-bg-color));
}
.cloud-provider-icon svg {
  display: block;
  width: 24px;
  height: 24px;
}
.cloud-provider-title {
  display: block;
  max-width: 100%;
  font-size: var(--fr-text-base, 13px);
  font-weight: 600;
  line-height: 1.3;
  color: var(--ink, var(--el-text-color-primary));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.cloud-provider-card.is-selected .cloud-provider-title {
  color: var(--brand-strong, var(--el-color-primary));
}
.cloud-provider-dot {
  position: absolute;
  top: 10px;
  right: 10px;
  width: 7px;
  height: 7px;
  border-radius: var(--fr-radius-full, 9999px);
  background: transparent;
  flex-shrink: 0;
}
.cloud-provider-dot.is-ready {
  background: var(--fr-success-indicator, var(--el-color-success));
  box-shadow: var(--fr-success-indicator-ring);
}
.cloud-provider-dot.is-setup-needed {
  background: var(--fr-color-line-strong, var(--el-text-color-placeholder));
}
.cloud-provider-dot.is-unavailable {
  background: var(--fr-danger, var(--el-color-danger));
}
.cloud-provider-caption {
  display: block;
  max-width: 100%;
  padding-inline-start: 0;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.35;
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
  min-height: 296px;
}
@media (max-width: 1120px) {
  .cloud-methods,
  .cloud-provider-grid,
  .cloud-provider-grid.is-five,
  .cloud-provider-grid.is-trio {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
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
@media (max-width: 460px) {
  .cloud-methods,
  .cloud-provider-grid,
  .cloud-provider-grid.is-five,
  .cloud-provider-grid.is-quad,
  .cloud-provider-grid.is-trio {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (prefers-reduced-motion: reduce) {
  .cloud-provider-card,
  .cloud-provider-icon {
    transition: none;
  }
}
:root[data-reduced-motion="true"] .cloud-provider-card,
:root[data-reduced-motion="true"] .cloud-provider-icon {
  transition: none;
}
@media (forced-colors: active) {
  .cloud-provider-card.is-selected {
    border: 2px solid Highlight;
  }
}
@media (any-pointer: coarse) {
  .cloud-provider-card {
    min-height: 118px;
  }
}
</style>
