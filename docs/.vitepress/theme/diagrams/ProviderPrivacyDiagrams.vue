<script setup lang="ts">
import { computed, ref } from 'vue'

const props = defineProps<{
  kind: 'provider-routing' | 'privacy-shield' | 'site-rules-priority'
  en: boolean
}>()

const t = (zh: string, english: string) => (props.en ? english : zh)

type ProviderTier = 'free' | 'cloud' | 'ai' | 'local'
const providerTier = ref<ProviderTier>('free')

const providerTiers = computed(() => [
  {
    key: 'free' as const,
    label: t('免费翻译池', 'Free pool'),
    summary: t('装完就能用，多条免费线路自动均衡与失败切线；适合日常浏览。', 'Works out of the box with auto-balanced free routes; best for everyday reading.'),
    note: t('免填密钥 · 免费线路偶尔可能限流', 'No API key · Public routes may throttle'),
    examples: ['Google', 'Microsoft', 'Bilibili', 'DeepLX'],
  },
  {
    key: 'cloud' as const,
    label: t('云厂商 API', 'Cloud APIs'),
    summary: t('速度快、稳定性高，支持多段合批；适合长文和批量文档翻译。', 'Fast and steady with segment batching; great for long articles and documents.'),
    note: t('需云账号密钥 · 按字符计费', 'Requires vendor key · Per-character billing'),
    examples: ['DeepL', 'Azure', 'Google Cloud', t('阿里云 / 腾讯云', 'Alibaba / Tencent')],
  },
  {
    key: 'ai' as const,
    label: t('AI 大模型', 'AI models'),
    summary: t('上下文理解最强，支持 AI 精翻、划词句法拆解与写作助手。', 'Best nuance and context; powers AI Context, grammar breakdown & writing assistant.'),
    note: t('需 API Key · 按 Token 计费', 'Requires API key · Token billing'),
    examples: ['DeepSeek', 'OpenAI', 'Claude', 'Gemini', t('OpenAI 兼容接口', 'OpenAI-compatible')],
  },
  {
    key: 'local' as const,
    label: t('本机离线', 'Offline local'),
    summary: t('待译文字完全不离开你的电脑，断网可用；适合隐私敏感文档。', 'Text never leaves your device and works offline; ideal for sensitive documents.'),
    note: t('免密钥 · 首次需下载模型或安装 Ollama', 'No key · Needs model download or Ollama'),
    examples: [t('内置本地模型（如 Hy-MT3）', 'Built-in local models (e.g. Hy-MT3)'), 'Ollama', t('Chrome / Edge 内置翻译', 'Browser built-in API')],
  },
])

const activeTier = computed(
  () => providerTiers.value.find((item) => item.key === providerTier.value) ?? providerTiers.value[0]
)

const shieldMode = ref<'redact' | 'block'>('redact')
const ruleScope = ref<'supplement' | 'restrict'>('supplement')
</script>

<template>
  <!-- 1. 四类翻译服务极简对比 -->
  <div v-if="kind === 'provider-routing'" class="pr-clean">
    <div class="fr-dg-tabs" role="group" :aria-label="t('对比四类翻译服务', 'Compare provider categories')">
      <button
        v-for="tier in providerTiers"
        :key="tier.key"
        type="button"
        class="fr-dg-tab"
        :aria-pressed="providerTier === tier.key"
        @click="providerTier = tier.key"
      >
        {{ tier.label }}
      </button>
    </div>

    <div class="pr-panel">
      <p class="pr-summary">{{ activeTier.summary }}</p>
      <p class="pr-note">{{ activeTier.note }}</p>
      <div class="pr-examples">
        <span v-for="ex in activeTier.examples" :key="ex" class="fr-dg-tag">{{ ex }}</span>
      </div>
    </div>
  </div>

  <!-- 2. 翻译隐私防护：极简单层 3 步流程（彻底告别满屏套娃） -->
  <div v-else-if="kind === 'privacy-shield'" class="ps-clean">
    <div class="fr-dg-tabs" role="group" :aria-label="t('切换隐私防护模式', 'Switch privacy mode')">
      <button type="button" class="fr-dg-tab" :aria-pressed="shieldMode === 'redact'" @click="shieldMode = 'redact'">
        {{ t('模式 A：本机脱敏 → 还原', 'Mode A: Redact & restore locally') }}
      </button>
      <button type="button" class="fr-dg-tab" :aria-pressed="shieldMode === 'block'" @click="shieldMode = 'block'">
        {{ t('模式 B：命中即拦截', 'Mode B: Block before sending') }}
      </button>
    </div>

    <div class="fr-dg-flow">
      <div class="fr-dg-step">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">1</span>
          <span>{{ t('本机识别敏感项', 'Detect locally') }}</span>
        </div>
        <p class="ps-line">
          {{ t('联系 ', 'Contact ') }}<mark class="ps-hit">alice@acme.test</mark>
        </p>
      </div>

      <div class="fr-dg-arrow" aria-hidden="true">→</div>

      <div class="fr-dg-step" :class="shieldMode === 'block' ? 'ps-step-block' : ''">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">2</span>
          <span>{{ shieldMode === 'redact' ? t('云端仅见占位符', 'Cloud sees placeholder') : t('本机直接阻止发送', 'Blocked locally') }}</span>
        </div>
        <p v-if="shieldMode === 'redact'" class="ps-line">
          <code>{{ t('联系 [FR_1]', 'Contact [FR_1]') }}</code>
        </p>
        <p v-else class="ps-line ps-stop">
          {{ t('✕ 请求已中止，原文未离开设备', '✕ Stopped — 0 bytes sent') }}
        </p>
      </div>

      <template v-if="shieldMode === 'redact'">
        <div class="fr-dg-arrow" aria-hidden="true">→</div>
        <div class="fr-dg-step">
          <div class="fr-dg-step-top">
            <span class="fr-dg-step-num">3</span>
            <span>{{ t('本机校验并还原', 'Restore locally') }}</span>
          </div>
          <p class="ps-line">
            {{ t('Contact ', '联系 ') }}<mark class="ps-ok">alice@acme.test</mark>
          </p>
        </div>
      </template>
    </div>
  </div>

  <!-- 3. 网站规则优先级：极简三步阶梯 -->
  <div v-else class="sr-clean">
    <div class="fr-dg-flow">
      <div class="fr-dg-step">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">1</span>
          <span>{{ t('禁用扩展', 'Disable extension') }}</span>
        </div>
        <p>{{ t('最高优先级，停用该主域名全部功能。', 'Highest priority; turns off all features on the domain.') }}</p>
      </div>
      <div class="fr-dg-arrow" aria-hidden="true">→</div>
      <div class="fr-dg-step">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">2</span>
          <span>{{ t('网站偏好', 'Site preferences') }}</span>
        </div>
        <p>{{ t('按主域名设始终翻译、仅译文或隐藏悬浮球。', 'Always translate, translation-only, or hide ball per domain.') }}</p>
      </div>
      <div class="fr-dg-arrow" aria-hidden="true">→</div>
      <div class="fr-dg-step">
        <div class="fr-dg-step-top">
          <span class="fr-dg-step-num">3</span>
          <span>{{ t('正文范围规则', 'Content scope rules') }}</span>
        </div>
        <p>{{ t('自定义规则 > 官方专站 > 通用正文识别。', 'Custom rules > Official rules > Generic detection.') }}</p>
      </div>
    </div>

    <div class="sr-mode-row">
      <div class="fr-dg-tabs sr-tabs" role="group" :aria-label="t('切换正文适配模式', 'Switch content rule mode')">
        <button type="button" class="fr-dg-tab" :aria-pressed="ruleScope === 'supplement'" @click="ruleScope = 'supplement'">
          {{ t('补充识别', 'Supplement') }}
        </button>
        <button type="button" class="fr-dg-tab" :aria-pressed="ruleScope === 'restrict'" @click="ruleScope = 'restrict'">
          {{ t('限定范围', 'Restrict') }}
        </button>
      </div>
      <span class="sr-mode-hint">
        {{
          ruleScope === 'supplement'
            ? t('保留通用识别，同时额外翻译你指定的选择器区域。', 'Keeps generic detection and adds your specified selectors.')
            : t('只翻译你指定的选择器区域，其余页面区域全部跳过。', 'Translates only your specified selectors and skips everything else.')
        }}
      </span>
    </div>
  </div>
</template>

<style scoped>
.pr-panel {
  padding: 12px 14px;
  border-radius: 8px;
  background: var(--fr-docs-surface-soft, #f7f8fb);
}
.pr-summary {
  font-size: 13px;
  color: var(--fr-docs-ink, #172033);
}
.pr-note {
  margin-top: 4px !important;
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}
.pr-examples {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 10px;
}

.ps-line {
  margin-top: 4px !important;
  color: var(--fr-docs-ink, #172033) !important;
  font-size: 12.5px !important;
}
.ps-hit {
  background: var(--fr-docs-brand-soft, #fff0f5);
  color: var(--vp-c-brand-1, #d4235a);
  padding: 1px 5px;
  border-radius: 4px;
  font-weight: 600;
}
.ps-ok {
  background: var(--fr-docs-success-soft, #eaf7f3);
  color: var(--fr-docs-success, #147e5c);
  padding: 1px 5px;
  border-radius: 4px;
  font-weight: 600;
}
.ps-step-block {
  background: var(--fr-docs-brand-soft, #fff0f5);
}
.ps-stop {
  color: var(--vp-c-brand-1, #d4235a) !important;
  font-weight: 600;
}
.ps-line code {
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--fr-docs-surface, #ffffff);
  font-size: 12px;
}

.sr-mode-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--fr-docs-line, #e7eaf1);
}
.sr-tabs {
  margin-bottom: 0;
}
.sr-mode-hint {
  font-size: 12px;
  color: var(--fr-docs-muted, #5d6678);
}
</style>
