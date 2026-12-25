/**
 * @file src/features/settings/ui/cloud-sync/useCloudEnvDialog.ts
 * 文件职责：管理 FluentRead 云同步服务地址选择弹层的草稿态、端点校验、健康检查与偏好持久化。
 * 主要内容：导出 EnvPreset 类型与 useCloudEnvDialog composable，提供环境预设同步、自定义 URL 校验、保存并使用及 /health 探测逻辑。
 * 模块边界：通过传入的 bridge、busy、errorMessage 与回调与主面板协同，不直接读写浏览器存储或操作其他弹窗状态。
 */
import {computed, ref, type Ref} from 'vue';
import {
  FLUENTREAD_CLOUD_DEFAULT_API_URL,
  FLUENTREAD_CLOUD_DEV_API_URL,
  FLUENTREAD_CLOUD_PROD_API_URL,
  FLUENTREAD_CLOUD_TEST_API_URL,
  type CloudSyncStatusSnapshot,
} from '@/src/services/config/fluentReadCloudBridge';
import type {FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import type {SegmentedOption} from '../components/SegmentedControl.vue';
import {validateCustomApiUrl} from './cloudSyncFormatters';

export type EnvPreset = 'default' | 'dev' | 'test' | 'custom';

export interface CloudEnvBridge {
  updatePreferences: (patch: {apiBaseUrl: string}) => Promise<CloudSyncStatusSnapshot>;
  checkHealth: (url: string) => Promise<{ok: boolean; env?: string}>;
}

export interface UseCloudEnvDialogOptions {
  client: CloudEnvBridge;
  busy: Ref<boolean>;
  errorMessage: Ref<string>;
  showDevPresets: Ref<boolean>;
  isAlive: () => boolean;
  tc: (key: FluentReadCloudMessageKey, params?: Record<string, string | number>) => string;
  describeError: (error: unknown) => string;
  applySnapshot: (snapshot: CloudSyncStatusSnapshot) => void;
}

export function useCloudEnvDialog(options: UseCloudEnvDialogOptions) {
  const envDialogVisible = ref(false);
  const envPreset = ref<EnvPreset>(
    options.showDevPresets.value && FLUENTREAD_CLOUD_DEFAULT_API_URL === FLUENTREAD_CLOUD_DEV_API_URL
      ? 'dev'
      : 'default',
  );
  const envDraftPreset = ref<EnvPreset>(envPreset.value);
  const customApiUrl = ref('');
  const activeApiBaseUrl = ref<string>(
    options.showDevPresets.value ? FLUENTREAD_CLOUD_DEFAULT_API_URL : FLUENTREAD_CLOUD_PROD_API_URL,
  );
  const checkingHealth = ref(false);
  const healthMessage = ref('');
  const healthTone = ref<'success' | 'danger'>('success');

  const activeEndpointHost = computed(() => {
    try {
      return new URL(activeApiBaseUrl.value).host || activeApiBaseUrl.value;
    } catch {
      return activeApiBaseUrl.value;
    }
  });

  const envOptions = computed<SegmentedOption[]>(() => {
    const list: SegmentedOption[] = [
      {label: options.tc('env.default'), value: 'default', testId: 'fr-cloud-env-default'},
    ];
    if (options.showDevPresets.value) {
      list.push(
        {label: options.tc('env.dev'), value: 'dev', testId: 'fr-cloud-env-dev'},
        {label: options.tc('env.test'), value: 'test', testId: 'fr-cloud-env-test'},
      );
    }
    list.push({label: options.tc('env.custom'), value: 'custom', testId: 'fr-cloud-env-custom'});
    return list;
  });

  const draftPresetEndpointUrl = computed(() => {
    if (envDraftPreset.value === 'dev') return FLUENTREAD_CLOUD_DEV_API_URL;
    if (envDraftPreset.value === 'test') return FLUENTREAD_CLOUD_TEST_API_URL;
    return FLUENTREAD_CLOUD_PROD_API_URL;
  });

  const isDraftCurrentEndpoint = computed(() => {
    if (envDraftPreset.value === 'custom') {
      const normalized = customApiUrl.value.trim().replace(/\/+$/, '');
      return Boolean(normalized) && normalized === activeApiBaseUrl.value;
    }
    return draftPresetEndpointUrl.value === activeApiBaseUrl.value;
  });

  const canSaveEnvSelection = computed(() => {
    if (envDraftPreset.value !== 'custom') return true;
    return customApiUrl.value.trim().length > 0;
  });

  function syncEnvFromUrl(url: string) {
    const normalized = url.trim().replace(/\/+$/, '');
    const fallbackUrl = options.showDevPresets.value ? FLUENTREAD_CLOUD_DEFAULT_API_URL : FLUENTREAD_CLOUD_PROD_API_URL;
    activeApiBaseUrl.value = normalized || fallbackUrl;
    if (options.showDevPresets.value && activeApiBaseUrl.value === FLUENTREAD_CLOUD_DEV_API_URL) {
      envPreset.value = 'dev';
    } else if (options.showDevPresets.value && activeApiBaseUrl.value === FLUENTREAD_CLOUD_TEST_API_URL) {
      envPreset.value = 'test';
    } else if (activeApiBaseUrl.value === FLUENTREAD_CLOUD_PROD_API_URL) {
      envPreset.value = 'default';
    } else {
      envPreset.value = 'custom';
      customApiUrl.value = activeApiBaseUrl.value;
    }
  }

  function openEnvDialog() {
    healthMessage.value = '';
    envDraftPreset.value = envPreset.value;
    if (envPreset.value === 'custom') {
      customApiUrl.value = activeApiBaseUrl.value;
    }
    envDialogVisible.value = true;
  }

  function selectDraftEnvPreset(preset: EnvPreset) {
    envDraftPreset.value = preset;
    healthMessage.value = '';
  }

  function resolveDraftEndpointTarget(): {ok: true; url: string} | {ok: false; message: string} {
    if (envDraftPreset.value !== 'custom') {
      return {ok: true, url: draftPresetEndpointUrl.value};
    }
    const checked = validateCustomApiUrl(customApiUrl.value);
    if (!checked.ok) {
      return {
        ok: false,
        message: checked.reason === 'https-required'
          ? options.tc('env.httpsRequired')
          : options.tc('env.invalidUrl'),
      };
    }
    return {ok: true, url: checked.url};
  }

  async function persistApiBaseUrl(url: string): Promise<boolean> {
    const previousUrl = activeApiBaseUrl.value;
    activeApiBaseUrl.value = url;
    options.busy.value = true;
    try {
      const nextSnapshot = await options.client.updatePreferences({apiBaseUrl: url});
      if (!options.isAlive()) return false;
      options.applySnapshot(nextSnapshot);
      return true;
    } catch (error) {
      if (!options.isAlive()) return false;
      activeApiBaseUrl.value = previousUrl;
      syncEnvFromUrl(previousUrl);
      const message = options.describeError(error);
      if (envDialogVisible.value) {
        healthTone.value = 'danger';
        healthMessage.value = message;
      } else {
        options.errorMessage.value = message;
      }
      return false;
    } finally {
      if (options.isAlive()) options.busy.value = false;
    }
  }

  async function saveEnvSelection() {
    if (options.busy.value) return;
    if (isDraftCurrentEndpoint.value) {
      envDialogVisible.value = false;
      return;
    }
    const target = resolveDraftEndpointTarget();
    if (!target.ok) {
      healthTone.value = 'danger';
      healthMessage.value = target.message;
      return;
    }
    healthMessage.value = '';
    const ok = await persistApiBaseUrl(target.url);
    if (ok && options.isAlive()) {
      envDialogVisible.value = false;
    }
  }

  async function checkEndpointHealth() {
    checkingHealth.value = true;
    healthMessage.value = '';
    try {
      const target = resolveDraftEndpointTarget();
      if (!target.ok) {
        healthTone.value = 'danger';
        healthMessage.value = target.message;
        return;
      }
      const res = await options.client.checkHealth(target.url);
      if (!options.isAlive()) return;
      if (res.ok) {
        healthTone.value = 'success';
        healthMessage.value = res.env
          ? options.tc('env.healthyEnv', {env: res.env})
          : options.tc('env.healthy');
      } else {
        healthTone.value = 'danger';
        healthMessage.value = options.tc('env.unhealthy');
      }
    } catch {
      if (!options.isAlive()) return;
      healthTone.value = 'danger';
      healthMessage.value = options.tc('env.unhealthy');
    } finally {
      if (options.isAlive()) checkingHealth.value = false;
    }
  }

  return {
    envDialogVisible,
    envPreset,
    envDraftPreset,
    customApiUrl,
    activeApiBaseUrl,
    checkingHealth,
    healthMessage,
    healthTone,
    activeEndpointHost,
    envOptions,
    draftPresetEndpointUrl,
    isDraftCurrentEndpoint,
    canSaveEnvSelection,
    syncEnvFromUrl,
    openEnvDialog,
    selectDraftEnvPreset,
    saveEnvSelection,
    checkEndpointHealth,
  };
}
