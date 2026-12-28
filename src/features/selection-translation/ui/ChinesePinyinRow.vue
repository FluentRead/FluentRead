<!--
 * @file src/features/selection-translation/ui/ChinesePinyinRow.vue
 * 文件职责：在划词卡片内为中文生僻字、繁体字与短词组按需展示带声调拼音，复用共享 readingAnnotationWorker。
 * 主要内容：监听选区文本、源语言与显隐状态，自动取消过期在途请求并在卸载时完整释放控制器；非中文或无结果时不占任何布局空间。
 * 模块边界：只渲染带语义令牌的只读拼音行，不修改译文或自定义 MDict/StarDict 词典内容，不导入 pinyin-pro。
 -->
<template>
  <div v-if="pinyin" class="fr-chinese-pinyin" data-fr-chinese-pinyin>
    <span class="fr-chinese-pinyin-label">{{ t('selection.pinyin') }}</span>
    <span class="fr-chinese-pinyin-text" lang="zh-Latn" data-i18n-ignore>{{ pinyin }}</span>
  </div>
</template>

<script setup lang="ts">
import {onBeforeUnmount, ref, watch} from 'vue';
import {useUiI18n} from '@/src/ui/i18n';
import {lookupChineseSelectionPinyin} from '../content/chinesePinyinClient';
import {shouldRequestChinesePinyin} from '../domain/chinesePinyin';

const props = defineProps<{
  text: string;
  sourceLanguage: string;
  active: boolean;
}>();

const {t} = useUiI18n();
const pinyin = ref('');
let controller: AbortController | null = null;

function cancelRequest(): void {
  controller?.abort();
  controller = null;
}

watch(
  () => [props.text, props.sourceLanguage, props.active] as const,
  ([text, sourceLanguage, active]) => {
    cancelRequest();
    pinyin.value = '';
    if (!active || !shouldRequestChinesePinyin(text, sourceLanguage)) return;
    const nextController = new AbortController();
    controller = nextController;
    void lookupChineseSelectionPinyin(text, sourceLanguage, nextController.signal).then((result) => {
      if (controller !== nextController || nextController.signal.aborted) return;
      pinyin.value = result ?? '';
      controller = null;
    });
  },
  {immediate: true},
);

onBeforeUnmount(cancelRequest);
</script>

<style scoped>
.fr-chinese-pinyin {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 4px;
  padding: 2px 6px;
  border-radius: var(--fr-radius-sm, 6px);
  background: var(--fr-color-surface-sunken, rgba(127, 127, 127, 0.08));
  font-size: var(--fr-text-xs, 12px);
  line-height: 1.45;
  color: var(--fr-color-muted);
}

.fr-chinese-pinyin-label {
  flex: none;
  font-weight: 500;
  color: var(--fr-color-muted);
}

.fr-chinese-pinyin-text {
  min-width: 0;
  color: var(--fr-color-ink);
  word-break: break-word;
}
</style>
