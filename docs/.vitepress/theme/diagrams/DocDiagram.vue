<script setup lang="ts">
import { computed } from 'vue'
import { useData } from 'vitepress'
import CoreReadingDiagrams from './CoreReadingDiagrams.vue'
import MediaWorkDiagrams from './MediaWorkDiagrams.vue'
import ProviderPrivacyDiagrams from './ProviderPrivacyDiagrams.vue'
import LearningSyncDiagrams from './LearningSyncDiagrams.vue'

export type DiagramKind =
  | 'ecosystem-map'
  | 'webpage-modes'
  | 'shortcuts-board'
  | 'appearance-styles'
  | 'image-pipeline'
  | 'document-workflow'
  | 'video-matrix'
  | 'provider-routing'
  | 'privacy-shield'
  | 'site-rules-priority'
  | 'learning-loop'
  | 'backup-sync-compare'
  | 'platform-matrix'

const props = defineProps<{
  kind: DiagramKind
  en?: boolean
}>()

const { lang } = useData()
const english = computed(() => props.en ?? lang.value.startsWith('en'))
const t = (zh: string, en: string) => (english.value ? en : zh)

const meta = computed(() => {
  const map: Record<DiagramKind, { title: string; foot?: string }> = {
    'ecosystem-map': {
      title: t('流畅阅读能力速览', 'FluentRead at a glance'),
    },
    'webpage-modes': {
      title: t('四种网页翻译方式', '4 ways to translate a webpage'),
    },
    'shortcuts-board': {
      title: t('常用快捷键速查', 'Keyboard shortcuts'),
      foot: t('在输入框内自动让行；除浏览器命令外均可在设置中修改。', 'Yields inside text inputs; customizable in Settings.'),
    },
    'appearance-styles': {
      title: t('译文样式实时预览', 'Live translation style preview'),
      foot: t('切换上方按钮预览效果；选择「模糊遮罩」后鼠标移上去即可揭开。', 'Switch presets above; hover the blurred sample to reveal it.'),
    },
    'image-pipeline': {
      title: t('本机识图与排版流程', 'On-device OCR & rendering flow'),
    },
    'document-workflow': {
      title: t('PDF 两种阅读视图对比', 'PDF original layout vs. reflow'),
    },
    'video-matrix': {
      title: t('各平台视频字幕能力', 'Video & meeting caption support'),
    },
    'provider-routing': {
      title: t('四类翻译服务对比', 'Compare translation provider types'),
    },
    'privacy-shield': {
      title: t('本机脱敏与拦截演示', 'How local redaction & blocking work'),
      foot: t('纯本地交互示意，不发起网络请求。', 'Local interactive illustration — no network request is made.'),
    },
    'site-rules-priority': {
      title: t('网站规则生效顺序', 'Site rule precedence'),
    },
    'learning-loop': {
      title: t('语言积累四步闭环', '4-step learning loop'),
    },
    'backup-sync-compare': {
      title: t('备份与同步范围对比', 'Backup & sync scope'),
    },
    'platform-matrix': {
      title: t('各平台能力对照', 'Cross-platform support'),
    },
  }
  return map[props.kind]
})

const isCore = computed(() =>
  ['ecosystem-map', 'webpage-modes', 'shortcuts-board', 'appearance-styles'].includes(props.kind)
)
const isMedia = computed(() =>
  ['image-pipeline', 'document-workflow', 'video-matrix'].includes(props.kind)
)
const isProvider = computed(() =>
  ['provider-routing', 'privacy-shield', 'site-rules-priority'].includes(props.kind)
)
</script>

<template>
  <figure class="fr-dg" :data-diagram="kind">
    <div class="fr-dg-head">
      <span class="fr-dg-title">{{ meta.title }}</span>
    </div>
    <div class="fr-dg-body">
      <CoreReadingDiagrams
        v-if="isCore"
        :kind="kind as 'ecosystem-map' | 'webpage-modes' | 'shortcuts-board' | 'appearance-styles'"
        :en="english"
      />
      <MediaWorkDiagrams
        v-else-if="isMedia"
        :kind="kind as 'image-pipeline' | 'document-workflow' | 'video-matrix'"
        :en="english"
      />
      <ProviderPrivacyDiagrams
        v-else-if="isProvider"
        :kind="kind as 'provider-routing' | 'privacy-shield' | 'site-rules-priority'"
        :en="english"
      />
      <LearningSyncDiagrams
        v-else
        :kind="kind as 'learning-loop' | 'backup-sync-compare' | 'platform-matrix'"
        :en="english"
      />
    </div>
    <figcaption v-if="meta.foot" class="fr-dg-foot">{{ meta.foot }}</figcaption>
  </figure>
</template>
