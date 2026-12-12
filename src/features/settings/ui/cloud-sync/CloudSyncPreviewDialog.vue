<!--
@file src/features/settings/ui/cloud-sync/CloudSyncPreviewDialog.vue
文件职责：提供清晰的两步配置差异预览、方向选择（恢复云端/保存本机/智能合并）与逐项冲突合并确认弹窗。
主要内容：展示本次同步账号与范围标签、学习数据变更概览、端到端升级或旧敏感备份提示、分类徽标（连接与凭据/常规与外观）、已脱敏标记、全部/仅冲突筛选切换、批量选择本机或云端以及分页查看，支持桌面与 390px 窄屏。
模块边界：只消费后台脱敏后的 DriveSyncPreview 与本地合并选择映射，所有方向变更、条目选择、换号、取消与提交动作通过事件交由 RemoteConfigSync 执行。
-->
<template>
  <el-dialog
    class="drive-dialog fluentread-cloud-sync-dialog"
    :model-value="visible"
    :title="t('settings.drive.previewTitle')"
    width="min(820px, calc(100vw - 24px))"
    :close-on-click-modal="!busy"
    :close-on-press-escape="!busy"
    :show-close="!busy"
    :before-close="handleBeforeClose"
    destroy-on-close
    @update:model-value="emit('update:visible', $event)"
    @closed="emit('closed')"
  >
    <template v-if="preview">
      <div class="drive-account-bar">
        <el-icon class="drive-account-icon"><User /></el-icon>
        <p>{{ preview.account.email ? t('settings.drive.account', {email: preview.account.email}) : t('settings.cloud.selectedAccount') }}</p>
        <span
          class="cloud-preview-scope"
          role="status"
          data-testid="cloud-preview-scope"
          :title="t(preview.includeSensitive ? 'settings.cloud.previewSensitive' : 'settings.cloud.preserveLocal')"
          :aria-label="`${t(preview.includeSensitive ? 'settings.cloud.scopeSensitive' : 'settings.cloud.scopeSettings')}：${t(preview.includeSensitive ? 'settings.cloud.previewSensitive' : 'settings.cloud.preserveLocal')}`"
        >
          <strong>{{ t(preview.includeSensitive ? 'settings.cloud.scopeSensitive' : 'settings.cloud.scopeSettings') }}</strong>
        </span>
        <el-button
          v-if="allowSwitchAccount"
          link
          :loading="switchingAccount"
          :disabled="busy"
          :data-testid="`${kind}-switch-account`"
          @click="emit('switchAccount')"
        >
          {{ t(kind === 'google-drive' ? 'settings.drive.switchAccount' : 'settings.cloud.changeAccount') }}
        </el-button>
      </div>

      <el-alert
        v-if="preview.keyMode === 'custom' && preview.remoteKeyMode === 'app'"
        :title="t('settings.cloud.e2ee.upgradeNotice')"
        type="info"
        :closable="false"
        show-icon
        class="drive-error drive-preview-notice"
        data-testid="cloud-e2ee-upgrade-notice"
      />
      <el-alert
        v-if="preview.remoteIncludesSensitive && !preview.includeSensitive"
        :title="t('settings.cloud.legacySensitive')"
        type="warning"
        :closable="false"
        show-icon
        class="drive-error drive-preview-notice"
        data-testid="cloud-legacy-sensitive"
      />
      <el-alert
        v-else-if="preview.hasRemote && preview.includeSensitive && !preview.remoteIncludesSensitive"
        :title="t('settings.cloud.remoteSettingsOnly')"
        type="info"
        :closable="false"
        show-icon
        class="drive-error drive-preview-notice"
      />
      <el-alert
        v-if="error"
        :title="error"
        :type="uploadUnverified ? 'warning' : 'error'"
        :closable="false"
        show-icon
        class="drive-error drive-preview-notice"
      />
      <el-alert
        v-if="preview.canUpload === false"
        :title="t('settings.cloud.restoreOnly')"
        type="warning"
        :closable="false"
        show-icon
        class="drive-error drive-preview-notice"
        :data-testid="`${kind}-restore-only`"
      />
      <el-alert
        v-else-if="preview.requiresExclusiveAccess"
        :title="t('settings.webdav.concurrentWarning')"
        type="warning"
        :closable="false"
        show-icon
        class="drive-error drive-preview-notice"
        data-testid="webdav-sync-compatibility"
      />

      <div v-if="activeLearningSummaryItems.length" class="cloud-learning-preview" data-testid="cloud-learning-preview">
        <strong>{{ t('settings.cloud.learning.previewTitle') }}</strong>
        <ul>
          <li v-for="item in activeLearningSummaryItems" :key="item.key" :data-testid="`cloud-learning-diff-${item.key}`">
            <span>{{ item.label }}</span>
            <span>{{ item.summary }}</span>
          </li>
        </ul>
      </div>

      <ol v-if="preview.hasRemote && !identical && preview.canUpload !== false" class="drive-steps" :aria-label="t('settings.drive.stepsLabel')">
        <li :class="{'is-current': step === 'choose'}" :aria-current="step === 'choose' ? 'step' : undefined">
          <span>1</span>{{ t('settings.drive.chooseStep') }}
        </li>
        <li :class="{'is-current': step === 'review'}" :aria-current="step === 'review' ? 'step' : undefined">
          <span>2</span>{{ t('settings.drive.reviewStep') }}
        </li>
      </ol>

      <div v-if="!preview.hasRemote || identical" class="drive-summary drive-summary-positive">
        <el-icon><CircleCheck /></el-icon>
        <div>
          <h3>{{ t(identical ? 'settings.drive.identicalTitle' : 'settings.cloud.firstTitle') }}</h3>
          <p>{{ t(identical ? 'settings.drive.identicalDescription' : 'settings.drive.firstDescription') }}</p>
        </div>
      </div>

      <template v-else-if="step === 'choose'">
        <div class="drive-intent-heading">
          <h3>{{ t('settings.drive.chooseTitle') }}</h3>
          <p>{{ t(preview.canUpload === false ? 'settings.cloud.downloadDescription' : preview.hasBaseline ? 'settings.drive.returningDescription' : 'settings.drive.firstRestoreDescription') }}</p>
        </div>
        <div class="drive-operation-list" role="radiogroup" :aria-label="t('settings.drive.chooseStep')">
          <label
            v-for="operation in (['download', 'upload'] as const)"
            :key="operation"
            class="drive-operation"
            :class="{'is-selected': direction === operation, 'is-disabled': busy || (operation === 'upload' && preview.canUpload === false)}"
          >
            <input
              type="radio"
              name="drive-operation"
              :value="operation"
              :checked="direction === operation"
              :disabled="busy || (operation === 'upload' && preview.canUpload === false)"
              :data-testid="`${kind}-direction-${operation}`"
              @change="emit('update:direction', operation)"
            />
            <span>
              <strong>{{ t(`settings.drive.${operation}Title`) }}</strong>
              <span>{{ t(operation === 'download' ? 'settings.cloud.downloadDescription' : 'settings.cloud.uploadDescription') }}</span>
            </span>
          </label>
        </div>
        <button
          v-if="preview.canUpload !== false"
          type="button"
          class="cloud-merge-card"
          :disabled="busy"
          :data-testid="`${kind}-direction-merge`"
          @click="emit('selectMerge')"
        >
          <span class="cloud-merge-card-copy">
            <strong><el-icon><Switch /></el-icon>{{ t('settings.cloudHub.preview.mergeCardTitle') }}</strong>
            <span>{{ t('settings.cloudHub.preview.mergeCardDescription') }}</span>
          </span>
          <el-icon aria-hidden="true"><ArrowRight /></el-icon>
        </button>
      </template>

      <template v-else>
        <div class="drive-review-title">
          <span class="drive-review-icon">
            <el-icon><component :is="direction === 'merge' ? Switch : direction === 'download' ? Download : Upload" /></el-icon>
          </span>
          <div>
            <h3>{{ t(direction === 'merge' ? 'settings.drive.mergeReviewTitle' : `settings.drive.${direction}Title`) }}</h3>
            <p class="drive-review-meta">
              <span v-if="direction !== 'merge'" class="drive-review-route">
                {{ t(direction === 'download' ? 'settings.drive.cloudLabel' : 'settings.drive.deviceLabel') }}
                <el-icon aria-hidden="true"><ArrowRight /></el-icon>
                {{ t(direction === 'download' ? 'settings.drive.deviceLabel' : 'settings.drive.cloudLabel') }}
              </span>
              <span>{{ t('settings.drive.differenceCount', {count: preview.changes.length}) }}</span>
            </p>
          </div>
        </div>
        <p class="drive-impact">{{ directionHint }}</p>

        <div v-if="direction === 'merge' && conflictRows.length" class="drive-review-heading">
          <div>
            <h3>{{ t('settings.drive.reviewConflicts') }}</h3>
            <p>{{ t('settings.drive.remaining', {count: unresolved}) }}</p>
          </div>
          <div class="drive-bulk-actions">
            <el-button size="small" :disabled="busy" @click="emit('chooseAll', 'local')">{{ t('settings.drive.keepAllLocal') }}</el-button>
            <el-button size="small" :disabled="busy" @click="emit('chooseAll', 'remote')">{{ t('settings.drive.keepAllRemote') }}</el-button>
          </div>
        </div>
        <p v-else-if="direction === 'merge'" class="drive-merge-ready">
          <el-icon><CircleCheck /></el-icon>{{ t('settings.drive.mergeReady') }}
        </p>

        <div v-if="direction === 'merge' && rows.length > 0 && conflictRows.length > 0 && automaticRows.length > 0" class="cloud-preview-toolbar" data-testid="cloud-preview-filter">
          <div class="seg" role="radiogroup" :aria-label="t('settings.drive.reviewStep')">
            <button
              type="button"
              role="radio"
              class="seg-btn"
              :class="{'is-active': filterMode === 'all'}"
              :aria-checked="filterMode === 'all'"
              data-testid="cloud-preview-filter-all"
              @click="setFilter('all')"
            >
              {{ t('settings.cloudHub.preview.filterAll', {count: rows.length}) }}
            </button>
            <button
              type="button"
              role="radio"
              class="seg-btn"
              :class="{'is-active': filterMode === 'conflicts'}"
              :aria-checked="filterMode === 'conflicts'"
              data-testid="cloud-preview-filter-conflicts"
              @click="setFilter('conflicts')"
            >
              {{ t('settings.cloudHub.preview.filterConflicts', {count: conflictRows.length}) }}
            </button>
          </div>
        </div>

        <button
          v-if="direction !== 'merge' && activeRows.length"
          type="button"
          class="drive-details-toggle"
          :aria-expanded="detailsVisible"
          @click="toggleDetails"
        >
          <span>{{ t(detailsVisible ? 'settings.drive.hideDetails' : 'settings.drive.showDetails', {count: preview.changes.length}) }}</span>
          <el-icon><component :is="detailsVisible ? ArrowUp : ArrowDown" /></el-icon>
        </button>
        <button
          v-else-if="automaticRows.length"
          type="button"
          class="drive-details-toggle"
          :aria-expanded="automaticVisible"
          @click="toggleAutomatic"
        >
          <span>{{ t(automaticVisible ? 'settings.drive.hideAutomatic' : 'settings.drive.showAutomatic', {count: automaticCount}) }}</span>
          <el-icon><component :is="automaticVisible ? ArrowUp : ArrowDown" /></el-icon>
        </button>

        <template v-if="activeRows.length > 0 && (direction === 'merge' || detailsVisible)">
          <p v-if="hasMaskedRows" class="drive-private-hint">{{ t('settings.drive.privateHint') }}</p>
          <div class="drive-differences" :data-testid="`${kind}-differences`">
            <article
              v-for="row in visibleRows"
              :key="row.id"
              class="drive-change"
              :class="{'is-compact': direction !== 'merge'}"
              :data-change-id="row.id"
            >
              <div class="drive-change-heading">
                <div class="drive-change-title-wrap">
                  <strong>{{ row.label === '私密或自定义设置' ? t('settings.drive.otherSettings') : translateLegacy(row.label) }}</strong>
                  <span class="drive-change-group-pill" :class="{'is-sensitive': isConnectionRow(row)}">
                    {{ t(isConnectionRow(row) ? 'settings.cloudHub.preview.groupSensitive' : 'settings.cloudHub.preview.groupGeneral') }}
                  </span>
                  <span v-if="isMaskedRow(row)" class="drive-change-group-pill is-sensitive">
                    {{ t('settings.cloudHub.preview.maskedBadge') }}
                  </span>
                </div>
                <span v-if="direction === 'merge'" :class="{'is-pending': !rowChoice(row)}">
                  {{ t(rowChoice(row) ? (rowChoice(row) === 'local' ? 'settings.drive.localSelected' : 'settings.drive.remoteSelected') : 'settings.drive.needsChoice') }}
                </span>
              </div>
              <p v-if="row.changes.some(change => change.details?.length)" class="drive-change-details">
                {{ [...new Set(row.changes.flatMap(change => change.details ?? []))].map(key => t(key)).join(' · ') }}
              </p>
              <div
                v-if="direction === 'merge'"
                class="drive-values"
                role="radiogroup"
                :aria-label="t('settings.drive.choice', {label: row.label === '私密或自定义设置' ? t('settings.drive.otherSettings') : translateLegacy(row.label)})"
              >
                <label v-for="source in (['local', 'remote'] as const)" :key="source" class="drive-value" :class="{'is-selected': rowChoice(row) === source}">
                  <input
                    type="radio"
                    :name="`drive-choice-${row.id}`"
                    :checked="rowChoice(row) === source"
                    :disabled="busy"
                    :value="source"
                    @change="emit('chooseRow', row, source)"
                  />
                  <span>
                    <strong>{{ t(source === 'local' ? 'settings.drive.deviceLabel' : 'settings.drive.cloudLabel') }}</strong>
                    <span>{{ rowValue(row, source) }}</span>
                  </span>
                </label>
              </div>
              <p v-else class="drive-change-flow">
                <template v-if="row.changes.length === 1">
                  <span class="drive-change-from">
                    <small>{{ t(direction === 'upload' ? 'settings.drive.cloudLabel' : 'settings.drive.deviceLabel') }}</small>
                    {{ rowValue(row, direction === 'upload' ? 'remote' : 'local') }}
                  </span>
                  <el-icon aria-hidden="true"><ArrowRight /></el-icon>
                  <span class="drive-change-to">
                    <small>{{ t(direction === 'upload' ? 'settings.drive.deviceLabel' : 'settings.drive.cloudLabel') }}</small>
                    {{ rowValue(row, direction === 'upload' ? 'local' : 'remote') }}
                  </span>
                </template>
                <span v-else class="drive-change-to">{{ rowValue(row, 'local') }}</span>
              </p>
            </article>
          </div>
          <el-pagination v-if="activeRows.length > 20" v-model:current-page="page" :page-size="20" :total="activeRows.length" layout="prev, pager, next" />
        </template>
      </template>
    </template>

    <template #footer>
      <p v-if="step === 'review' && direction === 'merge' && unresolved" class="drive-footer-hint" role="status">
        {{ t('settings.drive.remaining', {count: unresolved}) }}
      </p>
      <div class="drive-footer-row">
        <el-button
          v-if="step === 'review' && preview?.hasRemote && !identical && preview.canUpload !== false"
          link
          :disabled="busy"
          :data-testid="`${kind}-back`"
          @click="emit('backToChoose')"
        >
          <el-icon><ArrowLeft /></el-icon>{{ t('settings.drive.back') }}
        </el-button>
        <div class="drive-footer-actions">
          <el-button :disabled="busy" @click="emit('cancel')">{{ t('settings.drive.cancelSync') }}</el-button>
          <el-button
            v-if="step === 'choose'"
            type="primary"
            :disabled="busy || !direction"
            :data-testid="`${kind}-continue`"
            @click="emit('continueToReview')"
          >
            {{ t('settings.drive.continue') }}
          </el-button>
          <el-button
            v-else
            type="primary"
            :loading="busy && !switchingAccount"
            :disabled="busy || !canCommit"
            :data-testid="`${kind}-confirm`"
            @click="emit('commit')"
          >
            {{ commitLabel }}
          </el-button>
        </div>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import {computed, ref, watch} from 'vue';
import {ElAlert, ElIcon, ElPagination} from 'element-plus';
import {ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CircleCheck, Download, Switch, Upload, User} from '@element-plus/icons-vue';
import 'element-plus/es/components/alert/style/css';
import 'element-plus/es/components/pagination/style/css';
import {useUiI18n} from '@/src/ui/i18n';
import type {CloudSyncProviderId} from '@/src/core/config/cloudSync';
import type {DriveChoice} from '@/src/core/config/driveSync';
import type {DriveSyncDirection, DriveSyncPreview} from '@/src/services/config/remoteConfigSync';
import {driveRowChoice, groupDrivePreviewChanges, localizeDrivePreviewLanguage, unresolvedDriveChanges, type DrivePreviewRow} from '../../model/googleDrivePreview';

const props = defineProps<{
  visible: boolean;
  kind: CloudSyncProviderId;
  provider: string;
  allowSwitchAccount: boolean;
  busy: boolean;
  switchingAccount: boolean;
  error: string;
  uploadUnverified: boolean;
  preview: DriveSyncPreview | null;
  direction: DriveSyncDirection | '';
  step: 'choose' | 'review';
  choices: Record<string, string>;
  identical: boolean;
}>();

const emit = defineEmits<{
  'update:visible': [value: boolean];
  'update:direction': [value: DriveSyncDirection];
  selectMerge: [];
  backToChoose: [];
  continueToReview: [];
  chooseRow: [row: DrivePreviewRow, choice: DriveChoice];
  chooseAll: [choice: DriveChoice];
  switchAccount: [];
  commit: [];
  cancel: [];
  closed: [];
}>();

const {t: baseT, translateLegacy, language} = useUiI18n();
function t(key: string, params?: Record<string, string | number>) {
  return baseT(key, {...params, provider: props.provider});
}

const page = ref(1);
const detailsVisible = ref(true);
const automaticVisible = ref(true);
const filterMode = ref<'all' | 'conflicts'>('all');

watch(() => [props.direction, props.preview?.id], () => {
  page.value = 1;
  detailsVisible.value = true;
  automaticVisible.value = true;
  filterMode.value = 'all';
});

const rows = computed(() => groupDrivePreviewChanges(props.preview?.changes ?? []));
const conflictRows = computed(() => rows.value.filter(row => !row.recommended));
const automaticRows = computed(() => rows.value.filter(row => row.recommended));
const automaticCount = computed(() => automaticRows.value.reduce((count, row) => count + row.changes.length, 0));
const activeRows = computed(() => {
  if (props.direction !== 'merge') return rows.value;
  if (filterMode.value === 'conflicts') return conflictRows.value;
  return [...conflictRows.value, ...(automaticVisible.value ? automaticRows.value : [])];
});
const visibleRows = computed(() => activeRows.value.slice((page.value - 1) * 20, page.value * 20));
const hasMaskedRows = computed(() => activeRows.value.some(row => row.changes.some(change => change.sensitive)));
const unresolved = computed(() => props.preview ? unresolvedDriveChanges(props.preview, props.choices) : 0);

const activeLearningSummaryItems = computed(() => {
  const summary = props.preview?.learningSummary;
  if (!summary) return [];
  const entries = [
    {key: 'vocabulary', label: t('settings.cloud.learning.vocabulary'), item: summary.vocabulary},
    {key: 'corrections', label: t('settings.cloud.learning.corrections'), item: summary.personalCorrections},
    {key: 'materials', label: t('settings.cloud.learning.materials'), item: summary.readingMaterials},
  ];
  return entries.filter(entry => entry.item.enabled).map(({key, label, item}) => {
    let summaryText: string;
    if (!item.hasChanges) {
      summaryText = t('settings.cloud.learning.noChanges', {count: item.localCount});
    } else if (props.direction === 'upload') {
      summaryText = item.addedFromRemote > 0
        ? t('settings.cloud.learning.diffUploadReplace', {
          local: item.localCount,
          remote: item.remoteCount,
          remoteOnly: item.addedFromRemote,
        })
        : t('settings.cloud.learning.diffUpload', {
          local: item.localCount,
          remote: item.remoteCount,
          added: item.addedToRemote,
          updated: item.updatedToRemote,
        });
    } else if (props.direction === 'download') {
      summaryText = t('settings.cloud.learning.diffSummary', {
        local: item.localCount,
        remote: item.remoteCount,
        added: item.addedFromRemote,
        updated: item.updatedFromRemote,
      });
    } else {
      summaryText = t('settings.cloud.learning.diffMerge', {
        local: item.localCount,
        remote: item.remoteCount,
        pullAdded: item.addedFromRemote,
        pullUpdated: item.updatedFromRemote,
        pushAdded: item.addedToRemote,
        pushUpdated: item.updatedToRemote,
      });
    }
    return {key, label, summary: summaryText};
  });
});

const directionHint = computed(() => {
  if (props.direction === 'merge' && !props.preview?.hasBaseline) return t('settings.drive.firstMergeDescription');
  if (props.direction === 'download') return t('settings.cloud.downloadDescription');
  if (props.direction === 'upload') return t('settings.cloud.uploadDescription');
  if (props.direction === 'merge') return t('settings.drive.mergeDescription');
  return '';
});

const commitLabel = computed(() => t(
  props.identical
    ? 'settings.drive.finishSync'
    : props.direction
      ? `settings.drive.${props.direction}Action`
      : 'settings.drive.chooseAction',
));

const canCommit = computed(() => Boolean(
  props.preview
  && props.direction
  && (props.preview.canUpload !== false || props.direction === 'download')
  && (props.direction !== 'merge' || unresolved.value === 0),
));

function isConnectionRow(row: DrivePreviewRow) {
  return row.changes.some(change => Boolean(change.details?.length) || change.label === '翻译连接与凭据（整组）');
}

function isMaskedRow(row: DrivePreviewRow) {
  return row.changes.some(change => change.sensitive);
}

function previewValueLabel(value: string) {
  if (value === '开启') return t('settings.drive.enabled');
  if (value === '关闭') return t('settings.drive.disabled');
  return translateLegacy(localizeDrivePreviewLanguage(value, language.value));
}

function rowValue(row: DrivePreviewRow, source: DriveChoice) {
  return row.changes.length === 1
    ? previewValueLabel(row.changes[0][source])
    : t('settings.drive.groupedContent', {count: row.changes.length});
}

function rowChoice(row: DrivePreviewRow) {
  return driveRowChoice(row, props.choices);
}

function toggleDetails() {
  detailsVisible.value = !detailsVisible.value;
  page.value = 1;
}

function toggleAutomatic() {
  automaticVisible.value = !automaticVisible.value;
  filterMode.value = automaticVisible.value ? 'all' : 'conflicts';
  page.value = 1;
}

function setFilter(mode: 'all' | 'conflicts') {
  filterMode.value = mode;
  automaticVisible.value = mode === 'all';
  page.value = 1;
}

function handleBeforeClose() {
  emit('cancel');
}
</script>
