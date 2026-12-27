<!--
 @file src/app/popup/PopupServiceAvatar.vue
 文件职责：为 Popup 服务摘要中的固定 25×25px 头像槽位提供零 CLS 的轻量服务品牌图标组件，避免主弹窗冷启动静态拉入 40.9 KiB Lobe-Icons 路径表。
 主要内容：内置几何与多色 SVG（微软、谷歌、B 站、免费翻译、DeepLX、小牛、有道、Chrome 内置、本地翻译、RapidMLX 及自定义供应商）同步渲染；其余 Lobe-Icons 品牌先渲染固定 25×25px 同色调底框（CLS = 0），再按需动态导入 @/src/ui/assets/serviceBrandIcons 补齐路径。
 模块边界：仅用于 PopupApp.vue 服务摘要的 25×25px 固定槽位；ServiceIcon.vue 保持 100% 同步供设置页、侧边栏、服务抽屉与 SSR 单测使用。
-->
<template>
  <span
    class="service-brand-icon service-brand-icon--small"
    :class="`service-brand-icon--${tone}`"
    :data-service="service"
    :title="label || service"
    aria-hidden="true"
  >
    <svg v-if="brandIcon" viewBox="0 0 24 24" class="service-brand-mark" role="img" data-brand-icon="true" fill-rule="evenodd">
      <path v-for="(attributes, index) in brandIcon" :key="index" v-bind="attributes" />
    </svg>
    <svg v-else-if="service === 'microsoft'" viewBox="0 0 24 24" role="img">
      <rect x="3" y="3" width="8" height="8" fill="rgb(243 83 37)" />
      <rect x="13" y="3" width="8" height="8" fill="rgb(129 188 6)" />
      <rect x="3" y="13" width="8" height="8" fill="rgb(5 166 240)" />
      <rect x="13" y="13" width="8" height="8" fill="rgb(255 186 8)" />
    </svg>
    <svg v-else-if="service === 'bilibili' || service === 'bilibiliFree'" viewBox="0 0 24 24" role="img"><path d="M7 6h10a4 4 0 0 1 4 4v6a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4v-6a4 4 0 0 1 4-4Z" /><path d="m8 2 3 4m5-4-3 4M8 11v4m8-4v4m-6 2h4" /></svg>
    <svg v-else-if="service === 'freeTranslation'" viewBox="0 0 24 24" role="img">
      <path d="M5 7h10M5 12h7M5 17h5" />
      <path d="m15 9 4 3-4 3M19 12H9" />
    </svg>
    <svg v-else-if="service === 'yandexFree'" viewBox="0 0 24 24" role="img"><path d="M15 4h-3a5 5 0 0 0 0 10h3M15 4v16M12 14l-5 6" /></svg>
    <svg v-else-if="service === 'volcengineFree'" viewBox="0 0 24 24" role="img"><path d="m4 19 7-14 2 7 3-4 4 11H4Z" /></svg>
    <svg v-else-if="service === 'youdaoFree'" viewBox="0 0 24 24" role="img">
      <path d="M5 6h14M7 6v3a5 5 0 0 0 10 0V6M12 4v16M8 20h8" />
    </svg>
    <svg v-else-if="service === 'myMemory'" viewBox="0 0 24 24" role="img">
      <path d="M4 5h6a3 3 0 0 1 3 3v12a4 4 0 0 0-3-2H4V5ZM13 8a3 3 0 0 1 3-3h4v13h-4a4 4 0 0 0-3 2" />
      <path d="M7 9h3M7 12h3M16 9h1M16 12h1" />
    </svg>
    <svg v-else-if="service === 'google'" viewBox="0 0 24 24" role="img">
      <path d="M23 12.245c0-.905-.075-1.565-.236-2.25h-10.54v4.083h6.186c-.124 1.014-.797 2.542-2.294 3.569l-.021.136 3.332 2.53.23.022C21.779 18.417 23 15.593 23 12.245z" fill="rgb(66 133 244)" />
      <path d="M12.225 23c3.03 0 5.574-.978 7.433-2.665l-3.542-2.688c-.948.648-2.22 1.1-3.891 1.1a6.745 6.745 0 0 1-6.386-4.572l-.132.011-3.465 2.628-.045.124C4.043 20.531 7.835 23 12.225 23z" fill="rgb(52 168 83)" />
      <path d="M5.84 14.175A6.65 6.65 0 0 1 5.463 12c0-.758.138-1.491.361-2.175l-.006-.147-3.508-2.67-.115.054A10.831 10.831 0 0 0 1 12c0 1.772.436 3.447 1.197 4.938l3.642-2.763z" fill="rgb(251 188 5)" />
      <path d="M12.225 5.253c2.108 0 3.529.892 4.34 1.638l3.167-3.031C17.787 2.088 15.255 1 12.225 1 7.834 1 4.043 3.469 2.197 7.062l3.63 2.763a6.77 6.77 0 0 1 6.398-4.572z" fill="rgb(235 67 53)" />
    </svg>
    <svg v-else-if="service === 'deeplx'" viewBox="0 0 24 24" role="img">
      <path d="M4.5 4.5h8.7a5.8 5.8 0 1 1 0 11.6H9.5l-5 3.4V4.5Z" />
      <path d="m10.5 10 5 6m0-6-5 6" />
    </svg>
    <svg v-else-if="service === 'xiaoniu'" viewBox="0 0 24 24" role="img">
      <path d="M7 8.5 4.3 5.6M17 8.5l2.7-2.9M6.1 10.5a5.9 5.9 0 0 1 11.8 0v4.1a5.9 5.9 0 0 1-11.8 0v-4.1Z" />
      <path d="M9 13h.1M15 13h.1M10 16c1.2.8 2.8.8 4 0" />
    </svg>
    <svg v-else-if="service === 'youdao'" viewBox="0 0 24 24" role="img">
      <path d="M5 5h10a3 3 0 0 1 3 3v9h-7l-6 3V5ZM8 9h7M8 12h5" />
    </svg>
    <svg v-else-if="service === 'chromeTranslator'" viewBox="0 0 24 24" role="img">
      <path d="M12 4a8 8 0 0 1 6.9 4H12a4 4 0 0 0 0 8h.2A8 8 0 1 1 12 4Z" />
      <path d="M12 8h6.9M12 16l3.5-6" />
      <circle cx="12" cy="12" r="2.5" />
    </svg>
    <svg v-else-if="service === 'localTranslation'" viewBox="0 0 24 24" role="img">
      <rect x="4" y="5" width="16" height="14" rx="2" />
      <path d="M8 9h8M8 13h5M8 16h3" />
      <path d="m16 13 2 2-2 2" />
    </svg>
    <svg v-else-if="service === 'rapidmlx'" viewBox="0 0 24 24" role="img">
      <path d="M8 6h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2Z" />
      <path d="M9.5 3v3M14.5 3v3M9.5 18v3M14.5 18v3M3 9.5h3M3 14.5h3M18 9.5h3M18 14.5h3" />
      <path d="m12.8 8.8-2.6 3.4h2.1l-.5 3 2.6-3.4h-2.1l.5-3Z" />
    </svg>
    <svg v-else-if="isCustomOpenAIService" viewBox="0 0 24 24" role="img">
      <path d="M12 5v14M5 12h14" />
    </svg>
    <svg v-else-if="isCustomScriptService" viewBox="0 0 24 24" role="img">
      <path d="m9 8-4 4 4 4M15 8l4 4-4 4M13 6l-2 12" />
    </svg>
    <svg v-else-if="brandIconsLoaded" viewBox="0 0 24 24" role="img" data-service-icon-fallback="true">
      <path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3ZM4 7.5l8 4.5 8-4.5M12 12v9" />
    </svg>
  </span>
</template>

<script lang="ts">
import {shallowRef} from 'vue';
import type {getServiceBrandIcon as GetServiceBrandIconFn} from '@/src/ui/assets/serviceBrandIcons';

const BUILTIN_AVATAR_SERVICES = new Set([
  'microsoft',
  'bilibili',
  'bilibiliFree',
  'freeTranslation',
  'yandexFree',
  'volcengineFree',
  'youdaoFree',
  'myMemory',
  'google',
  'deeplx',
  'xiaoniu',
  'youdao',
  'chromeTranslator',
  'localTranslation',
  'rapidmlx',
]);

const brandIconResolver = shallowRef<typeof GetServiceBrandIconFn | null>(null);
const brandIconsLoaded = shallowRef(false);
let brandIconsPromise: Promise<void> | undefined;

export function ensurePopupServiceBrandIconsLoaded(): Promise<void> {
  if (brandIconsLoaded.value) return Promise.resolve();
  return (brandIconsPromise ??= import('@/src/ui/assets/serviceBrandIcons')
    .then((mod) => {
      brandIconResolver.value = mod.getServiceBrandIcon;
      brandIconsLoaded.value = true;
    })
    .catch(() => {
      brandIconsPromise = undefined;
      brandIconsLoaded.value = true;
    }));
}
</script>

<script setup lang="ts">
import {computed, watch} from 'vue';
import {isCustomOpenAIProviderId, isCustomScriptProviderId} from '@/src/core/config/catalog/services';

const props = withDefaults(defineProps<{
  service: string;
  label?: string;
}>(), {
  label: '',
});

const isCustomOpenAIService = computed(() => isCustomOpenAIProviderId(props.service));
const isCustomScriptService = computed(() => isCustomScriptProviderId(props.service));

const needsDynamicBrandIcon = computed(() => (
  !BUILTIN_AVATAR_SERVICES.has(props.service)
  && !isCustomOpenAIService.value
  && !isCustomScriptService.value
));

watch(needsDynamicBrandIcon, (needs) => {
  if (needs && !brandIconsLoaded.value) {
    void ensurePopupServiceBrandIconsLoaded();
  }
}, {immediate: true});

const tone = computed(() => {
  if (isCustomOpenAIService.value) return 'violet';
  if (isCustomScriptService.value) return 'blue';
  if (['openai', 'chatgptPlan', 'azureOpenai', 'newapi'].includes(props.service)) return 'violet';
  if (['deepseek', 'deepL', 'deeplx', 'microsoft', 'freeTranslation', 'myMemory', 'iflyrecFree', 'lindatFree', 'tartuNlpFree'].includes(props.service)) return 'blue';
  if (['gemini', 'google', 'chromeTranslator', 'localTranslation', 'ollama', 'rapidmlx', 'googleCloudTranslation', 'glosbeFree'].includes(props.service)) return 'green';
  if (['azureTranslator', 'tencent', 'baiduTranslation'].includes(props.service)) return 'blue';
  if (['mistral', 'cohere', 'cerebras', 'togetherai', 'fireworks', 'deepinfra', 'perplexity', 'runcrate', 'cloudgpu', 'cheaperinference', 'cheapaimodel', 'opencodeZen', 'opencodeGo', 'commandcode', 'opendesign'].includes(props.service)) return 'violet';
  return 'rose';
});

const brandIcon = computed(() => {
  const resolver = brandIconResolver.value;
  if (!resolver) return undefined;
  const normalized = props.service === 'chatgptPlan' ? 'openai' : props.service;
  return resolver(normalized);
});
</script>

<style scoped>
.service-brand-icon {
  display: grid;
  place-items: center;
  flex: none;
  border-radius: 8px;
  width: 25px;
  height: 25px;
  color: rgb(212 47 96);
  background: rgb(255 234 240);
}

.service-brand-icon--blue { color: rgb(44 101 187); background: rgb(234 242 255); }
.service-brand-icon--green { color: rgb(24 131 93); background: rgb(233 248 241); }
.service-brand-icon--violet { color: rgb(105 75 194); background: rgb(240 235 255); }
.service-brand-icon[data-service='microsoft'] { background: rgb(237 243 255); }
.service-brand-icon[data-service='google'] { color: rgb(66 133 244); background: rgb(237 243 255); }
.service-brand-icon[data-service='deepL'],
.service-brand-icon[data-service='deeplx'] { color: rgb(15 91 218); background: rgb(234 242 255); }
.service-brand-icon[data-service='xiaoniu'],
.service-brand-icon[data-service='youdao'],
.service-brand-icon[data-service='doubao'] { color: rgb(229 43 98); background: rgb(255 234 240); }
.service-brand-icon[data-service='tencent'],
.service-brand-icon[data-service='azureTranslator'],
.service-brand-icon[data-service='azureOpenai'] { color: rgb(47 111 195); background: rgb(234 242 255); }
.service-brand-icon[data-service='googleCloudTranslation'] { color: rgb(26 115 232); background: rgb(237 243 255); }
.service-brand-icon[data-service='aliyunTranslation'] { color: rgb(232 104 28); background: rgb(255 241 232); }
.service-brand-icon[data-service='baiduTranslation'] { color: rgb(41 50 225); background: rgb(236 237 255); }
.service-brand-icon[data-service='volcTranslation'] { color: rgb(217 74 42); background: rgb(255 240 236); }
.service-brand-icon[data-service='ollama'],
.service-brand-icon[data-service='rapidmlx'] { color: rgb(47 58 72); background: rgb(238 241 245); }
:root.dark .service-brand-icon[data-service='ollama'],
:root.dark .service-brand-icon[data-service='rapidmlx'] {
  color: var(--fr-color-ink, rgb(241 243 247));
  background: var(--fr-neutral-badge-bg, rgb(40 46 59));
}
.service-brand-icon[data-service='chromeTranslator'] { color: rgb(22 130 92); background: rgb(232 248 240); }
.service-brand-icon[data-service='openai'],
.service-brand-icon[data-service='chatgptPlan'] { color: rgb(37 42 49); background: rgb(240 242 245); }
.service-brand-icon[data-service='gemini'] { color: rgb(91 86 214); background: rgb(240 239 255); }
.service-brand-icon[data-service='claude'] { color: rgb(182 107 67); background: rgb(255 240 232); }
.service-brand-icon[data-service='deepseek'] { color: rgb(77 108 255); background: rgb(237 241 255); }
.service-brand-icon[data-service='tongyi'],
.service-brand-icon[data-service='zhipu'],
.service-brand-icon[data-service='newapi'] { color: rgb(104 71 198); background: rgb(240 235 255); }
.service-brand-icon[data-service='moonshot'],
.service-brand-icon[data-service='lingyi'],
.service-brand-icon[data-service='baichuan'] { color: rgb(63 100 198); background: rgb(234 242 255); }
.service-brand-icon[data-service='infini'],
.service-brand-icon[data-service='openrouter'] { color: rgb(40 119 199); background: rgb(234 244 255); }
.service-brand-icon[data-service='minimax'],
.service-brand-icon[data-service='mimo'],
.service-brand-icon[data-service='jieyue'],
.service-brand-icon[data-service='huanYuan'],
.service-brand-icon[data-service='huanYuanTranslation'] { color: rgb(212 47 96); background: rgb(255 234 240); }
.service-brand-icon[data-service='groq'],
.service-brand-icon[data-service='grok'] { color: rgb(34 37 44); background: rgb(240 242 245); }
.service-brand-icon[data-service='siliconCloud'] { color: rgb(22 130 92); background: rgb(232 248 240); }
.service-brand-icon[data-service='opencodeZen'],
.service-brand-icon[data-service='opencodeGo'] { color: rgb(255 255 255); background: rgb(19 16 16); }
.service-brand-icon[data-service='commandcode'] { color: rgb(255 255 255); background: rgb(0 0 0); }
.service-brand-icon[data-service='opendesign'] { color: rgb(255 255 255); background: rgb(38 37 30); }

.service-brand-icon svg {
  width: 62%;
  height: 62%;
  fill: none;
  stroke: currentColor;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-width: 1.8;
  overflow: visible;
}
.service-brand-icon svg rect { stroke: none; }
.service-brand-icon svg circle:first-child { fill: none; }
.service-brand-icon svg.service-brand-mark { fill: currentColor; stroke: none; }
</style>
