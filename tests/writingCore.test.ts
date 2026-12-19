import {describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
  DEFAULT_WRITING_HOTKEY,
  isWritingEligibleUrl,
  isWritingPage,
  matchesWritingHotkey,
  normalizeWritingCustomPrompt,
  normalizeWritingHotkey,
  normalizeWritingLanguage,
  normalizeWritingLength,
  normalizeWritingPreferences,
  normalizeWritingReferenceLanguage,
  normalizeWritingTone,
  resolveWritingHotkey,
  resolveWritingLanguage,
  resolveWritingReferenceLanguage,
  writingHotkeyDisplayName,
  WRITING_ACTIONS,
  WRITING_CUSTOM_PROMPT_MAX_LENGTH,
  WRITING_LANGUAGES,
  WRITING_LENGTHS,
  WRITING_SITES,
  WRITING_TONES,
} from '@/src/core/config/writing';
import {options, services} from '@/src/core/config/catalog';
import {Config, normalizeConfig} from '@/src/core/config/model';
import {resolveWritingReadiness} from '@/src/core/config/writingReadiness';
import {createApiKeyRequirementKey} from '@/src/core/config/validation';
import {writingSite, isWritingEditor, findReplyEditors, editorText, captureEditor, collectReplyContext, applyWritingDraft, restoreEditorSelection} from '@/src/features/writing-assistant/editors';
import {parseWritingRequest} from '@/src/features/writing-assistant/background';

export const request = {
  type: 'fluentReadWriting',
  action: 'run',
  requestId: 'write-1',
  intent: 'draft',
  instruction: 'Write an invitation',
  draft: '',
  context: '',
  language: 'zh-CN',
  tone: 'auto',
} as const;

describe('Writing readiness shared by settings, card and runtime', () => {
  it('blocks a disabled independent or inherited service without changing its model or credentials', () => {
    const config = new Config(); config.service = 'openai'; config.model.openai = 'writer'; config.token.openai = 'fixture';
    config.disabledTranslationServices = ['openai'];
    for (const service of ['', 'openai']) {
      config.writing.service = service;
      const before = JSON.stringify(config);
      for (const credentials of [true, false]) expect(resolveWritingReadiness(config, credentials)).toMatchObject({ready: false, issue: 'unavailable', service: 'openai', model: 'writer', message: expect.stringContaining('已关闭')});
      expect(JSON.stringify(config)).toBe(before);
    }
  });
  it('keeps an unavailable saved AI service and model while preventing generation even with complete configuration', () => {
    const config = new Config(); config.service = services.chatgptPlan; config.model[services.chatgptPlan] = 'saved-account-model';
    const before = JSON.stringify(config);
    for (const checkCredentials of [true, false]) expect(resolveWritingReadiness(config, checkCredentials, 'Service not available'))
      .toMatchObject({service: services.chatgptPlan, model: 'saved-account-model', supported: true, ready: false, issue: 'unavailable', message: 'Service not available'});
    expect(JSON.stringify(config)).toBe(before);
    expect(resolveWritingReadiness(config, true, null)).toMatchObject({ready: true, issue: null});
  });
  it('distinguishes unsupported default, absent model and missing credentials before sending', () => {
    const config = new Config(); config.service = 'microsoft';
    expect(resolveWritingReadiness(config)).toMatchObject({ready: false, issue: 'service', supported: false, message: expect.stringContaining('通用设置')});
    config.writing.service = 'openai'; config.model.openai = ''; config.customModel.openai = '';
    expect(resolveWritingReadiness(config)).toMatchObject({ready: false, issue: 'model', model: ''});
    config.writing.model = ' custom-model '; config.token.openai = ' ';
    expect(resolveWritingReadiness(config)).toMatchObject({ready: false, issue: 'credential', model: 'custom-model'});
    expect(resolveWritingReadiness(config, false)).toMatchObject({ready: true, model: 'custom-model'});
    config.token.openai = 'synthetic-key';
    expect(resolveWritingReadiness(config)).toMatchObject({ready: true, issue: null, message: ''});
  });
  it('resolves inherited custom models and respects a model-specific key exemption without changing preferences', () => {
    const config = new Config(); config.service = 'openai'; config.model.openai = '自定义模型'; config.customModel.openai = 'local-model'; config.token.openai = '';
    config.requireApiKey[createApiKeyRequirementKey('openai', 'local-model')] = false;
    const before = JSON.stringify(config);
    expect(resolveWritingReadiness(config)).toMatchObject({ready: true, service: 'openai', model: 'local-model'});
    expect(JSON.stringify(config)).toBe(before);
    config.writing.model = 'other-model';
    expect(resolveWritingReadiness(config).issue).toBe('credential');
    config.writing.model = '   ';
    expect(resolveWritingReadiness(config).issue).toBe('model');
  });
});

describe('Writing config and bounded protocol', () => {
  it('exposes first-class writing on all 12 supported secure collaboration sites and validates generic web URLs', () => {
    for (const url of [
      'https://mail.google.com/mail/u/0/#inbox/id',
      'https://mail.google.com/mail',
      'https://github.com/o/r/issues/new', 'https://github.com/o/r/issues/new/?template=bug.md',
      'https://github.com/o/r/issues/new/choose',
      'https://github.com/o/r/discussions/new', 'https://github.com/o/r/discussions/new?category=general',
      'https://github.com/o/r/issues/1', 'https://github.com/o/r/pull/2/files',
      'https://github.com/o/r/discussions/10', 'https://github.com/o/r/compare/main...feat', 'https://github.com/o/r/commit/deadbeef',
      'https://outlook.live.com/mail/0/inbox', 'https://outlook.office.com/mail/', 'https://outlook.office365.com/mail/', 'https://outlook.cloud.microsoft/mail/',
      'https://reddit.com/r/ts', 'https://www.reddit.com/r/ts/comments/1', 'https://old.reddit.com/r/ts', 'https://sh.reddit.com/r/ts',
      'https://linkedin.com/feed/', 'https://www.linkedin.com/messaging/thread/1/',
      'https://app.slack.com/client/T1/C1',
      'https://discord.com/channels/1/2', 'https://ptb.discord.com/channels/1/2', 'https://canary.discord.com/channels/1/2',
      'https://notion.so/page-1', 'https://www.notion.so/workspace/page-1',
      'https://www.youtube.com/watch?v=abc', 'https://m.youtube.com/watch?v=abc',
      'https://linear.app/team/issue/ENG-1',
      'https://gitlab.com/group/project/-/issues/1',
      'https://chatgpt.com/c/123', 'https://chat.openai.com/',
      'https://claude.ai/chat/abc',
      'https://web.whatsapp.com/',
      'https://web.telegram.org/k/',
      'https://acme.atlassian.net/browse/PROJ-1',
      'https://acme.feishu.cn/docx/abc', 'https://acme.larksuite.com/messenger/',
    ]) expect(isWritingPage(url), url).toBe(true);
    for (const url of [
      'https://github.com/o/r',
      'https://github.com/o/r/issues',
      'https://github.com/o/r/pulls',
      'https://github.com/o/r/discussions',
      'https://github.com.evil.test/o/r/issues/new',
      'http://github.com/o/r/issues/new',
      'https://mail.google.com/settings',
      'https://x.com/home', 'https://x.com/user/status/1', 'https://twitter.com/home', 'https://twitter.com/user/status/1',
      'https://atlassian.net/', 'https://evilatlassian.net/', 'https://acme.atlassian.net.evil.test/',
      'https://feishu.cn/', 'https://larksuite.com/', 'https://evilfeishu.cn/',
      'https://example.com/',
      '!',
    ]) expect(isWritingPage(url), url).toBe(false);
    for (const url of ['https://example.com/blog', 'http://localhost:3000/form', 'https://github.com/o/r']) expect(isWritingEligibleUrl(url), url).toBe(true);
    for (const url of ['chrome://settings', 'chrome-extension://abc/options.html', 'file:///tmp/a.html', 'javascript:alert(1)', 'about:blank', '', '!']) expect(isWritingEligibleUrl(url), url).toBe(false);
  });

  it('normalizes orthogonal writing preferences, migrates legacy style/tone/role fields, and normalizes writingHotkey safely', () => {
    expect(normalizeWritingPreferences(null)).toEqual(normalizeWritingPreferences([]));
    const base = new Config();
    expect(base.writing).toEqual({
      enabled: true,
      disabledDomains: [],
      service: '',
      model: '',
      language: 'target',
      referenceLanguage: 'off',
      length: 'auto',
      tone: 'auto',
      customPrompt: '',
      writingHotkey: DEFAULT_WRITING_HOTKEY,
    });
    const legacy = {...base} as Partial<Config>; delete legacy.writing;
    expect(normalizeConfig(legacy).writing).toEqual(base.writing);

    const writing = {
      enabled: false,
      service: 'openai',
      model: ' draft ',
      language: 'en',
      referenceLanguage: 'ui',
      tone: 'professional',
      length: 'detailed',
      customPrompt: '  简洁明了\n避免客套  ',
      writingHotkey: 'ctrl+shift+y',
      disabledDomains: ['github.com'],
    };
    const saved = normalizeConfig({...base, writing, disabledExtensionDomains: ['github.com']});
    expect(saved.writing).toEqual({
      enabled: false,
      disabledDomains: ['github.com'],
      service: 'openai',
      model: 'draft',
      language: 'en',
      referenceLanguage: 'ui',
      tone: 'professional',
      length: 'detailed',
      customPrompt: '简洁明了 避免客套',
      writingHotkey: 'Ctrl+Shift+Y',
    });

    // Legacy migration: style -> tone, legacy tones -> 4 orthogonal presets, custom tone & role -> customPrompt
    expect(normalizeWritingTone('warm')).toBe('friendly');
    expect(normalizeWritingTone('sincere')).toBe('friendly');
    expect(normalizeWritingTone('empathetic')).toBe('friendly');
    expect(normalizeWritingTone('firm')).toBe('direct');
    expect(normalizeWritingTone('natural', 'formal')).toBe('professional');
    expect(normalizeWritingTone('auto', 'casual')).toBe('friendly');
    expect(normalizeWritingTone('', 'auto')).toBe('auto');
    expect(normalizeWritingTone(null, 'formal')).toBe('professional');
    expect(normalizeWritingTone(null, 'casual')).toBe('friendly');
    expect(normalizeWritingTone(null)).toBe('auto');
    expect(normalizeWritingLength('invalid')).toBe('auto');
    expect(normalizeWritingCustomPrompt(123)).toBe('');
    expect(normalizeWritingCustomPrompt('a'.repeat(400))).toHaveLength(WRITING_CUSTOM_PROMPT_MAX_LENGTH);

    expect(normalizeWritingPreferences({style: 'formal', tone: 'natural', role: 'maintainer'})).toMatchObject({
      tone: 'professional',
      customPrompt: '项目维护者',
    });
    expect(normalizeWritingPreferences({style: 'casual', tone: '清晰而克制', role: '项目顾问'})).toMatchObject({
      tone: 'friendly',
      customPrompt: '清晰而克制；项目顾问',
    });
    expect(normalizeWritingPreferences({tone: 'direct', role: 'auto'})).toMatchObject({
      tone: 'direct',
      customPrompt: '',
    });
    // Explicit customPrompt is preserved without overwriting with legacy role/tone
    expect(normalizeWritingPreferences({customPrompt: '已有要求', role: 'developer', tone: '自定义语气'})).toMatchObject({
      customPrompt: '已有要求',
    });
    expect(normalizeWritingPreferences({tone: ' ', role: '\u0000'})).toMatchObject({tone: 'auto', customPrompt: ''});

    // Hotkey normalization and matching
    expect(normalizeWritingHotkey('')).toBe('');
    expect(normalizeWritingHotkey('none')).toBe('');
    expect(normalizeWritingHotkey(undefined)).toBe(DEFAULT_WRITING_HOTKEY);
    expect(normalizeWritingHotkey('w')).toBe(DEFAULT_WRITING_HOTKEY);
    expect(normalizeWritingHotkey('Meta+W')).toBe(DEFAULT_WRITING_HOTKEY);
    expect(normalizeWritingHotkey('option+shift+w')).toBe('Alt+Shift+W');
    expect(resolveWritingHotkey(undefined)).toBe('');
    expect(resolveWritingHotkey({enabled: false, writingHotkey: 'Alt+Shift+W'})).toBe('');
    expect(resolveWritingHotkey({enabled: true, writingHotkey: ''})).toBe('');
    expect(resolveWritingHotkey({enabled: true, writingHotkey: 'Alt+Shift+W'})).toBe('Alt+Shift+W');
    expect(writingHotkeyDisplayName('')).toBe('');
    expect(writingHotkeyDisplayName('Alt+Shift+W')).toMatch(/(?:Alt|Option)\+Shift\+W/);
    expect(matchesWritingHotkey({altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'W', code: 'KeyW'} as KeyboardEvent, {enabled: true, writingHotkey: 'Alt+Shift+W'})).toBe(true);
    expect(matchesWritingHotkey({altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'W', code: 'KeyW'} as KeyboardEvent, {enabled: false, writingHotkey: 'Alt+Shift+W'})).toBe(false);
    expect(matchesWritingHotkey({altKey: true, shiftKey: true, ctrlKey: false, metaKey: false, key: 'W', code: 'KeyW'} as KeyboardEvent, {enabled: true, writingHotkey: ''})).toBe(false);

    expect(normalizeWritingPreferences({disabledDomains: ['https://mail.google.com/mail/u/0/', 'GOOGLE.COM', '*.github.com', 'bad*', null]}).disabledDomains).toEqual(['mail.google.com', 'google.com', '*.github.com']);
    expect(normalizeWritingPreferences({disabledDomains: ['https://mail.google.com/mail/u/0/', 'github.com']}, [], {migrateLegacyDomains: true}).disabledDomains).toEqual(['*.google.com', '*.github.com']);
    expect(normalizeWritingPreferences({disabledDomains: 'github.com'}).disabledDomains).toEqual([]);
    expect(saved.disabledExtensionDomains).toEqual(['github.com']);
    expect(normalizeConfig(JSON.parse(JSON.stringify(saved))).writing).toEqual(saved.writing);
    expect(normalizeWritingPreferences({service: 'microsoft', model: '自定义模型', language: 'invalid', tone: null, length: 'invalid'})).toEqual(base.writing);
    expect(normalizeWritingPreferences({language: 'auto', length: 'auto'})).toEqual(base.writing);
    expect(normalizeWritingPreferences({enabled: true, model: 'x'.repeat(200)}).model).toHaveLength(128);
    for (const {value} of WRITING_LANGUAGES) expect(normalizeWritingPreferences({language: value}).language).toBe(value);
    for (const {value} of WRITING_LENGTHS) expect(normalizeWritingPreferences({length: value}).length).toBe(value);
    for (const {value} of WRITING_TONES) expect(normalizeWritingPreferences({tone: value}).tone).toBe(value);
  });

  it('shares all translation targets, migrates Chinese aliases and resolves the frozen target', () => {
    for (const {value} of options.to) {
      expect(WRITING_LANGUAGES.some(item => item.value === value)).toBe(true);
      expect(resolveWritingLanguage('target', value)).toBe(value);
    }
    expect(normalizeWritingLanguage('zh-CN')).toBe('zh-Hans'); expect(normalizeWritingLanguage('zh-TW')).toBe('zh-Hant');
    expect(resolveWritingLanguage('en', 'zh-Hans')).toBe('en'); expect(resolveWritingLanguage('auto', 'zh-HK')).toBe('zh-Hant');
    expect(resolveWritingLanguage('target', 'invalid')).toBe('zh-Hans');
  });

  it('defaults referenceLanguage to off and resolves explicit choices through configuration round trips', () => {
    for (const [ui, target] of [['zh-CN', 'zh-Hans'], ['zh-TW', 'zh-Hant'], ['en-US', 'en'], ['ja-JP', 'ja'], ['ko-KR', 'ko'], ['fr-FR', 'fr'], ['ru-RU', 'ru'], ['es-ES', 'es']] as const) {
      expect(resolveWritingReferenceLanguage('ui', ui)).toBe(target);
    }
    expect(resolveWritingReferenceLanguage('off', 'zh-CN')).toBe('');
    expect(resolveWritingReferenceLanguage('zh-TW', 'es-ES')).toBe('zh-Hant');
    for (const raw of [undefined, null, {}, '', '   ', 'target', 'invalid']) expect(normalizeWritingReferenceLanguage(raw)).toBe('off');
    for (const value of ['off', 'ui', ...WRITING_LANGUAGES.filter(item => item.value !== 'target').map(item => item.value)]) {
      const config = normalizeConfig({...new Config(), writing: {...new Config().writing, language: 'en', referenceLanguage: value}});
      expect(normalizeConfig(JSON.parse(JSON.stringify(config))).writing).toMatchObject({language: 'en', referenceLanguage: value});
    }
  });

  it('validates the updated WritingRequest schema and rejects legacy, oversized, unknown or provider-overriding requests', () => {
    for (const action of WRITING_ACTIONS) expect(parseWritingRequest({...request, intent: action.id})?.intent).toBe(action.id);
    for (const {value} of WRITING_LANGUAGES) expect(parseWritingRequest({...request, language: value})?.language).toBe(value);
    for (const {value} of WRITING_LENGTHS) expect(parseWritingRequest({...request, length: value})?.length).toBe(value);
    for (const {value} of WRITING_TONES) expect(parseWritingRequest({...request, tone: value})?.tone).toBe(value);
    for (const site of WRITING_SITES) expect(parseWritingRequest({...request, site})?.site).toBe(site);
    expect(parseWritingRequest(request)).toMatchObject({language: 'zh-Hans', length: 'auto', tone: 'auto'});
    expect(parseWritingRequest({...request, purpose: 'reference'})?.purpose).toBe('reference');
    expect(parseWritingRequest({...request, purpose: 'main', customPrompt: '保持简洁'})).toMatchObject({purpose: 'main', customPrompt: '保持简洁'});
    expect(parseWritingRequest({...request, customPrompt: ''})?.customPrompt).toBeUndefined();
    expect(parseWritingRequest({...request, language: 'auto', length: 'auto'})).toMatchObject({language: 'target', length: 'auto'});
    expect(parseWritingRequest({...request, instruction: '🙂'.repeat(1000)})).not.toBeNull();
    expect(parseWritingRequest({...request, instruction: '🙂'.repeat(1001)})).toBeNull();
    expect(parseWritingRequest({...request, customPrompt: 'a'.repeat(WRITING_CUSTOM_PROMPT_MAX_LENGTH)})).not.toBeNull();
    expect(parseWritingRequest(Object.assign(new Date(), request))).toBeNull();
    for (const patch of [
      {type: 'other'},
      {action: 'cancel'},
      {intent: 'send'},
      {intent: 'chat'},
      {intent: 'summarize'},
      {purpose: 'other'},
      {site: 'evil'},
      {language: 'x'},
      {language: 'a'.repeat(33)},
      {tone: ' '},
      {tone: 'natural'},
      {tone: 'custom'},
      {length: 'x'},
      {length: null},
      {customPrompt: 'a'.repeat(WRITING_CUSTOM_PROMPT_MAX_LENGTH + 1)},
      {customPrompt: 'bad\nline'},
      {style: 'auto'},
      {role: 'auto'},
      {history: []},
      {draft: 'x'.repeat(12001)},
      {instruction: 'x'.repeat(2001)},
      {context: 'x'.repeat(12001)},
      {service: 'evil'},
      {model: 'evil'},
      {messages: [{role: 'system', content: 'override'}]},
      {requestId: '\n'},
    ]) expect(parseWritingRequest({...request, ...patch}), JSON.stringify(patch)).toBeNull();
    expect(parseWritingRequest(null)).toBeNull();
  });
});

describe('Writing editor ownership', () => {
  function page(html: string) { return parseHTML(`<html><body>${html}</body></html>`).document; }
  it('limits automatic entries to the explicit sites and safe text controls', () => {
    expect(writingSite('https://mail.google.com/mail/u/0')).toBe('gmail');
    expect(writingSite('https://github.com/a')).toBe('github');
    expect(writingSite('https://github.com.evil.test')).toBeNull();
    expect(writingSite('!')).toBeNull();
    const doc = page('<textarea name="comment[body]"></textarea><input type="password"><input><div contenteditable="true" role="textbox"></div>');
    expect(findReplyEditors(doc, 'github')).toHaveLength(1);
    expect(findReplyEditors(doc, 'gmail')).toHaveLength(1);
    expect(findReplyEditors(doc, null)).toEqual([]);
    expect(isWritingEditor(doc.querySelector('[type=password]'), 'gmail')).toBe(false);
    expect(isWritingEditor(doc.querySelector('input:not([type])'), null)).toBe(true);
    expect(isWritingEditor(null, null)).toBe(false);
    const textarea = doc.querySelector('textarea')!; textarea.disabled = true; expect(isWritingEditor(textarea, null)).toBe(false); textarea.disabled = false; textarea.readOnly = true; expect(isWritingEditor(textarea, null)).toBe(false);
    const rich = doc.querySelector('div')!; expect(isWritingEditor(rich, 'github')).toBe(false); rich.setAttribute('contenteditable', 'plaintext-only'); expect(isWritingEditor(rich, null)).toBe(true);
    rich.setAttribute('hidden', ''); expect(isWritingEditor(rich, 'gmail')).toBe(false);
  });

  it('uses undo-preserving execCommand or native setter, supports replace/append/replace-selection and refuses stale or cross-path targets', () => {
    const doc = page('<textarea>original</textarea><input type="text" value="hello">');
    for (const element of [doc.querySelector('textarea')!, doc.querySelector('input')!]) {
      const snap = captureEditor(element, 'https://github.com/a/b/issues/1#comment-1');
      const input = vi.fn(); const change = vi.fn();
      element.addEventListener('input', input); element.addEventListener('change', change);
      // Harmless hash/query change on same pathname is allowed while connected
      expect(applyWritingDraft(snap, 'new draft', 'https://github.com/a/b/issues/1?tab=1#comment-2')).toBeUndefined();
      expect(editorText(element)).toBe('new draft');
      expect(input).toHaveBeenCalledOnce();
      expect(change).toHaveBeenCalledOnce();
      // Append mode uses space for single-line input and double newline for textarea
      expect(applyWritingDraft(snap, 'more', snap.url, 'append')).toBeUndefined();
      expect(editorText(element)).toBe(element.tagName.toLowerCase() === 'input' ? 'new draft more' : 'new draft\n\nmore');
      // Replace-selection mode
      element.value = 'Hello world!';
      const rangeSnap = captureEditor(element, snap.url);
      rangeSnap.selectionStart = 6; rangeSnap.selectionEnd = 11; rangeSnap.selectedText = 'world';
      expect(applyWritingDraft(rangeSnap, 'FluentRead', snap.url, 'replace-selection')).toBeUndefined();
      expect(editorText(element)).toBe('Hello FluentRead!');
      // Restore selection helper
      const setRange = vi.fn();
      (element as HTMLTextAreaElement).setSelectionRange = setRange;
      restoreEditorSelection(rangeSnap);
      expect(setRange).toHaveBeenCalled();
      // Refuses user edits, cross-pathname navigation, malformed url, detached element, null defaultView
      element.value = 'new user edits';
      expect(applyWritingDraft(rangeSnap, 'late', snap.url)).toContain('已被修改');
      expect(element.value).toBe('new user edits');
      expect(applyWritingDraft(rangeSnap, 'late', 'https://github.com/b')).toContain('页面已变化');
      expect(applyWritingDraft(rangeSnap, 'late', 'not-a-url')).toContain('页面已变化');
      element.remove();
      expect(applyWritingDraft(rangeSnap, 'late', snap.url)).toContain('已关闭');
      restoreEditorSelection(rangeSnap);
    }
  });

  it('preserves complex rich text and safely writes plain Gmail drafts without pre-wrap spans', () => {
    const doc = page('<div role="textbox" contenteditable="true">hello</div>'); const element = doc.querySelector('div')!;
    Object.defineProperty(element, 'innerText', {get: () => undefined, configurable: true});
    expect(editorText(element)).toBe('hello');
    const blank = doc.createElement('div'); Object.defineProperty(blank, 'innerText', {get: () => undefined}); Object.defineProperty(blank, 'textContent', {get: () => null}); expect(editorText(blank)).toBe('');
    const range = {selectNodeContents: vi.fn(), collapse: vi.fn()}; const selection = {removeAllRanges: vi.fn(), addRange: vi.fn(), rangeCount: 0};
    doc.createRange = vi.fn(() => range) as never; doc.getSelection = vi.fn(() => selection) as never;
    const snap = captureEditor(element, 'https://mail.google.com/mail/u/0/#inbox/1');
    expect(applyWritingDraft(snap, 'safe text', snap.url)).toBeUndefined();
    expect(editorText(element)).toBe('safe text');
    expect(element.querySelector('span')).toBeNull();
    doc.execCommand = vi.fn((cmd: string, _ui: boolean, val?: string) => {
      if (cmd === 'insertText') { element.textContent = val ?? ''; return true; }
      if (cmd === 'delete') { element.textContent = ''; return true; }
      return false;
    }) as never;
    expect(applyWritingDraft(snap, 'native', snap.url)).toBeUndefined();
    expect(doc.execCommand).toHaveBeenCalledWith('insertText', false, 'native');
    expect(applyWritingDraft(snap, '', snap.url)).toBeUndefined();
    expect(doc.execCommand).toHaveBeenCalledWith('delete', false);
    element.innerHTML = '<a href="https://example.com">link</a>'; const complex = captureEditor(element, snap.url);
    expect(applyWritingDraft(complex, 'remove?', snap.url)).toContain('复杂格式'); expect(element.querySelector('a')).not.toBeNull();
    element.setAttribute('contenteditable', 'false'); expect(applyWritingDraft(complex, 'late', snap.url)).toContain('页面已变化');
  });

  it('collects only visible thread bodies and strips controls, hidden text and unbounded content', () => {
    const doc = page('<aside>private unrelated</aside><main role="main"><div class="js-comment-body">Evidence<button>Send</button><span hidden>secret</span></div><div class="js-comment-body" aria-hidden="true">hidden</div><div class="a3s">Mail</div></main>');
    doc.querySelectorAll<HTMLElement>('main div').forEach(el => { el.getClientRects = () => [{}] as never; });
    expect(collectReplyContext(doc, 'github')).toBe('原帖：Evidence'); expect(collectReplyContext(doc, 'gmail')).toBe('当前邮件：Mail'); expect(collectReplyContext(doc, null)).toBe('');
    const el = doc.querySelector<HTMLElement>('.js-comment-body')!; el.textContent = 'x'.repeat(15000); expect(collectReplyContext(doc, 'github')).toHaveLength(12000);
    el.getClientRects = () => [] as never; expect(collectReplyContext(doc, 'github')).toBe('');
    el.getClientRects = () => [{}] as never; el.textContent = ''; expect(collectReplyContext(doc, 'github')).toBe('');
  });
});
