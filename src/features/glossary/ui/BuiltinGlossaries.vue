<!--
 * @file src/features/glossary/ui/BuiltinGlossaries.vue
 * 文件职责：在独立的内置词库页签中展示随扩展离线分发的领域起步词库，支持搜索、先看真实词条再一键添加可编辑副本。
 * 主要内容：使用 O(1) 已安装映射和单次容量计算消除重复遍历；用信息提示图标替代长段说明，紧凑卡片以领域图标、语言/条数徽标、单行说明和行内词条示例呈现，并保留独立完整词表预览弹窗。
 * 模块边界：只读取静态目录与父级传入的配置状态，添加与跳转管理通过事件委托给父级队列；不写存储、不联网、不改写总开关。
 -->
<template>
  <section class="fluentread-glossary" data-testid="builtin-glossaries" data-i18n-ignore>
    <div class="builtin-catalog">
      <div class="builtin-header-bar">
        <div class="builtin-title-group">
          <h3 class="builtin-heading">
            <span>{{ t('glossary.builtin.title') }}</span>
            <span class="glossary-count-badge">{{ BUILTIN_GLOSSARIES.length }}</span>
          </h3>
          <GlossaryHelpTip :content="ws('builtinTip')" :label="t('glossary.builtin.help')" />
        </div>
        <div class="glossary-search builtin-catalog-search">
          <UiIcon name="search" :size="15" />
          <input
            v-model="catalogQuery"
            type="search"
            :aria-label="ws('searchBuiltins')"
            :placeholder="ws('searchBuiltins')"
          />
          <button
            v-if="catalogQuery"
            type="button"
            class="glossary-search-clear"
            :aria-label="ws('clearFilter')"
            @click="catalogQuery = ''"
          >
            <UiIcon name="close" :size="14" />
          </button>
        </div>
      </div>

      <p v-if="!enabled" class="glossary-inline-banner glossary-warning builtin-disabled-note" role="note">
        <UiIcon name="info" :size="15" />
        <span>{{ ws('builtinDisabledTip') }}</span>
      </p>

      <div v-if="filteredPresets.length" class="builtin-grid">
        <article
          v-for="preset in filteredPresets"
          :key="preset.id"
          :data-testid="`builtin-${preset.id}`"
          class="builtin-card"
          :class="{'is-installed': installedMap.has(preset.id)}"
        >
          <div class="builtin-card-heading">
            <span class="builtin-icon-badge" aria-hidden="true">
              <UiIcon :name="getBuiltinIconName(preset.id)" :size="17" />
            </span>
            <div class="builtin-card-title-wrap">
              <h4>{{ t(preset.nameKey) }}</h4>
              <div class="builtin-meta-row">
                <span>{{ t('glossary.entryCount', {count: preset.terms.length}) }}</span>
                <span>·</span>
                <span>{{ t(preset.targetLanguage ? 'glossary.builtin.englishChinese' : 'glossary.builtin.allLanguages') }}</span>
              </div>
            </div>
            <span v-if="installedMap.has(preset.id)" class="builtin-added">
              <UiIcon name="check-circle" :size="13" />
              <span>{{ t('glossary.builtin.added') }}</span>
            </span>
          </div>

          <p class="builtin-description">{{ t(preset.descriptionKey) }}</p>

          <div class="builtin-examples">
            <span v-for="[source, target] in preset.terms.slice(0, 2)" :key="source" class="builtin-example-chip">
              <span>{{ source }}</span>
              <span class="builtin-example-arrow" aria-hidden="true">→</span>
              <strong>{{ target || t('glossary.keepOriginal') }}</strong>
            </span>
          </div>

          <div class="glossary-actions builtin-actions">
            <button
              type="button"
              class="glossary-text-button"
              :aria-label="t('glossary.builtin.previewNamed', {name: t(preset.nameKey)})"
              @click="previewId = preset.id; search = ''"
            >
              {{ t('glossary.builtin.preview') }}
            </button>
            <button
              type="button"
              :class="{'builtin-add': !installedMap.has(preset.id)}"
              :disabled="disabled || (!installedMap.has(preset.id) && !capacity.canAddLibraryEntries(preset.terms.length))"
              :aria-label="t(installedMap.has(preset.id) ? 'glossary.builtin.manageNamed' : 'glossary.builtin.addNamed', {name: t(preset.nameKey)})"
              @click="$emit('add', preset.id)"
            >
              <UiIcon :name="installedMap.has(preset.id) ? 'arrow-right' : 'plus'" :size="14" />
              <span>{{ t(installedMap.has(preset.id) ? 'glossary.builtin.manage' : 'glossary.builtin.add') }}</span>
            </button>
          </div>
        </article>
      </div>

      <div v-else class="glossary-card builtin-empty-search">
        <UiIcon name="search" :size="22" />
        <p class="glossary-help">{{ ws('noBuiltinsMatch') }}</p>
        <button type="button" @click="catalogQuery = ''">{{ ws('clearFilter') }}</button>
      </div>
    </div>

    <el-dialog
      :model-value="Boolean(preview)"
      :title="preview ? t(preview.nameKey) : ''"
      width="min(660px, calc(100vw - 28px))"
      @update:model-value="previewId = ''"
    >
      <div v-if="preview" class="fluentread-glossary builtin-preview-body" data-i18n-ignore data-testid="builtin-glossary-preview">
        <div class="builtin-preview-meta">
          <span class="glossary-help">{{ t('glossary.builtin.source', {version: preview.version}) }}</span>
          <GlossaryHelpTip :content="t('glossary.builtin.previewHelp')" :label="t('glossary.builtin.previewHelp')" />
        </div>
        <div class="glossary-search builtin-preview-search">
          <UiIcon name="search" :size="15" />
          <input v-model="search" type="search" :aria-label="t('glossary.search')" :placeholder="t('glossary.search')" />
          <span class="glossary-search-count" role="status">{{ t('glossary.entryCount', {count: terms.length}) }}</span>
        </div>
        <div class="builtin-terms glossary-table-scroll">
          <table class="glossary-table">
            <thead>
              <tr>
                <th>{{ t('glossary.source') }}</th>
                <th>{{ t('glossary.target') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="[source, target] in terms" :key="source">
                <td>{{ source }}</td>
                <td>
                  <span :class="{'glossary-original': !target}">{{ target || t('glossary.keepOriginal') }}</span>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="!terms.length" class="glossary-help builtin-preview-no-results">{{ t('glossary.noResults') }}</p>
        </div>
        <div class="glossary-actions glossary-dialog-actions">
          <button type="button" @click="previewId = ''">{{ t('common.close') }}</button>
          <button
            type="button"
            class="primary"
            :disabled="disabled || (!installedMap.has(preview.id) && !capacity.canAddLibraryEntries(preview.terms.length))"
            @click="$emit('add', preview.id); previewId = ''"
          >
            {{ t(installedMap.has(preview.id) ? 'glossary.builtin.manage' : 'glossary.builtin.add') }}
          </button>
        </div>
      </div>
    </el-dialog>
  </section>
</template>

<script setup lang="ts">
import {computed, ref} from 'vue';
import UiIcon from '@/src/ui/components/UiIcon.vue';
import {BUILTIN_GLOSSARIES} from '@/src/core/glossary/builtins';
import type {GlossaryLibrary} from '@/src/core/glossary';
import {getGlossaryWorkspaceMessage, type GlossaryWorkspaceMessageKey} from '@/src/core/i18n/messages/glossaryWorkspace';
import {useUiI18n} from '@/src/ui/i18n';
import {
  buildInstalledBuiltinMap,
  filterBuiltinGlossaries,
  getBuiltinIconName,
  getGlossaryCapacity,
} from '../model/glossaryViewModel';
import GlossaryHelpTip from './GlossaryHelpTip.vue';

const props = defineProps<{libraries: readonly GlossaryLibrary[]; enabled: boolean; disabled: boolean}>();
defineEmits<{add: [id: string]}>();

const {t, language} = useUiI18n();
const ws = (key: GlossaryWorkspaceMessageKey, values?: Readonly<Record<string, string | number>>) =>
  getGlossaryWorkspaceMessage(language.value, key, values);

const catalogQuery = ref('');
const previewId = ref('');
const search = ref('');

const capacity = computed(() => getGlossaryCapacity(props.libraries));
const installedMap = computed(() => buildInstalledBuiltinMap(props.libraries));
const filteredPresets = computed(() => filterBuiltinGlossaries(
  BUILTIN_GLOSSARIES,
  catalogQuery.value,
  preset => t(preset.nameKey),
  preset => t(preset.descriptionKey),
));
const preview = computed(() => BUILTIN_GLOSSARIES.find(preset => preset.id === previewId.value));
const terms = computed(() => {
  const keyword = search.value.trim().toLocaleLowerCase();
  const list = preview.value?.terms || [];
  return keyword ? list.filter(([source, target]) => `${source}\n${target}`.toLocaleLowerCase().includes(keyword)) : list;
});
</script>
