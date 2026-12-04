<!--
@file src/features/settings/ui/cloud-sync/CloudSyncScopeSecurityBar.vue
文件职责：统一承载同步内容范围开关（基础配置、学习数据、敏感配置）、浏览器原生同步敏感凭据 E2EE 门禁提醒，以及自定义端到端加密口令管理与解锁交互。
主要内容：按渐进披露组织基础配置、学习数据与敏感配置开关；当供应商要求敏感凭据必须使用自定义端到端口令（如 browser-sync）时展示醒目引导与一键设置入口；集中提供口令解锁条、留存范围切换、自动同步本机留存提醒，以及启用与切回兼容模式的确认弹窗。
模块边界：仅管理表单草稿与聚焦提示，所有持久化偏好和后台口令配置请求均通过事件委托给父级 RemoteConfigSync 协调执行。
-->
<template>
  <div class="cloud-scope" role="group" :aria-label="t('settings.cloud.scopeTitle')" data-testid="cloud-sync-scope">
    <div class="cloud-scope-option">
      <label :for="`${kind}-include-settings`">
        <strong>{{ t('settings.cloud.basicSettings') }}</strong>
        <span :id="`${kind}-settings-description`">{{ t('settings.cloud.scopeSettingsDescription') }}</span>
      </label>
      <el-switch
        :id="`${kind}-include-settings`"
        :model-value="true"
        disabled
        :aria-label="t('settings.cloud.basicSettings')"
        :aria-describedby="`${kind}-settings-description`"
        data-testid="cloud-include-settings"
      />
    </div>
    <div class="cloud-scope-option">
      <label :for="`${kind}-include-learning`">
        <strong>{{ t('settings.cloud.learning.title') }}</strong>
        <span :id="`${kind}-learning-description`">{{ t('settings.cloud.learning.description') }}</span>
      </label>
      <el-switch
        :id="`${kind}-include-learning`"
        :model-value="learningEnabled"
        :disabled="disabled"
        :aria-label="t('settings.cloud.learning.title')"
        :aria-describedby="`${kind}-learning-description`"
        data-testid="cloud-include-learning"
        @change="emit('toggleLearning', $event)"
      />
    </div>
    <div class="cloud-scope-option">
      <label :for="`${kind}-include-sensitive`">
        <strong>{{ t('settings.cloud.includeSensitive') }}</strong>
        <span :id="`${kind}-sensitive-description`">{{ t('settings.cloud.sensitiveDescription') }}</span>
      </label>
      <el-switch
        :id="`${kind}-include-sensitive`"
        :model-value="includeSensitive"
        :disabled="disabled"
        :aria-label="t('settings.cloud.includeSensitive')"
        :aria-describedby="`${kind}-sensitive-description`"
        data-testid="cloud-include-sensitive"
        @change="emit('toggleSensitive', $event)"
      />
    </div>
    <div v-if="showSensitiveE2eeGate" class="cloud-e2ee-gate" role="status" data-testid="cloud-e2ee-sensitive-gate">
      <div class="cloud-e2ee-gate-copy">
        <strong>{{ t('settings.cloudHub.e2eeGate.title') }}</strong>
        <p>{{ t('settings.cloudHub.e2eeGate.description') }}</p>
      </div>
      <el-button
        v-if="hasPassphraseSupport"
        size="small"
        type="primary"
        :disabled="disabled"
        data-testid="cloud-e2ee-gate-setup"
        @click="emit('toggleE2ee', true)"
      >
        {{ t('settings.cloudHub.e2eeGate.action') }}
      </el-button>
    </div>
  </div>

  <div v-if="hasPassphraseSupport" class="e2ee" data-testid="cloud-e2ee-section">
    <div class="cloud-scope-option e2ee-row">
      <label :for="`${kind}-e2ee-enabled`">
        <strong class="e2ee-title">
          <span>{{ t('settings.cloud.e2ee.switchTitle') }}</span>
          <span class="e2ee-badge" :class="`is-${e2eeStatusTone}`" role="status" data-testid="cloud-e2ee-status">{{ e2eeStatusText }}</span>
        </strong>
        <span :id="`${kind}-e2ee-description`">{{ t('settings.cloud.e2ee.switchDescription') }}</span>
      </label>
      <el-switch
        :id="`${kind}-e2ee-enabled`"
        :model-value="e2eeEnabled"
        :disabled="disabled || e2eeSetupVisible || e2eeDisableVisible"
        :aria-label="t('settings.cloud.e2ee.switchTitle')"
        :aria-describedby="`${kind}-e2ee-description`"
        data-testid="cloud-e2ee-toggle"
        @change="emit('toggleE2ee', $event)"
      />
    </div>
    <div v-if="showUnlockedBar" class="e2ee-sub" data-testid="cloud-e2ee-unlocked">
      <div class="e2ee-bar">
        <div class="e2ee-ret">
          <span class="e2ee-lbl">{{ t('settings.cloud.e2ee.rememberLabel') }}</span>
          <div class="seg" role="group" :aria-label="t('settings.cloud.e2ee.rememberLabel')">
            <button
              v-for="scope in (['session', 'device'] as const)"
              :key="scope"
              type="button"
              class="seg-btn"
              :class="{'is-active': passphraseState?.storageScope === scope}"
              :aria-pressed="passphraseState?.storageScope === scope"
              :disabled="disabled"
              :data-testid="`cloud-e2ee-switch-${scope}`"
              @click="emit('switchRetention', scope)"
            >
              {{ t(scope === 'session' ? 'settings.cloud.e2ee.rememberSessionTitle' : 'settings.cloud.e2ee.rememberDeviceTitle') }}
            </button>
          </div>
        </div>
        <el-button size="small" link type="danger" :disabled="disabled" data-testid="cloud-e2ee-forget" @click="emit('forgetPassphrase')">
          {{ t('settings.cloud.e2ee.lockAction') }}
        </el-button>
      </div>
      <p v-if="showAutoSyncRetentionNudge" class="e2ee-nudge" data-testid="cloud-e2ee-autosync-nudge">
        <span>{{ t('settings.cloud.e2ee.autoSyncDeviceHint') }}</span>
        <el-button size="small" link type="primary" :disabled="disabled" data-testid="cloud-e2ee-autosync-fix" @click="emit('switchRetention', 'device')">
          {{ t('settings.cloud.e2ee.rememberDeviceTitle') }}
        </el-button>
      </p>
      <p v-if="justEnabledE2ee" class="e2ee-muted" data-testid="cloud-e2ee-upgrade-hint">{{ t('settings.cloud.e2ee.pendingUpgradeHint') }}</p>
    </div>
    <div v-else-if="showEphemeralReadyBar" class="e2ee-sub" data-testid="cloud-e2ee-ephemeral-ready">
      <div class="e2ee-bar">
        <p class="e2ee-ready">
          <el-icon><CircleCheck /></el-icon>
          <span>{{ t(justEnabledE2ee ? 'settings.cloud.e2ee.pendingUpgradeHint' : 'settings.cloud.e2ee.rememberNoneHint') }}</span>
        </p>
        <el-button size="small" link :disabled="disabled" data-testid="cloud-e2ee-clear-ephemeral" @click="emit('clearEphemeral')">
          {{ t('settings.cloud.e2ee.lockAction') }}
        </el-button>
      </div>
    </div>
    <div v-else-if="showUnlockBar" class="e2ee-sub" data-testid="cloud-e2ee-unlock-bar">
      <p class="e2ee-hint" data-testid="cloud-e2ee-unlock-hint">{{ t('settings.cloud.e2ee.passphraseRequired') }}</p>
      <div class="e2ee-unlock">
        <el-input
          ref="unlockInputRef"
          :id="`${kind}-e2ee-unlock`"
          :model-value="unlockDraft"
          type="password"
          show-password
          :placeholder="t('settings.cloud.e2ee.passphrasePlaceholder')"
          :aria-label="t('settings.cloud.e2ee.passphraseLabel')"
          :disabled="disabled"
          :maxlength="1024"
          autocomplete="current-password"
          data-testid="cloud-e2ee-passphrase"
          @update:model-value="emit('update:unlockDraft', $event)"
          @keydown.enter.prevent="emit('submitUnlockOnEnter')"
        />
        <el-button
          v-if="unlockRemember !== 'none'"
          :disabled="disabled || !unlockLengthValid"
          data-testid="cloud-e2ee-unlock-btn"
          @click="emit('applyUnlock')"
        >
          {{ t('settings.cloud.e2ee.unlockButton') }}
        </el-button>
      </div>
      <div v-if="unlockDraft && !unlockLengthValid" class="e2ee-fb">
        <span class="e2ee-str is-too-short" data-testid="cloud-e2ee-strength">{{ t('settings.cloud.e2ee.strength.too-short') }}</span>
        <span class="e2ee-muted">{{ unlockDraft.trim().length }}/12</span>
      </div>
      <p v-if="e2eeValidationError" class="e2ee-err" role="alert" data-testid="cloud-e2ee-validation-error">{{ e2eeValidationError }}</p>
      <div class="e2ee-ret">
        <span class="e2ee-lbl">{{ t('settings.cloud.e2ee.rememberLabel') }}</span>
        <div class="seg" role="radiogroup" :aria-label="t('settings.cloud.e2ee.rememberLabel')">
          <button
            v-for="option in retentionOptions"
            :key="option.value"
            type="button"
            role="radio"
            :aria-checked="unlockRemember === option.value"
            class="seg-btn"
            :class="{'is-active': unlockRemember === option.value}"
            :disabled="disabled"
            @click="emit('update:unlockRemember', option.value)"
          >
            {{ option.title }}
          </button>
        </div>
      </div>
      <p class="e2ee-muted">{{ activeUnlockRetentionHint }}</p>
    </div>
  </div>

  <el-dialog
    :model-value="e2eeSetupVisible"
    class="cloud-compact-dialog fluentread-cloud-sync-dialog"
    :title="t('settings.cloud.e2ee.switchTitle')"
    width="min(500px, calc(100vw - 24px))"
    :close-on-click-modal="!busy"
    :close-on-press-escape="!busy"
    :show-close="!busy"
    destroy-on-close
    @update:model-value="emit('update:e2eeSetupVisible', $event)"
    @closed="emit('resetSetupDialog')"
  >
    <div class="cloud-consent-risk">
      <el-icon><Warning /></el-icon>
      <p>{{ t('settings.cloud.e2ee.warning') }}</p>
    </div>
    <div class="e2ee-form">
      <div class="e2ee-field">
        <label :for="`${kind}-e2ee-setup-passphrase`">{{ t('settings.cloud.e2ee.passphraseLabel') }}</label>
        <el-input
          :id="`${kind}-e2ee-setup-passphrase`"
          :model-value="setupPassphrase"
          type="password"
          show-password
          :placeholder="t('settings.cloud.e2ee.passphrasePlaceholder')"
          :disabled="busy"
          :maxlength="1024"
          autocomplete="new-password"
          data-testid="cloud-e2ee-setup-passphrase"
          @update:model-value="emit('update:setupPassphrase', $event)"
          @keydown.enter.prevent="emit('submitSetupOnEnter')"
        />
        <div v-if="setupPassphrase" class="e2ee-fb">
          <div class="e2ee-meter">
            <span class="e2ee-bars" :class="`is-${setupStrength}`" aria-hidden="true"><span /><span /><span /></span>
            <span class="e2ee-str" :class="`is-${setupStrength}`" data-testid="cloud-e2ee-setup-strength">{{ setupStrengthLabel }}</span>
          </div>
          <span v-if="setupStrength === 'too-short'" class="e2ee-muted">{{ setupPassphrase.trim().length }}/12</span>
        </div>
      </div>
      <div class="e2ee-field">
        <label :for="`${kind}-e2ee-setup-confirm`">{{ t('settings.cloud.e2ee.confirmLabel') }}</label>
        <el-input
          :id="`${kind}-e2ee-setup-confirm`"
          :model-value="setupConfirm"
          type="password"
          show-password
          :placeholder="t('settings.cloud.e2ee.confirmPlaceholder')"
          :disabled="busy"
          :maxlength="1024"
          autocomplete="new-password"
          data-testid="cloud-e2ee-setup-confirm"
          @update:model-value="emit('update:setupConfirm', $event)"
          @keydown.enter.prevent="emit('submitSetupOnEnter')"
        />
        <p v-if="setupMismatch" class="e2ee-err" role="alert" data-testid="cloud-e2ee-setup-mismatch">{{ t('settings.cloud.e2ee.mismatch') }}</p>
        <p v-else-if="setupLengthValid && !setupConfirm" class="e2ee-muted" data-testid="cloud-e2ee-setup-confirm-hint">{{ t('settings.cloud.e2ee.confirmPlaceholder') }}</p>
      </div>
      <div class="e2ee-field">
        <span class="e2ee-lbl">{{ t('settings.cloud.e2ee.rememberLabel') }}</span>
        <div class="seg seg-3" role="radiogroup" :aria-label="t('settings.cloud.e2ee.rememberLabel')" data-testid="cloud-e2ee-setup-remember">
          <button
            v-for="option in retentionOptions"
            :key="option.value"
            type="button"
            role="radio"
            :aria-checked="setupRemember === option.value"
            class="seg-btn"
            :class="{'is-active': setupRemember === option.value}"
            :disabled="busy"
            :data-testid="`cloud-e2ee-setup-remember-${option.value}`"
            @click="emit('update:setupRemember', option.value)"
          >
            {{ option.title }}
          </button>
        </div>
        <p class="e2ee-muted" data-testid="cloud-e2ee-setup-remember-hint">{{ activeSetupRetentionHint }}</p>
      </div>
      <label class="cloud-consent-checkbox">
        <input
          :checked="setupAcknowledged"
          type="checkbox"
          :disabled="busy"
          data-testid="cloud-e2ee-setup-ack"
          @change="emit('update:setupAcknowledged', ($event.target as HTMLInputElement).checked)"
        />
        <span>{{ t('settings.cloud.e2ee.setupAcknowledge') }}</span>
      </label>
      <p class="e2ee-muted">{{ t('settings.cloud.e2ee.pendingUpgradeHint') }}</p>
    </div>
    <template #footer>
      <div class="cloud-consent-actions">
        <el-button :disabled="busy" data-testid="cloud-e2ee-setup-cancel" @click="emit('update:e2eeSetupVisible', false)">
          {{ t('settings.drive.cancelSync') }}
        </el-button>
        <el-button type="primary" :loading="busy" :disabled="busy || !canSubmitSetup" data-testid="cloud-e2ee-setup-confirm-btn" @click="emit('confirmSetupE2ee')">
          {{ t('settings.cloud.consentConfirm') }}
        </el-button>
      </div>
    </template>
  </el-dialog>

  <el-dialog
    :model-value="e2eeDisableVisible"
    class="cloud-compact-dialog fluentread-cloud-sync-dialog"
    :title="t('settings.cloud.e2ee.switchToLegacyAction')"
    width="min(460px, calc(100vw - 24px))"
    :close-on-click-modal="!busy"
    :close-on-press-escape="!busy"
    :show-close="!busy"
    destroy-on-close
    @update:model-value="emit('update:e2eeDisableVisible', $event)"
  >
    <div class="cloud-consent-risk">
      <el-icon><Warning /></el-icon>
      <p>{{ t('settings.cloud.e2ee.switchToLegacyNotice') }}</p>
    </div>
    <template #footer>
      <div class="cloud-consent-actions">
        <el-button :disabled="busy" data-testid="cloud-e2ee-disable-cancel" @click="emit('update:e2eeDisableVisible', false)">
          {{ t('settings.drive.cancelSync') }}
        </el-button>
        <el-button type="primary" :loading="busy" :disabled="busy" data-testid="cloud-e2ee-disable-confirm" @click="emit('confirmDisableE2ee')">
          {{ t('settings.cloud.e2ee.switchToLegacyAction') }}
        </el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue';
import {ElIcon, ElInput, ElSwitch} from 'element-plus';
import {CircleCheck, Warning} from '@element-plus/icons-vue';
import 'element-plus/es/components/input/style/css';
import 'element-plus/es/components/switch/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import type {CloudSyncProviderId} from '@/src/core/config/cloudSync';
import type {CloudPassphraseRememberScope, CloudPassphraseStatus} from '@/src/services/config/cloudPassphraseStore';
import type {PassphraseStrength} from '@/src/platform/google-drive/encryption';

const props = defineProps<{
  kind: CloudSyncProviderId;
  busy: boolean;
  disabled: boolean;
  learningEnabled: boolean;
  includeSensitive: boolean;
  requireCustomPassphraseForSensitive: boolean;
  hasPassphraseSupport: boolean;
  passphraseState: CloudPassphraseStatus | null;
  e2eeEnabled: boolean;
  e2eeStatusTone: 'legacy' | 'unlocked' | 'ready' | 'locked';
  e2eeStatusText: string;
  showUnlockedBar: boolean;
  showEphemeralReadyBar: boolean;
  showUnlockBar: boolean;
  showAutoSyncRetentionNudge: boolean;
  justEnabledE2ee: boolean;
  e2eeValidationError: string;
  unlockDraft: string;
  unlockRemember: CloudPassphraseRememberScope;
  unlockLengthValid: boolean;
  e2eeSetupVisible: boolean;
  e2eeDisableVisible: boolean;
  setupPassphrase: string;
  setupConfirm: string;
  setupRemember: CloudPassphraseRememberScope;
  setupAcknowledged: boolean;
  setupStrength: PassphraseStrength;
  setupStrengthLabel: string;
  setupLengthValid: boolean;
  setupMismatch: boolean;
  canSubmitSetup: boolean;
}>();

const emit = defineEmits<{
  toggleLearning: [value: boolean | string | number];
  toggleSensitive: [value: boolean | string | number];
  toggleE2ee: [value: boolean | string | number];
  switchRetention: [scope: 'session' | 'device'];
  forgetPassphrase: [];
  clearEphemeral: [];
  'update:unlockDraft': [value: string];
  'update:unlockRemember': [value: CloudPassphraseRememberScope];
  submitUnlockOnEnter: [];
  applyUnlock: [];
  'update:e2eeSetupVisible': [value: boolean];
  'update:e2eeDisableVisible': [value: boolean];
  'update:setupPassphrase': [value: string];
  'update:setupConfirm': [value: string];
  'update:setupRemember': [value: CloudPassphraseRememberScope];
  'update:setupAcknowledged': [value: boolean];
  resetSetupDialog: [];
  submitSetupOnEnter: [];
  confirmSetupE2ee: [];
  confirmDisableE2ee: [];
}>();

const {t} = useUiI18n();
const unlockInputRef = ref<{focus?: () => void} | null>(null);

const showSensitiveE2eeGate = computed(() => (
  props.requireCustomPassphraseForSensitive && props.includeSensitive && !props.e2eeEnabled
));

const retentionOptions = computed(() => [
  {value: 'none' as const, title: t('settings.cloud.e2ee.rememberNoneTitle'), hint: t('settings.cloud.e2ee.rememberNoneHint')},
  {value: 'session' as const, title: t('settings.cloud.e2ee.rememberSessionTitle'), hint: t('settings.cloud.e2ee.rememberSessionHint')},
  {value: 'device' as const, title: t('settings.cloud.e2ee.rememberDeviceTitle'), hint: t('settings.cloud.e2ee.rememberDeviceHint')},
]);

const activeSetupRetentionHint = computed(() => retentionOptions.value.find(item => item.value === props.setupRemember)?.hint ?? '');
const activeUnlockRetentionHint = computed(() => retentionOptions.value.find(item => item.value === props.unlockRemember)?.hint ?? '');

function focusUnlockInput() {
  unlockInputRef.value?.focus?.();
}

defineExpose({focusUnlockInput});
</script>
