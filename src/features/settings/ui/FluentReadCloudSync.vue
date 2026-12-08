<!--
@file src/features/settings/ui/FluentReadCloudSync.vue
文件职责：提供遵循极简信息密度与图标优先原则的 FluentRead 零知识端到端加密云备份面板，完整覆盖未登录、邮箱 OTP、首次密钥设置、已解锁仪表盘、设备锁定、冲突与重置全状态。
主要内容：未登录态仅展示三步零知识图示、单句提示与帮助浮层，将开发/测试服务地址收拢进左下角齿轮弹层；待初始化（needs-setup）与锁定（locked）态隐藏下游仪表盘，仅呈现单一聚焦卡片；首次设密默认长期记住并消除重复警告；已解锁仪表盘整合顶部状态与唯一同步/锁定按钮、紧凑三联范围胶囊、双列工具卡及默认收起且无副标题的「更多」折叠区，图标与悬停提示承载全部细节；全程消费语义 CSS 变量并遵守降动效与焦点规范。
模块边界：只通过注入或默认的 fluentReadCloudBridge 与后台通信，不直接发起 fetch、读写令牌或接触底层密钥存储；组件卸载或弹窗关闭时立即清空内存口令草稿与计时器。
-->
<template>
  <section class="fr-cloud" :aria-busy="busy" data-testid="fluentread-cloud-sync">
    <!-- 状态 A：未登录（极简视图，服务地址收拢至左下角齿轮弹层） -->
    <div v-if="!status || status.authState === 'logged-out'" class="fr-cloud-logged-out" data-testid="fr-cloud-logged-out">
      <ZkPipelineGraphic
        :label="tc('pipeline.aria')"
        :local-label="tc('pipeline.local')"
        :cipher-label="tc('pipeline.cipher')"
        :server-label="tc('pipeline.server')"
        :animated="effectiveAnimated"
      />
      <div class="fr-cloud-intro-row">
        <p class="fr-cloud-summary">{{ tc('loggedOut.summary') }}</p>
        <FieldHelp :content="loggedOutHelpText" />
      </div>
      <el-alert v-if="errorMessage" :title="errorMessage" type="error" :closable="false" show-icon class="fr-cloud-inline-alert" data-testid="fr-cloud-error" />
      <footer class="fr-cloud-logged-out-footer">
        <div class="fr-cloud-footer-meta">
          <el-tooltip effect="light" placement="top" :show-after="150" :content="`${tc('env.toggle')} · ${activeApiBaseUrl}`">
            <button
              type="button"
              class="fr-cloud-icon-btn"
              :disabled="busy"
              :aria-label="tc('env.toggle')"
              data-testid="fluentread-cloud-env-trigger"
              @click="openEnvDialog"
            >
              <UiIcon name="settings" :size="15" />
            </button>
          </el-tooltip>
          <el-tooltip effect="light" placement="top" :show-after="150" :content="loggedOutQuotaTooltip">
            <span class="fr-cloud-quota-chip fr-tabular" data-testid="fr-cloud-quota-chip">
              <UiIcon name="layers" :size="12" />
              <span>{{ loggedOutQuotaChipText }}</span>
            </span>
          </el-tooltip>
        </div>
        <el-button type="primary" :loading="busy" :disabled="busy" data-testid="fr-cloud-signin-btn" @click="openOtpDialog">
          <UiIcon name="cloud-lock" :size="15" class="fr-btn-icon" />{{ tc('loggedOut.signIn') }}
        </el-button>
      </footer>
    </div>

    <!-- 状态 C（前置聚焦态）：已登录但尚未创建云端保险库，隐藏全部下游幽灵控件 -->
    <div v-else-if="status.authState === 'needs-setup'" class="fr-cloud-focus-card" data-testid="fr-cloud-needs-setup-strip">
      <div class="fr-cloud-focus-top">
        <span v-if="status.user?.email" class="fr-cloud-focus-email" data-testid="fr-cloud-user-email">{{ status.user.email }}</span>
        <div class="fr-cloud-focus-tools">
          <el-tooltip effect="light" placement="top" :show-after="150" :content="`${tc('env.toggle')} · ${activeApiBaseUrl}`">
            <button
              type="button"
              class="fr-cloud-icon-btn"
              :disabled="busy"
              :aria-label="tc('env.toggle')"
              data-testid="fluentread-cloud-env-trigger"
              @click="openEnvDialog"
            >
              <UiIcon name="settings" :size="14" />
            </button>
          </el-tooltip>
          <el-button size="small" link :disabled="busy" data-testid="fr-cloud-logout" @click="handleLogout">{{ tc('dashboard.logout') }}</el-button>
        </div>
      </div>
      <div class="fr-cloud-focus-body">
        <PassphraseFuseIcon :progress="0" state="idle" :animated="effectiveAnimated" />
        <strong class="fr-cloud-focus-title">{{ tc('needsSetup.title') }}</strong>
        <el-button type="primary" :disabled="busy" data-testid="fr-cloud-open-setup" @click="openSetupDialog">
          {{ tc('needsSetup.action') }}
        </el-button>
      </div>
      <p v-if="errorMessage" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-error">{{ errorMessage }}</p>
    </div>

    <!-- 状态 E（前置聚焦态）：设备已锁定 / 新设备解锁，隐藏全部禁用态仪表盘 -->
    <div v-else-if="status.authState === 'locked'" class="fr-cloud-focus-card" data-testid="fr-cloud-unlock-strip">
      <div class="fr-cloud-focus-top">
        <span v-if="status.user?.email" class="fr-cloud-focus-email" data-testid="fr-cloud-user-email">{{ status.user.email }}</span>
        <div class="fr-cloud-focus-tools">
          <el-tooltip effect="light" placement="top" :show-after="150" :content="`${tc('env.toggle')} · ${activeApiBaseUrl}`">
            <button
              type="button"
              class="fr-cloud-icon-btn"
              :disabled="busy"
              :aria-label="tc('env.toggle')"
              data-testid="fluentread-cloud-env-trigger"
              @click="openEnvDialog"
            >
              <UiIcon name="settings" :size="14" />
            </button>
          </el-tooltip>
          <el-button size="small" link :disabled="busy" data-testid="fr-cloud-logout" @click="handleLogout">{{ tc('dashboard.logout') }}</el-button>
        </div>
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
      <div class="fr-cloud-unlock-foot">
        <button type="button" class="fr-cloud-danger-link" :disabled="busy" data-testid="fr-cloud-forgot-reset" @click="openResetDialog">
          {{ tc('unlock.forgotKey') }}
        </button>
      </div>
    </div>

    <!-- 状态 D：已解锁日常仪表盘（紧凑、图标优先、无重复按钮） -->
    <div v-else class="fr-cloud-dashboard" data-testid="fr-cloud-dashboard">
      <!-- 第 1 行：状态、账号、唯一「立即同步」与「锁定」图标按钮 -->
      <div class="cloud-hero fr-cloud-hero" data-testid="fr-cloud-status-row">
        <div class="cloud-hero-top">
          <div class="fr-cloud-status-main">
            <SyncStateBadge :state="badgeState" :animated="effectiveAnimated" />
            <div class="cloud-hero-identity">
              <el-tooltip effect="light" placement="top" :show-after="150" :content="heroStatusTooltip">
                <h3 class="cloud-hero-title fr-cloud-hero-title fr-tabular" data-testid="fr-cloud-status-text">{{ statusHeroLine }}</h3>
              </el-tooltip>
              <div class="fr-cloud-hero-meta" role="status">
                <span v-if="status.user?.email" data-testid="fr-cloud-user-email">{{ status.user.email }}</span>
                <el-tooltip effect="light" placement="top" :show-after="150" :content="tc('dashboard.unlockedTooltip')">
                  <span class="fr-cloud-shield-mark" :aria-label="tc('dashboard.unlockedTooltip')" data-testid="fr-cloud-e2ee-shield">
                    <UiIcon name="shield" :size="13" />
                  </span>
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
            <el-tooltip effect="light" placement="top" :show-after="150" :content="tc('advanced.lockNow')">
              <button
                type="button"
                class="fr-cloud-icon-btn"
                :disabled="busy"
                :aria-label="tc('advanced.lockNow')"
                data-testid="fr-cloud-lock-now"
                @click="handleLockDevice"
              >
                <UiIcon name="lock" :size="15" />
              </button>
            </el-tooltip>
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

      <!-- 第 2 行：三联图标范围胶囊 + 双列紧凑工具卡 -->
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
            @change="toggleScope('syncVocabulary', ($event.target as HTMLInputElement).checked)"
          />
        </label>
        <label class="cloud-scope-pill fr-cloud-scope-pill" :class="{'is-active': status.preferences.includeCredentials}">
          <span class="cloud-scope-pill-label">
            <span class="cloud-scope-icon" aria-hidden="true">
              <UiIcon name="key" :size="14" />
            </span>
            <span class="cloud-scope-copy">
              <strong>{{ tc('dashboard.scopeCredentials') }}</strong>
              <el-tooltip effect="light" placement="top" :show-after="150" :content="tc('dashboard.scopeCredentialsTooltip')">
                <span class="fr-cloud-inline-lock" :aria-label="tc('dashboard.scopeCredentialsTooltip')">
                  <UiIcon name="lock" :size="11" />
                </span>
              </el-tooltip>
            </span>
          </span>
          <input
            type="checkbox"
            class="fr-cloud-scope-check"
            :checked="status.preferences.includeCredentials"
            :disabled="busy"
            data-testid="fr-cloud-scope-creds"
            @change="toggleScope('includeCredentials', ($event.target as HTMLInputElement).checked)"
          />
        </label>
      </div>

      <div class="cloud-utility-grid fr-cloud-utility-grid">
        <div class="cloud-utility-card fr-cloud-compact-card">
          <div class="fr-cloud-utility-inline">
            <el-tooltip effect="light" placement="top" :show-after="150" :content="tc('dashboard.autoSyncTooltip')">
              <span class="cloud-utility-title-row">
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
            <el-tooltip effect="light" placement="top" :show-after="150" :disabled="!quotaSnapshotsTooltip" :content="quotaSnapshotsTooltip">
              <span class="fr-cloud-quota-value fr-tabular" data-testid="fr-cloud-quota-readout">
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

      <!-- 第 3 行：默认收起的单行「更多」折叠区（零副标题） -->
      <SettingsDisclosure
        class="fr-cloud-disclosure"
        :title="tc('advanced.title')"
        data-testid="fr-cloud-advanced"
      >
        <div class="fr-cloud-adv-rows">
          <div class="fr-cloud-adv-row">
            <el-tooltip effect="light" placement="top" :show-after="150" :content="tc('advanced.retentionTooltip')">
              <span class="fr-cloud-adv-label">{{ tc('advanced.retention') }}</span>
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
            <el-tooltip effect="light" placement="top" :show-after="150" :content="activeApiBaseUrl">
              <span class="fr-cloud-adv-label">{{ tc('env.toggle') }}</span>
            </el-tooltip>
            <div class="fr-cloud-adv-env-inline">
              <SegmentedControl
                :model-value="envPreset"
                :options="envOptions"
                :label="tc('env.toggle')"
                :disabled="busy"
                compact
                @update:model-value="selectEnvPreset($event as EnvPreset)"
              />
              <el-tooltip effect="light" placement="top" :show-after="150" :content="healthMessage || tc('env.check')">
                <button
                  type="button"
                  class="fr-cloud-icon-btn"
                  :class="healthMessage ? `is-${healthTone}` : ''"
                  :disabled="busy || checkingHealth"
                  :aria-label="tc('env.check')"
                  data-testid="fr-cloud-adv-env-check"
                  @click="checkEndpointHealth"
                >
                  <UiIcon name="activity" :size="14" />
                </button>
              </el-tooltip>
            </div>
          </div>

          <div v-if="envPreset === 'custom'" class="fr-cloud-env-custom">
            <el-input
              v-model="customApiUrl"
              size="small"
              :placeholder="tc('env.customPlaceholder')"
              :aria-label="tc('env.custom')"
              :disabled="busy"
              data-testid="fr-cloud-adv-env-custom"
              @keydown.enter.prevent="applyCustomApiUrl"
            />
            <el-button size="small" :disabled="busy" data-testid="fr-cloud-adv-env-apply" @click="applyCustomApiUrl">{{ tc('env.apply') }}</el-button>
          </div>
          <p v-if="healthMessage" class="fr-cloud-health-status" :class="`is-${healthTone}`" role="status" data-testid="fr-cloud-adv-env-health">{{ healthMessage }}</p>
        </div>

        <div class="fr-cloud-adv-actions">
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-open-rotate" @click="openRotateDialog">
            <UiIcon name="key" :size="14" class="fr-btn-icon" />{{ tc('advanced.rotateKey') }}
          </el-button>
          <el-button size="small" class="fr-cloud-danger-btn" :disabled="busy" data-testid="fr-cloud-open-reset" @click="openResetDialog">
            <UiIcon name="trash" :size="14" class="fr-btn-icon" />{{ tc('advanced.resetVault') }}
          </el-button>
          <el-button size="small" link class="fr-cloud-adv-logout" :disabled="busy" data-testid="fr-cloud-logout" @click="handleLogout">
            {{ tc('dashboard.logoutFull') }}
          </el-button>
        </div>
      </SettingsDisclosure>
    </div>

    <!-- 开发/测试服务地址轻量弹层（由齿轮图标按需打开） -->
    <el-dialog
      v-model="envDialogVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('env.toggle')"
      width="min(400px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-env-dialog"
    >
      <div class="fr-cloud-form">
        <SegmentedControl
          :model-value="envPreset"
          :options="envOptions"
          :label="tc('env.toggle')"
          :disabled="busy"
          compact
          @update:model-value="selectEnvPreset($event as EnvPreset)"
        />
        <div v-if="envPreset === 'custom'" class="fr-cloud-env-custom">
          <el-input
            v-model="customApiUrl"
            size="small"
            :placeholder="tc('env.customPlaceholder')"
            :aria-label="tc('env.custom')"
            :disabled="busy"
            data-testid="fr-cloud-env-custom-input"
            @keydown.enter.prevent="applyCustomApiUrl"
          />
          <el-button size="small" :disabled="busy" data-testid="fr-cloud-env-apply" @click="applyCustomApiUrl">{{ tc('env.apply') }}</el-button>
        </div>
        <div class="fr-cloud-env-meta">
          <span class="fr-cloud-env-current">{{ activeApiBaseUrl }}</span>
          <el-button size="small" :disabled="busy || checkingHealth" :loading="checkingHealth" data-testid="fr-cloud-env-check" @click="checkEndpointHealth">
            <UiIcon name="activity" :size="13" class="fr-btn-icon" />{{ tc('env.check') }}
          </el-button>
        </div>
        <p v-if="healthMessage" class="fr-cloud-health-status" :class="`is-${healthTone}`" role="status" data-testid="fr-cloud-env-health">{{ healthMessage }}</p>
      </div>
    </el-dialog>

    <!-- 状态 B：邮箱 + 6 位验证码登录弹窗 -->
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
      @closed="resetOtpDialog"
    >
      <div v-if="otpStep === 'email'" class="fr-cloud-form">
        <el-input
          id="fr-cloud-otp-email-input"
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
            maxlength="1"
            autocomplete="one-time-code"
            class="fr-cloud-otp-cell fr-tabular"
            :disabled="busy"
            :aria-label="`${tc('otp.codeLabel')} ${index}`"
            :data-testid="`fr-cloud-otp-cell-${index - 1}`"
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

    <!-- 状态 C：首次加密密钥设置弹窗（去重提示、静默认可长期记住、单条图标确认） -->
    <el-dialog
      v-model="setupVisible"
      class="fr-cloud-dialog cloud-compact-dialog fluentread-cloud-sync-dialog"
      :title="tc('setup.title')"
      width="min(420px, calc(100vw - 24px))"
      :close-on-click-modal="!busy"
      :close-on-press-escape="!busy"
      :show-close="!busy"
      destroy-on-close
      data-testid="fr-cloud-setup-dialog"
      @closed="resetSetupDialog"
    >
      <div class="fr-cloud-form">
        <div class="fr-cloud-fuse-header">
          <PassphraseFuseIcon :progress="setupProgress" :state="setupFuseState" :animated="effectiveAnimated" />
          <p class="fr-cloud-muted">{{ tc('setup.intro') }}</p>
        </div>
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
        <label class="fr-cloud-ack">
          <input v-model="setupAck" type="checkbox" :disabled="busy" data-testid="fr-cloud-setup-ack" />
          <UiIcon name="alert-triangle" :size="14" class="fr-cloud-ack-icon" />
          <span>{{ tc('setup.ack') }}</span>
        </label>
        <p v-if="setupError" class="fr-cloud-field-error" role="alert" data-testid="fr-cloud-setup-error">{{ setupError }}</p>
      </div>
      <template #footer>
        <div class="fr-cloud-dialog-footer">
          <el-button :disabled="busy" data-testid="fr-cloud-setup-cancel" @click="setupVisible = false">{{ tc('common.cancel') }}</el-button>
          <el-button type="primary" :loading="busy" :disabled="busy || !canSubmitSetup" data-testid="fr-cloud-setup-submit" @click="submitSetupVault">
            {{ tc('setup.submit') }}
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

    <!-- 遗忘密钥 / 重置云端保险库危险弹窗 -->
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
  </section>
</template>

<script setup lang="ts">
import {computed, nextTick, onBeforeUnmount, onMounted, ref, watch} from 'vue';
import {ElAlert, ElInput, ElSwitch, ElTooltip} from 'element-plus';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/input/style/css';
import 'element-plus/es/components/switch/style/css';
import 'element-plus/es/components/tooltip/style/css';
import './cloud-sync/cloud-sync.css';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {formatFluentReadCloudMessage, type FluentReadCloudMessageKey} from '@/src/core/i18n/messages/fluentreadCloud';
import {
  evaluatePassphraseStrength,
  FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
  FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES,
  FLUENTREAD_CLOUD_DEV_API_URL,
  FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH,
  FLUENTREAD_CLOUD_TEST_API_URL,
  fluentReadCloudBridge,
  FluentReadCloudError,
  type CloudConflictResolutionStrategy,
  type CloudErrorCode,
  type CloudKeyRetentionMode,
  type CloudSyncStatusSnapshot,
  type FluentReadCloudBridge,
  type PassphraseStrength,
} from '@/src/services/config/fluentReadCloudBridge';
import SettingsDisclosure from './components/SettingsDisclosure.vue';
import SegmentedControl, {type SegmentedOption} from './components/SegmentedControl.vue';
import FieldHelp from './components/FieldHelp.vue';
import ZkPipelineGraphic from './cloud/ZkPipelineGraphic.vue';
import PassphraseFuseIcon from './cloud/PassphraseFuseIcon.vue';
import SyncStateBadge, {type SyncBadgeState} from './cloud/SyncStateBadge.vue';

type EnvPreset = 'dev' | 'test' | 'custom';

const props = withDefaults(defineProps<{
  bridge?: FluentReadCloudBridge;
  animated?: boolean;
}>(), {
  bridge: () => fluentReadCloudBridge,
  animated: true,
});

const emit = defineEmits<{
  busy: [value: boolean];
  cloudStatusUpdated: [snapshot: CloudSyncStatusSnapshot];
}>();
const i18n = useUiI18n();
const language = computed(() => i18n.language?.value ?? 'zh-CN');
const client = props.bridge;

function tc(key: FluentReadCloudMessageKey, params?: Record<string, string | number>): string {
  return formatFluentReadCloudMessage(key, language.value, params);
}

const effectiveAnimated = computed(() => props.animated);

const status = ref<CloudSyncStatusSnapshot | null>(null);
const busy = ref(false);
const syncing = ref(false);
const errorMessage = ref('');

// 服务环境地址（收拢在弹层与「更多」内）
const envDialogVisible = ref(false);
const envPreset = ref<EnvPreset>('dev');
const customApiUrl = ref('');
const activeApiBaseUrl = ref<string>(FLUENTREAD_CLOUD_DEV_API_URL);
const checkingHealth = ref(false);
const healthMessage = ref('');
const healthTone = ref<'success' | 'danger'>('success');

// 邮箱 + OTP 登录弹窗
const otpVisible = ref(false);
const otpStep = ref<'email' | 'code'>('email');
const otpEmail = ref('');
const otpDigits = ref<string[]>(['', '', '', '', '', '']);
const otpError = ref('');
const otpCountdown = ref(0);
const otpCellRefs = ref<Array<HTMLInputElement | null>>([null, null, null, null, null, null]);
let otpTimer: ReturnType<typeof setInterval> | null = null;

// 首次加密密钥设置弹窗（默认静默长期记住，无决策疲劳）
const setupVisible = ref(false);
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

// 重置云端保险库弹窗
const resetVisible = ref(false);
const resetConfirmInput = ref('');
const resetError = ref('');

watch(busy, value => emit('busy', value));

const defaultStorageText = computed(() => formatBytes(FLUENTREAD_CLOUD_DEFAULT_MAX_STORAGE_BYTES));
const loggedOutHelpText = computed(() => tc('loggedOut.help', {
  storage: defaultStorageText.value,
  snapshots: FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
}));
const loggedOutQuotaChipText = computed(() => tc('loggedOut.quotaChip', {storage: defaultStorageText.value}));
const loggedOutQuotaTooltip = computed(() => tc('loggedOut.quotaTooltip', {
  storage: defaultStorageText.value,
  snapshots: FLUENTREAD_CLOUD_DEFAULT_MAX_SNAPSHOTS_PER_SLOT,
}));

const envOptions = computed<SegmentedOption[]>(() => [
  {label: tc('env.dev'), value: 'dev', testId: 'fr-cloud-env-dev'},
  {label: tc('env.test'), value: 'test', testId: 'fr-cloud-env-test'},
  {label: tc('env.custom'), value: 'custom', testId: 'fr-cloud-env-custom'},
]);

const retentionOptions = computed<SegmentedOption[]>(() => [
  {label: tc('advanced.retentionDevice'), value: 'device', testId: 'fr-cloud-retention-device'},
  {label: tc('advanced.retentionSession'), value: 'session', testId: 'fr-cloud-retention-session'},
  {label: tc('advanced.retentionNone'), value: 'none', testId: 'fr-cloud-retention-none'},
]);

const emailValid = computed(() => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(otpEmail.value.trim()));
const otpCode = computed(() => otpDigits.value.join(''));
const otpComplete = computed(() => /^\d{6}$/.test(otpCode.value));

const setupLengthValid = computed(() => setupPassphrase.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH);
const setupStrength = computed(() => evaluatePassphraseStrength(setupPassphrase.value));
const setupStrengthText = computed(() => strengthLabel(setupStrength.value));
const setupMismatch = computed(() => Boolean(setupConfirm.value && setupPassphrase.value !== setupConfirm.value));
const canSubmitSetup = computed(() => setupLengthValid.value && setupPassphrase.value === setupConfirm.value && setupAck.value);
const setupProgress = computed(() => Math.min(1, setupPassphrase.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
const setupFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
  if (setupError.value || setupMismatch.value) return 'error';
  if (setupLengthValid.value && setupPassphrase.value === setupConfirm.value) return 'locked';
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
const rotateStrength = computed(() => evaluatePassphraseStrength(rotateNew.value));
const rotateMismatch = computed(() => Boolean(rotateConfirm.value && rotateNew.value !== rotateConfirm.value));
const canSubmitRotate = computed(() => rotateCurrent.value.trim().length >= FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH && rotateLengthValid.value && rotateNew.value === rotateConfirm.value);
const rotateProgress = computed(() => Math.min(1, rotateNew.value.trim().length / FLUENTREAD_CLOUD_MIN_PASSPHRASE_LENGTH));
const rotateFuseState = computed<'idle' | 'typing' | 'locked' | 'error'>(() => {
  if (rotateError.value || rotateMismatch.value) return 'error';
  if (canSubmitRotate.value) return 'locked';
  return rotateNew.value ? 'typing' : 'idle';
});

const canSubmitReset = computed(() => {
  const normalized = resetConfirmInput.value.trim();
  return normalized === '清空' || normalized.toUpperCase() === 'RESET' || normalized === tc('reset.token');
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
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

function strengthLabel(strength: PassphraseStrength): string {
  if (strength === 'strong') return tc('strength.strong');
  if (strength === 'fair') return tc('strength.fair');
  if (strength === 'weak') return tc('strength.weak');
  return tc('strength.tooShort');
}

const ERROR_CODE_KEYS: Partial<Record<CloudErrorCode, FluentReadCloudMessageKey>> = {
  INVALID_OTP: 'error.INVALID_OTP',
  RATE_LIMITED: 'error.RATE_LIMITED',
  UNAUTHORIZED: 'error.UNAUTHORIZED',
  WRONG_PASSPHRASE: 'error.WRONG_PASSPHRASE',
  INVALID_PASSPHRASE: 'error.INVALID_PASSPHRASE',
  VAULT_LOCKED: 'error.VAULT_LOCKED',
  PRECONDITION_FAILED: 'error.PRECONDITION_FAILED',
  CONFLICT_PENDING: 'error.CONFLICT_PENDING',
  QUOTA_EXCEEDED: 'error.QUOTA_EXCEEDED',
  PAYLOAD_TOO_LARGE: 'error.PAYLOAD_TOO_LARGE',
  NETWORK_ERROR: 'error.NETWORK_ERROR',
  UNAVAILABLE: 'error.UNAVAILABLE',
  SERVER_ERROR: 'error.SERVER_ERROR',
};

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
  activeApiBaseUrl.value = normalized || FLUENTREAD_CLOUD_DEV_API_URL;
  if (activeApiBaseUrl.value === FLUENTREAD_CLOUD_DEV_API_URL) {
    envPreset.value = 'dev';
  } else if (activeApiBaseUrl.value === FLUENTREAD_CLOUD_TEST_API_URL) {
    envPreset.value = 'test';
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

async function refreshStatus() {
  busy.value = true;
  try {
    applySnapshot(await client.getStatus());
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

function openEnvDialog() {
  healthMessage.value = '';
  envDialogVisible.value = true;
}

async function selectEnvPreset(preset: EnvPreset) {
  envPreset.value = preset;
  healthMessage.value = '';
  if (preset === 'dev') await persistApiBaseUrl(FLUENTREAD_CLOUD_DEV_API_URL);
  else if (preset === 'test') await persistApiBaseUrl(FLUENTREAD_CLOUD_TEST_API_URL);
}

async function applyCustomApiUrl() {
  const raw = customApiUrl.value.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+/i.test(raw)) {
    healthTone.value = 'danger';
    healthMessage.value = tc('env.invalidUrl');
    return;
  }
  healthMessage.value = '';
  await persistApiBaseUrl(raw);
}

async function persistApiBaseUrl(url: string) {
  activeApiBaseUrl.value = url;
  busy.value = true;
  try {
    applySnapshot(await client.updatePreferences({apiBaseUrl: url}));
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

async function checkEndpointHealth() {
  checkingHealth.value = true;
  healthMessage.value = '';
  try {
    const target = envPreset.value === 'custom' && customApiUrl.value.trim() ? customApiUrl.value.trim() : activeApiBaseUrl.value;
    const res = await client.checkHealth(target);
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

function openOtpDialog() {
  otpError.value = '';
  otpStep.value = 'email';
  otpDigits.value = ['', '', '', '', '', ''];
  otpVisible.value = true;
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

async function submitRequestOtp() {
  if (!emailValid.value) {
    otpError.value = tc('otp.invalidEmail');
    return;
  }
  otpError.value = '';
  busy.value = true;
  try {
    const res = await client.requestOtp(otpEmail.value.trim(), activeApiBaseUrl.value);
    otpStep.value = 'code';
    otpDigits.value = ['', '', '', '', '', ''];
    startOtpCountdown(Math.min(60, res.expiresInSec || 60));
    await nextTick();
    otpCellRefs.value[0]?.focus();
  } catch (error) {
    otpError.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

function handleOtpCellInput(index: number, event: Event) {
  const input = event.target as HTMLInputElement;
  const digit = input.value.replace(/\D/g, '').slice(-1);
  const next = [...otpDigits.value];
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
      openSetupDialog();
    }
  } catch (error) {
    otpError.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

function openSetupDialog() {
  setupPassphrase.value = '';
  setupConfirm.value = '';
  setupAck.value = false;
  setupError.value = '';
  setupVisible.value = true;
}

function resetSetupDialog() {
  setupPassphrase.value = '';
  setupConfirm.value = '';
  setupAck.value = false;
  setupError.value = '';
}

async function submitSetupVault() {
  if (!canSubmitSetup.value || busy.value) return;
  setupError.value = '';
  busy.value = true;
  syncing.value = true;
  try {
    const nextSnapshot = await client.setupVault(setupPassphrase.value, 'device');
    applySnapshot(nextSnapshot);
    setupVisible.value = false;
    resetSetupDialog();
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
    applySnapshot(nextSnapshot);
    unlockPassphrase.value = '';
  } catch (error) {
    if (error instanceof FluentReadCloudError && error.code === 'WRONG_PASSPHRASE') {
      unlockWrongKey.value = true;
      unlockError.value = tc('unlock.wrongKey');
    } else {
      unlockError.value = describeError(error);
    }
  } finally {
    syncing.value = false;
    busy.value = false;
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
  try {
    applySnapshot(await client.resolveConflict(strategy));
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    syncing.value = false;
    busy.value = false;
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

async function toggleScope(field: 'syncVocabulary' | 'includeCredentials', checked: boolean) {
  busy.value = true;
  try {
    applySnapshot(await client.updatePreferences({[field]: checked}));
  } catch (error) {
    errorMessage.value = describeError(error);
  } finally {
    busy.value = false;
  }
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

function openResetDialog() {
  resetConfirmInput.value = '';
  resetError.value = '';
  resetVisible.value = true;
}

function resetResetDialog() {
  resetConfirmInput.value = '';
  resetError.value = '';
}

async function submitResetVault() {
  if (!canSubmitReset.value || busy.value) return;
  resetError.value = '';
  busy.value = true;
  try {
    const nextSnapshot = await client.resetVault(resetConfirmInput.value.trim());
    applySnapshot(nextSnapshot);
    resetVisible.value = false;
    resetResetDialog();
    unlockPassphrase.value = '';
    unlockError.value = '';
    unlockWrongKey.value = false;
  } catch (error) {
    resetError.value = describeError(error);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  void refreshStatus();
});

onBeforeUnmount(() => {
  clearOtpTimer();
  setupPassphrase.value = '';
  setupConfirm.value = '';
  unlockPassphrase.value = '';
  rotateCurrent.value = '';
  rotateNew.value = '';
  rotateConfirm.value = '';
});
</script>

<style scoped>
.fr-cloud { display: flex; flex-direction: column; gap: 10px; color: var(--ink, var(--fr-color-ink)); }
.fr-tabular { font-variant-numeric: tabular-nums; }
.fr-btn-icon { margin-inline-end: 6px; }

.fr-cloud-logged-out { display: flex; flex-direction: column; gap: 10px; }
.fr-cloud-intro-row { display: flex; align-items: center; gap: 6px; }
.fr-cloud-summary { margin: 0; font-size: var(--fr-text-base, 13px); line-height: 1.5; color: var(--ink, var(--fr-color-ink)); }
.fr-cloud-inline-alert { margin: 0; }
.fr-cloud-logged-out-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--line, var(--fr-color-line));
}
.fr-cloud-footer-meta { display: inline-flex; align-items: center; gap: 8px; }
.fr-cloud-quota-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-full, 9999px);
  background: var(--surface-soft, var(--fr-color-surface-soft));
  color: var(--muted, var(--fr-color-muted));
  font-size: var(--fr-text-xs, 11px);
  font-weight: 500;
  cursor: help;
}

.fr-cloud-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--line, var(--fr-color-line));
  border-radius: var(--fr-radius-sm, 8px);
  background: var(--surface, var(--fr-color-surface));
  color: var(--muted, var(--fr-color-muted));
  cursor: pointer;
  flex-shrink: 0;
  transition: color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out),
    border-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out),
    background-color var(--fr-duration-instant, 120ms) var(--fr-ease-out, ease-out);
}
.fr-cloud-icon-btn:hover:not(:disabled) {
  color: var(--ink, var(--fr-color-ink));
  border-color: var(--fr-color-line-strong, var(--line));
  background: var(--surface-soft, var(--fr-color-surface-soft));
}
.fr-cloud-icon-btn:focus-visible {
  outline: var(--fr-focus-width, 2px) solid var(--fr-focus-color, var(--brand-strong));
  outline-offset: 2px;
}
.fr-cloud-icon-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.fr-cloud-icon-btn.is-success { color: var(--fr-success); border-color: color-mix(in srgb, var(--fr-success) 40%, transparent); }
.fr-cloud-icon-btn.is-danger { color: var(--fr-danger); border-color: color-mix(in srgb, var(--fr-danger) 40%, transparent); }

/* 前置聚焦卡片（needs-setup / locked） */
.fr-cloud-focus-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px 16px;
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
.fr-cloud-focus-tools { display: inline-flex; align-items: center; gap: 6px; margin-inline-start: auto; }
.fr-cloud-focus-body {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
}
.fr-cloud-focus-title {
  flex: 1 1 160px;
  font-size: var(--fr-text-md, 14px);
  font-weight: 600;
  color: var(--ink, var(--fr-color-ink));
}

.fr-cloud-unlock-head { display: flex; align-items: center; gap: 12px; }
.fr-cloud-unlock-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.fr-cloud-unlock-form :deep(.el-input) { flex: 1 1 200px; min-width: 0; }
.fr-cloud-unlock-foot { display: flex; justify-content: flex-start; }

/* 已解锁仪表盘 */
.fr-cloud-dashboard { display: flex; flex-direction: column; gap: 10px; }
.fr-cloud-hero { margin-bottom: 0; padding: 10px 12px; }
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
  color: var(--fr-success);
  cursor: help;
}
.fr-cloud-inline-lock {
  display: inline-flex;
  align-items: center;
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

/* 单行折叠「更多」 */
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
  gap: 8px;
}
.fr-cloud-adv-label {
  font-size: var(--fr-text-sm, 12px);
  font-weight: 500;
  color: var(--muted, var(--fr-color-muted));
  cursor: help;
}
.fr-cloud-adv-env-inline { display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap; }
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

.fr-cloud-env-custom { display: flex; gap: 8px; align-items: center; }
.fr-cloud-env-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.fr-cloud-env-current {
  font-family: var(--fr-font-mono, monospace);
  font-size: var(--fr-text-xs, 11px);
  color: var(--muted, var(--fr-color-muted));
  overflow-wrap: anywhere;
}
.fr-cloud-health-status { margin: 0; font-size: var(--fr-text-xs, 11px); }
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
  .fr-cloud-strip.is-inline-cta { align-items: flex-start; }
  .fr-cloud-focus-body { flex-direction: column; align-items: flex-start; }
}
@media (prefers-reduced-motion: reduce) {
  .fr-cloud-quota-fill, .fr-cloud-otp-cell, .fr-cloud-danger-link, .fr-cloud-icon-btn { transition: none; }
}
</style>
