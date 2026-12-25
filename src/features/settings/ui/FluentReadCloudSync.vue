<!--
@file src/features/settings/ui/FluentReadCloudSync.vue
文件职责：提供极简、图标优先的 FluentRead 零知识端到端加密云同步面板，完整覆盖未登录、邮箱 OTP、内联首次设密、内联解锁、日常同步仪表盘、冲突处理、统一服务地址弹层与二次验证危险操作。
主要内容：未登录态展示统一状态横幅、三步 Gzip+AES-256-GCM 零知识流程图与底部操作栏（左置当前节点地址芯片、右置登录按钮）；待初始化（needs-setup）与锁定（locked）态均采用内联单卡聚焦交互，消除冗余二次弹窗与额外点击；已解锁仪表盘聚焦「立即同步」、三联同步范围、自动同步与 500 KB 空间计量，将「服务地址」「本机留存」「换密钥 / 锁定 / 退出」与危险区收敛于折叠「更多」中；统一「服务地址」弹层采用「检测连接 + 保存并使用」一步式交互，移除嵌套卡片与重复按钮。
模块边界：只通过注入或默认的 fluentReadCloudBridge 与后台通信，不直接发起 fetch、读写令牌或接触底层密钥存储；组件卸载或弹窗关闭时立即清空内存口令草稿与计时器。
-->
<template>
  <section class="fr-cloud" :aria-busy="busy" data-testid="fluentread-cloud-sync">
    <!-- 状态 A：未登录 -->
    <div v-if="!status || status.authState === 'logged-out'" class="fr-cloud-logged-out" data-testid="fr-cloud-logged-out">
      <div class="cloud-hero fr-cloud-logged-out-hero" data-testid="fr-cloud-logged-out-hero">
        <div class="cloud-hero-top">
          <div class="cloud-hero-identity">
            <div class="cloud-hero-provider-row">
              <span class="cloud-hero-dot" aria-hidden="true" />
              <h3 class="cloud-hero-title">{{ tc('provider.name') }}</h3>
              <span class="cloud-hero-pill is-zero-knowledge" data-testid="fr-cloud-e2ee-pill">
                <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M8 1.5L3 3.6v3.7c0 3.2 2.1 5.9 5 7.2 2.9-1.3 5-4 5-7.2V3.6L8 1.5z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" />
                  <path d="M5.7 8.1l1.6 1.6 3.1-3.3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <span>{{ tc('loggedOut.e2eeBadge') }}</span>
              </span>
            </div>
            <div class="cloud-hero-meta" role="status">
              <span class="fr-tabular" data-testid="fr-cloud-logged-out-meta">{{ loggedOutHeroMetaText }}</span>
              <FieldHelp :content="loggedOutHelpText" :label="tc('loggedOut.helpLabel')" button-class="fr-cloud-hero-help" />
            </div>
          </div>
        </div>
      </div>

      <ZkPipelineGraphic
        :label="tc('pipeline.aria')"
        :local-label="tc('pipeline.local')"
        :local-sub="tc('pipeline.localSub')"
        :cipher-label="tc('pipeline.cipher')"
        :cipher-sub="tc('pipeline.cipherSub')"
        :server-label="tc('pipeline.server')"
        :server-sub="tc('pipeline.serverSub')"
        :animated="effectiveAnimated"
      />

      <el-alert v-if="errorMessage" :title="errorMessage" type="error" :closable="false" show-icon class="fr-cloud-inline-alert" data-testid="fr-cloud-error" />

      <footer class="cloud-action-footer fr-cloud-action-footer" data-testid="cloud-action-footer">
        <div class="cloud-footer-secondary">
          <el-tooltip effect="light" placement="top" :show-after="150" :content="`${tc('env.toggle')} · ${activeApiBaseUrl}`">
            <button
              type="button"
              class="fr-cloud-endpoint-chip"
              :disabled="busy"
              data-testid="fluentread-cloud-env-trigger"
              @click="openEnvDialog"
            >
              <svg class="fr-cloud-endpoint-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <rect x="2" y="2.5" width="12" height="4.2" rx="1.2" stroke="currentColor" stroke-width="1.35" />
                <rect x="2" y="9.3" width="12" height="4.2" rx="1.2" stroke="currentColor" stroke-width="1.35" />
                <circle cx="4.8" cy="4.6" r="0.7" fill="currentColor" />
                <circle cx="4.8" cy="11.4" r="0.7" fill="currentColor" />
              </svg>
              <span class="fr-cloud-endpoint-host">{{ activeEndpointHost }}</span>
              <span class="fr-cloud-endpoint-action">{{ tc('env.change') }}</span>
            </button>
          </el-tooltip>
        </div>
        <div class="cloud-footer-primary">
          <div class="drive-action-buttons">
            <el-button type="primary" :loading="busy" :disabled="busy" data-testid="fr-cloud-signin-btn" @click="openOtpDialog">
              <UiIcon name="cloud-lock" :size="15" class="fr-btn-icon" />{{ tc('loggedOut.signIn') }}
            </el-button>
          </div>
        </div>
      </footer>
    </div>

    <!-- 状态 B：首次设密（内联单卡直达，免去额外按钮跳转与二次弹窗） -->
    <div v-else-if="status.authState === 'needs-setup'" class="fr-cloud-focus-card" data-testid="fr-cloud-needs-setup-strip">
      <div class="fr-cloud-focus-top">
        <span v-if="status.user?.email" class="fr-cloud-focus-email" data-testid="fr-cloud-user-email">{{ status.user.email }}</span>
        <el-button size="small" link :disabled="busy" data-testid="fr-cloud-logout" @click="handleLogout">{{ tc('dashboard.logout') }}</el-button>
      </div>

      <div class="fr-cloud-fuse-header">
        <PassphraseFuseIcon :progress="setupProgress" :state="setupFuseState" :animated="effectiveAnimated" />
        <div class="fr-cloud-focus-heading">
          <strong class="fr-cloud-focus-title">{{ tc('setup.title') }}</strong>
          <p class="fr-cloud-muted">{{ tc('setup.intro') }}</p>
        </div>
      </div>

      <div class="fr-cloud-inline-setup-fields">
        <div class="fr-cloud-field">
          <el-input
            id="fr-cloud-setup-pass-input"
            v-model="setupPassphrase"
            type="password"
            show-password
            :placeholder="tc('setup.passphrasePlaceholder')"
            :aria-label="tc('setup.passphrasePlaceholder')"
            :disabled="busy"
            autocomplete="new-password"
            data-testid="fr-cloud-setup-passphrase"
            @keydown.enter.prevent="submitSetupVault"
          />
          <div v-if="setupPassphrase" class="fr-cloud-strength-row">
            <span class="fr-cloud-strength-bars" :class="`is-${setupStrength}`" aria-hidden="true"><i /><i /><i /></span>
            <span class="fr-cloud-strength-label" :class="`is-${setupStrength}`" data-testid="fr-cloud-setup-strength">{{ setupStrengthText }}</span>
            <span v-if="!setupLengthValid" class="fr-cloud-muted fr-tabular">{{ setupPassphrase.trim().length }}/{{ FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH }}</span>
          </div>
          <p v-if="setupLengthValid && setupWeakPattern" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-setup-weak-pattern">{{ tc('strength.weakPattern') }}</p>
        </div>

        <div class="fr-cloud-field">
          <el-input
            id="fr-cloud-setup-confirm-input"
            v-model="setupConfirm"
            type="password"
            show-password
            :placeholder="tc('setup.confirmPlaceholder')"
            :aria-label="tc('setup.confirmPlaceholder')"
            :disabled="busy"
            autocomplete="new-password"
            data-testid="fr-cloud-setup-confirm"
            @keydown.enter.prevent="submitSetupVault"
          />
          <p v-if="setupMismatch" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-setup-mismatch">{{ tc('setup.mismatch') }}</p>
        </div>
      </div>

      <p v-if="setupError || errorMessage" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-setup-error">{{ setupError || errorMessage }}</p>

      <div class="fr-cloud-setup-foot">
        <label class="fr-cloud-ack">
          <input v-model="setupAck" type="checkbox" :disabled="busy" data-testid="fr-cloud-setup-ack" />
          <UiIcon name="alert-triangle" :size="14" class="fr-cloud-ack-icon" />
          <span>{{ tc('setup.ack') }}</span>
        </label>
        <el-button type="primary" :loading="busy" :disabled="busy || !canSubmitSetup" data-testid="fr-cloud-setup-submit" @click="submitSetupVault">
          {{ tc('setup.submit') }}
        </el-button>
      </div>
    </div>

    <!-- 状态 C：设备已锁定 / 新设备解锁（极简单步输入） -->
    <div v-else-if="status.authState === 'locked'" class="fr-cloud-focus-card" data-testid="fr-cloud-unlock-strip">
      <div class="fr-cloud-focus-top">
        <span v-if="status.user?.email" class="fr-cloud-focus-email" data-testid="fr-cloud-user-email">{{ status.user.email }}</span>
        <el-button size="small" link :disabled="busy" data-testid="fr-cloud-logout" @click="handleLogout">{{ tc('dashboard.logout') }}</el-button>
      </div>

      <div class="fr-cloud-unlock-head">
        <PassphraseFuseIcon :progress="unlockProgress" :state="unlockFuseState" :animated="effectiveAnimated" />
        <strong class="fr-cloud-focus-title">{{ tc('unlock.title') }}</strong>
      </div>

      <div class="fr-cloud-unlock-form">
        <el-input
          v-model="unlockPassphrase"
          type="password"
          show-password
          :placeholder="tc('unlock.placeholder')"
          :aria-label="tc('unlock.placeholder')"
          :disabled="busy"
          autocomplete="current-password"
          data-testid="fr-cloud-unlock-passphrase"
          @input="unlockWrongKey = false"
          @keydown.enter.prevent="submitUnlock"
        />
        <el-button type="primary" :loading="busy" :disabled="busy || !unlockPassphraseValid" data-testid="fr-cloud-unlock-submit" @click="submitUnlock">
          {{ tc('unlock.submit') }}
        </el-button>
      </div>

      <p v-if="unlockError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-unlock-error">{{ unlockError }}</p>

      <div v-if="status.syncState === 'conflict'" class="fr-cloud-strip is-warning is-inline-cta" data-testid="fr-cloud-conflict-strip">
        <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :disabled="!conflictSummary" :content="conflictSummary">
          <span class="fr-cloud-strip-inline-head fr-cloud-focusable-tip" tabindex="0">
            <UiIcon name="alert-triangle" :size="15" />
            <strong>{{ tc('conflict.title') }}</strong>
          </span>
        </el-tooltip>
        <div class="fr-cloud-strip-actions">
          <el-button type="primary" size="small" :loading="busy" :disabled="busy" data-testid="fr-cloud-conflict-merge" @click="handleResolveConflict('merge')">{{ tc('conflict.merge') }}</el-button>
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-conflict-cloud" @click="handleResolveConflict('use-cloud')">{{ tc('conflict.useCloud') }}</el-button>
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-conflict-local" @click="handleResolveConflict('use-local')">{{ tc('conflict.useLocal') }}</el-button>
        </div>
      </div>

      <div v-if="errorMessage" class="fr-cloud-strip is-danger" role="alert" data-testid="fr-cloud-error">
        <span class="fr-cloud-strip-inline-head">
          <UiIcon name="alert-circle" :size="15" />
          <span>{{ errorMessage }}</span>
        </span>
      </div>

      <div v-if="status.retentionMode === 'none'" class="fr-cloud-adv-row fr-cloud-locked-retention" data-testid="fr-cloud-locked-retention">
        <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="tc('advanced.retentionTooltip')">
          <span class="fr-cloud-adv-label fr-cloud-focusable-tip" tabindex="0">{{ tc('advanced.retention') }}</span>
        </el-tooltip>
        <SegmentedControl
          :model-value="status.retentionMode"
          :options="retentionOptions"
          :label="tc('advanced.retention')"
          :disabled="busy"
          compact
          @update:model-value="changeRetention($event as CloudKeyRetentionMode)"
        />
      </div>

      <div class="fr-cloud-unlock-foot">
        <button type="button" class="fr-cloud-danger-link" :disabled="busy" data-testid="fr-cloud-forgot-reset" @click="openResetDialog">
          {{ tc('unlock.forgotKey') }}
        </button>
        <button type="button" class="fr-cloud-danger-link" :disabled="busy" data-testid="fr-cloud-open-delete-account" @click="openDeleteAccountDialog">
          {{ tc('advanced.deleteAccount') }}
        </button>
      </div>
    </div>

    <!-- 状态 D：已解锁日常仪表盘 -->
    <div v-else class="fr-cloud-dashboard" data-testid="fr-cloud-dashboard">
      <!-- 第 1 行：状态、账号与唯一主按钮「立即同步」 -->
      <div class="cloud-hero fr-cloud-hero" data-testid="fr-cloud-status-row">
        <div class="cloud-hero-top">
          <div class="fr-cloud-status-main">
            <SyncStateBadge :state="badgeState" :animated="effectiveAnimated" />
            <div class="cloud-hero-identity">
              <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="heroStatusTooltip">
                <h3 class="cloud-hero-title fr-cloud-hero-title fr-cloud-focusable-tip fr-tabular" tabindex="0" data-testid="fr-cloud-status-text">{{ statusHeroLine }}</h3>
              </el-tooltip>
              <div class="fr-cloud-hero-meta" role="status">
                <span v-if="status.user?.email" data-testid="fr-cloud-user-email">{{ status.user.email }}</span>
                <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="tc('dashboard.unlockedTooltip')">
                  <button type="button" class="fr-cloud-shield-mark" :aria-label="tc('dashboard.unlockedTooltip')" data-testid="fr-cloud-e2ee-shield">
                    <UiIcon name="shield" :size="13" />
                  </button>
                </el-tooltip>
              </div>
            </div>
          </div>
          <div class="cloud-hero-right">
            <el-button
              type="primary"
              size="small"
              :loading="syncing"
              :disabled="busy || status.syncState === 'conflict'"
              data-testid="fr-cloud-sync-now"
              @click="triggerSyncNow"
            >
              {{ tc('dashboard.syncNow') }}
            </el-button>
          </div>
        </div>
      </div>

      <!-- 内联异常条：仅在 412 冲突 / 507 满额 / 同步报错时出现 -->
      <div v-if="status.syncState === 'conflict'" class="fr-cloud-strip is-warning is-inline-cta" data-testid="fr-cloud-conflict-strip">
        <el-tooltip effect="light" placement="top" :show-after="150" :disabled="!conflictSummary" :content="conflictSummary">
          <span class="fr-cloud-strip-inline-head">
            <UiIcon name="alert-triangle" :size="15" />
            <strong>{{ tc('conflict.title') }}</strong>
          </span>
        </el-tooltip>
        <div class="fr-cloud-strip-actions">
          <el-button type="primary" size="small" :loading="busy" :disabled="busy" data-testid="fr-cloud-conflict-merge" @click="handleResolveConflict('merge')">{{ tc('conflict.merge') }}</el-button>
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-conflict-cloud" @click="handleResolveConflict('use-cloud')">{{ tc('conflict.useCloud') }}</el-button>
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-conflict-local" @click="handleResolveConflict('use-local')">{{ tc('conflict.useLocal') }}</el-button>
        </div>
      </div>

      <div v-if="status.syncState === 'quota-exceeded'" class="fr-cloud-strip is-danger" role="alert" data-testid="fr-cloud-quota-full">
        <span class="fr-cloud-strip-inline-head">
          <UiIcon name="alert-circle" :size="15" />
          <strong>{{ tc('quotaFull.title') }}</strong>
        </span>
      </div>

      <div v-if="errorMessage" class="fr-cloud-strip is-danger" role="alert" data-testid="fr-cloud-error">
        <span class="fr-cloud-strip-inline-head">
          <UiIcon name="alert-circle" :size="15" />
          <span>{{ errorMessage }}</span>
        </span>
      </div>

      <!-- 第 2 行：三联图标范围胶囊 -->
      <div class="cloud-scope fr-cloud-scope" role="group" :aria-label="tc('dashboard.scope')">
        <label class="cloud-scope-pill is-locked fr-cloud-scope-pill">
          <span class="cloud-scope-pill-label">
            <span class="cloud-scope-icon" aria-hidden="true">
              <UiIcon name="sliders" :size="14" />
            </span>
            <span class="cloud-scope-copy">
              <strong>{{ tc('dashboard.scopeBasic') }}</strong>
            </span>
          </span>
          <input type="checkbox" checked disabled class="fr-cloud-scope-check" data-testid="fr-cloud-scope-basic" />
        </label>
        <label class="cloud-scope-pill fr-cloud-scope-pill" :class="{'is-active': status.preferences.syncVocabulary}">
          <span class="cloud-scope-pill-label">
            <span class="cloud-scope-icon" aria-hidden="true">
              <UiIcon name="book" :size="14" />
            </span>
            <span class="cloud-scope-copy">
              <strong>{{ tc('dashboard.scopeVocabulary') }}</strong>
            </span>
          </span>
          <input
            type="checkbox"
            class="fr-cloud-scope-check"
            :checked="status.preferences.syncVocabulary"
            :disabled="busy"
            data-testid="fr-cloud-scope-vocab"
            @change="toggleScope('syncVocabulary', ($event.target as HTMLInputElement).checked, $event.target as HTMLInputElement)"
          />
        </label>
        <div class="cloud-scope-pill fr-cloud-scope-pill" :class="{'is-active': status.preferences.includeCredentials}">
          <span class="fr-cloud-scope-creds-main">
            <label for="fr-cloud-scope-creds-input" class="cloud-scope-pill-label">
              <span class="cloud-scope-icon" aria-hidden="true">
                <UiIcon name="key" :size="14" />
              </span>
              <span class="cloud-scope-copy">
                <strong>{{ tc('dashboard.scopeCredentials') }}</strong>
              </span>
            </label>
            <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="tc('dashboard.scopeCredentialsTooltip')">
              <button
                type="button"
                class="fr-cloud-inline-lock"
                :aria-label="tc('dashboard.scopeCredentialsTooltip')"
                data-testid="fr-cloud-scope-creds-help"
              >
                <UiIcon name="lock" :size="11" />
              </button>
            </el-tooltip>
          </span>
          <input
            id="fr-cloud-scope-creds-input"
            type="checkbox"
            class="fr-cloud-scope-check"
            :checked="status.preferences.includeCredentials"
            :disabled="busy"
            data-testid="fr-cloud-scope-creds"
            @change="handleCredentialsToggle($event)"
          />
        </div>
      </div>

      <div v-if="status.preferences.syncVocabulary" class="fr-cloud-sub-scope" data-testid="fr-cloud-vocab-context-row">
        <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="tc('dashboard.scopeVocabContextTooltip')">
          <label class="fr-cloud-sub-chip" :class="{'is-active': status.preferences.includeVocabularyContext}">
            <input
              type="checkbox"
              class="fr-cloud-scope-check"
              :checked="status.preferences.includeVocabularyContext"
              :disabled="busy"
              data-testid="fr-cloud-scope-vocab-context"
              @change="toggleScope('includeVocabularyContext', ($event.target as HTMLInputElement).checked, $event.target as HTMLInputElement)"
            />
            <span>{{ tc('dashboard.scopeVocabContext') }}</span>
          </label>
        </el-tooltip>
      </div>

      <!-- 第 3 行：双列紧凑工具卡（自动同步 + 云端空间） -->
      <div class="cloud-utility-grid fr-cloud-utility-grid">
        <div class="cloud-utility-card fr-cloud-compact-card">
          <div class="fr-cloud-utility-inline">
            <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="tc('dashboard.autoSyncTooltip')">
              <span class="cloud-utility-title-row fr-cloud-focusable-tip" tabindex="0">
                <span class="cloud-utility-icon" aria-hidden="true">
                  <UiIcon name="clock" :size="14" />
                </span>
                <label class="e2ee-title" for="fr-cloud-auto-sync-switch">{{ tc('dashboard.autoSync') }}</label>
              </span>
            </el-tooltip>
            <el-switch
              id="fr-cloud-auto-sync-switch"
              :model-value="status.preferences.autoSyncEnabled"
              :disabled="busy"
              :aria-label="tc('dashboard.autoSync')"
              data-testid="fr-cloud-auto-sync"
              @change="toggleAutoSync"
            />
          </div>
        </div>

        <div class="cloud-utility-card fr-cloud-compact-card">
          <div class="fr-cloud-utility-inline">
            <span class="cloud-utility-title-row">
              <span class="cloud-utility-icon" aria-hidden="true">
                <UiIcon name="layers" :size="14" />
              </span>
              <strong class="e2ee-title">{{ tc('dashboard.quotaTitle') }}</strong>
            </span>
            <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :disabled="!quotaSnapshotsTooltip" :content="quotaSnapshotsTooltip">
              <span class="fr-cloud-quota-value fr-cloud-focusable-tip fr-tabular" :tabindex="quotaSnapshotsTooltip ? 0 : undefined" data-testid="fr-cloud-quota-readout">
                <span>{{ quotaReadoutText }}</span>
                <span v-if="quotaTone !== 'normal'" class="fr-cloud-quota-alert" :class="`is-${quotaTone}`" data-testid="fr-cloud-quota-percent">
                  <UiIcon name="alert-triangle" :size="12" />{{ quotaPercent }}%
                </span>
              </span>
            </el-tooltip>
          </div>
          <div class="fr-cloud-quota-meter">
            <div
              class="fr-cloud-quota-track"
              role="progressbar"
              :aria-label="tc('dashboard.quotaTitle')"
              :aria-valuenow="quotaPercent"
              aria-valuemin="0"
              aria-valuemax="100"
              :data-tone="quotaTone"
              data-testid="fr-cloud-quota-bar"
            >
              <span class="fr-cloud-quota-fill" :class="`is-${quotaTone}`" :style="{width: `${quotaPercent}%`}" />
            </div>
          </div>
        </div>
      </div>

      <!-- 第 4 行：收拢的「更多」折叠区（零重复表单，统一唤起服务地址弹层） -->
      <SettingsDisclosure
        class="fr-cloud-disclosure"
        :title="tc('advanced.title')"
        data-testid="fr-cloud-advanced"
      >
        <div class="fr-cloud-adv-rows">
          <div class="fr-cloud-adv-row">
            <el-tooltip effect="light" placement="top" :show-after="150" :trigger="['hover', 'focus']" :content="tc('advanced.retentionTooltip')">
              <span class="fr-cloud-adv-label fr-cloud-focusable-tip" tabindex="0">{{ tc('advanced.retention') }}</span>
            </el-tooltip>
            <SegmentedControl
              :model-value="status.retentionMode"
              :options="retentionOptions"
              :label="tc('advanced.retention')"
              :disabled="busy"
              compact
              @update:model-value="changeRetention($event as CloudKeyRetentionMode)"
            />
          </div>

          <div class="fr-cloud-adv-row">
            <span class="fr-cloud-adv-label">{{ tc('env.toggle') }}</span>
            <div class="fr-cloud-adv-endpoint-summary">
              <code class="fr-cloud-adv-endpoint-host" data-testid="fr-cloud-adv-endpoint-host">{{ activeEndpointHost }}</code>
              <el-button size="small" :disabled="busy" data-testid="fluentread-cloud-env-trigger" @click="openEnvDialog">
                {{ tc('env.change') }}
              </el-button>
            </div>
          </div>
        </div>

        <div class="fr-cloud-adv-actions">
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-open-rotate" @click="openRotateDialog">
            <UiIcon name="key" :size="14" class="fr-btn-icon" />{{ tc('advanced.rotateKey') }}
          </el-button>
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-lock-now" @click="handleLockDevice">
            <UiIcon name="lock" :size="14" class="fr-btn-icon" />{{ tc('advanced.lockNow') }}
          </el-button>
          <el-button size="small" link class="fr-cloud-adv-logout" :disabled="busy" data-testid="fr-cloud-logout" @click="handleLogout">
            {{ tc('dashboard.logoutFull') }}
          </el-button>
        </div>

        <div class="fr-cloud-adv-danger">
          <el-button size="small" class="fr-cloud-danger-btn" :disabled="busy" data-testid="fr-cloud-open-reset" @click="openResetDialog">
            <UiIcon name="trash" :size="14" class="fr-btn-icon" />{{ tc('advanced.resetVault') }}
          </el-button>
          <el-button size="small" class="fr-cloud-danger-btn" :disabled="busy" data-testid="fr-cloud-open-delete-account" @click="openDeleteAccountDialog">
            <UiIcon name="alert-circle" :size="14" class="fr-btn-icon" />{{ tc('advanced.deleteAccount') }}
          </el-button>
        </div>
      </SettingsDisclosure>
    </div>

    <!-- 统一服务地址弹层（去嵌套卡片，两按钮一步式：检测连接 + 保存并使用） -->
    <el-dialog
      v-model="envDialogVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('env.toggle')"
      width="min(420px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-env-dialog"
    >
      <div class="fr-cloud-form fr-cloud-env-body">
        <SegmentedControl
          :model-value="envDraftPreset"
          :options="envOptions"
          :label="tc('env.toggle')"
          :disabled="busy"
          compact
          @update:model-value="selectDraftEnvPreset($event as EnvPreset)"
        />

        <div v-if="envDraftPreset !== 'custom'" class="fr-cloud-env-panel" data-testid="fr-cloud-env-preset-card">
          <div class="fr-cloud-env-url-row">
            <code class="fr-cloud-env-url-code" data-testid="fr-cloud-env-endpoint-url">{{ draftPresetEndpointUrl }}</code>
            <span v-if="isDraftCurrentEndpoint" class="fr-cloud-env-active-badge" data-testid="fr-cloud-env-active-badge">{{ tc('env.current') }}</span>
          </div>
          <p v-if="envDraftPreset === 'default'" class="fr-cloud-env-card-hint" data-testid="fr-cloud-env-official-hint">{{ tc('env.officialHint') }}</p>
        </div>

        <div v-else class="fr-cloud-env-panel" data-testid="fr-cloud-env-custom-card">
          <el-input
            id="fr-cloud-env-custom-input"
            v-model="customApiUrl"
            class="fr-cloud-env-url-input"
            :placeholder="tc('env.customPlaceholder')"
            :aria-label="tc('env.customLabel')"
            :disabled="busy"
            data-testid="fr-cloud-env-custom-input"
            @input="healthMessage = ''"
            @keydown.enter.prevent="saveEnvSelection"
          />
          <div class="fr-cloud-env-custom-meta">
            <span class="fr-cloud-env-card-hint" data-testid="fr-cloud-env-custom-hint">{{ tc('env.customHint') }}</span>
            <a
              :href="FLUENTREAD_CLOUD_REPO_URL"
              target="_blank"
              rel="noopener noreferrer"
              class="fr-cloud-env-repo-link"
              data-testid="fr-cloud-env-repo-link"
            >
              <span>{{ tc('env.repoLink') }}</span>
              <UiIcon name="external-link" :size="12" />
            </a>
          </div>
        </div>
      </div>

      <template #footer>
        <div class="fr-cloud-env-meta" data-testid="fr-cloud-env-footer">
          <div class="fr-cloud-env-status-slot">
            <p v-if="healthMessage" class="fr-cloud-health-status" :class="`is-${healthTone}`" role="status" data-testid="fr-cloud-env-health">
              <span class="fr-cloud-health-dot" aria-hidden="true" />
              <span>{{ healthMessage }}</span>
            </p>
          </div>
          <div class="fr-cloud-env-footer-actions">
            <el-button size="small" class="fr-cloud-env-check-btn" :disabled="busy || checkingHealth" :loading="checkingHealth" data-testid="fr-cloud-env-check" @click="checkEndpointHealth">
              <UiIcon name="activity" :size="13" class="fr-btn-icon" />{{ tc('env.check') }}
            </el-button>
            <el-button
              type="primary"
              size="small"
              :loading="busy"
              :disabled="busy || !canSaveEnvSelection"
              data-testid="fr-cloud-env-apply"
              @click="saveEnvSelection"
            >
              {{ isDraftCurrentEndpoint ? tc('common.close') : tc('env.save') }}
            </el-button>
          </div>
        </div>
      </template>
    </el-dialog>

    <!-- 邮箱 + 6 位验证码登录弹窗 -->
    <el-dialog
      v-model="otpVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('otp.title')"
      width="min(400px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-otp-dialog"
      @opened="focusOtpEmailInput"
      @closed="resetOtpDialog"
    >
      <div v-if="otpStep === 'email'" class="fr-cloud-form">
        <el-input
          id="fr-cloud-otp-email-input"
          :ref="setOtpEmailInputRef"
          v-model="otpEmail"
          type="email"
          :placeholder="tc('otp.emailPlaceholder')"
          :aria-label="tc('otp.title')"
          :disabled="busy"
          autocomplete="email"
          data-testid="fr-cloud-otp-email"
          @keydown.enter.prevent="submitRequestOtp"
        />
        <p v-if="otpError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-otp-error">{{ otpError }}</p>
      </div>

      <div v-else class="fr-cloud-form">
        <div class="fr-cloud-otp-sent-row">
          <span>{{ tc('otp.codeSent', {email: otpEmail.trim()}) }}</span>
          <el-button link size="small" :disabled="busy" data-testid="fr-cloud-otp-change-email" @click="otpStep = 'email'">{{ tc('otp.changeEmail') }}</el-button>
        </div>
        <div class="fr-cloud-otp-cells" role="group" :aria-label="tc('otp.codeLabel')" @paste="handleOtpPaste">
          <input
            v-for="index in 6"
            :key="index"
            :ref="el => setOtpCellRef(index - 1, el as HTMLInputElement | null)"
            :value="otpDigits[index - 1]"
            type="text"
            inputmode="numeric"
            autocomplete="one-time-code"
            class="fr-cloud-otp-cell fr-tabular"
            :disabled="busy"
            :aria-label="`${tc('otp.codeLabel')} ${index}`"
            :data-testid="`fr-cloud-otp-cell-${index - 1}`"
            @focus="($event.target as HTMLInputElement).select?.()"
            @input="handleOtpCellInput(index - 1, $event)"
            @keydown="handleOtpCellKeydown(index - 1, $event)"
          />
        </div>
        <div class="fr-cloud-otp-resend-row">
          <span v-if="otpCountdown > 0" class="fr-cloud-muted fr-tabular" data-testid="fr-cloud-otp-countdown">{{ tc('otp.resendIn', {seconds: otpCountdown}) }}</span>
          <el-button v-else link size="small" :disabled="busy" data-testid="fr-cloud-otp-resend" @click="submitRequestOtp">{{ tc('otp.resend') }}</el-button>
        </div>
        <p v-if="otpError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-otp-error">{{ otpError }}</p>
      </div>

      <template #footer>
        <div class="fr-cloud-dialog-footer">
          <el-button :disabled="busy" data-testid="fr-cloud-otp-cancel" @click="otpVisible = false">{{ tc('common.cancel') }}</el-button>
          <el-button
            v-if="otpStep === 'email'"
            type="primary"
            :loading="busy"
            :disabled="busy || !emailValid"
            data-testid="fr-cloud-otp-send"
            @click="submitRequestOtp"
          >
            {{ tc('otp.sendCode') }}
          </el-button>
          <el-button
            v-else
            type="primary"
            :loading="busy"
            :disabled="busy || !otpComplete"
            data-testid="fr-cloud-otp-verify"
            @click="submitVerifyOtp"
          >
            {{ tc('otp.verify') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 更换加密密钥弹窗 -->
    <el-dialog
      v-model="rotateVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('rotate.title')"
      width="min(420px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-rotate-dialog"
      @closed="resetRotateDialog"
    >
      <div class="fr-cloud-form">
        <div class="fr-cloud-fuse-header">
          <PassphraseFuseIcon :progress="rotateProgress" :state="rotateFuseState" :animated="effectiveAnimated" />
          <p class="fr-cloud-muted">{{ tc('rotate.desc') }}</p>
        </div>
        <el-input
          id="fr-cloud-rotate-cur"
          v-model="rotateCurrent"
          type="password"
          show-password
          :placeholder="tc('rotate.currentPlaceholder')"
          :aria-label="tc('rotate.currentPlaceholder')"
          :disabled="busy"
          autocomplete="current-password"
          data-testid="fr-cloud-rotate-current"
        />
        <div class="fr-cloud-field">
          <el-input
            id="fr-cloud-rotate-new"
            v-model="rotateNew"
            type="password"
            show-password
            :placeholder="tc('rotate.newPlaceholder')"
            :aria-label="tc('rotate.newPlaceholder')"
            :disabled="busy"
            autocomplete="new-password"
            data-testid="fr-cloud-rotate-new"
          />
          <div v-if="rotateNew" class="fr-cloud-strength-row">
            <span class="fr-cloud-strength-bars" :class="`is-${rotateStrength}`" aria-hidden="true"><i /><i /><i /></span>
            <span class="fr-cloud-strength-label" :class="`is-${rotateStrength}`">{{ strengthLabel(rotateStrength) }}</span>
          </div>
          <p v-if="rotateLengthValid && rotateWeakPattern" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-rotate-weak-pattern">{{ tc('strength.weakPattern') }}</p>
        </div>
        <div class="fr-cloud-field">
          <el-input
            id="fr-cloud-rotate-confirm"
            v-model="rotateConfirm"
            type="password"
            show-password
            :placeholder="tc('rotate.confirmPlaceholder')"
            :aria-label="tc('rotate.confirmPlaceholder')"
            :disabled="busy"
            autocomplete="new-password"
            data-testid="fr-cloud-rotate-confirm"
            @keydown.enter.prevent="submitRotatePassphrase"
          />
          <p v-if="rotateMismatch" class="fr-cloud-field-error" role="alert">{{ tc('setup.mismatch') }}</p>
        </div>
        <p v-if="rotateError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-rotate-error">{{ rotateError }}</p>
      </div>
      <template #footer>
        <div class="fr-cloud-dialog-footer">
          <el-button :disabled="busy" data-testid="fr-cloud-rotate-cancel" @click="rotateVisible = false">{{ tc('common.cancel') }}</el-button>
          <el-button type="primary" :loading="busy" :disabled="busy || !canSubmitRotate" data-testid="fr-cloud-rotate-submit" @click="submitRotatePassphrase">
            {{ tc('rotate.submit') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- API 密钥同步显式确认弹窗 -->
    <el-dialog
      v-model="credsConsentVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('credsConsent.title')"
      width="min(400px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-creds-consent-dialog"
    >
      <div class="fr-cloud-form">
        <div class="fr-cloud-callout is-warning">
          <UiIcon name="key" :size="16" />
          <p>{{ tc('credsConsent.desc') }}</p>
        </div>
      </div>
      <template #footer>
        <div class="fr-cloud-dialog-footer">
          <el-button :disabled="busy" data-testid="fr-cloud-creds-consent-cancel" @click="credsConsentVisible = false">{{ tc('common.cancel') }}</el-button>
          <el-button type="primary" :loading="busy" :disabled="busy" data-testid="fr-cloud-creds-consent-confirm" @click="confirmEnableCredentials">
            {{ tc('credsConsent.confirm') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 遗忘密钥 / 重置云端保险库危险弹窗（二次邮箱验证码 + 手动输入确认） -->
    <el-dialog
      v-model="resetVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('reset.title')"
      width="min(400px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-reset-dialog"
      @closed="resetResetDialog"
    >
      <div class="fr-cloud-form">
        <div class="fr-cloud-callout is-danger">
          <UiIcon name="alert-circle" :size="16" />
          <p>{{ tc('reset.warning') }}</p>
        </div>
        <div class="fr-cloud-stepup-row">
          <el-input
            id="fr-cloud-reset-otp-input"
            v-model="resetOtpCode"
            maxlength="6"
            inputmode="numeric"
            :placeholder="tc('stepUp.codePlaceholder')"
            :aria-label="tc('stepUp.codePlaceholder')"
            :disabled="busy"
            autocomplete="one-time-code"
            data-testid="fr-cloud-reset-otp-input"
          />
          <el-button
            size="small"
            :loading="sendingStepUpOtp"
            :disabled="busy || sendingStepUpOtp || resetOtpCountdown > 0"
            data-testid="fr-cloud-reset-send-otp"
            @click="requestStepUpCode('vault_reset')"
          >
            {{ resetOtpCountdown > 0 ? tc('otp.resendIn', {seconds: resetOtpCountdown}) : tc('stepUp.sendCode') }}
          </el-button>
        </div>
        <p v-if="resetOtpSent && status?.user?.email" class="fr-cloud-muted" data-testid="fr-cloud-reset-otp-sent">{{ tc('stepUp.codeSent', {email: status.user.email}) }}</p>
        <el-input
          id="fr-cloud-reset-input"
          v-model="resetConfirmInput"
          :placeholder="tc('reset.placeholder', {token: tc('reset.token')})"
          :aria-label="tc('reset.placeholder', {token: tc('reset.token')})"
          :disabled="busy"
          autocomplete="off"
          data-testid="fr-cloud-reset-input"
          @keydown.enter.prevent="submitResetVault"
        />
        <p v-if="resetError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-reset-error">{{ resetError }}</p>
      </div>
      <template #footer>
        <div class="fr-cloud-dialog-footer">
          <el-button :disabled="busy" data-testid="fr-cloud-reset-cancel" @click="resetVisible = false">{{ tc('common.cancel') }}</el-button>
          <el-button class="fr-cloud-danger-btn is-emphasized" :loading="busy" :disabled="busy || !canSubmitReset" data-testid="fr-cloud-reset-submit" @click="submitResetVault">
            {{ tc('reset.submit') }}
          </el-button>
        </div>
      </template>
    </el-dialog>

    <!-- 永久删除云端账号危险弹窗（二次邮箱验证码 + 手动输入确认） -->
    <el-dialog
      v-model="deleteAccountVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('deleteAccount.title')"
      width="min(400px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-delete-account-dialog"
      @closed="resetDeleteAccountDialog"
    >
      <div class="fr-cloud-form">
        <div class="fr-cloud-callout is-danger">
          <UiIcon name="alert-circle" :size="16" />
          <p>{{ tc('deleteAccount.warning') }}</p>
        </div>
        <div class="fr-cloud-stepup-row">
          <el-input
            id="fr-cloud-delete-otp-input"
            v-model="deleteOtpCode"
            maxlength="6"
            inputmode="numeric"
            :placeholder="tc('stepUp.codePlaceholder')"
            :aria-label="tc('stepUp.codePlaceholder')"
            :disabled="busy"
            autocomplete="one-time-code"
            data-testid="fr-cloud-delete-otp-input"
          />
          <el-button
            size="small"
            :loading="sendingStepUpOtp"
            :disabled="busy || sendingStepUpOtp || deleteOtpCountdown > 0"
            data-testid="fr-cloud-delete-send-otp"
            @click="requestStepUpCode('account_delete')"
          >
            {{ deleteOtpCountdown > 0 ? tc('otp.resendIn', {seconds: deleteOtpCountdown}) : tc('stepUp.sendCode') }}
          </el-button>
        </div>
        <p v-if="deleteOtpSent && status?.user?.email" class="fr-cloud-muted" data-testid="fr-cloud-delete-otp-sent">{{ tc('stepUp.codeSent', {email: status.user.email}) }}</p>
        <el-input
          id="fr-cloud-delete-input"
          v-model="deleteConfirmInput"
          :placeholder="tc('deleteAccount.placeholder', {token: tc('deleteAccount.token')})"
          :aria-label="tc('deleteAccount.placeholder', {token: tc('deleteAccount.token')})"
          :disabled="busy"
          autocomplete="off"
          data-testid="fr-cloud-delete-input"
          @keydown.enter.prevent="submitDeleteAccount"
        />
        <p v-if="deleteError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-delete-error">{{ deleteError }}</p>
      </div>
      <template #footer>
        <div class="fr-cloud-dialog-footer">
          <el-button :disabled="busy" data-testid="fr-cloud-delete-cancel" @click="deleteAccountVisible = false">{{ tc('common.cancel') }}</el-button>
          <el-button class="fr-cloud-danger-btn is-emphasized" :loading="busy" :disabled="busy || !canSubmitDeleteAccount" data-testid="fr-cloud-delete-submit" @click="submitDeleteAccount">
            {{ tc('deleteAccount.submit') }}
          </el-button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import {computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch} from 'vue';
import {ElAlert, ElInput, ElSwitch, ElTooltip} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/input/style/css';
import 'element-plus/es/components/switch/style/css';
import 'element-plus/es/components/tooltip/style/css';
import './cloud-sync/cloud-sync.css';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {formatFluentReadCloudMessage, type FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import {
  FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
  FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES,
  FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
  fluentReadCloudBridge,
  FluentReadCloudError,
  type CloudConflictResolutionStrategy,
  type CloudKeyRetentionMode,
  type CloudSyncStatusSnapshot,
  type FluentReadCloudBridge,
} from '@/src/services/config/fluentReadCloudBridge';
import {
  describeCloudError,
  ERROR_CODE_KEYS,
  formatBytes,
  formatExactTime as formatCloudExactTime,
} from './cloud-sync/cloudSyncFormatters';
import {useCloudEnvDialog, type EnvPreset} from './cloud-sync/useCloudEnvDialog';
import {useCloudOtpFlow} from './cloud-sync/useCloudOtpFlow';
import {useCloudStepUpFlow} from './cloud-sync/useCloudStepUpFlow';
import {useCloudVaultForms} from './cloud-sync/useCloudVaultForms';
import SettingsDisclosure from './components/SettingsDisclosure.vue';
import SegmentedControl, {type SegmentedOption} from './components/SegmentedControl.vue';
import FieldHelp from './components/FieldHelp.vue';
import ZkPipelineGraphic from './cloud/ZkPipelineGraphic.vue';
import PassphraseFuseIcon from './cloud/PassphraseFuseIcon.vue';
import SyncStateBadge, {type SyncBadgeState} from './cloud/SyncStateBadge.vue';

const FLUENTREAD_CLOUD_REPO_URL = 'https://github.com/FluentRead/fluentread-cloud';

const props = withDefaults(defineProps<{
  bridge?: FluentReadCloudBridge;
  animated?: boolean;
  devPresetsEnabled?: boolean;
  requireEmailDataCollectionPermission?: boolean;
  initialStatus?: CloudSyncStatusSnapshot | null;
}>(), {
  bridge: () => fluentReadCloudBridge,
  animated: true,
  devPresetsEnabled: () => Boolean(import.meta.env.DEV),
  requireEmailDataCollectionPermission: () => browserCapabilities.browser === 'firefox' || import.meta.env.BROWSER === 'firefox',
  initialStatus: null,
});

const emit = defineEmits<{
  busy: [value: boolean];
  cloudStatusUpdated: [snapshot: CloudSyncStatusSnapshot];
}>();
const i18n = useUiI18n();
const language = computed(() => i18n.language?.value ?? 'zh-CN');
const client = props.bridge;
const showDevPresets = computed(() => props.devPresetsEnabled);

function tc(key: FluentReadCloudMessageKey, params?: Record<string, string | number>): string {
  return formatFluentReadCloudMessage(key, language.value, params);
}

const effectiveAnimated = computed(() => props.animated);

const status = shallowRef<CloudSyncStatusSnapshot | null>(props.initialStatus ?? null);
const busy = ref(false);
const syncing = ref(false);
const errorMessage = ref('');
let alive = true;
let deactivated = false;
let statusRefreshSeq = 0;

const describeError = (error: unknown): string => describeCloudError(error, tc);

const {
  envDialogVisible,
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
} = useCloudEnvDialog({
  client,
  busy,
  errorMessage,
  showDevPresets,
  isAlive: () => alive,
  tc,
  describeError,
  applySnapshot,
});

const {
  otpVisible,
  otpStep,
  otpEmail,
  otpEmailInputRef,
  otpDigits,
  otpError,
  otpCountdown,
  emailValid,
  otpComplete,
  clearOtpTimer,
  focusOtpEmailInput,
  openOtpDialog,
  resetOtpDialog,
  setOtpCellRef,
  submitRequestOtp,
  handleOtpCellInput,
  handleOtpCellKeydown,
  handleOtpPaste,
  submitVerifyOtp,
} = useCloudOtpFlow({
  client,
  busy,
  activeApiBaseUrl,
  requireEmailDataCollectionPermission: () => props.requireEmailDataCollectionPermission,
  isAlive: () => alive,
  tc,
  describeError,
  applySnapshot,
  onNeedsSetup: () => clearInlineSetupForm(),
});

function setOtpEmailInputRef(el: unknown): void {
  otpEmailInputRef.value = (el as {focus?: () => void} | HTMLInputElement | null) ?? null;
}

const {
  sendingStepUpOtp,
  resetVisible,
  resetConfirmInput,
  resetOtpCode,
  resetOtpSent,
  resetOtpCountdown,
  resetError,
  canSubmitReset,
  deleteAccountVisible,
  deleteConfirmInput,
  deleteOtpCode,
  deleteOtpSent,
  deleteOtpCountdown,
  deleteError,
  canSubmitDeleteAccount,
  requestStepUpCode,
  openResetDialog,
  resetResetDialog,
  submitResetVault,
  openDeleteAccountDialog,
  resetDeleteAccountDialog,
  submitDeleteAccount,
  dispose: disposeStepUpFlow,
} = useCloudStepUpFlow({
  client,
  busy,
  isAlive: () => alive,
  tc,
  describeError,
  applySnapshot,
  onCleared: () => {
    clearInlineSetupForm();
    clearUnlockState();
  },
});

const {
  setupPassphrase,
  setupConfirm,
  setupAck,
  setupError,
  setupLengthValid,
  setupStrength,
  setupWeakPattern,
  setupStrengthText,
  setupMismatch,
  canSubmitSetup,
  setupProgress,
  setupFuseState,
  unlockPassphrase,
  unlockError,
  unlockWrongKey,
  unlockPassphraseValid,
  unlockProgress,
  unlockFuseState,
  rotateVisible,
  rotateCurrent,
  rotateNew,
  rotateConfirm,
  rotateError,
  rotateLengthValid,
  rotateStrength,
  rotateWeakPattern,
  rotateMismatch,
  canSubmitRotate,
  rotateProgress,
  rotateFuseState,
  strengthLabel,
  clearInlineSetupForm,
  clearUnlockState,
  submitSetupVault,
  submitUnlock,
  openRotateDialog,
  resetRotateDialog,
  submitRotatePassphrase,
  disposeVaultForms,
} = useCloudVaultForms({
  client,
  busy,
  syncing,
  status,
  isAlive: () => alive,
  tc,
  describeError,
  applySnapshot,
});

// API 密钥显式确认弹窗
const credsConsentVisible = ref(false);

watch(busy, value => {
  if (value) statusRefreshSeq++;
  emit('busy', value);
});

const defaultStorageText = computed(() => formatBytes(FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES));
const loggedOutHeroMetaText = computed(() => tc('loggedOut.heroMeta', {storage: defaultStorageText.value}));
const loggedOutHelpText = computed(() => tc('loggedOut.help', {
  storage: defaultStorageText.value,
  snapshots: FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
}));

const retentionOptions = computed<SegmentedOption[]>(() => [
  {label: tc('advanced.retentionDevice'), value: 'device', testId: 'fr-cloud-retention-device'},
  {label: tc('advanced.retentionSession'), value: 'session', testId: 'fr-cloud-retention-session'},
  {label: tc('advanced.retentionNone'), value: 'none', testId: 'fr-cloud-retention-none'},
]);

const badgeState = computed<SyncBadgeState>(() => {
  if (syncing.value || status.value?.syncState === 'syncing') return 'syncing';
  if (status.value?.authState === 'locked') return 'locked';
  return status.value?.syncState ?? 'idle';
});

const statusTitle = computed(() => {
  const state = badgeState.value;
  if (state === 'syncing') return tc('dashboard.statusSyncing');
  if (state === 'synced') return tc('dashboard.statusSynced');
  if (state === 'conflict') return tc('dashboard.statusConflict');
  if (state === 'quota-exceeded') return tc('dashboard.statusQuotaExceeded');
  if (state === 'vault-reset') return tc('dashboard.statusVaultReset');
  if (state === 'locked') return tc('dashboard.statusLocked');
  if (state === 'error') return tc('dashboard.statusError');
  return tc('dashboard.statusIdle');
});

const formatExactTime = (ts: number): string => formatCloudExactTime(ts, language.value);

const shortSyncTime = computed(() => {
  const ts = status.value?.lastSyncedAt;
  if (!ts) return '';
  if (Math.abs(Date.now() - ts) < 60_000) return tc('dashboard.justNow');
  return formatExactTime(ts);
});

const statusHeroLine = computed(() => {
  if (badgeState.value === 'synced' && shortSyncTime.value) {
    return `${statusTitle.value} · ${shortSyncTime.value}`;
  }
  return statusTitle.value;
});

const heroStatusTooltip = computed(() => {
  const ts = status.value?.lastSyncedAt;
  if (!ts) return tc('dashboard.unlockedTooltip');
  return tc('dashboard.syncedTooltip', {time: formatExactTime(ts)});
});

const conflictSummary = computed(() => status.value?.conflicts?.[0]?.summary ?? '');

const quotaPercent = computed(() => {
  const q = status.value?.quota;
  if (!q || q.maxStorageBytes <= 0) return 0;
  return Math.min(100, Math.round((q.totalBytes / q.maxStorageBytes) * 100));
});

const quotaTone = computed<'normal' | 'warning' | 'danger'>(() => {
  if (quotaPercent.value >= 95 || status.value?.syncState === 'quota-exceeded') return 'danger';
  if (quotaPercent.value >= 80) return 'warning';
  return 'normal';
});

const quotaReadoutText = computed(() => {
  const q = status.value?.quota;
  if (!q) return tc('dashboard.quotaUnavailable');
  return tc('dashboard.quotaReadout', {
    used: formatBytes(q.totalBytes),
    max: formatBytes(q.maxStorageBytes),
  });
});

const quotaSnapshotsTooltip = computed(() => {
  const q = status.value?.quota;
  if (!q) return '';
  const maxSnaps = Math.max(1, q.maxSnapshotsPerSlot * Math.max(1, q.slotCount || 1));
  return tc('dashboard.quotaSnapshotsTooltip', {
    snapshots: q.snapshotCount,
    maxSnapshots: maxSnaps,
  });
});

function applySnapshot(snapshot: CloudSyncStatusSnapshot) {
  if (!alive) return;
  status.value = snapshot;
  emit('cloudStatusUpdated', snapshot);
  if (snapshot.apiBaseUrl) syncEnvFromUrl(snapshot.apiBaseUrl);
  if (snapshot.lastError && snapshot.syncState === 'error') {
    const mapped = ERROR_CODE_KEYS[snapshot.lastError.code];
    errorMessage.value = mapped ? tc(mapped) : snapshot.lastError.message;
  } else if (snapshot.syncState !== 'error') {
    errorMessage.value = '';
  }
}

async function refreshQuotaIfActiveAndUnlocked() {
  if (!alive || status.value?.authState !== 'unlocked') return;
  try {
    const nextSnapshot = await client.refreshQuota();
    if (alive) applySnapshot(nextSnapshot);
  } catch { /* 离线或配额刷新失败时不阻塞主界面。 */ }
}

async function refreshStatus() {
  const seq = ++statusRefreshSeq;
  try {
    const nextSnapshot = await client.getStatus();
    if (!alive || seq !== statusRefreshSeq) return;
    applySnapshot(nextSnapshot);
  } catch (error) {
    if (alive && seq === statusRefreshSeq) errorMessage.value = describeError(error);
  }
  if (alive && seq === statusRefreshSeq) await refreshQuotaIfActiveAndUnlocked();
}

async function triggerSyncNow() {
  if (busy.value) return;
  errorMessage.value = '';
  busy.value = true;
  syncing.value = true;
  try {
    const nextSnapshot = await client.syncNow();
    if (alive) applySnapshot(nextSnapshot);
  } catch (error) {
    if (!alive) return;
    errorMessage.value = describeError(error);
    if (
      error instanceof FluentReadCloudError
      && (error.code === 'VAULT_LOCKED' || error.code === 'PRECONDITION_FAILED' || error.code === 'QUOTA_EXCEEDED')
    ) {
      try {
        const nextSnapshot = await client.getStatus();
        if (alive) applySnapshot(nextSnapshot);
      } catch { /* 保持当前错误提示。 */ }
    }
  } finally {
    if (alive) {
      syncing.value = false;
      busy.value = false;
    }
  }
}

async function handleResolveConflict(strategy: CloudConflictResolutionStrategy) {
  if (busy.value) return;
  errorMessage.value = '';
  busy.value = true;
  syncing.value = true;
  const lockedPassphrase = status.value?.authState === 'locked' && unlockPassphrase.value.length > 0
    ? unlockPassphrase.value
    : undefined;
  try {
    const nextSnapshot = lockedPassphrase !== undefined
      ? await client.resolveConflict(strategy, lockedPassphrase)
      : await client.resolveConflict(strategy);
    if (!alive) return;
    applySnapshot(nextSnapshot);
    if (lockedPassphrase !== undefined && nextSnapshot.syncState !== 'conflict') {
      unlockPassphrase.value = '';
    }
  } catch (error) {
    if (alive) errorMessage.value = describeError(error);
  } finally {
    if (alive) {
      syncing.value = false;
      busy.value = false;
    }
  }
}

async function toggleAutoSync(value: boolean | string | number) {
  const enabled = Boolean(value);
  busy.value = true;
  try {
    const nextSnapshot = await client.updatePreferences({autoSyncEnabled: enabled});
    if (alive) applySnapshot(nextSnapshot);
  } catch (error) {
    if (alive) errorMessage.value = describeError(error);
  } finally {
    if (alive) busy.value = false;
  }
}

async function toggleScope(
  field: 'syncVocabulary' | 'includeVocabularyContext' | 'includeCredentials',
  checked: boolean,
  inputEl?: HTMLInputElement | null,
) {
  busy.value = true;
  try {
    const nextSnapshot = await client.updatePreferences({[field]: checked});
    if (alive) applySnapshot(nextSnapshot);
  } catch (error) {
    if (inputEl) inputEl.checked = !checked;
    if (alive) errorMessage.value = describeError(error);
  } finally {
    if (alive) busy.value = false;
  }
}

function handleCredentialsToggle(event: Event) {
  const input = event.target as HTMLInputElement;
  if (input.checked && !status.value?.preferences.includeCredentials) {
    input.checked = false;
    credsConsentVisible.value = true;
    return;
  }
  void toggleScope('includeCredentials', input.checked, input);
}

async function confirmEnableCredentials() {
  await toggleScope('includeCredentials', true);
  credsConsentVisible.value = false;
}

async function changeRetention(mode: CloudKeyRetentionMode) {
  busy.value = true;
  try {
    const nextSnapshot = await client.updatePreferences({retentionMode: mode});
    if (alive) applySnapshot(nextSnapshot);
  } catch (error) {
    if (alive) errorMessage.value = describeError(error);
  } finally {
    if (alive) busy.value = false;
  }
}

async function handleLockDevice() {
  busy.value = true;
  try {
    const nextSnapshot = await client.lockDevice();
    if (alive) applySnapshot(nextSnapshot);
  } catch (error) {
    if (alive) errorMessage.value = describeError(error);
  } finally {
    if (alive) busy.value = false;
  }
}

async function handleLogout() {
  busy.value = true;
  try {
    const nextSnapshot = await client.logout();
    if (!alive) return;
    applySnapshot(nextSnapshot);
    clearInlineSetupForm();
    unlockPassphrase.value = '';
    unlockError.value = '';
  } catch (error) {
    if (alive) errorMessage.value = describeError(error);
  } finally {
    if (alive) busy.value = false;
  }
}

onMounted(() => {
  void refreshStatus();
});

onDeactivated(() => {
  deactivated = true;
});

onActivated(() => {
  if (!deactivated) return;
  deactivated = false;
  errorMessage.value = '';
  void refreshStatus();
});

onBeforeUnmount(() => {
  alive = false;
  clearOtpTimer();
  disposeStepUpFlow();
  disposeVaultForms();
});
</script>

<style scoped src="./cloud-sync/fluent-read-cloud-sync.css"></style>
