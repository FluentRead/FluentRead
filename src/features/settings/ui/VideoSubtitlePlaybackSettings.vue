<!--
 * @file src/features/settings/ui/VideoSubtitlePlaybackSettings.vue
 * 文件职责：提供视频字幕翻译的预翻译窗口、非语音音效标签过滤与独立 AI 思考强度覆盖设置项。
 * 主要内容：复用 Config 草稿、SettingsItem 与 resolveModelThinkingControlView，仅在当前视频服务与模型支持深度思考时展示对应档位（默认 inherit 跟随模型设置），保持与 SettingsSections 相同的样式和 8 语 i18n。
 * 模块边界：仅编辑传入的 Config 草稿，不发起网络请求或直接写入存储；保存与广播由 SettingsSections 统一负责。
 -->
<template>
  <SettingsItem :label="t('video.skipNonSpeechTags.label')" :description="t('video.skipNonSpeechTags.description')">
    <el-switch v-model="config.videoSkipNonSpeechTags" class="settings-toggle" :aria-label="t('video.skipNonSpeechTags.label')" data-testid="video-skip-non-speech-tags" />
  </SettingsItem>
  <SettingsItem :label="t('video.pretranslationWindow.label')" :description="t('video.pretranslationWindow.description')">
    <el-select v-model="config.videoPretranslationWindowSeconds" :aria-label="t('video.pretranslationWindow.label')" data-testid="video-pretranslation-window-seconds">
      <el-option v-for="seconds in windowOptions" :key="seconds" :value="seconds" :label="t('video.pretranslationWindow.seconds', {seconds: String(seconds)})" />
    </el-select>
  </SettingsItem>
  <SettingsItem v-if="thinkingControl.editable" :label="t('video.thinkingEffort.label')" :description="t('video.thinkingEffort.description')">
    <el-select v-model="config.videoThinkingEffort" :aria-label="t('video.thinkingEffort.label')" data-testid="video-thinking-effort">
      <el-option value="inherit" :label="t('video.thinkingEffort.inherit')" />
      <el-option v-for="option in thinkingControl.options" :key="option.value" :value="option.value" :label="t(option.labelKey)" />
    </el-select>
  </SettingsItem>
</template>

<script setup lang="ts">
import {computed} from 'vue';
import type {Config} from '@/src/core/config/model';
import {getFeatureModelById} from '@/src/core/config/featureServices';
import {getModelThinkingPreference} from '@/src/core/config/modelThinking';
import {useUiI18n} from '@/src/ui/i18n';
import SettingsItem from './components/SettingsItem.vue';
import {resolveModelThinkingControlView} from './services/modelThinkingOptions';

const props = defineProps<{config: Config}>();
const config = computed(() => props.config);
const {t} = useUiI18n();
const windowOptions = [30, 40, 50, 60, 70, 80, 90] as const;

const thinkingControl = computed(() => {
  const service = config.value.videoService || config.value.service;
  const model = getFeatureModelById(config.value, 'video', service);
  return resolveModelThinkingControlView({
    service,
    model,
    deepseekApiType: config.value.deepseekApiType,
    preference: getModelThinkingPreference(config.value.modelThinking, service, model),
    connection: config.value,
  });
});
</script>
