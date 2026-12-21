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
          ref="otpEmailInputRef"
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
import {computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import {ElAlert, ElInput, ElSwitch, ElTooltip} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/input/style/css';
import 'element-plus/es/components/switch/style/css';
import 'element-plus/es/components/tooltip/style/css';
import './cloud-sync/cloud-sync.css';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {fluentReadCloudMessages, formatFluentReadCloudMessage, type FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import {
  evaluateCloudPassphraseStrength,
  FLUENTREAD_CLOUD_DEFAULT_API_URL,
  FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
  FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES,
  FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN,
  FLUENTREAD_CLOUD_DEV_API_URL,
  FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
  FLUENTREAD_CLOUD_PROD_API_URL,
  FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN,
  FLUENTREAD_CLOUD_TEST_API_URL,
  fluentReadCloudBridge,
  FluentReadCloudError,
  type CloudConflictResolutionStrategy,
  type CloudErrorCode,
  type CloudKeyRetentionMode,
  type CloudPassphraseStrengthLevel,
  type CloudStepUpPurpose,
  type CloudSyncStatusSnapshot,
  type FluentReadCloudBridge,
} from '@/src/services/config/fluentReadCloudBridge';
import SettingsDisclosure from './components/SettingsDisclosure.vue';
import SegmentedControl, {type SegmentedOption} from './components/SegmentedControl.vue';
import FieldHelp from './components/FieldHelp.vue';
import ZkPipelineGraphic from './cloud/ZkPipelineGraphic.vue';
import PassphraseFuseIcon from './cloud/PassphraseFuseIcon.vue';
import SyncStateBadge, {type SyncBadgeState} from './cloud/SyncStateBadge.vue';

type EnvPreset = 'default' | 'dev' | 'test' | 'custom';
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
let statusRefreshSeq = 0;

// 统一服务地址弹层草稿态（点「保存并使用」一次性校验、保存并关闭）
const envDialogVisible = ref(false);
const envPreset = ref<EnvPreset>(
  props.devPresetsEnabled && FLUENTREAD_CLOUD_DEFAULT_API_URL === FLUENTREAD_CLOUD_DEV_API_URL ? 'dev' : 'default',
);
const envDraftPreset = ref<EnvPreset>(envPreset.value);
const customApiUrl = ref('');
const activeApiBaseUrl = ref<string>(props.devPresetsEnabled ? FLUENTREAD_CLOUD_DEFAULT_API_URL : FLUENTREAD_CLOUD_PROD_API_URL);
const checkingHealth = ref(false);
const healthMessage = ref('');
const healthTone = ref<'success' | 'danger'>('success');

// 邮箱 + OTP 登录弹窗
const otpVisible = ref(false);
const otpStep = ref<'email' | 'code'>('email');
const otpEmail = ref('');
const otpEmailInputRef = ref<{focus?: () => void} | HTMLInputElement | null>(null);
const otpDigits = ref<string[]>(['', '', '', '', '', '']);
const otpError = ref('');
const otpCountdown = ref(0);
const otpCellRefs = ref<Array<HTMLInputElement | null>>([null, null, null, null, null, null]);
let otpTimer: ReturnType<typeof setInterval> | null = null;
let deactivated = false;

// 内联首次加密密钥设置表单（默认长期记住本机，不再弹出二级窗口）
const setupPassphrase = ref('');
const setupConfirm = ref('');
const setupAck = ref(false);
const setupError = ref('');

// 设备解锁卡片
const unlockPassphrase = ref('');
const unlockError = ref('');
const unlockWrongKey = ref(false);

// 更换密钥弹窗
const rotateVisible = ref(false);
const rotateCurrent = ref('');
const rotateNew = ref('');
const rotateConfirm = ref('');
const rotateError = ref('');

// API 密钥显式确认弹窗
const credsConsentVisible = ref(false);

// 二次验证码（重置保险库 / 永久删除账号）
const sendingStepUpOtp = ref(false);
const resetVisible = ref(false);
const resetConfirmInput = ref('');
const resetOtpCode = ref('');
const resetOtpSent = ref(false);
const resetOtpCountdown = ref(0);
const resetError = ref('');
let resetOtpTimer: ReturnType<typeof setInterval> | null = null;

const deleteAccountVisible = ref(false);
const deleteConfirmInput = ref('');
const deleteOtpCode = ref('');
const deleteOtpSent = ref(false);
const deleteOtpCountdown = ref(0);
const deleteError = ref('');
let deleteOtpTimer: ReturnType<typeof setInterval> | null = null;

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

const activeEndpointHost = computed(() => {
  try {
    return new URL(activeApiBaseUrl.value).host || activeApiBaseUrl.value;
  } catch {
    return activeApiBaseUrl.value;
  }
});

const envOptions = computed<SegmentedOption[]>(() => {
  const options: SegmentedOption[] = [
    {label: tc('env.default'), value: 'default', testId: 'fr-cloud-env-default'},
  ];
  if (showDevPresets.value) {
    options.push(
      {label: tc('env.dev'), value: 'dev', testId: 'fr-cloud-env-dev'},
      {label: tc('env.test'), value: 'test', testId: 'fr-cloud-env-test'},
    );
  }
  options.push({label: tc('env.custom'), value: 'custom', testId: 'fr-cloud-env-custom'});
  return options;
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

const retentionOptions = computed<SegmentedOption[]>(() => [
  {label: tc('advanced.retentionDevice'), value: 'device', testId: 'fr-cloud-retention-device'},
  {label: tc('advanced.retentionSession'), value: 'session', testId: 'fr-cloud-retention-session'},
  {label: tc('advanced.retentionNone'), value: 'none', testId: 'fr-cloud-retention-none'},
]);

const emailValid = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(otpEmail.value.trim()));
const otpCode = computed(() => otpDigits.value.join(''));
const otpComplete = computed(() => /^\d{6}$/.test(otpCode.value));

const setupLengthValid = computed(() => setupPassphrase.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
const setupStrengthResult = computed(() => evaluateCloudPassphraseStrength(setupPassphrase.value));
const setupStrength = computed(() => setupStrengthResult.value.level);
const setupWeakPattern = computed(() => setupStrengthResult.value.isWeakPattern);
const setupStrengthText = computed(() => strengthLabel(setupStrength.value));
const setupMismatch = computed(() => Boolean(setupConfirm.value && setupPassphrase.value !== setupConfirm.value));
const canSubmitSetup = computed(() => (
  setupLengthValid.value
  && !setupWeakPattern.value
  && setupPassphrase.value === setupConfirm.value
  && setupAck.value
));
const setupProgress = computed(() => Math.min(1, setupPassphrase.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
const setupFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
  if (setupError.value || setupMismatch.value || (setupLengthValid.value && setupWeakPattern.value)) return 'error';
  if (setupLengthValid.value && !setupWeakPattern.value && setupPassphrase.value === setupConfirm.value) return 'locked';
  return setupPassphrase.value ? 'typing' : 'idle';
});

const unlockPassphraseValid = computed(() => unlockPassphrase.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
const unlockProgress = computed(() => Math.min(1, unlockPassphrase.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
const unlockFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
  if (unlockWrongKey.value) return 'error';
  if (unlockPassphraseValid.value) return 'locked';
  return unlockPassphrase.value ? 'typing' : 'idle';
});

const rotateLengthValid = computed(() => rotateNew.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
const rotateStrengthResult = computed(() => evaluateCloudPassphraseStrength(rotateNew.value));
const rotateStrength = computed(() => rotateStrengthResult.value.level);
const rotateWeakPattern = computed(() => rotateStrengthResult.value.isWeakPattern);
const rotateMismatch = computed(() => Boolean(rotateConfirm.value && rotateNew.value !== rotateConfirm.value));
const canSubmitRotate = computed(() => (
  rotateCurrent.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH
  && rotateLengthValid.value
  && !rotateWeakPattern.value
  && rotateNew.value === rotateConfirm.value
));
const rotateProgress = computed(() => Math.min(1, rotateNew.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
const rotateFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
  if (rotateError.value || rotateMismatch.value || (rotateLengthValid.value && rotateWeakPattern.value)) return 'error';
  if (canSubmitRotate.value) return 'locked';
  return rotateNew.value ? 'typing' : 'idle';
});

const canSubmitReset = computed(() => {
  const normalized = resetConfirmInput.value.trim();
  const tokenOk = normalized === '清空'
    || normalized.toUpperCase() === 'RESET'
    || normalized.toUpperCase() === FLUENTREAD_CLOUD_RESET_CONFIRM_SERVER_TOKEN
    || normalized === tc('reset.token');
  return tokenOk && /^\d{6}$/.test(resetOtpCode.value.trim());
});

const canSubmitDeleteAccount = computed(() => {
  const normalized = deleteConfirmInput.value.trim();
  const tokenOk = normalized === '删除'
    || normalized === fluentReadCloudMessages['zh-TW']['deleteAccount.token']
    || normalized.toUpperCase() === 'DELETE'
    || normalized.toUpperCase() === FLUENTREAD_CLOUD_DELETE_ACCOUNT_CONFIRM_SERVER_TOKEN
    || normalized === tc('deleteAccount.token');
  return tokenOk && /^\d{6}$/.test(deleteOtpCode.value.trim());
});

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

function formatExactTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat(language.value, {hour: '2-digit', minute: '2-digit', month: '2-digit', day: '2-digit'}).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
  }
}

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

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb.toFixed(Number.isInteger(kb) ? 0 : 1)} KB`;
  }
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(Number.isInteger(mb) ? 0 : 1)} MB`;
}

function strengthLabel(strength: CloudPassphraseStrengthLevel): string {
  if (strength === 'strong') return tc('strength.strong');
  if (strength === 'fair') return tc('strength.fair');
  if (strength === 'weak') return tc('strength.weak');
  return tc('strength.tooShort');
}

const ERROR_CODE_KEYS: Partial<Record<CloudErrorCode | 'PRIVACY_CONSENT_REQUIRED', FluentReadCloudMessageKey>> = {
  INVALID_OTP: 'error.INVALID_OTP',
  RATE_LIMITED: 'error.RATE_LIMITED',
  UNAUTHORIZED: 'error.UNAUTHORIZED',
  ACCOUNT_SUSPENDED: 'error.ACCOUNT_SUSPENDED',
  REGISTRATION_CLOSED: 'error.REGISTRATION_CLOSED',
  EMAIL_NOT_ALLOWED: 'error.EMAIL_NOT_ALLOWED',
  REGISTRATION_LIMIT_REACHED: 'error.REGISTRATION_LIMIT_REACHED',
  INSTANCE_STORAGE_FULL: 'error.INSTANCE_STORAGE_FULL',
  WRONG_PASSPHRASE: 'error.WRONG_PASSPHRASE',
  INVALID_PASSPHRASE: 'error.INVALID_PASSPHRASE',
  VAULT_LOCKED: 'error.VAULT_LOCKED',
  PRECONDITION_FAILED: 'error.PRECONDITION_FAILED',
  CONFLICT_PENDING: 'error.CONFLICT_PENDING',
  QUOTA_EXCEEDED: 'error.QUOTA_EXCEEDED',
  PAYLOAD_TOO_LARGE: 'error.PAYLOAD_TOO_LARGE',
  NETWORK_ERROR: 'error.NETWORK_ERROR',
  INVALID_API_URL: 'error.INVALID_API_URL',
  INSECURE_API_URL: 'error.INSECURE_API_URL',
  ENDPOINT_NOT_FOUND: 'error.ENDPOINT_NOT_FOUND',
  INVALID_INPUT: 'error.INVALID_INPUT',
  PRIVACY_CONSENT_REQUIRED: 'error.PRIVACY_CONSENT_REQUIRED',
  ROLLBACK_DETECTED: 'error.ROLLBACK_DETECTED',
  IDEMPOTENCY_CONFLICT: 'error.IDEMPOTENCY_CONFLICT',
  UNAVAILABLE: 'error.UNAVAILABLE',
  SERVER_ERROR: 'error.SERVER_ERROR',
};

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

function validateCustomApiUrl(input: string): {ok: true; url: string} | {ok: false; reason: 'invalid' | 'https-required'} {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return {ok: false, reason: 'invalid'};
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {ok: false, reason: 'invalid'};
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {ok: false, reason: 'invalid'};
  }
  if (parsed.protocol === 'https:') {
    return {ok: true, url: trimmed};
  }
  if (parsed.protocol === 'http:') {
    return isLoopbackHost(parsed.hostname)
      ? {ok: true, url: trimmed}
      : {ok: false, reason: 'https-required'};
  }
  return {ok: false, reason: 'invalid'};
}

function describeError(error: unknown): string {
  if (error instanceof FluentReadCloudError) {
    const mapped = ERROR_CODE_KEYS[error.code];
    if (mapped) return tc(mapped);
    if (error.message) return error.message;
  }
  return error instanceof Error && error.message ? error.message : tc('error.SERVER_ERROR');
}

function syncEnvFromUrl(url: string) {
  const normalized = url.trim().replace(/\/+$/, '');
  const fallbackUrl = showDevPresets.value ? FLUENTREAD_CLOUD_DEFAULT_API_URL : FLUENTREAD_CLOUD_PROD_API_URL;
  activeApiBaseUrl.value = normalized || fallbackUrl;
  if (showDevPresets.value && activeApiBaseUrl.value === FLUENTREAD_CLOUD_DEV_API_URL) {
    envPreset.value = 'dev';
  } else if (showDevPresets.value && activeApiBaseUrl.value === FLUENTREAD_CLOUD_TEST_API_URL) {
    envPreset.value = 'test';
  } else if (activeApiBaseUrl.value === FLUENTREAD_CLOUD_PROD_API_URL) {
    envPreset.value = 'default';
  } else {
    envPreset.value = 'custom';
    customApiUrl.value = activeApiBaseUrl.value;
  }
}

function applySnapshot(snapshot: CloudSyncStatusSnapshot) {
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
      message: checked.reason === 'https-required' ? tc('env.httpsRequired') : tc('env.invalidUrl'),
    };
  }
  return {ok: true, url: checked.url};
}

async function saveEnvSelection() {
  if (busy.value) return;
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
  if (ok && alive) {
    envDialogVisible.value = false;
  }
}

async function persistApiBaseUrl(url: string): Promise<boolean> {
  const previousUrl = activeApiBaseUrl.value;
  activeApiBaseUrl.value = url;
  busy.value = true;
  try {
    const nextSnapshot = await client.updatePreferences({apiBaseUrl: url});
    if (!alive) return false;
    applySnapshot(nextSnapshot);
    return true;
  } catch (error) {
    if (!alive) return false;
    activeApiBaseUrl.value = previousUrl;
    syncEnvFromUrl(previousUrl);
    const message = describeError(error);
    if (envDialogVisible.value) {
      healthTone.value = 'danger';
      healthMessage.value = message;
    } else {
      errorMessage.value = message;
    }
    return false;
  } finally {
    if (alive) busy.value = false;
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
    const res = await client.checkHealth(target.url);
    if (res.ok) {
      healthTone.value = 'success';
      healthMessage.value = res.env ? tc('env.healthyEnv', {env: res.env}) : tc('env.healthy');
    } else {
      healthTone.value = 'danger';
      healthMessage.value = tc('env.unhealthy');
    }
  } catch {
    healthTone.value = 'danger';
    healthMessage.value = tc('env.unhealthy');
  } finally {
    checkingHealth.value = false;
  }
}

function clearOtpTimer() {
  if (otpTimer !== null) {
    clearInterval(otpTimer);
    otpTimer = null;
  }
}

function startOtpCountdown(seconds = 60) {
  clearOtpTimer();
  otpCountdown.value = Math.max(0, Math.floor(seconds));
  if (otpCountdown.value <= 0) return;
  otpTimer = setInterval(() => {
    otpCountdown.value = Math.max(0, otpCountdown.value - 1);
    if (otpCountdown.value <= 0) clearOtpTimer();
  }, 1000);
}

function focusOtpEmailInput() {
  if (alive && otpVisible.value && otpStep.value === 'email') {
    otpEmailInputRef.value?.focus?.();
  }
}

function openOtpDialog() {
  otpError.value = '';
  otpStep.value = 'email';
  otpDigits.value = ['', '', '', '', '', ''];
  otpVisible.value = true;
  void nextTick(focusOtpEmailInput);
}

function resetOtpDialog() {
  clearOtpTimer();
  otpStep.value = 'email';
  otpDigits.value = ['', '', '', '', '', ''];
  otpError.value = '';
  otpCountdown.value = 0;
}

function setOtpCellRef(index: number, el: HTMLInputElement | null) {
  otpCellRefs.value[index] = el;
}

async function requestEmailDataCollectionPermission(): Promise<boolean> {
  if (!props.requireEmailDataCollectionPermission) return true;
  const permissionsApi = browser?.permissions as {request?: (perms: Record<string, unknown>) => Promise<boolean>} | undefined;
  if (typeof permissionsApi?.request !== 'function') return true;
  try {
    return Boolean(await permissionsApi.request({data_collection: ['personallyIdentifyingInfo']}));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? '');
    if (/data_collection/i.test(message)) return true;
    return false;
  }
}

async function submitRequestOtp() {
  if (!emailValid.value) {
    otpError.value = tc('otp.invalidEmail');
    return;
  }
  otpError.value = '';
  // 必须在用户手势同步链路中先请求 Firefox 可选邮箱数据收集权限，避免 await 其他异步后丢失手势。
  const consentGranted = await requestEmailDataCollectionPermission();
  if (!alive) return;
  if (!consentGranted) {
    otpError.value = tc('error.PRIVACY_CONSENT_REQUIRED');
    return;
  }
  busy.value = true;
  try {
    const res = await client.requestOtp(otpEmail.value.trim(), activeApiBaseUrl.value);
    if (!alive) return;
    otpStep.value = 'code';
    otpDigits.value = ['', '', '', '', '', ''];
    startOtpCountdown(Math.min(60, res.expiresInSec || 60));
    await nextTick();
    if (alive) otpCellRefs.value[0]?.focus();
  } catch (error) {
    if (alive) otpError.value = describeError(error);
  } finally {
    if (alive) busy.value = false;
  }
}

function handleOtpCellInput(index: number, event: Event) {
  const input = event.target as HTMLInputElement;
  const digits = input.value.replace(/\D/g, '');
  const next = [...otpDigits.value];
  if (digits.length > 1) {
    const startIndex = digits.length >= 6 ? 0 : index;
    const slice = digits.slice(0, 6 - startIndex);
    for (let i = 0; i < slice.length; i++) {
      next[startIndex + i] = slice[i]!;
    }
    otpDigits.value = next;
    input.value = next[index] ?? '';
    otpError.value = '';
    const focusIndex = Math.min(5, startIndex + slice.length);
    otpCellRefs.value[focusIndex]?.focus();
    if (otpComplete.value) {
      void submitVerifyOtp();
    }
    return;
  }
  const digit = digits.slice(-1);
  next[index] = digit;
  otpDigits.value = next;
  input.value = digit;
  otpError.value = '';
  if (digit && index < 5) {
    otpCellRefs.value[index + 1]?.focus();
  }
  if (otpComplete.value) {
    void submitVerifyOtp();
  }
}

function handleOtpCellKeydown(index: number, event: KeyboardEvent) {
  if (event.key === 'ArrowLeft' && index > 0) {
    event.preventDefault();
    otpCellRefs.value[index - 1]?.focus();
    return;
  }
  if (event.key === 'ArrowRight' && index < 5) {
    event.preventDefault();
    otpCellRefs.value[index + 1]?.focus();
    return;
  }
  if (event.key === 'Home') {
    event.preventDefault();
    otpCellRefs.value[0]?.focus();
    return;
  }
  if (event.key === 'End') {
    event.preventDefault();
    otpCellRefs.value[5]?.focus();
    return;
  }
  if (event.key === 'Backspace' && !otpDigits.value[index] && index > 0) {
    const next = [...otpDigits.value];
    next[index - 1] = '';
    otpDigits.value = next;
    otpCellRefs.value[index - 1]?.focus();
  }
}

function handleOtpPaste(event: ClipboardEvent) {
  const text = event.clipboardData?.getData('text') ?? '';
  const digits = text.replace(/\D/g, '').slice(0, 6);
  if (!digits) return;
  event.preventDefault();
  const next = ['', '', '', '', '', ''];
  for (let i = 0; i < digits.length; i++) next[i] = digits[i]!;
  otpDigits.value = next;
  otpError.value = '';
  const focusIndex = Math.min(5, digits.length);
  otpCellRefs.value[focusIndex]?.focus();
  if (digits.length === 6) {
    void submitVerifyOtp();
  }
}

function clearInlineSetupForm() {
  setupPassphrase.value = '';
  setupConfirm.value = '';
  setupAck.value = false;
  setupError.value = '';
}

async function submitVerifyOtp() {
  if (!otpComplete.value || busy.value) {
    if (!otpComplete.value) otpError.value = tc('otp.invalidCode');
    return;
  }
  otpError.value = '';
  busy.value = true;
  try {
    const nextSnapshot = await client.verifyOtp(otpEmail.value.trim(), otpCode.value, activeApiBaseUrl.value);
    applySnapshot(nextSnapshot);
    otpVisible.value = false;
    resetOtpDialog();
    if (nextSnapshot.authState === 'needs-setup') {
      clearInlineSetupForm();
    }
  } catch (error) {
    otpError.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

async function submitSetupVault() {
  if (!canSubmitSetup.value || busy.value) return;
  setupError.value = '';
  busy.value = true;
  syncing.value = true;
  try {
    const nextSnapshot = await client.setupVault(setupPassphrase.value, 'device');
    applySnapshot(nextSnapshot);
    clearInlineSetupForm();
  } catch (error) {
    setupError.value = describeError(error);
  } finally {
    syncing.value = false;
    busy.value = false;
  }
}

async function submitUnlock() {
  if (!unlockPassphraseValid.value || busy.value) return;
  unlockError.value = '';
  unlockWrongKey.value = false;
  busy.value = true;
  syncing.value = true;
  try {
    const nextSnapshot = await client.unlockVault(unlockPassphrase.value, status.value?.retentionMode ?? 'device');
    if (!alive) return;
    applySnapshot(nextSnapshot);
    if (!(nextSnapshot.authState === 'locked' && nextSnapshot.syncState === 'conflict')) {
      unlockPassphrase.value = '';
    }
  } catch (error) {
    if (!alive) return;
    if (error instanceof FluentReadCloudError && error.code === 'WRONG_PASSPHRASE') {
      unlockWrongKey.value = true;
      unlockError.value = tc('unlock.wrongKey');
    } else {
      unlockError.value = describeError(error);
    }
  } finally {
    if (alive) {
      syncing.value = false;
      busy.value = false;
    }
  }
}

async function triggerSyncNow() {
  if (busy.value) return;
  errorMessage.value = '';
  busy.value = true;
  syncing.value = true;
  try {
    applySnapshot(await client.syncNow());
  } catch (error) {
    errorMessage.value = describeError(error);
    if (
      error instanceof FluentReadCloudError
      && (error.code === 'VAULT_LOCKED' || error.code === 'PRECONDITION_FAILED' || error.code === 'QUOTA_EXCEEDED')
    ) {
      try {
        applySnapshot(await client.getStatus());
      } catch { /* 保持当前错误提示。 */ }
    }
  } finally {
    syncing.value = false;
    busy.value = false;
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
    applySnapshot(await client.updatePreferences({autoSyncEnabled: enabled}));
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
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
    applySnapshot(await client.updatePreferences({retentionMode: mode}));
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

async function handleLockDevice() {
  busy.value = true;
  try {
    applySnapshot(await client.lockDevice());
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

async function handleLogout() {
  busy.value = true;
  try {
    applySnapshot(await client.logout());
    clearInlineSetupForm();
    unlockPassphrase.value = '';
    unlockError.value = '';
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

function openRotateDialog() {
  rotateCurrent.value = '';
  rotateNew.value = '';
  rotateConfirm.value = '';
  rotateError.value = '';
  rotateVisible.value = true;
}

function resetRotateDialog() {
  rotateCurrent.value = '';
  rotateNew.value = '';
  rotateConfirm.value = '';
  rotateError.value = '';
}

async function submitRotatePassphrase() {
  if (!canSubmitRotate.value || busy.value) return;
  rotateError.value = '';
  busy.value = true;
  try {
    const nextSnapshot = await client.rotatePassphrase(rotateCurrent.value, rotateNew.value, status.value?.retentionMode ?? 'device');
    applySnapshot(nextSnapshot);
    rotateVisible.value = false;
    resetRotateDialog();
  } catch (error) {
    rotateError.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

function clearStepUpTimer(purpose: CloudStepUpPurpose) {
  if (purpose === 'vault_reset') {
    if (resetOtpTimer !== null) {
      clearInterval(resetOtpTimer);
      resetOtpTimer = null;
    }
  } else if (deleteOtpTimer !== null) {
    clearInterval(deleteOtpTimer);
    deleteOtpTimer = null;
  }
}

function startStepUpCountdown(purpose: CloudStepUpPurpose, seconds = 60) {
  clearStepUpTimer(purpose);
  const clamped = Math.max(0, Math.floor(seconds));
  if (purpose === 'vault_reset') {
    resetOtpCountdown.value = clamped;
    if (clamped <= 0) return;
    resetOtpTimer = setInterval(() => {
      resetOtpCountdown.value = Math.max(0, resetOtpCountdown.value - 1);
      if (resetOtpCountdown.value <= 0) clearStepUpTimer('vault_reset');
    }, 1000);
  } else {
    deleteOtpCountdown.value = clamped;
    if (clamped <= 0) return;
    deleteOtpTimer = setInterval(() => {
      deleteOtpCountdown.value = Math.max(0, deleteOtpCountdown.value - 1);
      if (deleteOtpCountdown.value <= 0) clearStepUpTimer('account_delete');
    }, 1000);
  }
}

async function requestStepUpCode(purpose: CloudStepUpPurpose) {
  if (busy.value || sendingStepUpOtp.value) return;
  if (purpose === 'vault_reset') resetError.value = '';
  else deleteError.value = '';
  sendingStepUpOtp.value = true;
  try {
    const res = await client.requestStepUpOtp(purpose);
    if (!alive) return;
    if (purpose === 'vault_reset') resetOtpSent.value = true;
    else deleteOtpSent.value = true;
    startStepUpCountdown(purpose, Math.min(60, res.expiresInSec || 60));
  } catch (error) {
    if (!alive) return;
    const message = describeError(error);
    if (purpose === 'vault_reset') resetError.value = message;
    else deleteError.value = message;
  } finally {
    if (alive) sendingStepUpOtp.value = false;
  }
}

function openResetDialog() {
  resetConfirmInput.value = '';
  resetOtpCode.value = '';
  resetOtpSent.value = false;
  resetOtpCountdown.value = 0;
  clearStepUpTimer('vault_reset');
  resetError.value = '';
  resetVisible.value = true;
}

function resetResetDialog() {
  clearStepUpTimer('vault_reset');
  resetConfirmInput.value = '';
  resetOtpCode.value = '';
  resetOtpSent.value = false;
  resetOtpCountdown.value = 0;
  resetError.value = '';
}

async function submitResetVault() {
  if (!canSubmitReset.value || busy.value) return;
  resetError.value = '';
  busy.value = true;
  try {
    const nextSnapshot = await client.resetVault(resetConfirmInput.value.trim(), resetOtpCode.value.trim());
    applySnapshot(nextSnapshot);
    resetVisible.value = false;
    resetResetDialog();
    clearInlineSetupForm();
    unlockPassphrase.value = '';
    unlockError.value = '';
    unlockWrongKey.value = false;
  } catch (error) {
    resetError.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

function openDeleteAccountDialog() {
  deleteConfirmInput.value = '';
  deleteOtpCode.value = '';
  deleteOtpSent.value = false;
  deleteOtpCountdown.value = 0;
  clearStepUpTimer('account_delete');
  deleteError.value = '';
  deleteAccountVisible.value = true;
}

function resetDeleteAccountDialog() {
  clearStepUpTimer('account_delete');
  deleteConfirmInput.value = '';
  deleteOtpCode.value = '';
  deleteOtpSent.value = false;
  deleteOtpCountdown.value = 0;
  deleteError.value = '';
}

async function submitDeleteAccount() {
  if (!canSubmitDeleteAccount.value || busy.value) return;
  deleteError.value = '';
  busy.value = true;
  try {
    const nextSnapshot = await client.deleteAccount(deleteConfirmInput.value.trim(), deleteOtpCode.value.trim());
    applySnapshot(nextSnapshot);
    deleteAccountVisible.value = false;
    resetDeleteAccountDialog();
    clearInlineSetupForm();
    unlockPassphrase.value = '';
    unlockError.value = '';
    unlockWrongKey.value = false;
  } catch (error) {
    deleteError.value = describeError(error);
  } finally {
    busy.value = false;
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
  clearStepUpTimer('vault_reset');
  clearStepUpTimer('account_delete');
  clearInlineSetupForm();
  unlockPassphrase.value = '';
  rotateCurrent.value = '';
  rotateNew.value = '';
  rotateConfirm.value = '';
  resetOtpCode.value = '';
  deleteOtpCode.value = '';
});
</script>

<style scoped>
.fr-cloud { display: flex; flex-direction: column; gap: 10px; color: var(--ink, var(--fr-color-ink)); }
.fr-tabular { font-variant-numeric: tabular-nums; }
.fr-btn-icon { margin-inline-end: 6px; }

.fr-cloud-logged-out { display: flex; flex-direction: column; gap: 10px; }
.fr-cloud-logged-out-hero { margin-bottom: 0; }
.fr-cloud-logged-out-hero .cloud-hero-meta { gap: 4px 6px; }
.fr-cloud-hero-help { width: 20px; height: 20px; }
.fr-cloud-inline-alert { margin: 0; }
.fr-cloud-action-footer { margin-top: 2px; }

.fr-cloud-endpoint-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 5px 10px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
  color: var(--muted, var(--fr-color-muted));
  font: inherit;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.4;
  cursor: pointer;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.fr-cloud-endpoint-chip:hover:not(:disabled) {
  color: var(--ink, var(--fr-color-ink));
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface, var(--fr-color-surface));
}
.fr-cloud-endpoint-chip:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
.fr-cloud-endpoint-chip:disabled { opacity: 0.5; cursor: not-allowed; }
.fr-cloud-endpoint-icon { width: 13px; height: 13px; flex-shrink: 0; }
.fr-cloud-endpoint-host {
  font-family: var(--fr-font-mono, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fr-cloud-endpoint-action {
  color: var(--brand-strong, var(--fr-color-brand-strong));
  flex-shrink: 0;
}

/* 内联前置聚焦卡片（needs-setup / locked） */
.fr-cloud-focus-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-lg, 12px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
}
.fr-cloud-focus-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.fr-cloud-focus-email {
  font-size: var(--fr-text-sm, 12px);
  color: var(--muted, var(--fr-color-muted));
  overflow-wrap: anywhere;
}
.fr-cloud-focus-heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.fr-cloud-focus-title {
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  color: var(--ink, var(--fr-color-ink));
}
.fr-cloud-inline-setup-fields {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.fr-cloud-inline-setup-fields :deep(.el-input) {
  width: 100%;
  max-width: none;
}
.fr-cloud-setup-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 4px;
}

.fr-cloud-unlock-head { display: flex; align-items: center; gap: 12px; }
.fr-cloud-unlock-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.fr-cloud-unlock-form :deep(.el-input) { flex: 1 1 240px; width: 100%; max-width: none; min-width: 0; }
.fr-cloud-unlock-foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--line, var(--fr-color-line));
}

/* 已解锁仪表盘 */
.fr-cloud-dashboard { display: flex; flex-direction: column; gap: 10px; }
.fr-cloud-hero { margin-bottom: 0; padding: 12px 14px; }
.fr-cloud-hero-title { width: fit-content; cursor: help; }
.fr-cloud-hero-meta {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
  color: var(--muted, var(--fr-color-muted));
  overflow-wrap: anywhere;
}
.fr-cloud-status-main { display: flex; align-items: center; gap: 10px; flex: 1 1 200px; min-width: 0; }
.fr-cloud-shield-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-success);
  cursor: help;
}
.fr-cloud-shield-mark:focus-visible,
.fr-cloud-inline-lock:focus-visible,
.fr-cloud-focusable-tip:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
  border-radius: var(--fr-radius-xs, 6px);
}
.fr-cloud-scope-creds-main {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 1;
  min-width: 0;
}
.fr-cloud-inline-lock {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--muted, var(--fr-color-muted));
  cursor: help;
  flex-shrink: 0;
}

.fr-cloud-strip {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 9px 12px;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-md, 10px);
}
.fr-cloud-strip.is-inline-cta {
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.fr-cloud-strip.is-warning {
  background: var(--fr-warning-soft);
  border-color: color-mix(in srgb, var(--fr-warning) 35%, transparent);
  color: var(--fr-warning);
}
.fr-cloud-strip.is-danger {
  background: var(--fr-danger-soft);
  border-color: color-mix(in srgb, var(--fr-danger) 35%, transparent);
  color: var(--fr-danger);
}
.fr-cloud-strip-inline-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fr-text-sm, 12px);
}
.fr-cloud-strip-inline-head strong { font-weight: 600; color: var(--ink, var(--fr-color-ink)); }
.fr-cloud-strip.is-danger .fr-cloud-strip-inline-head strong { color: var(--fr-danger); }
.fr-cloud-strip-actions { display: flex; flex-wrap: wrap; gap: 6px; }

.fr-cloud-scope-pill { cursor: pointer; min-height: 40px; padding: 6px 10px; }
.fr-cloud-scope-pill.is-locked { cursor: default; }
.fr-cloud-scope-check {
  width: 15px;
  height: 15px;
  margin: 0;
  flex-shrink: 0;
  accent-color: var(--brand, var(--fr-color-brand));
  cursor: pointer;
}
.fr-cloud-scope-pill.is-locked .fr-cloud-scope-check { cursor: default; }
.fr-cloud-sub-scope {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fr-cloud-sub-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
  color: var(--muted, var(--fr-color-muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out),
    color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.fr-cloud-sub-chip.is-active {
  border-color: var(--fr-color-brand-border, var(--brand-strong));
  background: var(--brand-soft, var(--fr-color-brand-soft));
  color: var(--ink, var(--fr-color-ink));
}
.fr-cloud-sub-chip:has(input:focus-visible) {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}

.fr-cloud-stepup-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.fr-cloud-stepup-row :deep(.el-input) {
  flex: 1 1 0;
  min-width: 0;
}

.fr-cloud-utility-grid { margin-top: 0; }
.fr-cloud-compact-card { min-height: 0; padding: 10px 12px; justify-content: center; gap: 8px; }
.fr-cloud-utility-inline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.fr-cloud-quota-value {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fr-text-sm, 12px);
  color: var(--muted, var(--fr-color-muted));
  cursor: help;
  white-space: nowrap;
}
.fr-cloud-quota-alert {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 600;
}
.fr-cloud-quota-alert.is-warning { color: var(--fr-warning); }
.fr-cloud-quota-alert.is-danger { color: var(--fr-danger); }

.fr-cloud-quota-meter { display: flex; align-items: center; }
.fr-cloud-quota-track { flex: 1; height: 4px; border-radius: var(--fr-radius-full, 9999px); background: var(--fr-color-surface-hover, var(--surface-soft)); overflow: hidden; }
.fr-cloud-quota-fill {
  display: block;
  height: 100%;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--brand, var(--fr-color-brand));
  transition: width var(--fr-duration-normal, 220ms) var(--fr-ease-out, ease-out);
}
.fr-cloud-quota-fill.is-warning { background: var(--fr-warning); }
.fr-cloud-quota-fill.is-danger { background: var(--fr-danger); }

/* 折叠「更多」 */
.fr-cloud-disclosure {
  width: 100%;
  margin: 0;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-md, 10px);
  background: var(--surface, var(--fr-color-surface));
  box-shadow: none;
  --fr-card-radius: var(--fr-radius-md, 10px);
  --fr-card-padding-inline: 12px;
  --fr-card-heading-padding-block: 8px;
}
.fr-cloud-disclosure :deep(.settings-disclosure-summary) { min-height: 40px; }
.fr-cloud-disclosure :deep(.settings-disclosure-body) { padding: 10px 12px 12px; }
.fr-cloud-adv-rows { display: flex; flex-direction: column; gap: 10px; }
.fr-cloud-adv-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.fr-cloud-adv-row > :deep(.segmented-control) {
  width: auto;
  flex: 0 1 auto;
}
.fr-cloud-adv-row > :deep(.segmented-control button) {
  white-space: nowrap;
  padding-inline: 10px;
}
.fr-cloud-adv-label {
  flex-shrink: 0;
  white-space: nowrap;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  color: var(--muted, var(--fr-color-muted));
}
.fr-cloud-adv-endpoint-summary {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.fr-cloud-adv-endpoint-host {
  font-family: var(--fr-font-mono, monospace);
  font-size: var(--fr-text-xs, 11px);
  color: var(--ink, var(--fr-color-ink));
  padding: 2px 8px;
  border-radius: var(--fr-radius-xs, 6px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
  overflow-wrap: anywhere;
}
.fr-cloud-adv-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line, var(--fr-color-line));
}
.fr-cloud-adv-logout { margin-inline-start: auto; }
.fr-cloud-adv-danger {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed color-mix(in srgb, var(--fr-danger) 24%, transparent);
}

/* 统一服务地址弹层（无嵌套方框） */
.fr-cloud-env-body { gap: 14px; }
.fr-cloud-env-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.fr-cloud-env-url-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
}
.fr-cloud-env-url-code {
  color: var(--ink, var(--fr-color-ink));
  font-family: var(--fr-font-mono, monospace);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
  overflow-wrap: anywhere;
  user-select: all;
}
.fr-cloud-env-active-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--fr-success-soft, var(--surface));
  color: var(--fr-success);
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}
.fr-cloud-env-card-hint {
  margin: 0;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.5;
  color: var(--muted, var(--fr-color-muted));
}
.fr-cloud-env-custom-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 10px;
}
.fr-cloud-env-repo-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  line-height: 1.45;
  color: var(--brand-strong, var(--fr-color-brand-strong));
  text-decoration: none;
  border-radius: var(--fr-radius-xs, 6px);
  flex-shrink: 0;
}
.fr-cloud-env-repo-link:hover { text-decoration: underline; }
.fr-cloud-env-repo-link:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
.fr-cloud-env-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px 12px;
}
.fr-cloud-env-status-slot {
  flex: 1 1 110px;
  min-width: 0;
  text-align: left;
}
.fr-cloud-env-footer-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-inline-start: auto;
}
.fr-cloud-env-footer-actions :deep(.el-button) {
  flex-shrink: 0;
  white-space: nowrap;
  margin: 0;
}
.fr-cloud-health-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  font-size: var(--fr-text-xs, 11px);
  line-height: 1.4;
}
.fr-cloud-health-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--fr-radius-full, 9999px);
  background: currentColor;
  flex-shrink: 0;
}
.fr-cloud-health-status.is-success { color: var(--fr-success); }
.fr-cloud-health-status.is-danger { color: var(--fr-danger); }

.fr-cloud-danger-link {
  padding: 2px 6px;
  border: 0;
  border-radius: var(--fr-radius-xs, 6px);
  background: transparent;
  color: var(--fr-danger);
  font: inherit;
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.fr-cloud-danger-link:hover:not(:disabled),
.fr-cloud-danger-link:focus-visible:not(:disabled) {
  background: var(--fr-danger-soft);
}
.fr-cloud-danger-link:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-danger);
  outline-offset: 2px;
}
.fr-cloud-danger-link:disabled { opacity: 0.55; cursor: not-allowed; }

.fr-cloud-danger-btn {
  --el-button-text-color: var(--fr-danger);
  --el-button-bg-color: var(--fr-danger-soft);
  --el-button-border-color: color-mix(in srgb, var(--fr-danger) 35%, transparent);
  --el-button-hover-text-color: var(--fr-danger);
  --el-button-hover-bg-color: color-mix(in srgb, var(--fr-danger) 16%, var(--fr-danger-soft));
  --el-button-hover-border-color: color-mix(in srgb, var(--fr-danger) 60%, transparent);
  --el-button-active-text-color: var(--fr-danger);
  --el-button-active-bg-color: color-mix(in srgb, var(--fr-danger) 22%, var(--fr-danger-soft));
  --el-button-active-border-color: var(--fr-danger);
  --el-button-disabled-text-color: color-mix(in srgb, var(--fr-danger) 50%, transparent);
  --el-button-disabled-bg-color: var(--fr-danger-soft);
  --el-button-disabled-border-color: color-mix(in srgb, var(--fr-danger) 20%, transparent);
  color: var(--fr-danger);
  background: var(--fr-danger-soft);
  border-color: color-mix(in srgb, var(--fr-danger) 35%, transparent);
}
.fr-cloud-danger-btn.is-emphasized {
  font-weight: 600;
  border-color: color-mix(in srgb, var(--fr-danger) 60%, transparent);
}

.fr-cloud-form { display: flex; flex-direction: column; gap: 10px; }
.fr-cloud-field { display: flex; flex-direction: column; gap: 5px; }
.fr-cloud-muted { margin: 0; font-size: var(--fr-text-sm, 12px); line-height: 1.5; color: var(--muted, var(--fr-color-muted)); }
.fr-cloud-field-error { margin: 0; font-size: var(--fr-text-sm, 12px); color: var(--fr-danger); }

.fr-cloud-otp-sent-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: var(--fr-text-sm, 12px); color: var(--muted, var(--fr-color-muted)); }
.fr-cloud-otp-cells { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; }
.fr-cloud-otp-cell {
  height: 44px;
  border: 1px solid var(--fr-color-line-strong, var(--line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface, var(--fr-color-surface));
  color: var(--ink, var(--fr-color-ink));
  font-family: var(--fr-font-mono, monospace);
  font-size: var(--fr-text-xl, 18px);
  font-weight: 600;
  text-align: center;
  transition: border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.fr-cloud-otp-cell:focus-visible { outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong)); outline-offset: 2px; border-color: var(--brand, var(--fr-color-brand)); }
.fr-cloud-otp-resend-row { display: flex; justify-content: flex-end; }

.fr-cloud-fuse-header { display: flex; align-items: center; gap: 10px; }
.fr-cloud-callout {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid transparent;
  border-radius: var(--fr-radius-sm, 8px);
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.5;
}
.fr-cloud-callout p { margin: 0; }
.fr-cloud-callout.is-warning {
  background: var(--fr-warning-soft);
  border-color: color-mix(in srgb, var(--fr-warning) 35%, transparent);
  color: var(--ink, var(--fr-color-ink));
}
.fr-cloud-callout.is-danger {
  background: var(--fr-danger-soft);
  border-color: color-mix(in srgb, var(--fr-danger) 35%, transparent);
  color: var(--fr-danger);
}

.fr-cloud-strength-row { display: flex; align-items: center; gap: 8px; }
.fr-cloud-strength-bars { display: inline-flex; gap: 4px; }
.fr-cloud-strength-bars i { display: block; width: 22px; height: 3px; border-radius: var(--fr-radius-full, 9999px); background: var(--fr-color-line-strong, var(--line)); }
.fr-cloud-strength-bars.is-too-short i:first-child,
.fr-cloud-strength-bars.is-weak i:first-child { background: var(--fr-danger); }
.fr-cloud-strength-bars.is-fair i:nth-child(-n+2) { background: var(--fr-warning); }
.fr-cloud-strength-bars.is-strong i { background: var(--fr-success); }
.fr-cloud-strength-label { font-size: var(--fr-text-xs, 11px); font-weight: 600; color: var(--muted, var(--fr-color-muted)); }
.fr-cloud-strength-label.is-too-short, .fr-cloud-strength-label.is-weak { color: var(--fr-danger); }
.fr-cloud-strength-label.is-fair { color: var(--fr-warning); }
.fr-cloud-strength-label.is-strong { color: var(--fr-success); }

.fr-cloud-ack {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--fr-text-sm, 12px);
  line-height: 1.45;
  color: var(--ink, var(--fr-color-ink));
  cursor: pointer;
}
.fr-cloud-ack input { margin: 0; accent-color: var(--brand, var(--fr-color-brand)); }
.fr-cloud-ack-icon { color: var(--fr-warning); flex-shrink: 0; }

.fr-cloud-dialog-footer { display: flex; justify-content: flex-end; gap: 8px; }

@media (max-width: 600px) {
  .fr-cloud-inline-setup-fields { grid-template-columns: 1fr; }
  .fr-cloud-strip.is-inline-cta { align-items: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .fr-cloud-quota-fill, .fr-cloud-otp-cell, .fr-cloud-danger-link, .fr-cloud-endpoint-chip, .fr-cloud-sub-chip, .fr-cloud-env-repo-link { transition: none; }
}
</style>
