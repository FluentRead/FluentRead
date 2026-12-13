/**
 * @file src/features/video-subtitle/ui/useSemanticRefinement.ts
 * 文件职责：管理学习面板中用户主动请求的单个原字幕组断句。
 * 主要内容：冻结组的原文和范围，校验材料身份后发布仅限当前面板的结果；取消、超时和失败均保留已有分句。
 * 模块边界：只通过可取消的内容端口请求后台，不读取凭据或改变播放器、字幕文件和共享规则缓存。
 */
import {ref, shallowRef, watch} from 'vue';
import browser from 'webextension-polyfill';
import {browserCapabilities} from '@/src/platform/browser/capabilities';
import {config} from '@/src/services/config/store';
import {isHarnessService} from '@/src/core/config/harness';
import {isTranslationServiceDisabled} from '@/src/core/config/serviceAvailability';
import {segmentPlayableSemanticCues} from '../semanticSegmentation';
import {buildVideoSentenceTimeline} from '../content/sentenceTimeline';
import {semanticSourceKey, type SemanticOverride} from '../content/semanticLearningTimeline';
import {VideoSemanticSession} from '../content/semanticSession';
import {requestVideoSemanticBoundaries} from '../content/semanticClient';
import type {VideoSubtitleCue} from '../content/youtubeSubtitleData';

type Source = {video: HTMLMediaElement; cues: VideoSubtitleCue[]; sourceUrl?: string; sourceLanguage: string};
type Refinement = SemanticOverride & {originalCount: number};
export function useSemanticRefinement(props: Source, currentGroup: () => string | undefined, canRun: () => boolean) {
  const enabled = ref(false), busy = ref(false);
  const feedback = ref<{group: string; key: string}>();
  const overrides = shallowRef(new Map<string, Refinement>());
  const session = new VideoSemanticSession(requestVideoSemanticBoundaries, () => revision);
  let revision = '', generation = 0;
  function cancel() {generation++; session.cancel(); busy.value = false;}
  function reset() {cancel(); feedback.value = undefined; overrides.value = new Map();}
  function syncConfig() {
    const {videoSemanticSegmentationService: service, videoSemanticSegmentationModel: model} = config;
    enabled.value = browserCapabilities.extensionDom && browser.extension?.inIncognitoContext === false
      && config.videoSemanticSegmentationEnabled === true && !!model && isHarnessService(service, config.customOpenAIProviders)
      && !isTranslationServiceDisabled(config.disabledTranslationServices, service);
    const next = enabled.value ? JSON.stringify([service, model, config.on, config.videoTranslationEnabled, config.videoSubtitleVisible]) : '';
    if (next !== revision) {revision = next; reset();}
  }
  watch([() => props.video, () => props.sourceUrl, () => props.sourceLanguage], reset, {flush: 'sync'});
  watch(() => props.cues, cancel, {flush: 'sync'});
  async function request() {
    if (!enabled.value || !canRun() || busy.value) return;
    const group = buildVideoSentenceTimeline(props.cues).find(group => group.id === currentGroup());
    if (!group) return;
    const cues = group.cueIndices.map(index => props.cues[index]);
    const source = semanticSourceKey(cues), owner = ++generation;
    busy.value = true; feedback.value = undefined;
    try {
      const units = await session.request(cues);
      if (owner !== generation || group.id !== currentGroup() || !canRun()
        || source !== semanticSourceKey(group.cueIndices.map(index => props.cues[index]))) return;
      const original = segmentPlayableSemanticCues(cues);
      if (original.length === units.length && original.every((unit, i) => unit.end === units[i].end)) {
        feedback.value = {group: group.id, key: 'video.learning.segmentationUnchanged'};
        return;
      }
      const next = new Map(overrides.value);
      next.set(group.id, {source, units, originalCount: original.length, restored: false});
      if (next.size > 100) next.delete(next.keys().next().value!);
      overrides.value = next;
    } catch (error) {
      if (owner === generation) feedback.value = {group: group.id, key: error instanceof DOMException && error.name === 'TimeoutError'
        ? 'video.learning.segmentationTimeout' : 'video.learning.segmentationFailed'};
    } finally {if (owner === generation) busy.value = false;}
  }
  function toggle(group: string, result: Refinement) {
    feedback.value = undefined;
    overrides.value = new Map(overrides.value).set(group, {...result, restored: !result.restored});
  }
  function stop() {
    cancel();
    const group = currentGroup();
    if (group) feedback.value = {group, key: 'video.learning.segmentationCancelled'};
  }
  return {enabled, busy, feedback, overrides, syncConfig, request, cancel, stop, toggle};
}
