/**
 * @file src/features/writing-assistant/ui/composables/useWritingVersions.ts
 * 文件职责：维护写作助手会话内的草稿版本历史栈（上限 5 条），支持新结果入栈去重、版本切换与会话重置。
 * 主要内容：导出 DraftVersion 类型与 useWritingVersions composable，封装 saveVersion、switchVersion、resetVersions 及 hasDraft、currentVersion、versionSummary 计算属性。
 * 模块边界：仅管理内存中的版本数组与结果状态同步，不直接执行翻译/流式请求也不写回浏览器存储。
 */
import {computed, ref, type Ref} from 'vue';
import type {WritingRequest} from '../../types';

export interface DraftVersion {
  text: string;
  service: string;
  model: string;
  language: string;
  label: string;
  incomplete: boolean;
  sourceRequest?: WritingRequest;
}

export interface WritingVersionsOptions {
  result: Ref<string>;
  resultService: Ref<string>;
  resultModel: Ref<string>;
  resultLanguage: Ref<string>;
  requestedLanguage: Ref<string>;
  onSwitchResetFeedback: () => void;
}

export function useWritingVersions(options: WritingVersionsOptions) {
  const versions = ref<DraftVersion[]>([]);
  const versionIndex = ref(0);
  const hasDraft = computed(() => versions.value.length > 0);
  const currentVersion = computed(() => versions.value[versionIndex.value]);
  const versionSummary = computed(() => {
    if (!versions.value.length) return '';
    const base = `${versionIndex.value + 1}/${versions.value.length}`;
    const label = currentVersion.value?.label;
    return label ? `${base} · ${label}` : base;
  });

  function saveVersion(
    text: string,
    svc: string,
    model: string,
    label = '',
    incomplete = false,
    sourceRequest?: WritingRequest,
  ) {
    if (versions.value.length) versions.value[versionIndex.value].text = options.result.value;
    const last = versions.value.at(-1);
    if (
      last?.text !== text
      || last.service !== svc
      || last.model !== model
      || last.language !== options.requestedLanguage.value
      || last.incomplete !== incomplete
    ) {
      versions.value.push({
        text,
        service: svc,
        model,
        language: options.requestedLanguage.value,
        label,
        incomplete,
        sourceRequest,
      });
    }
    if (versions.value.length > 5) versions.value.shift();
    versionIndex.value = versions.value.length - 1;
    options.result.value = text;
    options.resultService.value = svc;
    options.resultModel.value = model;
    options.resultLanguage.value = options.requestedLanguage.value;
  }

  function switchVersion(delta: number) {
    versions.value[versionIndex.value].text = options.result.value;
    versionIndex.value += delta;
    const version = versions.value[versionIndex.value];
    options.result.value = version.text;
    options.resultService.value = version.service;
    options.resultModel.value = version.model;
    options.resultLanguage.value = version.language;
    options.onSwitchResetFeedback();
  }

  function resetVersions() {
    versions.value = [];
    versionIndex.value = 0;
  }

  return {
    versions,
    versionIndex,
    hasDraft,
    currentVersion,
    versionSummary,
    saveVersion,
    switchVersion,
    resetVersions,
  };
}
