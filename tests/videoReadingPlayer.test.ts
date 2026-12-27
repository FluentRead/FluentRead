import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {Config} from '@/src/core/config/model';
import {createVideoReadingPlayer} from '@/src/features/video-subtitle/content/readingAnnotationPlayer';
import type {VideoSubtitleCue} from '@/src/features/video-subtitle/content/youtubeSubtitleData';

const mocks = vi.hoisted(() => ({config: {} as Config, capabilities: {extensionDom: true}, youtube: true,
  annotate: vi.fn(), annotateBatch: vi.fn(), patch: vi.fn(), send: vi.fn(), choose: vi.fn(), caption: vi.fn(), reading: vi.fn()}));
vi.mock('@/src/services/config/store', () => ({config: mocks.config, requestConfigPatch: mocks.patch}));
vi.mock('@/src/platform/browser/capabilities', () => ({browserCapabilities: mocks.capabilities}));
vi.mock('@/src/platform/browser/runtimeMessages', () => ({sendRuntimeMessage: mocks.send}));
vi.mock('@/src/features/video-subtitle/content/readingAnnotationClient', () => ({annotateVideoReading: mocks.annotate, annotateVideoReadingBatch: mocks.annotateBatch}));
vi.mock('@/src/features/video-subtitle/content/youtubeSubtitleData', () => ({chooseYoutubeCaptionTrackForLocation: mocks.choose}));
vi.mock('@/src/features/video-subtitle/content/ui', () => ({
  isYouTubeVideoPage: () => mocks.youtube, isOriginalTimedTextUrl: (url: string) => !new URL(url).searchParams.has('tlang'),
  normalizeVideoSubtitleDisplayMode: (value: string) => ['original-only', 'translation-only'].includes(value) ? value : 'bilingual',
  renderHumanVideoCaption: mocks.caption, renderVideoReadingAnnotation: mocks.reading, videoUi: (key: string) => key,
}));

const flush = async () => {for (let index = 0; index < 12; index += 1) await Promise.resolve();};
const result = {text: 'konnichiwa', language: 'ja', scheme: 'fixture'};
const instances: Array<ReturnType<typeof createVideoReadingPlayer>> = [];
beforeEach(() => {
  Object.assign(mocks.config, new Config(), {on: true, videoTranslationEnabled: true, videoSubtitleVisible: true, from: 'ja'});
  mocks.capabilities.extensionDom = true; mocks.youtube = true;
  mocks.annotate.mockReset().mockResolvedValue(result); mocks.annotateBatch.mockReset().mockImplementation(async (items: Array<{text: string; language: string}>) => (
    Promise.all(items.map(async item => ({ok: true as const, result: await mocks.annotate(item.text, item.language, new AbortController().signal)})))
  ));
  mocks.patch.mockReset().mockResolvedValue(undefined);
  mocks.choose.mockReset().mockReturnValue({languageCode: 'ja'}); mocks.caption.mockReset(); mocks.reading.mockReset().mockReturnValue(true);
});
afterEach(() => {instances.splice(0).forEach(instance => instance.destroy()); vi.unstubAllGlobals(); vi.restoreAllMocks();});

function fixture() {
  const {document, window} = parseHTML('<html><body><div id="player"></div><div id="caption"></div></body></html>');
  vi.stubGlobal('location', new URL('https://www.youtube.com/watch?v=reading'));
  let visibility = 'visible'; Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => visibility});
  vi.stubGlobal('window', window); vi.stubGlobal('document', document);
  const player = document.getElementById('player')!, caption = document.getElementById('caption')!;
  const context: {key: string; captured?: {url: string}; cues: VideoSubtitleCue[]} = {key: 'track', cues: [{startMs: 0, durationMs: 1000, text: 'こんにちは'}]};
  const ports = {getPlayer: vi.fn((): HTMLElement | null => player), canRead: vi.fn(() => true), getSourceContext: vi.fn(() => context),
    nativeSync: vi.fn(), scheduleLayout: vi.fn(), updateMenu: vi.fn(), updateCaption: vi.fn(), resetCaption: vi.fn()};
  const reading = createVideoReadingPlayer(ports); instances.push(reading);
  const render = (text = 'こんにちは') => reading.renderCaption(player, caption, text, '译文');
  const menu = document.createElement('div');
  menu.innerHTML = '<button data-action="toggle-reading-annotation"><svg aria-hidden="true"></svg></button><span data-reading-status></span><button data-action="retry-reading-annotation"></button><button data-reading-bilingual data-action="show-reading-original"></button>';
  return {document, window, player, caption, context, ports, reading, render, menu,
    visibility(value: string) {visibility = value; document.dispatchEvent(new window.Event('visibilitychange'));}};
}

describe('播放器读音与原轨上下文所有权', () => {
  it('图标操作只切换读音设置，开关状态保留可访问名称与图形节点', () => {
    const f = fixture();
    const toggle = f.menu.querySelector<HTMLButtonElement>('[data-action="toggle-reading-annotation"]')!;
    const icon = toggle.querySelector('svg')!;
    f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(toggle.getAttribute('aria-label')).toBe('video.readingAnnotation.label');
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(f.reading.handleAction('toggle-reading-annotation')).toBe(true);
    expect(mocks.patch).toHaveBeenLastCalledWith({videoSubtitleAppearance: {
      ...mocks.config.videoSubtitleAppearance, readingAnnotation: true,
    }}, mocks.send);
    mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('video.readingAnnotation.label');
    expect(toggle.textContent).toBe('');
    expect(toggle.querySelector('svg')).toBe(icon);
    f.reading.handleAction('toggle-reading-annotation');
    expect(mocks.patch).toHaveBeenLastCalledWith({videoSubtitleAppearance: {
      ...mocks.config.videoSubtitleAppearance, readingAnnotation: false,
    }}, mocks.send);
    expect(mocks.annotate).not.toHaveBeenCalled();
  });

  it('默认关闭仅渲染原字幕，不读取语言脚本或启动读音，空句及不可见状态也提前结束', async () => {
    const f = fixture(); expect(f.reading.enabled()).toBe(false); f.render();
    expect(mocks.caption).toHaveBeenCalledWith(f.player, f.caption, 'こんにちは', '译文');
    expect(f.ports.getSourceContext).not.toHaveBeenCalled(); expect(mocks.choose).not.toHaveBeenCalled();
    mocks.config.videoSubtitleAppearance.readingAnnotation = true; f.render('');
    f.ports.canRead.mockReturnValue(false); f.render(); f.ports.canRead.mockReturnValue(true);
    mocks.config.videoSubtitleDisplayMode = 'translation-only'; f.render(); mocks.config.videoSubtitleDisplayMode = 'bilingual';
    f.visibility('hidden'); f.render(); await flush();
    expect(mocks.annotate).not.toHaveBeenCalled(); expect(f.ports.getSourceContext).not.toHaveBeenCalled();
    f.reading.clear(); f.reading.reset(); expect(f.reading.state.status).toBe('idle');
  });

  it('只在来源上下文变化时重新解析语言，状态变动按需布局，缺播放器不写DOM', async () => {
    const f = fixture(); mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    mocks.reading.mockReturnValueOnce(false); f.render(); await flush();
    expect(mocks.choose).toHaveBeenCalledOnce(); expect(f.reading.state.result).toEqual(result);
    expect(f.ports.scheduleLayout).toHaveBeenCalledOnce(); expect(f.ports.nativeSync).toHaveBeenCalledTimes(2);
    f.render(); await flush(); expect(mocks.choose).toHaveBeenCalledOnce(); expect(mocks.annotate).toHaveBeenCalledOnce();
    f.context.key = 'another-track'; f.render(); expect(mocks.choose).toHaveBeenCalledTimes(2);
    mocks.config.from = 'auto'; f.render(); expect(mocks.choose).toHaveBeenCalledTimes(3);
    f.ports.getPlayer.mockReturnValue(null); f.reading.clear();
    expect(mocks.reading).toHaveBeenLastCalledWith(f.player, 'konnichiwa', 'ja');
    expect(f.ports.updateMenu).toHaveBeenCalledTimes(3);
  });

  it('连续换句复用同轨语言解析，每轮只读取一次上下文，轨道URL变更立即取消旧语言任务', async () => {
    const f = fixture(); mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    for (let index = 0; index < 40; index += 1) { f.render(`こんにちは ${index}`); await flush(); }
    expect(mocks.choose).toHaveBeenCalledOnce();
    expect(f.ports.getSourceContext).toHaveBeenCalledTimes(40);
    expect(mocks.annotate).toHaveBeenCalledTimes(40);
    for (let index = 0; index < 40; index += 1) expect(f.reading.sourceContext.getLanguage()).toBe('ja');
    expect(mocks.choose).toHaveBeenCalledOnce();

    // 同一媒体上下文被显式重置时，允许原生播放器的新轨道元数据重新参与解析。
    f.reading.reset(); f.render('こんにちは 안녕'); await flush();
    expect(mocks.choose).toHaveBeenCalledTimes(2);

    // 来源标识可能尚未刷新；不能仅凭相同 key 保留上一条轨道的语言。
    f.context.captured = {url: 'https://www.youtube.com/api/timedtext?lang=ja'};
    mocks.annotate.mockImplementationOnce(() => new Promise(() => undefined));
    f.render('こんにちは 안녕 新しい'); await flush();
    const oldSignal = mocks.annotate.mock.calls.at(-1)![2] as AbortSignal;
    f.context.captured.url = 'https://www.youtube.com/api/timedtext?lang=ko';
    f.render('こんにちは 안녕 新しい'); await flush();
    expect(oldSignal.aborted).toBe(true);
    expect(mocks.annotate).toHaveBeenLastCalledWith('こんにちは 안녕 新しい', 'ko', expect.any(AbortSignal));
    expect(mocks.choose).toHaveBeenCalledTimes(2);
    expect(f.ports.getSourceContext).toHaveBeenCalledTimes(83);
  });

  it('学习上下文在读音关闭时仍可读取，翻译轨被排除，语言尊重原轨并提供元数据回退', () => {
    const f = fixture(); expect(f.reading.sourceContext.getCues()).toBe(f.context.cues);
    f.context.captured = {url: 'https://www.youtube.com/api/timedtext?lang=ja&tlang=en'};
    expect(f.reading.sourceContext.getCues()).toEqual([]); expect(f.reading.sourceContext.getLanguage()).toBe('ja');
    f.context.captured.url = 'https://www.youtube.com/api/timedtext?lang=ko';
    expect(f.reading.sourceContext.getCues()).toBe(f.context.cues); expect(f.reading.sourceContext.getLanguage()).toBe('ko');
    f.context.captured = undefined; mocks.choose.mockReturnValue(null); expect(f.reading.sourceContext.getLanguage()).toBe('ja');
    mocks.youtube = false; f.context.key = 'x:native:ru'; expect(f.reading.sourceContext.getLanguage()).toBe('ru');
    mocks.config.videoSourceLanguage = 'th'; f.context.key = 'x:native:original'; expect(f.reading.sourceContext.getLanguage()).toBe('th');
    f.context.key = 'x:captions'; expect(f.reading.sourceContext.getLanguage()).toBe('th');
    expect(mocks.annotate).not.toHaveBeenCalled();
  });

  it('菜单反映等待、失败、语言、模式与能力；重试只交回当前句，开关保留所有外观字段', async () => {
    const f = fixture(), toggle = f.menu.querySelector<HTMLButtonElement>('[data-action="toggle-reading-annotation"]')!;
    const status = f.menu.querySelector<HTMLElement>('[data-reading-status]')!, retry = f.menu.querySelector<HTMLButtonElement>('[data-action="retry-reading-annotation"]')!;
    f.reading.syncMenu(f.menu, false, 'bilingual'); expect(toggle.disabled).toBe(true); expect(status.hidden).toBe(true);
    expect(toggle.getAttribute('aria-label')).toBe('video.readingAnnotation.label');
    mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    let reject!: (error: Error) => void; mocks.annotate.mockImplementationOnce(() => new Promise((_, no) => {reject = no;}));
    f.render(); await flush(); f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(toggle.disabled).toBe(false); expect(toggle.getAttribute('aria-checked')).toBe('true'); expect(toggle.getAttribute('aria-label')).toBe('video.readingAnnotation.label');
    expect(status.textContent).toBe(''); expect(status.hidden).toBe(true); expect(retry.hidden).toBe(true);
    reject(new Error('failed')); await flush(); f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(status.textContent).toBe('video.readingAnnotation.error'); expect(retry.hidden).toBe(false);
    const bilingual = f.menu.querySelector<HTMLButtonElement>('[data-reading-bilingual]')!;
    f.reading.syncMenu(f.menu, true, 'translation-only');
    expect(retry.hidden).toBe(true); expect(bilingual.hidden).toBe(false); expect(bilingual.disabled).toBe(false);
    f.reading.syncMenu(f.menu, false, 'translation-only');
    expect(status.hidden).toBe(true); expect(retry.hidden).toBe(true); expect(bilingual.hidden).toBe(true); expect(bilingual.disabled).toBe(true);
    f.reading.syncMenu(f.menu, true, 'bilingual'); expect(bilingual.hidden).toBe(true);
    expect(f.reading.handleAction('retry-reading-annotation')).toBe(true); expect(f.ports.updateCaption).toHaveBeenCalledOnce();
    f.render(); await flush(); f.reading.syncMenu(f.menu, true, 'bilingual'); expect(status.hidden).toBe(true);
    f.reading.syncMenu(f.menu, true, 'translation-only'); expect(status.textContent).toBe('video.readingAnnotation.originalRequired');
    mocks.capabilities.extensionDom = false; f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(toggle.disabled).toBe(true); expect(status.textContent).toBe('video.readingAnnotation.unavailable');
    expect(f.reading.handleAction(undefined)).toBe(false);
    expect(f.reading.handleAction('toggle-subtitle-downloads')).toBe(false);
    expect(mocks.patch).not.toHaveBeenCalled();
    const appearance = {...mocks.config.videoSubtitleAppearance}; expect(f.reading.handleAction('toggle-reading-annotation')).toBe(true);
    expect(mocks.patch).toHaveBeenCalledWith({videoSubtitleAppearance: {...appearance, readingAnnotation: false}}, mocks.send);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined); mocks.patch.mockRejectedValueOnce(new Error('offline'));
    f.reading.handleAction('toggle-reading-annotation'); await flush(); expect(warning).toHaveBeenCalledWith('[FluentRead] 视频字幕设置保存失败', expect.any(Error));
    f.reading.syncMenu(f.document.createElement('div'), true, 'bilingual'); toggle.replaceChildren(); f.reading.syncMenu(f.menu, true, 'bilingual');
  });

  it('换句时无适用语言、空结果和等待期间不插入提示，失败仍可重试', async () => {
    const f = fixture(), status = f.menu.querySelector<HTMLElement>('[data-reading-status]')!, retry = f.menu.querySelector<HTMLButtonElement>('[data-action="retry-reading-annotation"]')!;
    mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    mocks.choose.mockReturnValue({languageCode: 'en'}); f.render('Hello'); await flush(); f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(f.reading.state.status).toBe('no-reading'); expect(status.textContent).toBe('');
    expect(status.hidden).toBe(true); expect(retry.hidden).toBe(true); expect(mocks.annotate).not.toHaveBeenCalled();
    f.render(''); f.reading.syncMenu(f.menu, true, 'bilingual'); expect(status.hidden).toBe(true);
    f.context.key = 'japanese-track'; mocks.choose.mockReturnValue({languageCode: 'ja'});
    let finish!: (value: null) => void;
    mocks.annotate.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
    f.render(); await flush(); f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(f.reading.state.status).toBe('loading'); expect(status.hidden).toBe(true); expect(retry.hidden).toBe(true);
    finish(null); await flush(); f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(f.reading.state.status).toBe('no-reading');
    expect(status.textContent).toBe(''); expect(status.hidden).toBe(true); expect(retry.hidden).toBe(true); expect(mocks.annotate).toHaveBeenCalledOnce();
    f.render(); await flush(); expect(mocks.annotate).toHaveBeenCalledOnce();
    mocks.config.videoSubtitleAppearance.readingAnnotation = false; f.reading.syncConfig(mocks.config); f.reading.syncMenu(f.menu, true, 'bilingual');
    expect(status.hidden).toBe(true); expect(retry.hidden).toBe(true);
  });

  it('模式变化重新授予同句翻译资格，关闭与隐藏取消在途，销毁后移除页面监听', async () => {
    const f = fixture(); mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    mocks.annotate.mockImplementation(() => new Promise(() => undefined));
    f.render(); await flush(); const signal = mocks.annotate.mock.calls[0][2] as AbortSignal;
    f.visibility('visible'); expect(signal.aborted).toBe(false); f.visibility('hidden'); expect(signal.aborted).toBe(true);
    f.visibility('visible'); f.render(); await flush();
    f.reading.syncConfig(mocks.config); expect(f.ports.resetCaption).not.toHaveBeenCalled();
    mocks.config.videoSubtitleDisplayMode = 'original-only'; f.reading.syncConfig(mocks.config);
    expect(f.ports.resetCaption).toHaveBeenCalledWith(true); expect(f.reading.state.status).toBe('loading');
    mocks.config.videoSubtitleDisplayMode = 'translation-only'; f.reading.syncConfig(mocks.config);
    expect(f.ports.resetCaption).toHaveBeenCalledWith(false); expect(f.reading.state.status).toBe('idle');
    mocks.config.videoSubtitleDisplayMode = 'bilingual';
    for (const key of ['on', 'videoTranslationEnabled', 'videoSubtitleVisible'] as const) {
      mocks.config[key] = false; f.reading.syncConfig(mocks.config); mocks.config[key] = true;
    }
    mocks.config.videoSubtitleAppearance.readingAnnotation = false; f.reading.syncConfig(mocks.config);
    const remove = vi.spyOn(f.document, 'removeEventListener'); f.reading.destroy();
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('配置通知使用传入快照立即撤回关闭的读音，尚未更新的共享对象不保留任务', async () => {
    const f = fixture(); mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    mocks.annotate.mockImplementation(() => new Promise(() => undefined));
    f.render(); await flush();
    const signal = mocks.annotate.mock.calls[0][2] as AbortSignal;
    const next = new Config();
    next.videoSubtitleAppearance.readingAnnotation = false;
    f.reading.syncConfig(next);
    expect(signal.aborted).toBe(true); expect(f.reading.state.status).toBe('idle');
    expect(mocks.config.videoSubtitleAppearance.readingAnnotation).toBe(true);
  });

  it('页面重新可见时恢复暂停画面的读音，状态未变时不重复刷新菜单，自动与显式预取后续字幕', async () => {
    const f = fixture();
    mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    f.context.cues = [
      {startMs: 0, durationMs: 1000, text: 'こんにちは'},
      {startMs: 1000, durationMs: 1000, text: 'おはよう'},
      {startMs: 2000, durationMs: 1000, text: 'ありがとう'},
      {startMs: 3000, durationMs: 1000, text: 'こんばんは'},
      {startMs: 4000, durationMs: 1000, text: 'おやすみ'},
    ];
    mocks.annotate.mockImplementation(async (text: string, language: string) => ({text: `R:${text}`, language, scheme: 'fixture'}));
    expect(f.reading.session).toBeTruthy();

    // 渲染首句时自动预取后续 3 条字幕并合并为单次 batch 调用。
    f.render('こんにちは');
    await flush();
    expect(mocks.annotateBatch).toHaveBeenCalledTimes(1);
    expect(mocks.annotate.mock.calls.map(call => call[0])).toEqual(['こんにちは', 'おはよう', 'ありがとう', 'こんばんは']);

    // 切到已预取的下一句时状态仍为 ready，不重复调用 updateMenu。
    const menuCalls = f.ports.updateMenu.mock.calls.length;
    f.render('おはよう');
    await flush();
    expect(f.reading.state.result?.text).toBe('R:おはよう');
    expect(f.ports.updateMenu).toHaveBeenCalledTimes(menuCalls);

    // 显式 prefetchUpcoming 预取后续最多 3 条字幕，末尾空窗口及边界与关闭状态下安全跳过。
    f.reading.prefetchUpcoming(f.context.cues, 0);
    await flush();
    f.reading.prefetchUpcoming(f.context.cues, 2500);
    await flush();
    expect(f.reading.session.peek('おやすみ', 'ja')?.text).toBe('R:おやすみ');
    f.reading.prefetchUpcoming(f.context.cues, 99_999);
    f.reading.prefetchUpcoming([], 0);
    f.reading.prefetchUpcoming(f.context.cues, Number.NaN);
    // 渲染不在 cues 列表中的文本时不报错。
    f.render('さようなら');
    await flush();

    // 标签页切走清除读音，切回 visible 时触发 updateCaption 恢复暂停画面读音。
    f.ports.updateCaption.mockClear();
    f.visibility('hidden');
    expect(f.reading.state.status).toBe('idle');
    f.visibility('visible');
    expect(f.ports.updateCaption).toHaveBeenCalledOnce();
    // 禁用读音后切回 visible 不触发 updateCaption。
    mocks.config.videoSubtitleAppearance.readingAnnotation = false;
    f.visibility('visible');
    expect(f.ports.updateCaption).toHaveBeenCalledOnce();
  });

  it('按字幕数组惰性索引保持首次匹配语义，数组长度变化时重建索引', async () => {
    const f = fixture();
    mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    f.context.cues = [
      {startMs: 0, durationMs: 1000, text: '  同じ文  '},
      {startMs: 1000, durationMs: 1000, text: '二番目'},
      {startMs: 2000, durationMs: 1000, text: '三番目'},
      {startMs: 3000, durationMs: 1000, text: '同じ文'},
      {startMs: 4000, durationMs: 1000, text: '五番目'},
    ];
    mocks.annotate.mockImplementation(async (text: string, language: string) => ({text: `R:${text}`, language, scheme: 'fixture'}));

    // 重复句保持首次匹配（index 0），预取其后的 index 1..3，而不是 index 4。
    f.render('同じ文');
    await flush();
    expect(mocks.annotate.mock.calls.map(call => call[0])).toEqual(['同じ文', '二番目', '三番目']);
    expect(f.reading.session.peek('五番目', 'ja')).toBeUndefined();

    // 原地追加新字幕导致长度变化后，重建索引并能定位并预取新句后续。
    f.context.cues.push(
      {startMs: 5000, durationMs: 1000, text: '六番目'},
      {startMs: 6000, durationMs: 1000, text: '七番目'},
    );
    f.render('五番目');
    await flush();
    expect(f.reading.session.peek('六番目', 'ja')?.text).toBe('R:六番目');
    expect(f.reading.session.peek('七番目', 'ja')?.text).toBe('R:七番目');
  });

  it('重复句按播放时间、连续位置与回拖 seek 正确消歧并预取对应后续字幕', async () => {
    const cues: VideoSubtitleCue[] = [
      {startMs: 0, durationMs: 1000, text: 'はい'},
      {startMs: 1000, durationMs: 1000, text: '一番目'},
      {startMs: 2000, durationMs: 1000, text: '二番目'},
      {startMs: 3000, durationMs: 1000, text: 'はい'},
      {startMs: 4000, durationMs: 1000, text: 'はい'},
      {startMs: 5000, durationMs: 1000, text: '三番目'},
      {startMs: 6000, durationMs: 1000, text: '四番目'},
    ];
    let currentTimeMs = 4500;
    const {document, window} = parseHTML('<html><body><div id="player"></div><div id="caption"></div></body></html>');
    vi.stubGlobal('location', new URL('https://www.youtube.com/watch?v=dup'));
    Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'visible'});
    vi.stubGlobal('window', window); vi.stubGlobal('document', document);
    const player = document.getElementById('player')!, caption = document.getElementById('caption')!;
    const ports = {
      getPlayer: () => player,
      canRead: () => true,
      getSourceContext: () => ({key: 'track', cues}),
      getCurrentTimeMs: () => currentTimeMs,
      nativeSync: vi.fn(),
      scheduleLayout: vi.fn(),
      updateMenu: vi.fn(),
      updateCaption: vi.fn(),
      resetCaption: vi.fn(),
    };
    mocks.config.videoSubtitleAppearance.readingAnnotation = true;
    mocks.annotate.mockImplementation(async (text: string, language: string) => ({text: `R:${text}`, language, scheme: 'fixture'}));
    const reader = createVideoReadingPlayer(ports);
    instances.push(reader);

    // 播放到 4500ms 的连续重复句「はい」(index 4)，应预取 index 5..6 而非跳回 index 1。
    reader.renderCaption(player, caption, 'はい', '是');
    await flush();
    expect(reader.session.peek('三番目', 'ja')?.text).toBe('R:三番目');
    expect(reader.session.peek('四番目', 'ja')?.text).toBe('R:四番目');
    expect(reader.session.peek('一番目', 'ja')).toBeUndefined();

    // 切换文本后回拖 seek 到 200ms 再渲染「はい」，应重新定位到 index 0 并预取 index 1..2。
    currentTimeMs = 200;
    reader.renderCaption(player, caption, '二番目', '第二', 2500);
    await flush();
    reader.renderCaption(player, caption, 'はい', '是');
    await flush();
    expect(reader.session.peek('一番目', 'ja')?.text).toBe('R:一番目');

    // 无 getCurrentTimeMs 时依赖 lastCueIndex 前向单调消歧，避免错误回跳。
    const f = fixture();
    f.context.cues = cues;
    f.render('二番目');
    await flush();
    f.reading.session.clear();
    f.render('はい');
    await flush();
    // index 2 后最近的「はい」是 index 3（前向优先），应预取 index 5 «三番目» 而非 index 1。
    expect(f.reading.session.peek('三番目', 'ja')?.text).toBe('R:三番目');
    expect(f.reading.session.peek('一番目', 'ja')).toBeUndefined();

    // 等距平局时优先 >= lastCueIndex（例如 cues=[はい, A, はい, B]，从 A(1) 选 2）。
    f.reading.reset();
    f.context.cues = [
      {startMs: 0, durationMs: 1000, text: 'はい'},
      {startMs: 1000, durationMs: 1000, text: '中'},
      {startMs: 2000, durationMs: 1000, text: 'はい'},
      {startMs: 3000, durationMs: 1000, text: '後'},
      {startMs: 4000, durationMs: 1000, text: '前'},
    ];
    f.render('中');
    await flush();
    f.reading.session.clear();
    f.render('はい');
    await flush();
    expect(f.reading.session.peek('後', 'ja')?.text).toBe('R:後');

    // hintMs 落在两段重复句之间或之前/之后时选取最近时间间隔。
    f.reading.reset();
    f.reading.prefetchUpcoming(f.context.cues, -100);
    await flush();
    f.reading.renderCaption(f.player, f.caption, 'はい', '是', -500);
    await flush();
    expect(f.reading.session.peek('中', 'ja')?.text).toBe('R:中');
    f.reading.renderCaption(f.player, f.caption, '中', '中', 1200);
    await flush();
    f.reading.session.clear();
    f.reading.renderCaption(f.player, f.caption, 'はい', '是', 9000);
    await flush();
    expect(f.reading.session.peek('後', 'ja')?.text).toBe('R:後');

    // 当 lastCueIndex 已有效且两条重叠重复句距离均为 0 时，优先靠近 lastCueIndex 的条目；字幕列表缩短后安全重置 lastCueIndex。
    f.context.cues = [
      {startMs: 0, durationMs: 2000, text: 'はい'},
      {startMs: 500, durationMs: 2000, text: '中'},
      {startMs: 0, durationMs: 2000, text: 'はい'},
      {startMs: 2000, durationMs: 1000, text: '後'},
    ];
    f.reading.renderCaption(f.player, f.caption, '中', '中', 1000);
    await flush();
    f.reading.session.clear();
    f.reading.renderCaption(f.player, f.caption, 'はい', '是', 1000);
    await flush();
    expect(f.reading.session.peek('後', 'ja')?.text).toBe('R:後');

    f.reading.renderCaption(f.player, f.caption, '後', '後', 2500);
    await flush();
    f.context.cues = [
      {startMs: 0, durationMs: 1000, text: 'はい'},
      {startMs: 1000, durationMs: 1000, text: '新'},
    ];
    f.reading.session.clear();
    f.reading.renderCaption(f.player, f.caption, 'はい', '是');
    await flush();
    expect(f.reading.session.peek('新', 'ja')?.text).toBe('R:新');
  });
});
