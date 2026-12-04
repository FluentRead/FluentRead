<script setup lang="ts">
import { computed, ref } from 'vue'
import { useData } from 'vitepress'
import BrandReader from './BrandReader.vue'
import BrowserGuide from './BrowserGuide.vue'
import FeatureDemo from './FeatureDemo.vue'
import TransferFlow from './TransferFlow.vue'
import DemoSteps from './DemoSteps.vue'
import SettingsGuide from './SettingsGuide.vue'
import HighlightGuide from './HighlightGuide.vue'
import { useDemoPlayback } from './useDemoPlayback'

const props = defineProps<{ kind: string; en?: boolean; compact?: boolean }>()
const { lang } = useData()
const english = computed(() => props.en ?? lang.value.startsWith('en'))
const t = (zh: string, en: string) => (english.value ? en : zh)
const root = ref<HTMLElement | null>(null)
const { step, playing, running, reduced, select, replay } = useDemoPlayback(
  root,
  6,
  true,
  [1600, 1100, 1100, 1700, 1700, 1800]
)

const active = computed(() => step.value >= 1 && step.value < 3)
const changed = computed(() => step.value >= 3)

const words = computed(
  () =>
    ({
      install: [t('固定图标，打开菜单', 'Pin the icon and open the menu')],
      hover: [t('翻译鼠标所指的段落', 'Translate just this paragraph')],
      selection: [t('划词翻译 · 选中句子看译文', 'SELECTION · TRANSLATE A SENTENCE')],
      image: [t('图片与漫画 · 本机识图并回填译文', 'Image & comic · local OCR & inpainting')],
      area: [t('圈选翻译 · Shift+Z 框选任意画面', 'Area translation · press Shift+Z to crop')],
      document: [t('导入文档并查看双语译文', 'Import a file to read alongside its translation')],
      video: [t('视频与会议 · 双语字幕与听力练习', 'Video & meetings · bilingual captions')],
      input: [t('输入框翻译 · 连按三下空格即时译回', 'Input translation · triple-Space to translate')],
      writing: [t('写作助手 · 先核对草稿再插入回复', 'Writing assistant · review before inserting')],
      provider: [t('选择适合你的翻译服务', 'Choose your translation provider')],
      appearance: [t('调整译文显示样式', 'Customize translation appearance')],
      backup: [t('导出与恢复配置备份', 'Export and restore settings')],
      learning: [t('收藏句子并在学习中心复习', 'Save a sentence for review')],
      glossary: [t('指定专业词汇的译法', 'Set translations for your terms')],
      share: [t('双语分享卡片 · 本机一键生成', 'Bilingual share card · generated locally')],
      shortcuts: [t('高频快捷键 · 不离键盘完成翻译', 'Keyboard shortcuts · stay in flow')],
      stats: [t('翻译统计 · 耗时、成功率与缓存复用', 'Translation stats · latency, success & cache')],
      rules: [t('设置网站自动翻译', 'Enable automatic translation for a site')],
      privacy: [t('翻译数据流向与隐私边界', 'How translation data moves')],
      sync: [t('备份与云同步 · 预览后再恢复', 'Backup & cloud sync · preview before restore')],
      compare: [t('对比不同服务的翻译结果', 'Compare translations of the same sentence')],
      userscript: [t('油猴脚本 · 启用后悬浮球即刻可用', 'Userscript · enable and translate anywhere')],
      email: [t('Thunderbird · 一键双语对照读邮件', 'Thunderbird · bilingual email reading')],
      settings: [t('搜索并修改设置', 'Find and change a setting')],
    } as Record<string, string[]>)
)

const text = computed(() => words.value[props.kind] || words.value.shortcuts)

const workflows = computed<Record<string, string[]>>(() => ({
  compare: [t('输入原文', 'Enter text'), t('选择服务并翻译', 'Compare providers'), t('对照结果', 'Read the results')],
  sync: [t('连接云存储', 'Connect storage'), t('保存配置', 'Save settings'), t('预览并恢复', 'Preview & restore')],
  settings: [t('搜索设置', 'Find a setting'), t('修改选项', 'Change an option'), t('自动保存', 'Saved automatically')],
  userscript: [t('安装脚本管理器', 'Install a manager'), t('开启流畅阅读脚本', 'Enable script'), t('点击悬浮球翻译', 'Translate with ball')],
  email: [t('打开外语邮件', 'Open an email'), t('点击翻译正文', 'Click translate'), t('双语对照阅读', 'Read side by side')],
  image: [t('悬停或点击图片', 'Hover an image'), t('本机识别并擦字', 'Local OCR & inpaint'), t('译文回填原图', 'Read translated image')],
  area: [t('按 Shift+Z 启动', 'Press Shift+Z'), t('拖框圈选区域', 'Drag to crop'), t('查看译文与原文', 'Read & copy result')],
  video: [t('打开视频或会议', 'Play video / meeting'), t('点击字幕图标', 'Enable captions'), t('双语 / 听力切换', 'Toggle caption modes')],
  input: [t('输入中文草稿', 'Type your draft'), t('连按三下空格', 'Press Space ×3'), t('生成译文并核对', 'Review translation')],
  writing: [t('打开写作助手', 'Open assistant'), t('生成润色草稿', 'Generate draft'), t('检查后插入回复', 'Review & insert')],
  share: [t('划词选中好句', 'Select a quote'), t('生成分享卡片', 'Style the card'), t('本机保存图片', 'Save image locally')],
  learning: [t('选中文字', 'Select text'), t('收藏词句', 'Save expression'), t('学习中心复习', 'Review & re-encounter')],
  provider: [t('选择翻译服务', 'Choose a provider'), t('配置服务连接', 'Configure connection'), t('按功能分配服务', 'Assign per feature')],
  appearance: [t('打开界面风格', 'Open Appearance'), t('选择译文样式', 'Choose a style'), t('实时预览效果', 'Preview live')],
  backup: [t('打开备份与恢复', 'Open Backup & restore'), t('导出备份', 'Export backup'), t('预览后恢复', 'Preview & restore')],
  privacy: [t('选择待译文字', 'Select text'), t('发送至所选服务', 'Send to provider'), t('返回译文展示', 'Display translation')],
  glossary: [t('添加术语', 'Add a term'), t('指定译法与范围', 'Set translation & scope'), t('检查命中结果', 'Preview matches')],
  rules: [t('打开网站规则', 'Open site rules'), t('添加网站偏好', 'Add a preference'), t('检查生效规则', 'Preview applied rules')],
  stats: [t('打开翻译统计', 'Open statistics'), t('切换统计周期', 'Switch period'), t('查看速度与缓存', 'Inspect latency & cache')],
  shortcuts: [t('Alt+T 整页双语', 'Alt+T full page'), t('Control 悬停单段', 'Control paragraph'), t('Shift+Z 圈选画面', 'Shift+Z crop area')],
}))

const workflow = computed(() => workflows.value[props.kind] ?? workflows.value.shortcuts)
const activeStage = computed(() => (step.value === 0 ? 0 : step.value < 3 ? 1 : 2))

const shortcutModes = computed(() => [
  {
    keys: ['Alt', 'T'],
    mac: 'Option + T',
    label: t('整页双语翻译 / 恢复原文', 'Toggle full-page bilingual translation'),
    badge: t('全文模式', 'Full page'),
  },
  {
    keys: ['Control'],
    mac: 'Control',
    label: t('鼠标指哪段，就翻哪段', 'Translate only the hovered paragraph'),
    badge: t('悬浮单段', 'Hover paragraph'),
  },
  {
    keys: ['Shift', 'Z'],
    mac: 'Shift + Z',
    label: t('框选图表、海报或视频画面', 'Crop charts, posters, or paused frames'),
    badge: t('圈选截图', 'Area crop'),
  },
])

const activeShortcut = computed(() => shortcutModes.value[activeStage.value] ?? shortcutModes.value[0])
const videoProgress = computed(() => [20, 42, 58, 72, 84, 94][step.value] ?? 45)
</script>

<template>
  <BrowserGuide
    v-if="
      kind === 'install' ||
      kind === 'pin' ||
      kind === 'first-translation' ||
      kind === 'hover' ||
      kind === 'selection' ||
      kind === 'chrome-local'
    "
    :key="kind"
    :kind="kind"
    :en="english"
  />
  <HighlightGuide v-else-if="kind === 'highlight'" :en="english" />
  <BrandReader v-else-if="kind === 'webpage'" :en="english" />
  <FeatureDemo v-else-if="kind === 'document'" kind="document" :en="english" />
  <SettingsGuide
    v-else-if="
      [
        'settings',
        'provider',
        'appearance',
        'compare',
        'backup',
        'glossary',
        'rules',
        'stats',
        'learning',
        'webdav',
      ].includes(kind)
    "
    :kind="kind"
    :en="english"
  />
  <div
    ref="root"
    v-else
    class="gv"
    :class="[`gv-${kind}`, { compact, changed, active }]"
    :data-visual="kind"
    :data-step="step"
    :data-playing="playing"
    :data-running="running"
  >
    <div class="gv-heading">
      <span>{{ text[0] }}</span>
      <span class="gv-example">{{ t('交互动图示意', 'Interactive walkthrough') }}</span>
    </div>

    <DemoSteps
      :labels="workflow"
      :active="activeStage"
      :label="t('操作流程', 'Workflow')"
      :playing="playing"
      :reduced="reduced"
      :en="english"
      @select="select($event, [0, 1, 3])"
    />

    <div class="gv-stage">
      <!-- 1. 同步流向 -->
      <template v-if="kind === 'sync'">
        <TransferFlow kind="sync" :en="english" :running="running" />
        <p class="gv-flow-note">
          {{
            changed
              ? t(
                  '恢复前先预览云端变更，确认后再恢复或合并到本机。',
                  'Preview cloud changes before restoring or merging them locally.'
                )
              : t(
                  '核对配置范围后手动上传；默认仅同步基础设置，不包含 API 密钥。',
                  'Upload manually after review—defaults to basic settings without API keys.'
                )
          }}
        </p>
      </template>

      <!-- 2. 油猴脚本启用与悬浮球动图 -->
      <template v-else-if="kind === 'userscript'">
        <div class="gva-split">
          <div class="gva-card">
            <div class="gva-bar">
              <span>{{ t('脚本管理器', 'Script manager') }}</span>
              <span class="gva-pill" :class="{ on: step >= 1 }">
                {{ step >= 1 ? t('已启用', 'Enabled') : t('待开启', 'Off') }}
              </span>
            </div>
            <div class="gva-toggle-row">
              <div>
                <strong>{{ t('流畅阅读 · 油猴版', 'FluentRead Userscript') }}</strong>
                <small>Tampermonkey / Violentmonkey / Via / Safari</small>
              </div>
              <span class="gv-toggle" :class="{ enabled: step >= 1 }" aria-hidden="true"></span>
            </div>
          </div>

          <div class="gva-card gva-webpage-mini">
            <div class="gva-bar">
              <span>news.example/story</span>
              <span class="gva-ball" :class="{ pulse: active, done: changed }" aria-hidden="true">译</span>
            </div>
            <p class="gva-orig">Lightweight bilingual translation right inside mobile or desktop browsers.</p>
            <p class="gva-trans" :class="{ show: changed }">
              在手机或桌面浏览器里，用轻量脚本享受顺滑的双语阅读。
            </p>
          </div>
        </div>
      </template>

      <!-- 3. Thunderbird 邮件翻译动图 -->
      <template v-else-if="kind === 'email'">
        <div class="gva-mail">
          <div class="gva-mail-head">
            <div class="gva-mail-sender">
              <span class="gva-avatar" aria-hidden="true">A</span>
              <div>
                <strong>Alex Chen · Project Update</strong>
                <small>alex@studio.example → you</small>
              </div>
            </div>
            <span class="gva-btn" :class="{ active: active, done: changed }">
              {{
                changed
                  ? t('✓ 双语对照中', '✓ Bilingual')
                  : active
                  ? t('正在翻译…', 'Translating…')
                  : t('翻译邮件', 'Translate email')
              }}
            </span>
          </div>
          <div class="gva-mail-body">
            <p class="gva-orig">
              {{ t('Hi team, thanks for the clear feedback. Let’s ship the updated docs tomorrow morning.', '团队你好，感谢清晰的反馈。我们明天上午发布新版文档。') }}
            </p>
            <p class="gva-trans" :class="{ show: changed }">
              {{ t('团队你好，感谢清晰的反馈。我们明天上午发布新版文档。', 'Hi team, thanks for the clear feedback. Let’s ship the updated docs tomorrow morning.') }}
            </p>
          </div>
        </div>
      </template>

      <!-- 4. 图片与漫画翻译动图 -->
      <template v-else-if="kind === 'image'">
        <div class="gva-comic">
          <div class="gva-comic-head">
            <span>{{ t('本机 PaddleOCR + 背景修补', 'Local PaddleOCR + Inpainting') }}</span>
            <span class="gva-pill" :class="{ on: changed }">
              {{
                changed
                  ? t('译图模式 · 可切原图', 'Translated · toggle original')
                  : active
                  ? t('扫描气泡文字中…', 'Scanning bubble text…')
                  : t('悬停出现翻译按钮', 'Hover to reveal button')
              }}
            </span>
          </div>
          <div class="gva-comic-frame">
            <div class="gva-comic-bubble" :class="{ scanning: active, translated: changed }">
              <span v-if="active" class="gva-scanline" aria-hidden="true"></span>
              <span class="gva-bubble-orig" :class="{ hide: changed }">
                {{ t('I found a new story!', '我发现了一个新故事！') }}
              </span>
              <span class="gva-bubble-tr" :class="{ show: changed }">
                {{ t('我发现了一个新故事！', 'I found a new story!') }}
              </span>
            </div>
            <div class="gva-comic-toolbar">
              <span class="gva-chip-btn" :class="{ active: step === 0 || active }">
                {{ t('悬停翻译', 'Translate') }}
              </span>
              <span class="gva-chip-btn" :class="{ active: changed }">
                {{ t('原图 / 译图切换', 'Original / Translated') }}
              </span>
              <span class="gva-chip-btn">{{ t('文字面板复制', 'Copy from text panel') }}</span>
            </div>
          </div>
        </div>
      </template>

      <!-- 5. 圈选翻译动图 -->
      <template v-else-if="kind === 'area'">
        <div class="gva-area-grid">
          <div class="gva-poster" :class="{ dimmed: step >= 1 }">
            <div class="gva-poster-bg" aria-hidden="true"></div>
            <div class="gva-crop-box" :class="{ drawn: step >= 1, scanning: active, done: changed }">
              <span v-if="step >= 1" class="gva-crop-tag">Shift+Z · 310 × 126</span>
              <span v-if="active" class="gva-scanline" aria-hidden="true"></span>
              <small>FIELD NOTES · 2026</small>
              <strong>{{ t('Stay curious', '保持好奇') }}</strong>
              <span>{{ t('The world is yours to explore.', '世界，值得探索。') }}</span>
            </div>
          </div>

          <div class="gva-card gva-area-result" :class="{ ready: changed }">
            <div class="gva-bar">
              <span>{{ t('圈选识别卡片', 'Area result card') }}</span>
              <span class="gva-pill" :class="{ on: changed }">
                {{ changed ? t('识别完成', 'Done') : active ? t('识别中…', 'Scanning…') : t('等待圈选', 'Ready') }}
              </span>
            </div>
            <div v-if="changed" class="gva-area-copy">
              <small>{{ t('识别原文', 'Recognized') }}</small>
              <p class="gva-orig">{{ t('Stay curious — The world is yours to explore.', '保持好奇 — 世界，值得探索。') }}</p>
              <small>{{ t('译文', 'Translation') }}</small>
              <p class="gva-trans show">{{ t('保持好奇——世界值得你去探索。', 'Stay curious — The world is yours to explore.') }}</p>
            </div>
            <div v-else class="gva-area-placeholder">
              <span class="gva-kbd-group"><kbd>Shift</kbd> + <kbd>Z</kbd></span>
              <small>{{ t('按快捷键拖框，支持模型识图或本机 OCR', 'Drag a box for Vision AI or on-device OCR') }}</small>
            </div>
          </div>
        </div>
      </template>

      <!-- 6. 视频与会议字幕动图 -->
      <template v-else-if="kind === 'video'">
        <div class="gva-video">
          <div class="gva-video-top">
            <span>YouTube · Bilibili · X · Meet · Teams · Zoom</span>
            <span class="gva-video-badge" :class="{ on: changed }">
              {{ changed ? t('双语对照', 'Bilingual') : active ? t('仅原文', 'Original') : t('字幕已就绪', 'Captions ready') }}
            </span>
          </div>
          <div class="gva-video-caption">
            <p class="gva-vc-orig">{{ t('Let’s review the roadmap together before launch.', '我们在发布前一起过一遍路线图。') }}</p>
            <p class="gva-vc-tr" :class="{ show: changed }">
              {{ t('我们在发布前一起过一遍路线图。', 'Let’s review the roadmap together before launch.') }}
            </p>
          </div>
          <div class="gva-video-bar">
            <span class="gva-video-play">▶</span>
            <div class="gva-video-track"><i :style="{ width: `${videoProgress}%` }"></i></div>
            <span class="gva-video-cc" :class="{ on: changed }">Alt+M</span>
          </div>
        </div>
      </template>

      <!-- 7. 输入框翻译 & 写作助手动图 -->
      <template v-else-if="['input', 'writing'].includes(kind)">
        <div class="gva-editor">
          <div class="gva-bar">
            <span>
              {{
                kind === 'writing'
                  ? t('回复草稿 · Gmail / GitHub / 任意输入框', 'Reply draft · Gmail / GitHub / Any input')
                  : t('聊天 / 邮件输入框', 'Chat / Email input field')
              }}
            </span>
            <span class="gva-pill" :class="{ on: changed }">
              {{
                changed
                  ? t('已生成 · 绝不自动发送', 'Ready · never auto-sends')
                  : active
                  ? kind === 'writing'
                    ? t('润色草稿中…', 'Drafting…')
                    : t('检测到 Space ×3…', 'Space ×3 detected…')
                  : t('输入你的想法', 'Type your thoughts')
              }}
            </span>
          </div>
          <div class="gva-editor-body">
            <p class="gva-orig" :class="{ muted: changed && kind === 'input' }">
              {{
                kind === 'writing'
                  ? t('感谢你的建议，我们会在下一版中把文档整理得更清楚。', '感谢你的建议，我们会在下一版中把文档整理得更清楚。')
                  : t('谢谢你的回复，我们明天上午继续讨论这个方案。', '谢谢你的回复，我们明天上午继续讨论这个方案。')
              }}
            </p>
            <p class="gva-trans" :class="{ show: changed }">
              {{
                kind === 'writing'
                  ? 'Thank you for the helpful suggestion. We will make the documentation much clearer in the next update.'
                  : 'Thanks for your reply. Let’s continue discussing this plan tomorrow morning.'
              }}
            </p>
          </div>
          <div class="gva-editor-foot">
            <span v-if="kind === 'input'" class="gva-kbd-group">
              <kbd :class="{ pressed: active }">Space</kbd>
              <span class="gva-times">×3</span>
              <small>{{ changed ? t('可一键恢复原文', 'One-click undo available') : t('写完连按三下空格', 'Tap Space 3 times') }}</small>
            </span>
            <span v-else class="gva-kbd-group">
              <kbd :class="{ pressed: active }">Alt</kbd> + <kbd :class="{ pressed: active }">Shift</kbd> + <kbd :class="{ pressed: active }">W</kbd>
              <small>{{ changed ? t('核对后再点击插入回复', 'Review before inserting') : t('支持单语 / 双语回复', 'Single or bilingual reply') }}</small>
            </span>
            <span class="gva-btn" :class="{ done: changed }">
              {{ kind === 'writing' ? t('插入回复', 'Insert reply') : t('恢复原文', 'Restore') }}
            </span>
          </div>
        </div>
      </template>

      <!-- 8. 双语分享卡片动图 -->
      <template v-else-if="kind === 'share'">
        <div class="gva-share-wrap">
          <div class="gva-share-card" :class="{ styled: changed }">
            <span class="gva-quote-mark" aria-hidden="true">“</span>
            <blockquote>
              {{ t('Every language opens a new door to the world.', '每一种语言，都为世界打开一扇新的门。') }}
            </blockquote>
            <p class="gva-share-tr" :class="{ show: step >= 1 }">
              {{ t('每一种语言，都为世界打开一扇新的门。', 'Every language opens a new door to the world.') }}
            </p>
            <div class="gva-share-meta">
              <span>{{ t('流畅阅读 · FluentRead', 'FluentRead') }}</span>
              <span>{{ changed ? t('✓ 本机已生成高清图', '✓ Ready to save PNG') : 'example.org/essay' }}</span>
            </div>
          </div>
        </div>
      </template>

      <!-- 9. 隐私与数据流向 -->
      <template v-else-if="kind === 'privacy'">
        <TransferFlow kind="privacy" :en="english" :running="running" />
        <p class="gv-flow-note">
          {{
            t(
              '云端翻译仅发送所选待译文本；使用本机离线模型时，正文全程不离开设备。',
              'Cloud providers receive only the text you translate; offline models keep everything on your device.'
            )
          }}
        </p>
      </template>

      <!-- 10. 快捷键动图 -->
      <template v-else>
        <div class="gva-shortcut-board">
          <div class="gva-shortcut-keys">
            <div class="gva-kbd-stage">
              <template v-for="(k, idx) in activeShortcut.keys" :key="k">
                <kbd class="gva-big-kbd pressed">{{ k }}</kbd>
                <span v-if="idx < activeShortcut.keys.length - 1" class="gva-plus">+</span>
              </template>
            </div>
            <span class="gva-pill on">{{ activeShortcut.badge }}</span>
            <p class="gva-shortcut-label">{{ activeShortcut.label }}</p>
            <small>{{ t(`Mac 对应：${activeShortcut.mac} · 均可在设置中自定义`, `macOS: ${activeShortcut.mac} · Customizable in Settings`) }}</small>
          </div>
        </div>
      </template>
    </div>

    <div v-if="kind !== 'privacy'" class="gv-controls">
      <small>{{ t('自动演示 · 点击上方步骤可定点查看', 'Auto demo · click any step to inspect') }}</small>
      <div>
        <button
          v-if="!reduced"
          type="button"
          :aria-label="
            playing ? t('暂停图解演示', 'Pause walkthrough') : t('播放图解演示', 'Play walkthrough')
          "
          @click="playing = !playing"
        >
          {{ playing ? t('暂停', 'Pause') : t('播放', 'Play') }}
        </button>
        <button type="button" @click="replay">{{ t('重播', 'Replay') }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.gva-split,
.gva-area-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.gva-card,
.gva-mail,
.gva-comic,
.gva-editor {
  border: 1px solid var(--fr-docs-line);
  border-radius: 10px;
  background: var(--fr-docs-surface);
  overflow: hidden;
}
.gva-bar,
.gva-mail-head,
.gva-comic-head,
.gva-editor-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 13px;
  border-bottom: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface-soft);
  font-size: 12px;
  color: var(--fr-muted);
}
.gva-editor-foot {
  border-bottom: 0;
  border-top: 1px solid var(--fr-docs-line);
}
.gva-pill {
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface);
  color: var(--fr-muted);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.gva-pill.on {
  border-color: var(--fr-docs-brand-border);
  background: var(--fr-docs-brand-soft);
  color: var(--vp-c-brand-1);
}
.gva-toggle-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 13px;
}
.gva-toggle-row strong {
  display: block;
  font-size: 13px;
  color: var(--fr-ink);
}
.gva-toggle-row small {
  font-size: 11px;
  color: var(--fr-muted);
}
.gva-webpage-mini {
  display: flex;
  flex-direction: column;
}
.gva-webpage-mini .gva-orig,
.gva-webpage-mini .gva-trans {
  margin: 0 13px;
}
.gva-webpage-mini .gva-orig {
  margin-top: 12px;
}
.gva-webpage-mini .gva-trans {
  margin-bottom: 12px;
}
.gva-ball {
  display: inline-grid;
  place-items: center;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: var(--fr-docs-brand-soft);
  border: 1.5px solid var(--fr-docs-brand-border);
  color: var(--vp-c-brand-1);
  font-size: 11px;
  font-weight: 700;
  transition: transform 0.25s ease, background-color 0.25s ease, color 0.25s ease;
}
.gva-ball.pulse {
  transform: scale(1.12);
}
.gva-ball.done {
  background: var(--fr-docs-brand-action);
  border-color: var(--fr-docs-brand-action);
  color: #ffffff;
}
.gva-orig {
  font-size: 13px;
  line-height: 1.65;
  color: var(--fr-ink);
  transition: opacity 0.25s ease;
}
.gva-orig.muted {
  opacity: 0.48;
  text-decoration: line-through;
}
.gva-trans {
  margin-top: 8px !important;
  padding-left: 10px;
  border-left: 2.5px solid var(--fr-docs-brand);
  color: var(--vp-c-brand-1);
  font-size: 13px;
  font-weight: 500;
  line-height: 1.65;
  opacity: 0;
  transform: translateY(4px);
  transition: opacity 0.28s ease, transform 0.28s ease;
}
.gva-trans.show {
  opacity: 1;
  transform: none;
}

.gva-mail-sender {
  display: flex;
  align-items: center;
  gap: 10px;
}
.gva-avatar {
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: var(--fr-docs-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 700;
  font-size: 12px;
}
.gva-mail-sender strong {
  display: block;
  font-size: 13px;
  color: var(--fr-ink);
}
.gva-mail-sender small {
  font-size: 11px;
  color: var(--fr-muted);
}
.gva-mail-body,
.gva-editor-body {
  padding: 14px;
}
.gva-btn {
  display: inline-flex;
  align-items: center;
  padding: 4px 10px;
  border-radius: 7px;
  border: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface);
  color: var(--fr-ink);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  transition: background-color 0.2s, color 0.2s, border-color 0.2s;
}
.gva-btn.active {
  border-color: var(--fr-docs-brand-border);
  background: var(--fr-docs-brand-soft);
  color: var(--vp-c-brand-1);
}
.gva-btn.done {
  border-color: var(--fr-docs-brand-action);
  background: var(--fr-docs-brand-action);
  color: #ffffff;
}

.gva-comic-frame {
  padding: 18px 16px 14px;
  background: radial-gradient(circle at 20% 20%, var(--fr-docs-surface-soft), var(--fr-docs-surface));
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
}
.gva-comic-bubble {
  position: relative;
  display: grid;
  place-items: center;
  width: min(360px, 100%);
  min-height: 70px;
  padding: 12px 18px;
  border: 2px solid var(--fr-docs-line-strong);
  border-radius: 22px;
  background: var(--fr-docs-surface);
  font-size: 15px;
  font-weight: 600;
  text-align: center;
  overflow: hidden;
  transition: border-color 0.25s ease, background-color 0.25s ease;
}
.gva-comic-bubble.translated {
  border-color: var(--fr-docs-brand-border);
  background: var(--fr-docs-brand-soft);
}
.gva-bubble-orig,
.gva-bubble-tr {
  grid-area: 1 / 1;
  transition: opacity 0.28s ease;
}
.gva-bubble-orig.hide {
  opacity: 0;
}
.gva-bubble-tr {
  color: var(--vp-c-brand-1);
  opacity: 0;
}
.gva-bubble-tr.show {
  opacity: 1;
}
.gva-scanline {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 2px;
  background: var(--fr-docs-brand);
  box-shadow: 0 0 12px 3px color-mix(in srgb, var(--fr-docs-brand) 45%, transparent);
  animation: gva-scan 1.1s ease-in-out infinite alternate;
}
@keyframes gva-scan {
  from {
    top: 4px;
  }
  to {
    top: calc(100% - 6px);
  }
}
.gva-comic-toolbar {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
}
.gva-chip-btn {
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface);
  font-size: 11px;
  color: var(--fr-muted);
}
.gva-chip-btn.active {
  border-color: var(--fr-docs-brand-border);
  background: var(--fr-docs-brand-soft);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.gva-poster {
  position: relative;
  min-height: 176px;
  padding: 18px;
  border-radius: 10px;
  background: linear-gradient(135deg, #f3e5d8 0%, #e7cfc0 100%);
  color: #3f2f27;
  overflow: hidden;
  display: flex;
  align-items: center;
}
.gva-poster-bg {
  position: absolute;
  right: -30px;
  bottom: -40px;
  width: 150px;
  height: 150px;
  border-radius: 50%;
  background: rgba(180, 118, 96, 0.25);
}
.gva-crop-box {
  position: relative;
  z-index: 1;
  width: 100%;
  padding: 12px;
  border-radius: 8px;
  border: 1.5px dashed transparent;
  transition: border-color 0.25s ease, background-color 0.25s ease;
  display: flex;
  flex-direction: column;
  gap: 4px;
  overflow: hidden;
}
.gva-crop-box.drawn {
  border-color: #d4235a;
  background: rgba(255, 255, 255, 0.55);
}
.gva-crop-tag {
  align-self: flex-start;
  padding: 1px 6px;
  border-radius: 4px;
  background: #d4235a;
  color: #ffffff;
  font-size: 10px;
  font-weight: 700;
}
.gva-crop-box small {
  font-size: 10px;
  letter-spacing: 0.14em;
  opacity: 0.72;
}
.gva-crop-box strong {
  font: 700 22px/1.2 Georgia, serif;
}
.gva-crop-box > span:last-child {
  font-size: 12px;
}
.gva-area-copy,
.gva-area-placeholder {
  padding: 12px 13px;
}
.gva-area-copy small {
  display: block;
  font-size: 11px;
  color: var(--fr-muted);
  margin-bottom: 2px;
}
.gva-area-copy p + small {
  margin-top: 8px;
}
.gva-area-placeholder {
  min-height: 124px;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  text-align: center;
  color: var(--fr-muted);
}

.gva-video {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  min-height: 184px;
  border-radius: 10px;
  background: linear-gradient(150deg, #161b26 0%, #222938 60%, #141924 100%);
  color: #f4f6fa;
  overflow: hidden;
  border: 1px solid #2c3445;
}
.gva-video-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px;
  font-size: 11px;
  color: rgba(244, 246, 250, 0.72);
}
.gva-video-badge {
  padding: 2px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.12);
  font-size: 10px;
  font-weight: 600;
}
.gva-video-badge.on {
  background: rgba(239, 71, 118, 0.28);
  color: #ff9abb;
}
.gva-video-caption {
  margin: 10px 14px;
  padding: 10px 14px;
  border-radius: 9px;
  background: rgba(12, 16, 24, 0.76);
  border: 1px solid rgba(255, 255, 255, 0.12);
  text-align: center;
  font-size: 13px;
}
.gva-vc-orig {
  color: #f4f6fa;
}
.gva-vc-tr {
  margin-top: 4px !important;
  color: #ff9abb;
  font-weight: 600;
  opacity: 0;
  transform: translateY(3px);
  transition: opacity 0.28s ease, transform 0.28s ease;
}
.gva-vc-tr.show {
  opacity: 1;
  transform: none;
}
.gva-video-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  background: rgba(8, 11, 17, 0.65);
  font-size: 11px;
}
.gva-video-track {
  flex: 1;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.18);
  overflow: hidden;
}
.gva-video-track i {
  display: block;
  height: 100%;
  background: #ef4776;
  transition: width 0.45s ease;
}
.gva-video-cc {
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid rgba(255, 255, 255, 0.25);
  font-size: 10px;
  font-weight: 600;
}
.gva-video-cc.on {
  background: #ef4776;
  border-color: #ef4776;
  color: #ffffff;
}

.gva-kbd-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.gva-kbd-group kbd,
.gva-big-kbd {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 7px;
  border-radius: 6px;
  border: 1px solid var(--fr-docs-line-strong);
  border-bottom-width: 2.5px;
  background: var(--fr-docs-surface);
  color: var(--fr-ink);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11px;
  font-weight: 700;
  transition: transform 0.18s ease, border-color 0.18s ease, color 0.18s ease;
}
.gva-kbd-group kbd.pressed,
.gva-big-kbd.pressed {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
  background: var(--fr-docs-brand-soft);
  transform: translateY(1px);
}
.gva-times {
  font-size: 11px;
  font-weight: 700;
  color: var(--vp-c-brand-1);
}

.gva-share-wrap {
  display: flex;
  justify-content: center;
}
.gva-share-card {
  width: min(440px, 100%);
  padding: 20px 22px 16px;
  border-radius: 14px;
  border: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface);
  box-shadow: var(--fr-docs-shadow-md);
  transition: border-color 0.3s ease, background-color 0.3s ease;
}
.gva-share-card.styled {
  border-color: var(--fr-docs-brand-border);
  background: linear-gradient(155deg, var(--fr-docs-surface) 0%, var(--fr-docs-brand-soft) 100%);
}
.gva-quote-mark {
  display: block;
  font: 700 32px/0.8 Georgia, serif;
  color: var(--vp-c-brand-1);
  margin-bottom: 6px;
}
.gva-share-card blockquote {
  margin: 0;
  padding: 0;
  border: 0;
  font: 600 17px/1.45 Georgia, 'Noto Serif SC', serif;
  color: var(--fr-ink);
}
.gva-share-tr {
  margin-top: 10px !important;
  color: var(--vp-c-brand-1);
  font-size: 14px;
  font-weight: 500;
  opacity: 0.35;
  transition: opacity 0.3s ease;
}
.gva-share-tr.show {
  opacity: 1;
}
.gva-share-meta {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--fr-docs-line);
  font-size: 11px;
  color: var(--fr-muted);
}

.gva-shortcut-board {
  display: flex;
  justify-content: center;
}
.gva-shortcut-keys {
  width: min(420px, 100%);
  padding: 18px 20px;
  border-radius: 12px;
  border: 1px solid var(--fr-docs-line);
  background: var(--fr-docs-surface);
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}
.gva-kbd-stage {
  display: flex;
  align-items: center;
  gap: 8px;
}
.gva-big-kbd {
  min-width: 44px;
  padding: 6px 12px;
  font-size: 15px;
  border-bottom-width: 3.5px;
}
.gva-plus {
  font-size: 13px;
  color: var(--fr-muted);
}
.gva-shortcut-label {
  font-size: 14px;
  font-weight: 600;
  color: var(--fr-ink);
}
.gva-shortcut-keys small {
  font-size: 11px;
  color: var(--fr-muted);
}

@container (max-width: 560px) {
  .gva-split,
  .gva-area-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (prefers-reduced-motion: reduce) {
  .gva-scanline {
    animation: none;
  }
  .gva-trans,
  .gva-vc-tr,
  .gva-video-track i,
  .gva-ball {
    transition: none;
    transform: none;
  }
}
</style>
