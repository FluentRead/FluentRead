import './helpers/vueDomFixture';
import {describe, expect, it, vi} from 'vitest';

const dom = await vi.hoisted(async () => {
  const {parseHTML} = await import('linkedom');
  const {window, document} = parseHTML('<html><body></body></html>');
  const keys = ['window', 'document', 'Node', 'Element', 'HTMLElement', 'SVGElement', 'Event'] as const;
  for (const key of keys) {
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === 'window' ? window : key === 'document' ? document : (window as unknown as Record<string, unknown>)[key],
    });
  }
  return {window, document: document as unknown as Document};
});

vi.mock('@/src/ui/i18n', () => ({
  useUiI18n: () => ({
    t: (key: string, params?: Record<string, string>) =>
      params?.seconds ? `${key}:${params.seconds}` : key,
  }),
}));

import {createApp, defineComponent, h, nextTick, ref} from 'vue';
import {Config} from '@/src/core/config/model';
import VideoSubtitlePlaybackSettings from '@/src/features/settings/ui/VideoSubtitlePlaybackSettings.vue';

describe('VideoSubtitlePlaybackSettings', () => {
  it('renders skip-non-speech, pretranslation window, and editable thinking effort controls', async () => {
    const cfg = ref(new Config());
    cfg.value.service = 'gemini';
    cfg.value.model = {gemini: 'gemini-3.8-flash'};
    const root = dom.document.createElement('div');
    dom.document.body.appendChild(root);

    const app = createApp(defineComponent({
      setup() {
        return () => h(VideoSubtitlePlaybackSettings, {config: cfg.value});
      },
    }));
    app.component('ElSwitch', defineComponent({
      props: ['modelValue', 'ariaLabel'],
      emits: ['update:modelValue'],
      setup(props, {emit}) {
        return () => h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': String(Boolean(props.modelValue)),
          'aria-label': props.ariaLabel,
          onClick: () => emit('update:modelValue', !props.modelValue),
        });
      },
    }));
    const emitters = new Map<string, (value: unknown) => void>();
    app.component('ElSelect', defineComponent({
      props: ['modelValue', 'ariaLabel'],
      emits: ['update:modelValue'],
      setup(props, {emit, slots, attrs}) {
        const testId = String(attrs['data-testid'] || '');
        if (testId) emitters.set(testId, value => emit('update:modelValue', value));
        return () => h('div', {
          'data-testid': testId,
          'data-value': String(props.modelValue),
          'aria-label': props.ariaLabel,
        }, slots.default?.());
      },
    }));
    app.component('ElOption', defineComponent({
      props: ['value', 'label'],
      setup(props) {
        return () => h('span', {'data-option-value': String(props.value)}, props.label);
      },
    }));

    app.mount(root);
    await nextTick();

    const skipToggle = root.querySelector<HTMLButtonElement>('[data-testid="video-skip-non-speech-tags"]')!;
    expect(skipToggle).not.toBeNull();
    skipToggle.click();
    await nextTick();
    expect(cfg.value.videoSkipNonSpeechTags).toBe(false);

    const windowSelect = root.querySelector<HTMLElement>('[data-testid="video-pretranslation-window-seconds"]')!;
    expect(windowSelect.getAttribute('data-value')).toBe('60');
    emitters.get('video-pretranslation-window-seconds')!(90);
    await nextTick();
    expect(cfg.value.videoPretranslationWindowSeconds).toBe(90);

    const thinkingSelect = root.querySelector<HTMLElement>('[data-testid="video-thinking-effort"]')!;
    expect(thinkingSelect.getAttribute('data-value')).toBe('inherit');
    emitters.get('video-thinking-effort')!('low');
    await nextTick();
    expect(cfg.value.videoThinkingEffort).toBe('low');

    // Non-thinking MT service hides thinking effort override cleanly
    cfg.value.videoService = 'microsoft';
    await nextTick();
    expect(root.querySelector('[data-testid="video-thinking-effort"]')).toBeNull();

    app.unmount();
    root.remove();
  });
});
