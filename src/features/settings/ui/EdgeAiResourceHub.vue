<!--
 * @file src/features/settings/ui/EdgeAiResourceHub.vue
 * 文件职责：在高级设置中提供与 FluentRead 澄明编辑规范一致的端侧 AI 资源中心，采用无嵌套单层分组纸面、内联硬件能力详情矩阵与清单式本地模型管理。
 * 主要内容：通过受信任后台消息读写 EdgeResourceHubSnapshot，提供初始加载骨架与失败内联重试、传输中静默轮询与面板切换 3 秒防抖缓存；首个单层 SettingsGroup 以 1px 发丝线平铺「运行环境」（含直接归属该行的内联折叠硬件能力表与重新探测动作，消除重复标题与多层套娃）与「本地存储」（含堆叠配额条及支持 Escape 与 8 秒自动复位的两步确认空闲模型清理）；第二个独立单层 SettingsGroup 承载「本地引擎与模型清单」，提供恒定字重的分类筛选胶囊栏与四大端侧引擎（本地翻译、图像识别、Kokoro TTS、Whisper ASR）平铺模型行（支持下载/暂停/取消/移除与按需加载提示），下载源优选由后台自动完成而不向用户暴露镜像配置。
 * 模块边界：本组件属于设置 UI 展示与交互层，仅消费 tokens.css 语义变量与 edgeAi 模块化多语言文案，通过 browser.runtime.sendMessage 与后台 handler 通信，不直接访问 CacheStorage、IndexedDB、Worker 或离屏文档；在 userscript 构建中被完全排除。
 -->
<template>
  <div id="edge-ai-resource-hub" data-testid="edge-ai-resource-hub" class="edge-hub-root">
    <!-- 单层分组 1：端侧运行环境与本地存储概览 -->
    <SettingsGroup
      :title="t('edgeAi.title')"
      :description="t('edgeAi.description')"
    >
      <template #heading-extra>
        <el-button
          size="small"
          data-testid="edge-hub-refresh"
          :disabled="busy"
          :loading="loading"
          @click="loadSnapshot(false)"
        >
          <span class="edge-btn-content">
            <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
              <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
              <path d="M16 16h5v5" />
            </svg>
            <span>{{ t('edgeAi.refresh') }}</span>
          </span>
        </el-button>
      </template>

      <div class="edge-overview-group">
        <div v-if="errorKey" class="edge-hub-feedback is-error" role="alert" data-testid="edge-hub-error">
          <span class="edge-feedback-main">
            <svg class="edge-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>{{ t(errorKey) }}</span>
          </span>
          <el-button
            v-if="errorKey === 'edgeAi.error.loadFailed'"
            size="small"
            data-testid="edge-hub-retry"
            :disabled="busy"
            @click="loadSnapshot(false)"
          >
            {{ t('edgeAi.retry') }}
          </el-button>
        </div>

        <p v-if="statusText" class="edge-hub-feedback is-status" role="status" data-testid="edge-hub-status">
          <svg class="edge-feedback-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <path d="m9 12 2 2 4-4" />
          </svg>
          <span>{{ statusText }}</span>
        </p>

        <div v-if="loading && !snapshot" class="edge-skeleton" role="status" aria-busy="true" data-testid="edge-hub-skeleton">
          <span class="edge-skeleton-line is-wide" />
          <span class="edge-skeleton-line" />
          <span class="edge-skeleton-line is-short" />
        </div>

        <template v-if="snapshot">
          <!-- 行 1：运行环境 + 直接内联展开的硬件能力详情 -->
          <section
            class="edge-overview-row edge-runtime-section"
            data-testid="edge-hardware-card"
            :aria-label="t('edgeAi.hardware.title')"
          >
            <div class="edge-row-main">
              <span class="edge-row-icon" :class="`is-${hardwareReadiness.level}`" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <rect x="5" y="5" width="14" height="14" rx="2" />
                  <rect x="9" y="9" width="6" height="6" rx="1" />
                  <path d="M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3" />
                </svg>
              </span>

              <div class="edge-row-copy">
                <div class="edge-row-title-line">
                  <h4 class="edge-row-title">{{ t('edgeAi.hardware.title') }}</h4>
                  <span
                    class="edge-verdict-pill"
                    :class="`is-${hardwareReadiness.level}`"
                    data-testid="edge-hardware-verdict"
                  >
                    <span class="edge-status-dot" :class="`is-${hardwareReadiness.level}`" aria-hidden="true" />
                    <span>{{ hardwareReadiness.label }}</span>
                  </span>
                </div>
                <div class="edge-hw-facts" data-testid="edge-hardware-facts">
                  <span v-for="fact in hardwareSummaryFacts" :key="fact" class="edge-fact-item">{{ fact }}</span>
                </div>
              </div>

              <div class="edge-row-actions">
                <button
                  type="button"
                  class="edge-hw-toggle"
                  data-testid="edge-hw-details-toggle"
                  :aria-expanded="hwDetailsOpen"
                  aria-controls="edge-hw-details-drawer"
                  @click="hwDetailsOpen = !hwDetailsOpen"
                >
                  <span>{{ t('edgeAi.hardware.details') }}</span>
                  <svg
                    class="edge-hw-chevron"
                    :class="{ 'is-open': hwDetailsOpen }"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2"
                    stroke-linecap="round"
                    stroke-linejoin="round"
                    aria-hidden="true"
                  >
                    <path d="m9 18 6-6-6-6" />
                  </svg>
                </button>
              </div>
            </div>

            <div
              id="edge-hw-details-drawer"
              class="edge-hw-drawer"
              data-testid="edge-hw-details"
              :hidden="!hwDetailsOpen"
              :aria-label="t('edgeAi.hardware.details')"
            >
              <div class="edge-hardware-grid">
                <div
                  v-for="badge in hardwareBadges"
                  :key="badge.id"
                  class="edge-hw-chip"
                  :class="badge.ready ? 'is-ready' : 'is-off'"
                  :data-hw-badge="badge.id"
                >
                  <span class="edge-hw-chip-main">
                    <svg v-if="badge.ready" class="edge-hw-chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M20 6 9 17l-5-5" />
                    </svg>
                    <svg v-else class="edge-hw-chip-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M5 12h14" />
                    </svg>
                    <span class="edge-hw-label">{{ badge.label }}</span>
                  </span>
                  <strong class="edge-hw-value">{{ badge.value }}</strong>
                </div>
              </div>

              <div class="edge-hw-drawer-footer">
                <el-button
                  size="small"
                  data-testid="edge-hardware-refresh"
                  :disabled="busy"
                  @click="loadSnapshot(true)"
                >
                  <span class="edge-btn-content">
                    <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
                      <path d="M3 3v5h5" />
                      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
                      <path d="M16 16h5v5" />
                    </svg>
                    <span>{{ t('edgeAi.hardware.refresh') }}</span>
                  </span>
                </el-button>
              </div>
            </div>
          </section>

          <!-- 行 2：本地存储与空闲模型清理 -->
          <section class="edge-overview-row edge-storage-section" data-testid="edge-storage-card">
            <div class="edge-row-main is-storage">
              <span class="edge-row-icon is-info" aria-hidden="true">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="22" y1="12" x2="2" y2="12" />
                  <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
                  <line x1="6" y1="16" x2="6.01" y2="16" />
                  <line x1="10" y1="16" x2="10.01" y2="16" />
                </svg>
              </span>

              <div class="edge-row-copy">
                <div class="edge-row-title-line">
                  <h4 class="edge-row-title">{{ t('edgeAi.storage.title') }}</h4>
                  <span class="edge-storage-summary" data-testid="edge-storage-summary">
                    {{ storageSummaryText }}
                  </span>
                </div>

                <div class="edge-quota-bar" role="img" :aria-label="storageSummaryText" data-testid="edge-quota-bar">
                  <span
                    v-for="segment in storageSegments"
                    :key="segment.engine"
                    class="edge-quota-segment"
                    :data-engine-segment="segment.engine"
                    :style="{ width: `${segment.percent}%` }"
                    :title="`${t(`edgeAi.engine.${segment.engine}`)}: ${formatBytes(segment.bytes)}`"
                  />
                </div>

                <div class="edge-storage-meta">
                  <div v-if="storageSegments.length > 0" class="edge-quota-legend">
                    <span v-for="segment in storageSegments" :key="segment.engine" class="edge-legend-item">
                      <i class="edge-legend-dot" :data-engine-dot="segment.engine" aria-hidden="true" />
                      <span>{{ t(`edgeAi.engine.${segment.engine}`) }}</span>
                      <strong>{{ formatBytes(segment.bytes) }}</strong>
                    </span>
                  </div>
                  <p v-else class="edge-muted-note" data-testid="edge-storage-empty">
                    {{ t('edgeAi.storage.empty') }}
                  </p>

                  <p v-if="confirmingClear" class="edge-muted-note" data-testid="edge-clear-hint">
                    {{ t('edgeAi.storage.clearHint') }}
                  </p>
                </div>
              </div>

              <div class="edge-row-actions edge-clear-controls" @keydown.escape="resetClearConfirm">
                <template v-if="confirmingClear">
                  <el-button
                    size="small"
                    type="danger"
                    data-testid="edge-clear-confirm"
                    :disabled="busy"
                    :loading="clearing"
                    @click="confirmClearIdle"
                  >
                    {{ t('edgeAi.storage.clearConfirm') }}
                  </el-button>
                  <el-button
                    size="small"
                    data-testid="edge-clear-cancel"
                    :disabled="busy"
                    @click="resetClearConfirm"
                  >
                    {{ t('edgeAi.storage.clearCancel') }}
                  </el-button>
                </template>
                <el-button
                  v-else
                  size="small"
                  data-testid="edge-clear-idle"
                  :title="t('edgeAi.storage.clearHint')"
                  :disabled="busy || idleRemovableCount === 0"
                  @click="startClearConfirm"
                >
                  <span class="edge-btn-content">
                    <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M3 6h18" />
                      <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                      <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                    </svg>
                    <span>{{ t('edgeAi.storage.clearIdle') }}</span>
                  </span>
                </el-button>
              </div>
            </div>
          </section>
        </template>
      </div>
    </SettingsGroup>

    <!-- 单层分组 2：本地引擎与模型清单 -->
    <SettingsGroup
      v-if="snapshot"
      data-testid="edge-inventory-card"
      :title="t('edgeAi.inventory.title')"
    >
      <template #heading-extra>
        <span v-if="snapshot.items.length > 0" class="edge-count-pill" data-testid="edge-inventory-count">
          {{ t('edgeAi.inventory.readyCount', {ready: readyModelCount, total: snapshot.items.length}) }}
        </span>
      </template>

      <div class="edge-inventory-body">
        <div
          v-if="groupedInventory.length > 0"
          class="edge-filter-bar"
          data-testid="edge-engine-filter"
          role="tablist"
          :aria-label="t('edgeAi.inventory.title')"
        >
          <button
            type="button"
            role="tab"
            class="edge-filter-pill"
            :class="{ 'is-active': selectedEngine === 'all' }"
            :aria-selected="selectedEngine === 'all'"
            data-filter="all"
            @click="selectedEngine = 'all'"
          >
            <svg class="edge-filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="3" width="7" height="7" rx="1.5" />
              <rect x="14" y="14" width="7" height="7" rx="1.5" />
              <rect x="3" y="14" width="7" height="7" rx="1.5" />
            </svg>
            <span>{{ t('edgeAi.filter.all') }}</span>
            <span class="edge-filter-count">{{ snapshot.items.length }}</span>
          </button>
          <button
            v-for="group in groupedInventory"
            :key="group.engine"
            type="button"
            role="tab"
            class="edge-filter-pill"
            :class="{ 'is-active': selectedEngine === group.engine }"
            :aria-selected="selectedEngine === group.engine"
            :data-filter="group.engine"
            @click="selectedEngine = group.engine"
          >
            <svg v-if="group.engine === 'local-translation'" class="edge-filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m5 8 6 6" />
              <path d="m4 14 6-6 2-3" />
              <path d="M2 5h12" />
              <path d="M7 2h1" />
              <path d="m22 22-5-10-5 10" />
              <path d="M14 18h6" />
            </svg>
            <svg v-else-if="group.engine === 'local-ocr'" class="edge-filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M3 7V5a2 2 0 0 1 2-2h2" />
              <path d="M17 3h2a2 2 0 0 1 2 2v2" />
              <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
              <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
              <path d="M7 8h8" />
              <path d="M7 12h10" />
              <path d="M7 16h6" />
            </svg>
            <svg v-else-if="group.engine === 'local-tts'" class="edge-filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
              <path d="M16 9a5 5 0 0 1 0 6" />
              <path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
            </svg>
            <svg v-else class="edge-filter-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
              <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
              <line x1="12" y1="19" x2="12" y2="22" />
            </svg>
            <span>{{ t(`edgeAi.engine.${group.engine}`) }}</span>
            <span class="edge-filter-count">{{ group.items.length }}</span>
          </button>
        </div>

        <p v-if="snapshot.items.length === 0" class="edge-muted-note edge-inventory-empty" data-testid="edge-inventory-empty">
          {{ t('edgeAi.inventory.empty') }}
        </p>

        <div v-else class="edge-inventory-groups">
          <div v-for="group in visibleGroups" :key="group.engine" class="edge-engine-group" :data-engine-group="group.engine">
            <div class="edge-engine-header">
              <h5 class="edge-engine-title">
                <span class="edge-engine-icon" :data-engine-icon="group.engine" aria-hidden="true">
                  <svg v-if="group.engine === 'local-translation'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m5 8 6 6" />
                    <path d="m4 14 6-6 2-3" />
                    <path d="M2 5h12" />
                    <path d="M7 2h1" />
                    <path d="m22 22-5-10-5 10" />
                    <path d="M14 18h6" />
                  </svg>
                  <svg v-else-if="group.engine === 'local-ocr'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                    <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                    <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                    <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                    <path d="M7 8h8" />
                    <path d="M7 12h10" />
                    <path d="M7 16h6" />
                  </svg>
                  <svg v-else-if="group.engine === 'local-tts'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
                    <path d="M16 9a5 5 0 0 1 0 6" />
                    <path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" y1="19" x2="12" y2="22" />
                  </svg>
                </span>
                <span>{{ t(`edgeAi.engine.${group.engine}`) }}</span>
              </h5>
              <span class="edge-engine-count">
                {{ t('edgeAi.inventory.readyCount', {ready: group.readyCount, total: group.items.length}) }}
              </span>
            </div>

            <ul class="edge-model-grid">
              <li
                v-for="item in group.items"
                :key="item.id"
                class="edge-model-tile"
                :data-model-row="item.id"
                :data-tile-phase="effectivePhase(item)"
              >
                <span class="edge-model-icon" :data-icon-kind="modelIconKind(item)" aria-hidden="true">
                  <svg v-if="modelIconKind(item) === 'llm'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z" />
                  </svg>
                  <svg v-else-if="modelIconKind(item) === 'translate'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="m5 8 6 6" />
                    <path d="m4 14 6-6 2-3" />
                    <path d="M2 5h12" />
                    <path d="M7 2h1" />
                    <path d="m22 22-5-10-5 10" />
                    <path d="M14 18h6" />
                  </svg>
                  <svg v-else-if="modelIconKind(item) === 'ocr'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M3 7V5a2 2 0 0 1 2-2h2" />
                    <path d="M17 3h2a2 2 0 0 1 2 2v2" />
                    <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
                    <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
                    <path d="M7 8h8" />
                    <path d="M7 12h10" />
                    <path d="M7 16h6" />
                  </svg>
                  <svg v-else-if="modelIconKind(item) === 'tts'" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
                    <path d="M16 9a5 5 0 0 1 0 6" />
                    <path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                    <line x1="12" y1="19" x2="12" y2="22" />
                  </svg>
                </span>

                <div class="edge-tile-body">
                  <div class="edge-tile-primary">
                    <strong class="edge-tile-name" :title="item.label">{{ item.label }}</strong>
                    <span class="edge-phase-pill" :data-phase="effectivePhase(item)">
                      <i class="edge-phase-dot" aria-hidden="true" />
                      <span>{{ t(`edgeAi.phase.${effectivePhase(item)}`) }}</span>
                    </span>
                  </div>
                  <div v-if="showTransferStats(item)" class="edge-model-stats">
                    <span>{{ formatTransferBytes(item) }}</span>
                    <span v-if="item.bytesPerSecond">{{ formatBytes(item.bytesPerSecond) }}/s</span>
                  </div>
                  <div
                    v-if="isItemTransferring(item)"
                    class="edge-progress-track"
                    role="progressbar"
                    aria-valuemin="0"
                    aria-valuemax="100"
                    :aria-valuenow="progressPercent(item)"
                    :aria-label="item.label"
                  >
                    <div class="edge-progress-fill" :style="{ width: `${progressPercent(item)}%` }" />
                  </div>
                </div>

                <div class="edge-tile-trailing">
                  <span class="edge-tile-metric">
                    {{ isItemTransferring(item) ? `${progressPercent(item)}%` : formatBytes(item.totalBytes) }}
                  </span>

                  <span v-if="isOnDemandItem(item)" class="edge-ondemand-tag" data-testid="edge-ondemand-tag">
                    <svg class="edge-ondemand-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                      <path d="M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z" />
                    </svg>
                    <span>{{ t('edgeAi.phase.onDemand') }}</span>
                  </span>

                  <div v-else class="edge-model-actions">
                    <el-button
                      v-if="canPrepareItem(item)"
                      size="small"
                      class="edge-tile-btn is-download"
                      :data-action="`prepare:${item.id}`"
                      :disabled="busy || isItemBusy(item)"
                      @click="triggerAction(item, 'prepare')"
                    >
                      <span class="edge-btn-content">
                        <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                          <polyline points="7 10 12 15 17 10" />
                          <line x1="12" y1="15" x2="12" y2="3" />
                        </svg>
                        <span>{{ t('edgeAi.action.prepare') }}</span>
                      </span>
                    </el-button>
                    <el-button
                      v-if="item.canPause && isItemTransferring(item)"
                      size="small"
                      class="edge-tile-btn"
                      :data-action="`pause:${item.id}`"
                      :disabled="!actionContext.active.value || isItemBusy(item)"
                      @click="triggerAction(item, 'pause')"
                    >
                      <span class="edge-btn-content">
                        <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <rect x="14" y="4" width="4" height="16" rx="1" />
                          <rect x="6" y="4" width="4" height="16" rx="1" />
                        </svg>
                        <span>{{ t('edgeAi.action.pause') }}</span>
                      </span>
                    </el-button>
                    <el-button
                      v-if="item.canCancel && isItemTransferring(item)"
                      size="small"
                      class="edge-tile-btn"
                      :data-action="`cancel:${item.id}`"
                      :disabled="!actionContext.active.value || isItemBusy(item)"
                      @click="triggerAction(item, 'cancel')"
                    >
                      <span class="edge-btn-content">
                        <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M18 6 6 18" />
                          <path d="m6 6 12 12" />
                        </svg>
                        <span>{{ t('edgeAi.action.cancel') }}</span>
                      </span>
                    </el-button>
                    <el-button
                      v-if="canRemoveItem(item)"
                      size="small"
                      class="edge-tile-btn is-remove"
                      :data-action="`remove:${item.id}`"
                      :disabled="busy || isItemBusy(item) || item.phase === 'removing'"
                      @click="triggerAction(item, 'remove')"
                    >
                      <span class="edge-btn-content">
                        <svg class="edge-btn-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                          <path d="M3 6h18" />
                          <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
                          <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                        </svg>
                        <span>{{ t('edgeAi.action.remove') }}</span>
                      </span>
                    </el-button>
                  </div>
                </div>
              </li>
            </ul>
          </div>
        </div>
      </div>
    </SettingsGroup>
  </div>
</template>

<script setup lang="ts">
import {computed, onBeforeUnmount, onMounted, ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import {
  EDGE_AI_CLEAR_ALL_MESSAGE,
  EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
  EDGE_AI_HUB_SNAPSHOT_MESSAGE,
  EDGE_ENGINE_IDS,
  type EdgeDownloadAction,
  type EdgeEngineId,
  type EdgeModelInventoryItem,
  type EdgeModelPhase,
  type EdgeResourceHubSnapshot,
} from '@/src/core/edge-ai/types';
import {useSettingsActionContext} from '@/src/features/settings/model/useSettingsActionContext';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {useUiI18n} from '@/src/ui/i18n';
import SettingsGroup from './components/SettingsGroup.vue';

type ModelIconKind = 'llm' | 'translate' | 'ocr' | 'tts' | 'asr';

const POLL_INTERVAL_MS = 1200;
const TAB_REFRESH_STALE_MS = 3000;
const CLEAR_CONFIRM_TIMEOUT_MS = 8000;

const props = withDefaults(defineProps<{active?: boolean}>(), {active: true});
const {t} = useUiI18n();

const snapshot = shallowRef<EdgeResourceHubSnapshot | null>(null);
const loading = ref(false);
const clearing = ref(false);
const hwDetailsOpen = ref(false);
const selectedEngine = ref<'all' | EdgeEngineId>('all');
const preparingIds = ref<Set<string>>(new Set());
const busyItemIds = ref<Set<string>>(new Set());
const confirmingClear = ref(false);
const errorKey = ref('');
const statusText = ref('');
const stoppingActions = new Map<string, 'cancel' | 'pause'>();
const prepareSeq = new Map<string, number>();
let lastSnapshotAt = 0;
let snapshotEpoch = 0;
let pollInFlight = false;
let pollTimer: ReturnType<typeof setTimeout> | null = null;
let clearConfirmTimer: ReturnType<typeof setTimeout> | null = null;

const actionContext = useSettingsActionContext(() => props.active !== false, () => []);
const busy = computed(() => loading.value || clearing.value || !actionContext.active.value);

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${Math.round(bytes)} B`;
}

const hardwareReadiness = computed(() => {
  const hw = snapshot.value!.hardware;
  if (hw.webgpu) return {level: 'gpu' as const, label: t('edgeAi.hardware.statusGpu')};
  if (hw.wasmSimd) return {level: 'cpu' as const, label: t('edgeAi.hardware.statusCpu')};
  return {level: 'basic' as const, label: t('edgeAi.hardware.statusBasic')};
});

const hardwareSummaryFacts = computed(() => {
  const hw = snapshot.value!.hardware;
  const facts: string[] = [
    hw.webgpu ? 'WebGPU' : (hw.wasmSimd ? 'WASM SIMD' : 'WASM'),
  ];
  if (hw.deviceMemoryGb !== null) {
    facts.push(t('edgeAi.hardware.memoryFact', {gb: hw.deviceMemoryGb}));
  }
  if (browserCapabilities.browser !== 'safari' && hw.browserTranslationApi) {
    facts.push(t('edgeAi.hardware.builtinReady'));
  }
  return facts;
});

const hardwareBadges = computed(() => {
  const hw = snapshot.value!.hardware;
  const statusLabel = (ready: boolean) => t(ready ? 'edgeAi.hardware.supported' : 'edgeAi.hardware.unsupported');
  const badges = [
    {id: 'webgpu', label: 'WebGPU', value: statusLabel(hw.webgpu), ready: hw.webgpu},
    {id: 'webgpu-f16', label: 'WebGPU FP16', value: statusLabel(hw.webgpuF16), ready: hw.webgpuF16},
    {id: 'wasm-simd', label: 'WASM SIMD', value: statusLabel(hw.wasmSimd), ready: hw.wasmSimd},
    {id: 'wasm-jspi', label: 'WASM JSPI', value: statusLabel(hw.wasmJspi), ready: hw.wasmJspi},
    {id: 'wasm-memory64', label: 'Memory64', value: statusLabel(hw.wasmMemory64), ready: hw.wasmMemory64},
    {
      id: 'threads',
      label: t('edgeAi.hardware.threads'),
      value: t('edgeAi.hardware.threadsValue', {recommended: hw.recommendedThreads, total: hw.hardwareConcurrency}),
      ready: hw.recommendedThreads > 1,
    },
    {
      id: 'memory',
      label: t('edgeAi.hardware.memory'),
      value: hw.deviceMemoryGb === null ? t('edgeAi.hardware.unknownMemory') : `${hw.deviceMemoryGb} GB`,
      ready: hw.deviceMemoryGb !== null && hw.deviceMemoryGb >= 8,
    },
  ];
  if (browserCapabilities.browser !== 'safari') {
    badges.push({
      id: 'chrome-builtin',
      label: t('edgeAi.hardware.chromeBuiltin'),
      value: statusLabel(hw.browserTranslationApi),
      ready: hw.browserTranslationApi,
    });
  }
  return badges;
});

const storageSummaryText = computed(() => {
  const storage = snapshot.value!.storage;
  if (storage.availableBytes !== null) {
    return t('edgeAi.storage.summary', {
      used: formatBytes(storage.edgeUsedBytes),
      available: formatBytes(storage.availableBytes),
    });
  }
  return t('edgeAi.storage.summaryNoQuota', {used: formatBytes(storage.edgeUsedBytes)});
});

const storageSegments = computed(() => {
  const storage = snapshot.value!.storage;
  const engineTotal = EDGE_ENGINE_IDS.reduce((sum, engine) => sum + Math.max(0, storage.byEngine[engine]), 0);
  if (engineTotal <= 0) return [];
  return EDGE_ENGINE_IDS
    .map(engine => {
      const bytes = Math.max(0, storage.byEngine[engine]);
      return {
        engine,
        bytes,
        percent: Math.min(100, (bytes / engineTotal) * 100),
      };
    })
    .filter(segment => segment.bytes > 0);
});

const groupedInventory = computed(() => {
  const items = snapshot.value!.items;
  return EDGE_ENGINE_IDS
    .map((engine: EdgeEngineId) => {
      const groupItems = items.filter(item => item.engine === engine);
      return {
        engine,
        items: groupItems,
        readyCount: groupItems.filter(item => item.downloaded).length,
      };
    })
    .filter(group => group.items.length > 0);
});

const visibleGroups = computed(() => (
  selectedEngine.value === 'all'
    ? groupedInventory.value
    : groupedInventory.value.filter(group => group.engine === selectedEngine.value)
));

const readyModelCount = computed(() => snapshot.value!.items.filter(item => item.downloaded).length);

function modelIconKind(item: EdgeModelInventoryItem): ModelIconKind {
  if (item.engine === 'local-ocr') return 'ocr';
  if (item.engine === 'local-tts') return 'tts';
  if (item.engine === 'local-asr') return 'asr';
  return /hy-mt/iu.test(item.modelId) ? 'llm' : 'translate';
}

function isTransferPhase(phase: EdgeModelPhase): boolean {
  return phase === 'queued' || phase === 'downloading' || phase === 'verifying';
}

function isItemTransferring(item: EdgeModelInventoryItem): boolean {
  return isTransferPhase(item.phase) || preparingIds.value.has(item.id);
}

const hasActiveTransfers = computed(() => Boolean(snapshot.value?.items.some(isItemTransferring)));

const idleRemovableCount = computed(() => snapshot.value?.items.filter(
  item => canRemoveItem(item) && item.phase !== 'removing',
).length ?? 0);

function effectivePhase(item: EdgeModelInventoryItem): EdgeModelPhase {
  return preparingIds.value.has(item.id) && !isTransferPhase(item.phase) ? 'downloading' : item.phase;
}

function isItemBusy(item: EdgeModelInventoryItem): boolean {
  return busyItemIds.value.has(item.id);
}

function canPrepareItem(item: EdgeModelInventoryItem): boolean {
  return item.engine !== 'local-ocr' && !item.downloaded && !isItemTransferring(item) && item.phase !== 'removing';
}

function canRemoveItem(item: EdgeModelInventoryItem): boolean {
  return item.canRemove && (item.downloaded || item.downloadedBytes > 0) && !isItemTransferring(item);
}

function isOnDemandItem(item: EdgeModelInventoryItem): boolean {
  return !canPrepareItem(item) && !canRemoveItem(item) && !isItemTransferring(item);
}

function showTransferStats(item: EdgeModelInventoryItem): boolean {
  return isItemTransferring(item) || (item.downloadedBytes > 0 && item.downloadedBytes !== item.totalBytes);
}

function formatTransferBytes(item: EdgeModelInventoryItem): string {
  return `${formatBytes(item.downloadedBytes)} / ${formatBytes(item.totalBytes)}`;
}

function updateItemSet(target: {value: Set<string>}, id: string, active: boolean): void {
  const next = new Set(target.value);
  if (active) next.add(id);
  else next.delete(id);
  target.value = next;
}

function progressPercent(item: EdgeModelInventoryItem): number {
  if (!item.totalBytes || item.totalBytes <= 0) return 0;
  return Math.min(100, Math.max(0, Math.round((item.downloadedBytes / item.totalBytes) * 100)));
}

function stopPolling(): void {
  if (pollTimer !== null) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function stopClearConfirmTimer(): void {
  if (clearConfirmTimer !== null) {
    clearTimeout(clearConfirmTimer);
    clearConfirmTimer = null;
  }
}

function resetClearConfirm(): void {
  if (clearing.value) return;
  stopClearConfirmTimer();
  confirmingClear.value = false;
}

function startClearConfirm(): void {
  confirmingClear.value = true;
  stopClearConfirmTimer();
  clearConfirmTimer = setTimeout(resetClearConfirm, CLEAR_CONFIRM_TIMEOUT_MS);
}

function applySnapshot(next: EdgeResourceHubSnapshot): void {
  snapshot.value = next;
  lastSnapshotAt = Date.now();
}

function schedulePolling(): void {
  stopPolling();
  if (!actionContext.active.value || !hasActiveTransfers.value || pollInFlight) return;
  pollTimer = setTimeout(() => {
    pollTimer = null;
    void pollSnapshot();
  }, POLL_INTERVAL_MS);
}

async function pollSnapshot(): Promise<void> {
  const owns = actionContext.capture();
  const epoch = snapshotEpoch;
  pollInFlight = true;
  try {
    const response = await browser.runtime.sendMessage({
      type: EDGE_AI_HUB_SNAPSHOT_MESSAGE,
      forceHardwareRefresh: false,
    }) as {success?: boolean; snapshot?: EdgeResourceHubSnapshot};
    if (!owns() || epoch !== snapshotEpoch) return;
    if (response?.success && response.snapshot) {
      applySnapshot(response.snapshot);
    }
  } catch {
    // 静默轮询异常不弹出错误横幅，保留当前快照并等待下一次轮询。
  } finally {
    pollInFlight = false;
    schedulePolling();
  }
}

async function runHubRequest<TResponse extends {success?: boolean; snapshot?: EdgeResourceHubSnapshot}>(options: {
  setBusy: (active: boolean) => void;
  payload: Record<string, unknown>;
  errorMessageKey: string;
  clearStatus?: boolean;
  isCurrent?: () => boolean;
  onSuccess?: (response: TResponse) => void;
  onError?: () => boolean;
  onFinally?: () => void;
}): Promise<void> {
  const ownsContext = actionContext.capture();
  const owns = () => ownsContext() && (options.isCurrent ? options.isCurrent() : true);
  snapshotEpoch += 1;
  options.setBusy(true);
  errorKey.value = '';
  if (options.clearStatus) statusText.value = '';
  try {
    const response = await browser.runtime.sendMessage(options.payload) as TResponse;
    if (!owns()) return;
    if (!response?.success || !response.snapshot) {
      if (!options.onError?.()) errorKey.value = options.errorMessageKey;
      return;
    }
    options.onSuccess?.(response);
    applySnapshot(response.snapshot);
  } catch {
    if (owns() && !options.onError?.()) errorKey.value = options.errorMessageKey;
  } finally {
    if (owns()) {
      options.onFinally?.();
      options.setBusy(false);
    }
  }
}

async function loadSnapshot(forceHardwareRefresh: boolean): Promise<void> {
  await runHubRequest({
    setBusy: (active) => { loading.value = active; },
    payload: {type: EDGE_AI_HUB_SNAPSHOT_MESSAGE, forceHardwareRefresh},
    errorMessageKey: 'edgeAi.error.loadFailed',
  });
}

async function triggerAction(item: EdgeModelInventoryItem, action: EdgeDownloadAction): Promise<void> {
  const isPrepare = action === 'prepare';
  const tracker = isPrepare ? preparingIds : busyItemIds;
  let seq = 0;
  if (isPrepare) {
    seq = (prepareSeq.get(item.id) ?? 0) + 1;
    prepareSeq.set(item.id, seq);
    stoppingActions.delete(item.id);
  } else if (action === 'cancel' || action === 'pause') {
    stoppingActions.set(item.id, action);
  }
  await runHubRequest({
    setBusy: (active) => { updateItemSet(tracker, item.id, active); },
    isCurrent: isPrepare ? () => prepareSeq.get(item.id) === seq : undefined,
    payload: {
      type: EDGE_AI_DOWNLOAD_ACTION_MESSAGE,
      engine: item.engine,
      modelId: item.modelId,
      action,
    },
    errorMessageKey: 'edgeAi.error.actionFailed',
    clearStatus: true,
    onSuccess: () => {
      if (action === 'cancel' || action === 'pause') {
        updateItemSet(preparingIds, item.id, false);
        if (action === 'cancel') statusText.value = t('edgeAi.status.cancelled');
      }
    },
    onError: () => {
      if (isPrepare) {
        const stoppedBy = stoppingActions.get(item.id);
        if (stoppedBy) {
          if (stoppedBy === 'cancel') statusText.value = t('edgeAi.status.cancelled');
          return true;
        }
      } else if (action === 'cancel' || action === 'pause') {
        stoppingActions.delete(item.id);
      }
      return false;
    },
    onFinally: () => {
      if (isPrepare) stoppingActions.delete(item.id);
    },
  });
}

async function confirmClearIdle(): Promise<void> {
  stopClearConfirmTimer();
  await runHubRequest<{success?: boolean; removed?: string[]; skipped?: string[]; snapshot?: EdgeResourceHubSnapshot}>({
    setBusy: (active) => { clearing.value = active; },
    payload: {type: EDGE_AI_CLEAR_ALL_MESSAGE},
    errorMessageKey: 'edgeAi.error.actionFailed',
    clearStatus: true,
    onSuccess: (response) => {
      confirmingClear.value = false;
      statusText.value = t('edgeAi.storage.clearDone', {
        removed: response.removed?.length ?? 0,
        skipped: response.skipped?.length ?? 0,
      });
    },
  });
}

watch([actionContext.active, hasActiveTransfers], () => {
  schedulePolling();
}, {flush: 'post'});

watch(actionContext.active, (active) => {
  if (active) {
    const isFresh = Boolean(snapshot.value) && !hasActiveTransfers.value && (Date.now() - lastSnapshotAt) < TAB_REFRESH_STALE_MS;
    if (!isFresh) void loadSnapshot(false);
    return;
  }
  snapshotEpoch += 1;
  stopPolling();
  stoppingActions.clear();
  prepareSeq.clear();
  loading.value = false;
  clearing.value = false;
  resetClearConfirm();
  preparingIds.value = new Set();
  busyItemIds.value = new Set();
}, {flush: 'sync'});

onMounted(() => {
  if (actionContext.active.value) void loadSnapshot(false);
});

onBeforeUnmount(() => {
  stopPolling();
  stopClearConfirmTimer();
});
</script>

<style scoped>
.edge-hub-root {
  display: block;
  min-width: 0;
  scroll-margin-top: 28px;
}

.edge-overview-group,
.edge-inventory-body {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.edge-btn-content {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.edge-btn-icon {
  width: 13px;
  height: 13px;
  flex: none;
}

:deep(.el-button.is-loading) .edge-btn-icon {
  display: none;
}

/* 贴边内联状态与错误反馈条（零悬浮嵌套框） */
.edge-hub-feedback {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  margin: 0;
  padding: 10px var(--fr-card-padding-inline, var(--fr-space-5));
  border-bottom: 1px solid var(--fr-color-line);
  font-size: var(--fr-text-sm);
  line-height: 1.5;
  font-variant-numeric: tabular-nums;
}

.edge-feedback-main {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-2);
  min-width: 0;
}

.edge-feedback-icon {
  width: 15px;
  height: 15px;
  flex: none;
}

.edge-hub-feedback.is-error {
  background: var(--fr-danger-soft);
  color: var(--fr-danger);
}

.edge-hub-feedback.is-status {
  justify-content: flex-start;
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

/* 无边框平铺骨架加载态 */
.edge-skeleton {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  padding: var(--fr-space-5) var(--fr-card-padding-inline, var(--fr-space-5));
}

.edge-skeleton-line {
  display: block;
  height: 12px;
  width: 72%;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-line);
  animation: edge-skeleton-pulse 1.4s var(--fr-ease-in-out) infinite;
}

.edge-skeleton-line.is-wide {
  width: 92%;
}

.edge-skeleton-line.is-short {
  width: 48%;
}

@keyframes edge-skeleton-pulse {
  0%, 100% {
    opacity: 0.55;
  }
  50% {
    opacity: 1;
  }
}

/* 单层平铺概览行（运行环境 / 本地存储），仅以 1px 发丝线分隔 */
.edge-overview-row {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: var(--fr-space-4) var(--fr-card-padding-inline, var(--fr-space-5));
  box-sizing: border-box;
  min-width: 0;
}

.edge-overview-row + .edge-overview-row::before {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  height: 1px;
  background: var(--fr-color-line);
  pointer-events: none;
}

.edge-row-main {
  display: flex;
  align-items: center;
  gap: var(--fr-space-3);
  min-width: 0;
}

.edge-row-main.is-storage {
  align-items: flex-start;
}

.edge-row-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 34px;
  height: 34px;
  border-radius: var(--fr-radius-sm);
  flex: none;
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
}

.edge-row-icon svg {
  width: 17px;
  height: 17px;
}

.edge-row-icon.is-gpu {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.edge-row-icon.is-cpu,
.edge-row-icon.is-info {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.edge-row-copy {
  display: flex;
  flex-direction: column;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
}

.edge-row-title-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  min-width: 0;
}

.edge-row-title {
  margin: 0;
  font-size: var(--fr-text-base);
  font-weight: 600;
  line-height: 1.45;
  color: var(--fr-color-ink);
}

.edge-verdict-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: var(--fr-radius-full);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
}

.edge-verdict-pill.is-gpu {
  border-color: color-mix(in srgb, var(--fr-success) 30%, var(--fr-color-line));
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.edge-verdict-pill.is-cpu {
  border-color: color-mix(in srgb, var(--fr-info) 30%, var(--fr-color-line));
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.edge-status-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--fr-radius-full);
  flex: none;
  background: var(--fr-color-muted);
}

.edge-status-dot.is-gpu {
  background: var(--fr-success-indicator);
  box-shadow: var(--fr-success-indicator-ring);
}

.edge-status-dot.is-cpu {
  background: var(--fr-info);
}

.edge-hw-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px 6px;
  font-size: var(--fr-text-sm);
  line-height: 1.5;
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
}

.edge-fact-item {
  display: inline-flex;
  align-items: center;
}

.edge-fact-item + .edge-fact-item::before {
  content: '·';
  margin-inline-end: 6px;
  color: var(--fr-color-line-strong);
}

.edge-row-actions {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-action-gap);
  flex: none;
  margin-inline-start: auto;
}

/* 归属「运行环境」行的展开触发器与内联硬件规格矩阵 */
.edge-hw-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 10px;
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-control-radius, var(--fr-radius-sm));
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-family: inherit;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  user-select: none;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.edge-hw-toggle:hover {
  background: var(--fr-color-surface-hover);
  border-color: var(--fr-color-line-strong);
}

.edge-hw-toggle[aria-expanded="true"] {
  background: var(--fr-nav-picked, var(--fr-color-surface-hover));
  border-color: var(--fr-color-line-strong);
}

.edge-hw-toggle:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.edge-hw-chevron {
  width: 14px;
  height: 14px;
  flex: none;
  color: var(--fr-color-muted);
  transition: transform var(--fr-duration-instant) var(--fr-ease-out);
}

.edge-hw-chevron.is-open {
  transform: rotate(90deg);
}

.edge-hw-drawer {
  margin-top: var(--fr-space-3);
  padding-top: var(--fr-space-3);
  border-top: 1px solid var(--fr-color-line);
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  min-width: 0;
}

.edge-hw-drawer[hidden] {
  display: none;
}

.edge-hardware-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  column-gap: var(--fr-space-5);
  row-gap: 0;
  min-width: 0;
}

.edge-hw-chip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  min-height: 34px;
  padding: 6px 0;
  box-sizing: border-box;
  min-width: 0;
}

.edge-hw-chip:nth-child(-n + 4) {
  border-bottom: 1px solid var(--fr-border-subtle, var(--fr-color-line));
}

.edge-hw-chip-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.edge-hw-chip-icon {
  width: 13px;
  height: 13px;
  flex: none;
  color: var(--fr-color-muted);
}

.edge-hw-chip.is-ready .edge-hw-chip-icon {
  color: var(--fr-success);
}

.edge-hw-label {
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.edge-hw-value {
  font-size: var(--fr-text-sm);
  font-weight: 500;
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.edge-hw-chip.is-ready .edge-hw-value {
  color: var(--fr-color-ink);
}

.edge-hw-drawer-footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
}

/* 本地存储行：配额条与图例 */
.edge-storage-summary {
  font-size: var(--fr-text-sm);
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}

.edge-quota-bar {
  display: flex;
  gap: 2px;
  height: 6px;
  width: 100%;
  margin-top: 2px;
  border-radius: var(--fr-radius-full);
  overflow: hidden;
  background: var(--fr-color-line);
}

.edge-quota-segment {
  height: 100%;
  min-width: 4px;
}

.edge-quota-segment[data-engine-segment="local-translation"],
.edge-legend-dot[data-engine-dot="local-translation"] {
  background: var(--fr-color-brand);
}

.edge-quota-segment[data-engine-segment="local-ocr"],
.edge-legend-dot[data-engine-dot="local-ocr"] {
  background: var(--fr-info);
}

.edge-quota-segment[data-engine-segment="local-tts"],
.edge-legend-dot[data-engine-dot="local-tts"] {
  background: var(--fr-success);
}

.edge-quota-segment[data-engine-segment="local-asr"],
.edge-legend-dot[data-engine-dot="local-asr"] {
  background: var(--fr-warning);
}

.edge-storage-meta {
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-1);
  margin-top: 2px;
}

.edge-quota-legend {
  display: flex;
  flex-wrap: wrap;
  gap: var(--fr-space-1) var(--fr-space-3);
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  line-height: 1.4;
}

.edge-legend-item {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-1);
}

.edge-legend-item strong {
  color: var(--fr-color-ink);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.edge-legend-dot {
  width: 7px;
  height: 7px;
  border-radius: var(--fr-radius-full);
  display: inline-block;
  flex: none;
}

.edge-clear-controls {
  flex-wrap: wrap;
}

.edge-clear-controls :deep(.el-button + .el-button),
.edge-model-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.edge-count-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 1.4;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

/* 模型清单分组：筛选栏 + 平铺无套娃模型行 */
.edge-filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-space-2);
  padding: var(--fr-space-3) var(--fr-card-padding-inline, var(--fr-space-5));
  border-bottom: 1px solid var(--fr-color-line);
}

.edge-filter-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: var(--fr-radius-full);
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-muted);
  font-family: inherit;
  font-size: var(--fr-text-sm);
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  transition:
    background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    border-color var(--fr-duration-micro, 90ms) var(--fr-ease-out),
    color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.edge-filter-pill:hover {
  background: var(--fr-color-surface-hover);
  color: var(--fr-color-ink);
  border-color: var(--fr-color-line-strong);
}

.edge-filter-pill.is-active {
  background: var(--fr-color-brand-soft);
  border-color: var(--fr-color-brand-border);
  color: var(--fr-color-brand-on-soft);
  font-weight: 500;
}

.edge-filter-pill:focus-visible {
  outline: var(--fr-focus-width) solid var(--fr-focus-color);
  outline-offset: 2px;
}

.edge-filter-icon {
  width: 14px;
  height: 14px;
  flex: none;
}

.edge-filter-count {
  font-size: var(--fr-text-xs);
  font-variant-numeric: tabular-nums;
  opacity: 0.8;
}

.edge-inventory-empty {
  padding: var(--fr-space-5) var(--fr-card-padding-inline, var(--fr-space-5));
}

.edge-inventory-groups {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.edge-engine-group {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.edge-engine-group + .edge-engine-group {
  border-top: 1px solid var(--fr-color-line);
}

.edge-engine-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--fr-space-2);
  padding: var(--fr-space-3) var(--fr-card-padding-inline, var(--fr-space-5)) var(--fr-space-2);
}

.edge-engine-title {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-2);
  margin: 0;
  font-size: var(--fr-text-sm);
  font-weight: 600;
  line-height: 1.4;
  color: var(--fr-color-muted);
  min-width: 0;
}

.edge-engine-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: var(--fr-radius-xs);
  flex: none;
}

.edge-engine-icon svg {
  width: 13px;
  height: 13px;
}

.edge-engine-icon[data-engine-icon="local-translation"] {
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}

.edge-engine-icon[data-engine-icon="local-ocr"] {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.edge-engine-icon[data-engine-icon="local-tts"] {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.edge-engine-icon[data-engine-icon="local-asr"] {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.edge-engine-count {
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 1.4;
  color: var(--fr-color-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}

.edge-model-grid {
  list-style: none;
  margin: 0;
  padding: 0 0 var(--fr-space-1);
  display: grid;
  grid-template-columns: minmax(0, 1fr);
}

.edge-model-tile {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--fr-space-3);
  min-height: 54px;
  padding: 10px var(--fr-card-padding-inline, var(--fr-space-5));
  box-sizing: border-box;
  min-width: 0;
  transition: background-color var(--fr-duration-micro, 90ms) var(--fr-ease-out);
}

.edge-model-tile:hover {
  background: var(--fr-nav-hover, var(--fr-color-surface-hover));
}

.edge-model-tile + .edge-model-tile::before {
  content: '';
  position: absolute;
  top: 0;
  right: 0;
  left: 0;
  height: 1px;
  background: var(--fr-color-line);
  pointer-events: none;
}

.edge-model-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--fr-radius-sm);
  flex: none;
}

.edge-model-icon svg {
  width: 16px;
  height: 16px;
}

.edge-model-icon[data-icon-kind="llm"],
.edge-model-icon[data-icon-kind="translate"] {
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-strong);
}

.edge-model-icon[data-icon-kind="ocr"] {
  background: var(--fr-info-soft);
  color: var(--fr-info);
}

.edge-model-icon[data-icon-kind="tts"] {
  background: var(--fr-success-soft);
  color: var(--fr-success);
}

.edge-model-icon[data-icon-kind="asr"] {
  background: var(--fr-warning-soft);
  color: var(--fr-warning);
}

.edge-tile-body {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1 1 auto;
  min-width: 0;
}

.edge-tile-primary {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--fr-space-2);
  min-width: 0;
}

.edge-tile-name {
  font-size: var(--fr-text-base);
  font-weight: 500;
  line-height: 1.4;
  color: var(--fr-color-ink);
  overflow-wrap: anywhere;
}

.edge-model-stats {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--fr-space-1) var(--fr-space-3);
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  font-family: var(--fr-font-mono);
  font-variant-numeric: tabular-nums;
  line-height: 1.4;
}

.edge-progress-track {
  height: 4px;
  max-width: 320px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-line);
  overflow: hidden;
  margin-top: 2px;
}

.edge-progress-fill {
  height: 100%;
  border-radius: var(--fr-radius-full);
  background: var(--fr-color-brand);
}

.edge-tile-trailing {
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-3);
  flex: none;
  margin-inline-start: auto;
}

.edge-tile-metric {
  font-size: var(--fr-text-xs);
  font-family: var(--fr-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--fr-color-muted);
  line-height: 1.4;
  white-space: nowrap;
  min-width: 60px;
  text-align: end;
}

.edge-phase-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: var(--fr-text-xs);
  font-weight: 500;
  line-height: 1.4;
  white-space: nowrap;
  color: var(--fr-color-muted);
}

.edge-phase-dot {
  width: 6px;
  height: 6px;
  border-radius: var(--fr-radius-full);
  flex: none;
  background: var(--fr-color-line-strong);
}

.edge-phase-pill[data-phase="ready"] {
  color: var(--fr-success);
}

.edge-phase-pill[data-phase="ready"] .edge-phase-dot {
  background: var(--fr-success-indicator);
}

.edge-phase-pill[data-phase="downloading"],
.edge-phase-pill[data-phase="verifying"],
.edge-phase-pill[data-phase="queued"] {
  color: var(--fr-info);
}

.edge-phase-pill[data-phase="downloading"] .edge-phase-dot,
.edge-phase-pill[data-phase="verifying"] .edge-phase-dot,
.edge-phase-pill[data-phase="queued"] .edge-phase-dot {
  background: var(--fr-info);
}

.edge-phase-pill[data-phase="paused"] {
  color: var(--fr-warning);
}

.edge-phase-pill[data-phase="paused"] .edge-phase-dot {
  background: var(--fr-warning);
}

.edge-phase-pill[data-phase="error"] {
  color: var(--fr-danger);
}

.edge-phase-pill[data-phase="error"] .edge-phase-dot {
  background: var(--fr-danger);
}

.edge-ondemand-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 9px;
  border-radius: var(--fr-radius-full);
  background: var(--fr-info-soft);
  color: var(--fr-info);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.edge-ondemand-icon {
  width: 12px;
  height: 12px;
  flex: none;
}

.edge-model-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.edge-model-actions :deep(.edge-tile-btn.el-button) {
  min-height: 28px;
  height: 28px;
  padding: 0 10px;
  border-radius: var(--fr-radius-sm);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  border: 1px solid var(--fr-color-line);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  box-shadow: none;
}

.edge-model-actions :deep(.edge-tile-btn.is-download.el-button:not(.is-disabled):hover) {
  background: var(--fr-color-brand-soft);
  border-color: var(--fr-color-brand-border);
  color: var(--fr-color-brand-on-soft);
}

.edge-model-actions :deep(.edge-tile-btn.is-remove.el-button) {
  background: transparent;
  color: var(--fr-color-muted);
}

.edge-model-actions :deep(.edge-tile-btn.is-remove.el-button:not(.is-disabled):hover) {
  background: var(--fr-danger-soft);
  border-color: color-mix(in srgb, var(--fr-danger) 35%, var(--fr-color-line));
  color: var(--fr-danger);
}

.edge-muted-note {
  margin: 0;
  font-size: var(--fr-text-xs);
  color: var(--fr-color-muted);
  line-height: 1.5;
}

@media (max-width: 840px) {
  .edge-hardware-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .edge-hw-chip:nth-child(-n + 4) {
    border-bottom: 0;
  }

  .edge-hw-chip:nth-child(-n + 6) {
    border-bottom: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  }
}

@media (max-width: 640px) {
  .edge-row-main {
    flex-wrap: wrap;
    align-items: flex-start;
  }

  .edge-row-actions {
    width: 100%;
    justify-content: flex-end;
    margin-inline-start: 0;
  }

  .edge-model-tile {
    flex-wrap: wrap;
    align-items: flex-start;
  }

  .edge-tile-trailing {
    width: 100%;
    justify-content: space-between;
    margin-inline-start: 0;
    padding-inline-start: 44px;
    box-sizing: border-box;
  }

  .edge-tile-metric {
    min-width: 0;
    text-align: start;
  }
}

@media (max-width: 480px) {
  .edge-hardware-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .edge-hw-chip:nth-child(-n + 6) {
    border-bottom: 0;
  }

  .edge-hw-chip:not(:last-child) {
    border-bottom: 1px solid var(--fr-border-subtle, var(--fr-color-line));
  }

  .edge-tile-trailing {
    padding-inline-start: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .edge-hw-toggle,
  .edge-hw-chevron,
  .edge-filter-pill,
  .edge-model-tile {
    transition: none;
  }

  .edge-skeleton-line {
    animation: none;
  }
}

:global(:root[data-reduced-motion="true"]) .edge-hw-toggle,
:global(:root[data-reduced-motion="true"]) .edge-hw-chevron,
:global(:root[data-reduced-motion="true"]) .edge-filter-pill,
:global(:root[data-reduced-motion="true"]) .edge-model-tile {
  transition: none;
}

:global(:root[data-reduced-motion="true"]) .edge-skeleton-line {
  animation: none;
}

@media (forced-colors: active) {
  .edge-hw-toggle,
  .edge-filter-pill {
    border: 1px solid ButtonText;
    forced-color-adjust: auto;
  }

  .edge-hw-toggle:focus-visible,
  .edge-filter-pill:focus-visible {
    outline: 2px solid Highlight;
  }

  .edge-overview-row + .edge-overview-row::before,
  .edge-model-tile + .edge-model-tile::before {
    background: CanvasText;
  }
}

@media (any-pointer: coarse) {
  .edge-hw-toggle,
  .edge-filter-pill {
    min-height: 44px;
    padding-inline: 14px;
  }
}
</style>
