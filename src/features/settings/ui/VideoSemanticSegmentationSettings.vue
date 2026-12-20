<!--
 * @file src/features/settings/ui/VideoSemanticSegmentationSettings.vue
 * 文件职责：在完整句学习设置中提供扩展专属的 AI 断句开关、服务和模型。
 * 主要内容：使用既有设置行，列出已启用且支持生成的服务，不改变字幕翻译的默认服务。
 * 模块边界：由设置页按扩展能力加载，不读取密钥或调用模型；脚本版不打包此表单。
 -->
<template>
  <SettingsItem id="video-semantic-segmentation" data-settings-anchor="video-semantic-segmentation"
    :data-settings-anchor-label="t('video.learning.segmentationTitle')" :label="t('video.learning.segmentationTitle')"
    :description="t('video.learning.segmentationDescription')">
    <el-switch v-model="config.videoSemanticSegmentationEnabled" :aria-label="t('video.learning.segmentationTitle')" />
  </SettingsItem>
  <template v-if="config.videoSemanticSegmentationEnabled">
    <SettingsItem :label="t('video.learning.segmentationService')" :description="t('video.learning.segmentationServiceDescription')">
      <el-select v-model="config.videoSemanticSegmentationService" :aria-label="t('video.learning.segmentationService')"
        :placeholder="t('video.learning.segmentationServicePlaceholder')" filterable>
        <el-option v-for="item in semanticServiceOptions" :key="item.value" :label="item.label" :value="item.value" />
      </el-select>
    </SettingsItem>
    <SettingsItem :label="t('video.learning.segmentationModel')" :description="t('video.learning.segmentationModelDescription')">
      <el-input v-model="config.videoSemanticSegmentationModel" :aria-label="t('video.learning.segmentationModel')"
        maxlength="200" :placeholder="t('video.learning.segmentationModelPlaceholder')" />
    </SettingsItem>
  </template>
</template>
<script setup lang="ts">
import {computed} from 'vue';
import type {Config} from '@/src/core/config/model';
import {isHarnessService} from '@/src/core/config/harness';
import {useUiI18n} from '@/src/ui/i18n';
import SettingsItem from './components/SettingsItem.vue';

const props = defineProps<{config: Config; services: readonly {value: string; label: string; disabled?: boolean}[]}>();
const {t} = useUiI18n();
const semanticServiceOptions = computed(() => props.services.filter(item => !item.disabled && isHarnessService(item.value, props.config.customOpenAIProviders)));
</script>
