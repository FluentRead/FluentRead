<!--
 @file src/app/popup/PopupDonationOverlay.vue
 文件职责：承载 Popup 顶部赞赏入口按需展开的赞赏弹窗覆盖层，隔离二维码放大交互与外部赞赏链接以减轻主弹窗首屏加载体积。
 主要内容：渲染带无障碍对话框语义的赞赏覆盖层、关闭按钮、支持点击放大与还原的微信赞赏码（保留 public 静态路径避免重复打包）以及 Ko-fi 外部支持链接；通过回调将弹窗卡片 DOM 引用回传父组件以维持键盘 Tab 焦点闭环与关闭后焦点复原。
 模块边界：本组件属于 app/popup 表现子组件，仅接收父级受控状态与动作回调，不直接管理配置持久化、键盘全局监听或 Safari 平台可见性判断。
-->
<template>
  <div
    class="donation-overlay"
    role="dialog"
    aria-modal="true"
    aria-labelledby="donation-title"
    :onClick="overlayAction"
  >
    <section :ref="bindCardRef" class="donation-card" tabindex="-1">
      <button class="donation-close" type="button" :aria-label="t('popup.donationClose')" :onClick="closeAction">×</button>
      <h2 id="donation-title">{{ t('popup.donationTitle') }}</h2>
      <p class="donation-description">{{ t('popup.donationDescription') }}</p>
      <section class="donation-method donation-wechat">
        <div class="donation-method-heading">
          <h3>{{ t('popup.donationWechat') }}</h3>
          <span v-if="t('popup.donationWechat') !== 'WeChat Support'">WeChat Support</span>
        </div>
        <button
          class="donation-qr-frame"
          :class="{ 'is-enlarged': qrEnlarged }"
          type="button"
          :aria-pressed="qrEnlarged"
          :aria-label="t(qrEnlarged ? 'popup.donationRestoreCode' : 'popup.donationEnlargeCode')"
          @click="$emit('toggle-qr')"
        >
          <!-- 绑定表达式让模板编译器保留 public 路径，避免再打包一份带 hash 的同图。 -->
          <img :src="'/misc/approve.jpg'" :alt="t('popup.donationCodeAlt')" width="1152" height="1152" />
        </button>
        <p class="donation-method-note">{{ t(qrEnlarged ? 'popup.donationScanEnlarged' : 'popup.donationScan') }}</p>
      </section>
      <a class="donation-method donation-kofi" href="https://ko-fi.com/thinkstu" target="_blank" rel="noopener noreferrer">
        <span class="donation-kofi-mark" aria-hidden="true"><Coffee /></span>
        <span class="donation-kofi-copy">
          <strong>Ko-fi <span aria-hidden="true">↗</span></strong>
          <span>{{ t('popup.donationKofi') }}</span>
          <small>ko-fi.com/thinkstu</small>
        </span>
      </a>
    </section>
  </div>
</template>

<script lang="ts" setup>
import {Coffee} from '@element-plus/icons-vue';
import {useUiI18n} from '@/src/ui/i18n';
import './popup-donation.css';

const props = defineProps<{
  qrEnlarged: boolean;
  overlayAction: (event: MouseEvent) => void;
  closeAction: () => void;
  cardRefAction: (element: HTMLElement | null) => void;
}>();

defineEmits<{
  (event: 'toggle-qr'): void;
}>();

const {t} = useUiI18n();

function bindCardRef(element: unknown) {
  props.cardRefAction(element ? (element as HTMLElement) : null);
}
</script>
