import {describe, expect, it, vi} from 'vitest';
import {parseHTML} from 'linkedom';
import {
    applyWritingDraft,
    applyWritingDraftAsync,
    captureEditor,
    collectReplyContext,
    editorText,
    findEmailComposeBoundary,
    findReplyActionAnchor,
    findReplyEditors,
    hasRichMediaContent,
    isWritingEditor,
    resolveInitialWritingIntent,
} from '@/src/features/writing-assistant/editors';

function page(html: string) {
    const doc = parseHTML(`<html><body>${html}</body></html>`).document;
    doc.querySelectorAll<HTMLElement>('*').forEach(element => { element.getClientRects = () => [{}] as never; });
    return doc;
}

describe('Gmail draft insertion preserves plain text without pre-wrap spans', () => {
    const drafts = ['One\nTwo', 'One\n\nTwo', 'One\n', 'One\n\n', '\nOne', '\n\n',
        '  const a = 1;\n\t  return a < 2;\n\nA  B', '<script>bad()</script> <img src=x onerror="bad()"> & "x"', ''];

    it.each(['native', 'unavailable', 'rejected'] as const)('preserves exact paragraphs, code and literal markup through the %s insertion path', mode => {
        const doc = page('<div contenteditable="true" role="textbox">Original draft</div><button type="submit">Send</button>');
        const element = doc.querySelector<HTMLElement>('[contenteditable]')!;
        const selection = {removeAllRanges: vi.fn(), addRange: vi.fn(), rangeCount: 0};
        const range = {selectNodeContents: vi.fn(), collapse: vi.fn()};
        doc.getSelection = vi.fn(() => selection) as never;
        doc.createRange = vi.fn(() => range) as never;
        const native = vi.fn((command: string, ui: boolean, value?: string) => {
            expect(['insertText', 'delete']).toContain(command);
            expect(ui).toBe(false);
            if (mode === 'native') {
                element.replaceChildren();
                if (command === 'insertText' && value) {
                    const lines = value.split('\n');
                    lines.forEach((line, idx) => {
                        if (idx > 0) element.append(doc.createElement('br'));
                        if (line) element.append(doc.createTextNode(line));
                    });
                }
            }
            return mode === 'native';
        });
        if (mode !== 'unavailable') doc.execCommand = native as never;
        const input = vi.fn(); const change = vi.fn(); const send = vi.fn();
        element.addEventListener('input', input); element.addEventListener('change', change);
        doc.querySelector('button')!.addEventListener('click', send);
        const snapshot = captureEditor(element, 'https://mail.google.com/mail/u/0/#inbox/fixture');
        for (const text of drafts) {
            expect(applyWritingDraft(snapshot, text, snapshot.url)).toBeUndefined();
            expect(element.querySelector('script, img, a, [onerror], span[style*="pre-wrap"]')).toBeNull();
            expect(element.textContent).toBe(text.replace(/\n/gu, ''));
            expect(snapshot.signature).toBe(element.innerText.replace(/\r\n?/gu, '\n').trim());
        }
        expect(native).toHaveBeenCalledTimes(mode === 'unavailable' ? 0 : drafts.length);
        // Native execCommand already fires browser input event — applyWritingDraft must not emit a duplicate input event!
        expect(input).toHaveBeenCalledTimes(mode === 'native' ? 0 : drafts.length);
        expect(change).toHaveBeenCalledTimes(drafts.length);
        expect(send).not.toHaveBeenCalled(); expect(range.selectNodeContents).toHaveBeenLastCalledWith(element);
        element.textContent = 'New user edits';
        expect(applyWritingDraft(snapshot, 'Late result', snapshot.url)).toContain('已被修改');
        expect(element.textContent).toBe('New user edits');
        expect(input).toHaveBeenCalledTimes(mode === 'native' ? 0 : drafts.length);
    });

    it('falls back to clean DOM write + input event when execCommand returns true without mutating DOM', () => {
        const doc = page('<div contenteditable="true" role="textbox">Before</div>');
        const element = doc.querySelector<HTMLElement>('[contenteditable]')!;
        doc.getSelection = vi.fn(() => ({rangeCount: 0, removeAllRanges: vi.fn(), addRange: vi.fn()})) as never;
        doc.createRange = vi.fn(() => ({selectNodeContents: vi.fn(), collapse: vi.fn()})) as never;
        // No-op execCommand returning true without changing element text!
        doc.execCommand = vi.fn(() => true) as never;
        const input = vi.fn();
        element.addEventListener('input', input);
        const snap = captureEditor(element, 'https://mail.google.com/mail/u/0/#inbox/1');
        expect(applyWritingDraft(snap, 'After', snap.url)).toBeUndefined();
        expect(element.textContent).toBe('After');
        expect(input).toHaveBeenCalledOnce();
    });

    it('isolates Gmail & Outlook email signatures and quoted chains during read, rich-media checks, replace, and append', () => {
        // Brand-new Gmail compose with signature logo + link + quoted thread
        const doc = page(`<div contenteditable="true" role="textbox"><br><div class="gmail_signature_prefix">-- </div><div class="gmail_signature"><img src="logo.png"><a href="https://co.test">Co</a></div><div class="gmail_quote"><a href="https://old.test">Old thread</a></div></div>`);
        const editor = doc.querySelector<HTMLElement>('[contenteditable]')!;
        expect(findEmailComposeBoundary(editor)?.className).toBe('gmail_signature_prefix');
        // Signature & quoted chain are NOT counted as user draft -> classified as reply/draft, NOT polish!
        expect(editorText(editor).trim()).toBe('');
        expect(resolveInitialWritingIntent('gmail', 'https://mail.google.com/mail/u/0/#inbox/1', editorText(editor), '当前邮件：Hi')).toBe('reply');
        // Signature logo & quoted links do NOT trigger hasRichMediaContent!
        expect(hasRichMediaContent(editor)).toBe(false);

        const range = {setStart: vi.fn(), setEndBefore: vi.fn(), selectNodeContents: vi.fn(), collapse: vi.fn()};
        doc.createRange = vi.fn(() => range) as never;
        doc.getSelection = vi.fn(() => ({rangeCount: 0, removeAllRanges: vi.fn(), addRange: vi.fn()})) as never;

        // Replace fallback preserves signature & quoted chain untouched and sets range before boundary
        const snap = captureEditor(editor, 'https://mail.google.com/mail/u/0/#inbox/1');
        expect(applyWritingDraft(snap, 'Hello team\nLooks good!', snap.url, 'replace')).toBeUndefined();
        expect(range.setEndBefore).toHaveBeenCalledWith(editor.querySelector('.gmail_signature_prefix'));
        expect(editor.querySelector('.gmail_signature img')).not.toBeNull();
        expect(editor.querySelector('.gmail_quote a')).not.toBeNull();
        expect(editorText(editor).trim()).toBe('Hello team\nLooks good!');

        // Append before boundary preserves existing draft AND signature
        expect(applyWritingDraft(snap, 'Best regards', snap.url, 'append')).toBeUndefined();
        expect(editorText(editor)).toContain('Hello team');
        expect(editorText(editor)).toContain('Best regards');
        expect(editor.querySelector('.gmail_signature')).not.toBeNull();

        // Nested Outlook #Signature wrapper + user link before signature + comment node
        const outlookDoc = page(`<div contenteditable="true" role="textbox"><!-- note --><div>Draft line 1</div><div>Draft line 2</div><div class="sig-wrap"><div id="Signature"><img src="sig.png"></div></div></div>`);
        const outlookEditor = outlookDoc.querySelector<HTMLElement>('[contenteditable]')!;
        expect(editorText(outlookEditor)).toBe('Draft line 1\nDraft line 2');
        expect(hasRichMediaContent(outlookEditor)).toBe(false);
        const outlookSnap = captureEditor(outlookEditor, 'https://outlook.office.com/mail/');
        expect(applyWritingDraft(outlookSnap, '', outlookSnap.url, 'replace')).toBeUndefined();
        expect(outlookEditor.querySelector('#Signature')).not.toBeNull();
        expect(applyWritingDraft(outlookSnap, 'First draft', outlookSnap.url, 'append')).toBeUndefined();
        expect(outlookEditor.querySelector('#Signature')).not.toBeNull();

        // User link BEFORE signature IS detected by hasRichMediaContent on replace, while append is ALLOWED!
        outlookEditor.innerHTML = 'See <a href="https://spec.test">spec</a><div id="Signature">Sig</div>';
        expect(hasRichMediaContent(outlookEditor)).toBe(true);
        const mediaSnap = captureEditor(outlookEditor, 'https://outlook.office.com/mail/');
        expect(applyWritingDraft(mediaSnap, 'Wipe?', mediaSnap.url, 'replace')).toContain('复杂格式');
        expect(applyWritingDraft(mediaSnap, '', mediaSnap.url, 'append')).toBeUndefined();
        expect(applyWritingDraft(mediaSnap, 'Appended note', mediaSnap.url, 'append')).toBeUndefined();
        expect(outlookEditor.querySelector('a')?.textContent).toBe('spec');
        expect(outlookEditor.querySelector('#Signature')?.textContent).toBe('Sig');

        // Plain contenteditable with @mention / link (no signature) also allows append without destroying link!
        const plainDoc = page('<div contenteditable="true" role="textbox">Hi <a href="https://u.test">@alice</a></div>');
        const plainEditor = plainDoc.querySelector<HTMLElement>('[contenteditable]')!;
        const plainSnap = captureEditor(plainEditor, 'https://example.com/chat');
        expect(applyWritingDraft(plainSnap, 'Overwrite', plainSnap.url, 'replace')).toContain('复杂格式');
        expect(applyWritingDraft(plainSnap, 'Please check.', plainSnap.url, 'append')).toBeUndefined();
        expect(plainEditor.querySelector('a')?.textContent).toBe('@alice');
        expect(plainEditor.textContent).toContain('Please check.');
    });

    it('supports applyWritingDraftAsync for microtask, MutationObserver, sync, timeout-fallback, and non-managed editors', async () => {
        const doc = page('<textarea id="ta">Orig</textarea><div id="pm" class="ProseMirror" contenteditable="true">Old</div><div id="feishu" class="zone-container" contenteditable="true">Old</div>');
        const win = doc.defaultView as any;
        const ta = doc.querySelector<HTMLTextAreaElement>('#ta')!;
        // Non-managed control delegates cleanly to sync path
        expect(await applyWritingDraftAsync(captureEditor(ta, 'https://example.com/f'), 'New', 'https://example.com/f')).toBeUndefined();
        expect(ta.value).toBe('New');
        // Invalid target fails immediately
        expect(await applyWritingDraftAsync(captureEditor(ta, 'https://example.com/f'), 'Late', 'https://example.com/other')).toContain('页面已变化');
        // Managed editor without ClipboardEvent/DataTransfer returns copy fallback immediately
        const feishu = doc.querySelector<HTMLElement>('#feishu')!;
        expect(await applyWritingDraftAsync(captureEditor(feishu, 'https://acme.feishu.cn/docx/1'), 'Draft', 'https://acme.feishu.cn/docx/1')).toContain('页面框架托管');

        // Set up FakeDataTransfer & FakeClipboardEvent
        class FakeDataTransfer {
            data = new Map<string, string>();
            setData(type: string, value: string) { this.data.set(type, value); }
            getData(type: string) { return this.data.get(type) ?? ''; }
        }
        class FakeClipboardEvent extends win.Event {
            clipboardData: FakeDataTransfer;
            constructor(type: string, init: {clipboardData: FakeDataTransfer; bubbles?: boolean; cancelable?: boolean; composed?: boolean}) {
                super(type, init);
                this.clipboardData = init.clipboardData;
            }
        }
        win.DataTransfer = FakeDataTransfer;
        win.ClipboardEvent = FakeClipboardEvent;
        doc.createRange = vi.fn(() => ({selectNodeContents: vi.fn(), collapse: vi.fn()})) as never;
        doc.getSelection = vi.fn(() => ({rangeCount: 0, removeAllRanges: vi.fn(), addRange: vi.fn()})) as never;

        // 1) Synchronous commit returns immediately
        const pm = doc.querySelector<HTMLElement>('#pm')!;
        const syncHandler = (ev: any) => { pm.textContent = ev.clipboardData.getData('text/plain'); };
        pm.addEventListener('paste', syncHandler);
        const pmSnap = captureEditor(pm, 'https://claude.ai/chat/1');
        expect(await applyWritingDraftAsync(pmSnap, 'Sync paste', pmSnap.url)).toBeUndefined();
        pm.removeEventListener('paste', syncHandler);

        // 2) Microtask async commit resolves without waiting full timeout
        const microHandler = (ev: any) => {
            const val = ev.clipboardData.getData('text/plain');
            queueMicrotask(() => { pm.textContent = val; });
        };
        pm.addEventListener('paste', microHandler);
        expect(await applyWritingDraftAsync(pmSnap, 'Microtask paste', pmSnap.url)).toBeUndefined();
        expect(pm.textContent).toBe('Microtask paste');
        pm.removeEventListener('paste', microHandler);

        // 3) Delayed commit detected via MutationObserver (using custom defaultView to bypass Linkedom window Proxy)
        let observerCallback: (() => void) | null = null;
        const disconnectSpy = vi.fn();
        class FakeMutationObserver {
            constructor(cb: () => void) { observerCallback = cb; }
            observe() {}
            disconnect() { disconnectSpy(); }
        }
        const prevDefaultView = Object.getOwnPropertyDescriptor(doc, 'defaultView');
        Object.defineProperty(doc, 'defaultView', {
            value: {
                Event: win.Event,
                ClipboardEvent: FakeClipboardEvent,
                DataTransfer: FakeDataTransfer,
                MutationObserver: FakeMutationObserver,
                getComputedStyle: () => ({display: 'block', visibility: 'visible'}),
            },
            configurable: true,
        });
        const delayedHandler = (ev: any) => {
            const val = ev.clipboardData.getData('text/plain');
            setTimeout(() => {
                // First mutation doesn't yet contain expected text (covers check false branch)
                observerCallback?.();
                pm.textContent = val;
                observerCallback?.();
                // Second notification after settle is safely ignored (covers done guard)
                observerCallback?.();
            }, 10);
        };
        pm.addEventListener('paste', delayedHandler);
        expect(await applyWritingDraftAsync(pmSnap, 'Observer paste', pmSnap.url)).toBeUndefined();
        expect(disconnectSpy).toHaveBeenCalledOnce();
        pm.removeEventListener('paste', delayedHandler);

        // 4) Unresponsive managed editor times out after 80ms and returns copy fallback (also tests no MutationObserver path)
        // First verify rich-editor Markdown auto-formatting acceptance (plainTextOutput: false -> **bold** rendered as bold)
        const mdHandler = () => { pm.innerHTML = '<p><strong>bold</strong> and item</p>'; };
        pm.addEventListener('paste', mdHandler);
        expect(await applyWritingDraftAsync(pmSnap, '**bold** and\n- item', pmSnap.url)).toBeUndefined();
        pm.removeEventListener('paste', mdHandler);

        // Pure markdown syntax stripped to empty string cannot false-match unrelated text; empty paste text passes when DOM changes
        const emptyHandler = () => { pm.textContent = ''; };
        pm.addEventListener('paste', emptyHandler);
        expect(await applyWritingDraftAsync(pmSnap, '', pmSnap.url)).toBeUndefined();
        pm.removeEventListener('paste', emptyHandler);
        const punctHandler = () => { pm.textContent = 'unrelated'; };
        pm.addEventListener('paste', punctHandler);
        expect(await applyWritingDraftAsync(pmSnap, '***', pmSnap.url)).toContain('页面框架托管');
        pm.removeEventListener('paste', punctHandler);
        // Reset pm signature after mutation
        const pmSnap2 = captureEditor(pm, 'https://claude.ai/chat/1');

        Object.defineProperty(doc, 'defaultView', {
            value: {
                Event: win.Event,
                ClipboardEvent: FakeClipboardEvent,
                DataTransfer: FakeDataTransfer,
                MutationObserver: undefined,
                getComputedStyle: () => ({display: 'block', visibility: 'visible'}),
            },
            configurable: true,
        });
        const prevGlobalMO = globalThis.MutationObserver;
        (globalThis as any).MutationObserver = undefined;
        try {
            expect(await applyWritingDraftAsync(pmSnap2, 'Ignored async', pmSnap2.url)).toContain('页面框架托管');
        } finally {
            if (prevDefaultView) Object.defineProperty(doc, 'defaultView', prevDefaultView);
            (globalThis as any).MutationObserver = prevGlobalMO;
        }
    });

    it('supports append, replace-selection, ShadowRoot.getSelection, and guards null defaultView', () => {
        const doc = page('<div contenteditable="true" role="textbox">Hello world</div>');
        const element = doc.querySelector<HTMLElement>('[contenteditable]')!;
        const shadowSelection = {
            rangeCount: 1,
            getRangeAt: () => ({
                startContainer: element.firstChild!,
                startOffset: 6,
                endContainer: element.firstChild!,
                endOffset: 11,
                toString: () => 'world',
            }),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        };
        const fakeShadowRoot = {getSelection: () => shadowSelection};
        element.getRootNode = (() => fakeShadowRoot) as never;
        const makeRange = () => {
            let sNode: Text | null = null; let sOff = 0; let eNode: Text | null = null; let eOff = 0;
            return {
                selectNodeContents: vi.fn(),
                setStart: vi.fn((node: Text, off: number) => { sNode = node; sOff = off; }),
                setEnd: vi.fn((node: Text, off: number) => { eNode = node; eOff = off; }),
                collapse: vi.fn(),
                deleteContents: vi.fn(() => {
                    if (sNode && sNode === eNode) sNode.data = `${sNode.data.slice(0, sOff)}${sNode.data.slice(eOff)}`;
                }),
                insertNode: vi.fn((frag: DocumentFragment) => {
                    if (!sNode) return;
                    const before = sNode.data.slice(0, sOff);
                    const after = sNode.data.slice(sOff);
                    const parent = sNode.parentNode!;
                    sNode.data = before;
                    const nextSibling = sNode.nextSibling;
                    parent.insertBefore(frag, nextSibling);
                    if (after) parent.insertBefore(doc.createTextNode(after), nextSibling);
                }),
            };
        };
        doc.createRange = vi.fn(makeRange) as never;

        const snap = captureEditor(element, 'https://mail.google.com/mail/u/0/#inbox/1');
        expect(snap.selectionStart).toBe(6);
        expect(snap.selectionEnd).toBe(11);
        expect(snap.selectedText).toBe('world');
        expect(applyWritingDraft(snap, 'team', snap.url, 'replace-selection')).toBeUndefined();
        expect(element.textContent).toBe('Hello team');

        // Multiline contenteditable replace-selection uses exact DOM Text-node offsets (no <br> offset drift!)
        const multiDoc = page('<div contenteditable="true" role="textbox">Line1<br>Line2 world</div>');
        const multiEl = multiDoc.querySelector<HTMLElement>('[contenteditable]')!;
        const secondText = multiEl.childNodes[2] as Text;
        multiDoc.createRange = vi.fn(() => {
            let sNode: Text | null = null; let sOff = 0; let eNode: Text | null = null; let eOff = 0;
            return {
                selectNodeContents: vi.fn(),
                setStart: (n: Text, o: number) => { sNode = n; sOff = o; },
                setEnd: (n: Text, o: number) => { eNode = n; eOff = o; },
                collapse: vi.fn(),
                deleteContents: () => { if (sNode && sNode === eNode) sNode.data = `${sNode.data.slice(0, sOff)}${sNode.data.slice(eOff)}`; },
                insertNode: (frag: DocumentFragment) => {
                    if (!sNode) return;
                    const after = sNode.data.slice(sOff);
                    sNode.data = sNode.data.slice(0, sOff);
                    const next = sNode.nextSibling;
                    sNode.parentNode!.insertBefore(frag, next);
                    if (after) sNode.parentNode!.insertBefore(multiDoc.createTextNode(after), next);
                },
            };
        }) as never;
        multiDoc.getSelection = vi.fn(() => ({
            rangeCount: 1,
            getRangeAt: () => ({startContainer: secondText, startOffset: 6, endContainer: secondText, endOffset: 11, toString: () => 'world'}),
            removeAllRanges: vi.fn(),
            addRange: vi.fn(),
        })) as never;
        const multiSnap = captureEditor(multiEl, 'https://mail.google.com/mail/u/0/#inbox/1');
        expect(multiSnap.selectionStart).toBe(11);
        expect(multiSnap.selectionEnd).toBe(16);
        expect(applyWritingDraft(multiSnap, 'team\nnext', multiSnap.url, 'replace-selection')).toBeUndefined();
        expect(multiEl.innerHTML).toBe('Line1<br>Line2 team<br>next');

        // Stripped Range without deleteContents safely falls back to replacing body
        multiDoc.createRange = vi.fn(() => ({selectNodeContents: vi.fn(), setStart: vi.fn(), setEnd: vi.fn(), collapse: vi.fn()})) as never;
        const strippedSnap = captureEditor(multiEl, 'https://mail.google.com/mail/u/0/#inbox/1');
        strippedSnap.selectionStart = 0; strippedSnap.selectionEnd = 5;
        expect(applyWritingDraft(strippedSnap, 'Fallback replace', strippedSnap.url, 'replace-selection')).toBeUndefined();
        expect(multiEl.textContent).toBe('Fallback replace');

        // captureEditor ignores selections touching/crossing/after email compose boundary
        const sigDoc = page('<div contenteditable="true" role="textbox">Hello<div class="gmail_signature">Best, Bob</div><div>After</div></div>');
        const sigEl = sigDoc.querySelector<HTMLElement>('[contenteditable]')!;
        const sigNode = sigEl.querySelector('.gmail_signature')!;
        const afterText = sigEl.childNodes[2].firstChild!;
        let activeRange: any = null;
        sigDoc.getSelection = vi.fn(() => ({rangeCount: 1, getRangeAt: () => activeRange, removeAllRanges: vi.fn(), addRange: vi.fn()})) as never;
        // Inside signature -> ignored
        activeRange = {startContainer: sigNode.firstChild!, startOffset: 0, endContainer: sigNode.firstChild!, endOffset: 4, toString: () => 'Best'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('');
        // Crossing from body into signature -> ignored
        activeRange = {startContainer: sigEl.firstChild!, startOffset: 0, endContainer: sigNode.firstChild!, endOffset: 4, toString: () => 'HelloBest'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('');
        // Node after signature -> ignored
        activeRange = {startContainer: afterText, startOffset: 0, endContainer: afterText, endOffset: 5, toString: () => 'After'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('');
        // Element-offset ending right before boundary -> captured!
        activeRange = {startContainer: sigEl, startOffset: 0, endContainer: sigEl, endOffset: 1, toString: () => 'Hello'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('Hello');
        // Element-offset starting AT boundary -> ignored
        activeRange = {startContainer: sigEl, startOffset: 1, endContainer: sigEl, endOffset: 2, toString: () => 'Best, Bob'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('');
        // Element-offset past last child (!child) -> ignored
        activeRange = {startContainer: sigEl, startOffset: 0, endContainer: sigEl, endOffset: 3, toString: () => 'All'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('');
        // Element-offset ending at child after boundary -> ignored
        activeRange = {startContainer: sigEl, startOffset: 0, endContainer: sigEl, endOffset: 2, toString: () => 'HelloBest'};
        expect(captureEditor(sigEl, 'https://mail.google.com/mail/u/0/#inbox/1').selectedText).toBe('');

        expect(applyWritingDraft(snap, 'Follow up', snap.url, 'append')).toBeUndefined();
        expect(element.textContent).toContain('Follow up');
        expect(element.querySelector('span[style*="pre-wrap"]')).toBeNull();

        // Guard null defaultView without throwing TypeError
        Object.defineProperty(doc, 'defaultView', {value: null, configurable: true});
        expect(applyWritingDraft(snap, 'detached', snap.url)).toContain('已关闭');
    });
});

// 用户提供的 GitHub DOM 仅保留结构：正文、账号、节点动态 ID、属性 URL 与脚本均未复制。
const githubComposer = `<div data-testid="comment-composer">
  <h2 id="comment-composer-heading">Add a comment</h2>
  <div class="IssueCommentComposer-module__commentBoxWrapper__fixture">
    <div class="CommentBox-module__commentBoxContainer__fixture">
      <slash-command-expander><fieldset aria-disabled="false">
        <div class="MarkdownEditor-module__container__fixture">
          <div><div class="MarkdownEditor-module__writeWrapper__fixture">
            <div class="MarkdownInput-module__inputWrapper__fixture"><span>
              <textarea aria-labelledby="comment-composer-heading" placeholder="Use Markdown to format your comment"></textarea>
            </span></div>
          </div></div>
          <div data-testid="markdown-editor-footer"><div class="Footer-module__childrenStyling__fixture">
            <div><button type="button">Close issue</button><button type="button" aria-label="Other actions"></button></div>
            <button type="button" data-variant="primary" aria-disabled="true"><span>Comment</span></button>
            <span data-testid="save-button-tooltip" role="tooltip" aria-hidden="true">Draft required</span>
            <div><template shadowrootmode="open"><div class="immersive-translate-ai-writing-container"><button type="submit">Injected writing</button></div></template></div>
          </div></div>
        </div>
      </fieldset></slash-command-expander>
    </div>
  </div>
</div>`;

describe('Writing editor native action ownership', () => {
    it('finds a first reply even when the issue has no comments yet', () => {
        const unwrappedComposer = githubComposer.replace('data-testid="comment-composer"', 'data-testid="issue-comment-composer"');
        const doc = page(`<main><div data-testid="issue-body"><div data-testid="markdown-body">Original report</div></div>${unwrappedComposer}</main>`);
        const [editor] = findReplyEditors(doc, 'github');
        expect(findReplyEditors(doc, 'github')).toHaveLength(1);
        expect(findReplyActionAnchor(editor, 'github')?.textContent).toBe('Comment');
        expect(collectReplyContext(doc, 'github', editor, 'https://github.com/o/r/issues/1')).toContain('原帖：Original report');
    });

    it('finds issue body, PR body, PR review body and new issue body editors with their own submit action', () => {
        const doc = page(`<main><h1 data-testid="issue-title">Generic page heading</h1><form id="new-issue"><input id="issue_title" name="issue[title]" value="A first report">
          <textarea id="issue_body" name="issue[body]"></textarea>
          <button type="submit" disabled>Submit new issue</button></form>
          <form id="pr-review"><textarea name="pull_request_review[body]"></textarea><button type="submit">Submit review</button></form>
          <form id="pr-body"><textarea name="pull_request[body]"></textarea><button type="submit">Update PR</button></form>
          <form id="unrelated"><textarea name="unrelated"></textarea><button type="submit">Other action</button></form></main>`);
        const editors = findReplyEditors(doc, 'github', 'https://github.com/o/r/issues/new');
        expect(editors).toHaveLength(3);
        const [editor, reviewEditor, prEditor] = editors;
        expect(findReplyActionAnchor(editor, 'github')?.textContent).toBe('Submit new issue');
        expect(findReplyActionAnchor(reviewEditor, 'github')?.textContent).toBe('Submit review');
        expect(findReplyActionAnchor(prEditor, 'github')?.textContent).toBe('Update PR');
        expect(collectReplyContext(doc, 'github', editor, 'https://github.com/o/r/issues/new?template=bug.md'))
            .toBe('当前项目：o/r\n帖子类型：新建 Issue\n帖子标题：A first report');
        doc.querySelector<HTMLInputElement>('#issue_title')!.value = '';
        expect(collectReplyContext(doc, 'github', editor, 'https://github.com/o/r/issues/new'))
            .toBe('当前项目：o/r\n帖子类型：新建 Issue');
        doc.querySelector<HTMLInputElement>('#issue_title')!.setAttribute('hidden', '');
        expect(collectReplyContext(doc, 'github', editor, 'https://github.com/o/r/issues/new'))
            .toBe('当前项目：o/r\n帖子类型：新建 Issue');
    });

    it('recognizes the nameless React issue composer and locates its disabled Comment button', () => {
        const doc = page(`<main>${githubComposer}</main><nav><textarea></textarea></nav>
          <div data-fluent-read-ui="writing"><textarea name="comment[body]"></textarea></div>`);
        const editors = findReplyEditors(doc, 'github');
        expect(editors).toHaveLength(1);
        expect(editors[0].getAttribute('aria-labelledby')).toBe('comment-composer-heading');
        const anchor = findReplyActionAnchor(editors[0], 'github')!;
        expect(anchor.textContent).toBe('Comment');
        expect(anchor.getAttribute('aria-disabled')).toBe('true');
        expect(doc.querySelector('template button')).not.toBe(anchor);
        editors[0].closest('fieldset')!.setAttribute('aria-disabled', 'true');
        expect(findReplyEditors(doc, 'github')).toEqual([]);
        expect(findReplyActionAnchor(editors[0], 'github')).toBeNull();
    });

    it('recognizes modern GitHub React Issues create/comment, PR Files Changed inline review, and PR Finish Review modal', () => {
        // 1) React Issue Create form with nested markdown-editor-comment-box wrapping textarea and outer create-issue-button
        const createDoc = page(`<main>
          <div data-testid="create-issue-form">
            <input data-testid="issue-title-input" value="Support React Issues">
            <div data-testid="markdown-editor-comment-box"><textarea aria-label="Markdown value"></textarea></div>
            <footer><button data-testid="create-issue-button" type="button">Create</button></footer>
          </div>
          <fieldset><textarea aria-labelledby="comment-composer-heading"></textarea></fieldset>
          <fieldset><textarea aria-labelledby="comment-composer-heading"></textarea><button data-testid="comment-composer-submit-button" type="button">Fieldset Comment</button></fieldset>
        </main>`);
        createDoc.querySelectorAll<HTMLElement>('input, textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [createEditor, emptyFieldsetEditor, fieldsetWithButtonEditor] = findReplyEditors(createDoc, 'github');
        expect(findReplyActionAnchor(createEditor, 'github')?.textContent).toBe('Create');
        expect(findReplyActionAnchor(emptyFieldsetEditor, 'github')).toBeNull();
        expect(findReplyActionAnchor(fieldsetWithButtonEditor, 'github')?.textContent).toBe('Fieldset Comment');
        expect(collectReplyContext(createDoc, 'github', createEditor, 'https://github.com/o/r/issues/new'))
            .toBe('当前项目：o/r\n帖子类型：新建 Issue\n帖子标题：Support React Issues');

        // 2) React Issue view with PH_Title, comment-composer-submit-button, skipping comment_and_open
        const issueDoc = page(`<main>
          <h1 data-component="PH_Title"><span class="markdown-title">Fix PR review button</span></h1>
          <div data-testid="comment-composer">
            <div data-testid="markdown-editor"><textarea aria-label="Markdown value"></textarea></div>
            <button type="submit" name="comment_and_open">Reopen with comment</button>
            <button data-testid="comment-composer-submit-button" type="button">Comment</button>
          </div>
        </main>`);
        issueDoc.querySelectorAll<HTMLElement>('h1, span, textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [issueEditor] = findReplyEditors(issueDoc, 'github');
        expect(findReplyActionAnchor(issueEditor, 'github')?.textContent).toBe('Comment');
        expect(collectReplyContext(issueDoc, 'github', issueEditor, 'https://github.com/o/r/issues/99'))
            .toContain('帖子标题：Fix PR review button');

        // 3) PR Files Changed inline review + single comment + Finish Review modal
        const prDoc = page(`<main>
          <div class="js-resolvable-timeline-thread-container">
            <div class="review-comment"><div class="comment-body">Could we extract a helper?</div></div>
            <div class="js-inline-comment-form">
              <textarea name="comment[body]"></textarea>
              <button type="button" class="review-simple-reply-button">Reply</button>
            </div>
          </div>
          <div class="review-comment-contents">
            <textarea name="comment[body]"></textarea>
            <button type="submit" name="single_comment">Add single comment</button>
          </div>
          <div id="review-changes-modal">
            <textarea id="pull_request_review_body" name="pull_request_review[body]"></textarea>
            <button type="submit">Submit review</button>
          </div>
        </main>`);
        prDoc.querySelectorAll<HTMLElement>('div, textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [inlineReply, singleComment, reviewModal] = findReplyEditors(prDoc, 'github');
        expect(findReplyActionAnchor(inlineReply, 'github')?.textContent).toBe('Reply');
        expect(findReplyActionAnchor(singleComment, 'github')?.textContent).toBe('Add single comment');
        expect(findReplyActionAnchor(reviewModal, 'github')?.textContent).toBe('Submit review');
        expect(collectReplyContext(prDoc, 'github', inlineReply, 'https://github.com/o/r/pull/42/files'))
            .toContain('Could we extract a helper?');

        // 4) Nested scope inside ShadowRoot walks across shadow host to enclosing composer scope
        const shadowDoc = page('<div data-testid="create-issue-form"><div id="host"></div><button data-testid="create-issue-button">Create Shadow</button></div>');
        const host = shadowDoc.querySelector<HTMLElement>('#host')!;
        const innerForm = shadowDoc.createElement('form');
        const shadowTa = shadowDoc.createElement('textarea');
        shadowTa.setAttribute('aria-label', 'Markdown value');
        innerForm.appendChild(shadowTa);
        innerForm.getRootNode = (() => ({host})) as never;
        Object.defineProperty(innerForm, 'parentElement', {value: null, configurable: true});
        shadowDoc.querySelector<HTMLElement>('button')!.getClientRects = () => [{}] as never;
        expect(findReplyActionAnchor(shadowTa, 'github')?.textContent).toBe('Create Shadow');

        // 5) Scope climbing STOPS when parent scope contains another visible editor (never steals sibling composer button)
        const multiComposerDoc = page(`<div class="js-reviews-container">
          <div class="js-inline-comment-form"><textarea name="pull_request_review_comment[body]"></textarea></div>
          <div class="js-inline-comment-form"><textarea name="comment[body]"></textarea></div>
          <button type="submit">Outer submit</button>
        </div>`);
        multiComposerDoc.querySelectorAll<HTMLElement>('textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [reviewCommentEdit, secondInline] = findReplyEditors(multiComposerDoc, 'github');
        expect(reviewCommentEdit.getAttribute('name')).toBe('pull_request_review_comment[body]');
        expect(findReplyActionAnchor(reviewCommentEdit, 'github')).toBeNull();
        expect(findReplyActionAnchor(secondInline, 'github')).toBeNull();

        // 6) Discussions view, Discussions/new, and PR Compare page identities & title extraction
        const discDoc = page(`<main><h1 data-testid="issue-title">RFC: Writing v2</h1><div class="js-comment-body">Thoughts?</div><form><textarea name="discussion_comment[body]"></textarea><button type="submit">Comment</button></form></main>`);
        discDoc.querySelectorAll<HTMLElement>('h1, div, textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [discEditor] = findReplyEditors(discDoc, 'github');
        const discCtx = collectReplyContext(discDoc, 'github', discEditor, 'https://github.com/o/r/discussions/77');
        expect(discCtx).toContain('帖子类型：Discussion #77');
        expect(resolveInitialWritingIntent('github', 'https://github.com/o/r/discussions/77', '', discCtx)).toBe('reply');

        const newDiscDoc = page(`<main><form><input name="discussion[title]" value="New idea"><textarea name="discussion[body]"></textarea><button type="submit">Start discussion</button></form></main>`);
        newDiscDoc.querySelectorAll<HTMLElement>('input, textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [newDiscEditor] = findReplyEditors(newDiscDoc, 'github');
        const newDiscCtx = collectReplyContext(newDiscDoc, 'github', newDiscEditor, 'https://github.com/o/r/discussions/new');
        expect(newDiscCtx).toBe('当前项目：o/r\n帖子类型：新建 Discussion\n帖子标题：New idea');
        expect(resolveInitialWritingIntent('github', 'https://github.com/o/r/discussions/new', '', newDiscCtx)).toBe('draft');

        const compareDoc = page(`<main><form><input name="pull_request[title]" value="Feat: GitHub hardening"><textarea name="pull_request[body]"></textarea><button type="submit">Create pull request</button></form></main>`);
        compareDoc.querySelectorAll<HTMLElement>('input, textarea, button').forEach(el => { el.getClientRects = () => [{}] as never; });
        const [compareEditor] = findReplyEditors(compareDoc, 'github');
        const compareCtx = collectReplyContext(compareDoc, 'github', compareEditor, 'https://github.com/o/r/compare/main...feat');
        expect(compareCtx).toBe('当前项目：o/r\n帖子类型：新建 Pull Request\n帖子标题：Feat: GitHub hardening');
        expect(resolveInitialWritingIntent('github', 'https://github.com/o/r/compare/main...feat', '', compareCtx)).toBe('draft');
        expect(resolveInitialWritingIntent('github', 'https://evil.test/o/r/issues/new', '', 'Some context')).toBe('reply');
    });

    it('keeps separate legacy PR forms bound to their own Comment or Reply action', () => {
        const doc = page(`<main>
          <form><textarea id="new_comment_field" name="comment[body]"></textarea>
            <button type="submit" name="comment_and_close">Close issue</button><button type="submit">Comment</button></form>
          <form class="js-inline-comment-form"><textarea name="discussion_comment[body]"></textarea>
            <button type="button" class="js-comment-button">Reply</button></form>
          <div data-testid="comment-box"><textarea></textarea><button data-testid="comment-button">Comment</button></div>
          <form><textarea name="discussion[body]"></textarea><input type="submit" value="Reply"></form>
        </main>`);
        const editors = findReplyEditors(doc, 'github');
        expect(editors).toHaveLength(4);
        expect(editors.map(editor => findReplyActionAnchor(editor, 'github')?.textContent)).toEqual(['Comment', 'Reply', 'Comment', '']);
        expect(findReplyActionAnchor(editors[3], 'github')?.getAttribute('value')).toBe('Reply');
    });

    it('keeps the actual React Comment button as the geometry anchor when wrapped', () => {
        const doc = page(`<div data-testid="comment-composer"><textarea name="comment[body]"></textarea>
          <div data-testid="markdown-editor-footer"><div class="actions"><div class="primary-wrapper"><button data-variant="primary" aria-disabled="true">Comment</button></div></div></div>
        </div>`);
        const editor = findReplyEditors(doc, 'github')[0];
        const anchor = findReplyActionAnchor(editor, 'github')!;
        expect(anchor.tagName).toBe('BUTTON');
        expect(anchor.textContent).toBe('Comment');
    });

    it('keeps nested composer actions owned by the editor nearest form', () => {
        const doc = page(`<form><textarea name="comment[body]"></textarea>
            <div data-testid="comment-composer"><div data-testid="markdown-editor-footer"><button data-variant="primary">Nested comment</button></div></div>
            <div data-testid="markdown-editor-footer"><button data-variant="primary">Form comment</button></div>
        </form>`);
        const editor = findReplyEditors(doc, 'github')[0];
        expect(findReplyActionAnchor(editor, 'github')?.textContent).toBe('Form comment');
    });

    it('ignores hidden preview actions while retaining a visible disabled submit action', () => {
        const doc = page(`<div data-testid="comment-composer"><textarea name="comment[body]"></textarea>
          <div data-testid="markdown-editor-footer"><div hidden><button data-variant="primary">Preview</button></div>
            <div class="primary-wrapper"><button data-variant="primary" aria-disabled="true">Comment</button></div>
          </div>
        </div>`);
        const editor = findReplyEditors(doc, 'github')[0];
        const anchor = findReplyActionAnchor(editor, 'github')!;
        expect(anchor.tagName).toBe('BUTTON');
        expect(anchor.textContent).toBe('Comment');
    });

    it.each(['none', 'hidden', 'collapse'] as const)('ignores a preview hidden by computed %s style', hiddenValue => {
        const doc = page(`<div data-testid="comment-composer"><textarea name="comment[body]"></textarea>
          <div data-testid="markdown-editor-footer"><div class="preview"><button data-variant="primary">Preview</button></div>
            <button data-variant="primary" aria-disabled="true">Comment</button>
          </div>
        </div>`);
        doc.defaultView!.getComputedStyle = ((element: Element) => ({
            display: element.classList.contains('preview') || element.classList.contains('preview-button') ? (hiddenValue === 'none' ? 'none' : 'block') : 'block',
            visibility: element.classList.contains('preview') || element.classList.contains('preview-button') ? (hiddenValue === 'none' ? 'visible' : hiddenValue) : 'visible',
        })) as never;
        const preview = doc.querySelector('.preview button')!;
        preview.classList.add('preview-button');
        expect(findReplyActionAnchor(findReplyEditors(doc, 'github')[0], 'github')?.textContent).toBe('Comment');
    });

    it('ignores hidden and injected action candidates without borrowing another composer button', () => {
        const doc = page(`<form><textarea name="comment[body]"></textarea>
          <div hidden><button type="submit">Hidden</button></div>
          <div data-fluent-read-ui><button type="submit">Own UI</button></div>
          <div class="read-frog-react-shadow-host"><button type="submit">Injected UI</button></div>
          <button type="submit">Comment</button></form>
          <form><textarea name="comment[body]"></textarea></form>
          <textarea name="comment[body]"></textarea>`);
        const [first, empty, standalone] = findReplyEditors(doc, 'github');
        expect(findReplyActionAnchor(first, 'github')?.textContent).toBe('Comment');
        expect(findReplyActionAnchor(empty, 'github')).toBeNull();
        expect(findReplyActionAnchor(standalone, 'github')).toBeNull();
        expect(findReplyActionAnchor(first, null)).toBeNull();
    });

    it('finds Gmail send controls inside each compose container across localized labels and .aoO class', () => {
        const doc = page(`<div class="M9"><div contenteditable="true" role="textbox"></div><div class="aoO" role="button">送信</div></div>
          <div class="M9"><div contenteditable="true" role="textbox"></div><div role="button" data-tooltip="发送 (⌘Enter)">发送</div></div>
          <div role="dialog"><div contenteditable="true" role="textbox"></div><div role="button" aria-label="Send (Ctrl+Enter)">Send</div></div>
          <form><div contenteditable="true" role="textbox"></div><button type="submit">Send form</button></form>
          <div contenteditable="true" role="textbox"></div>`);
        const editors = findReplyEditors(doc, 'gmail');
        expect(editors.map(editor => findReplyActionAnchor(editor, 'gmail')?.textContent)).toEqual(['送信', '发送', 'Send', 'Send form', undefined]);
    });

    it('keeps Gmail actions owned by the nearest nested compose form', () => {
        const doc = page(`<div role="dialog"><form><div contenteditable="true" role="textbox"></div><button type="submit">Inner send</button></form>
          <form><div contenteditable="true" role="textbox"></div><button type="submit">Outer send</button></form></div>`);
        const editors = findReplyEditors(doc, 'gmail');
        expect(editors.map(editor => findReplyActionAnchor(editor, 'gmail')?.textContent)).toEqual(['Inner send', 'Outer send']);
    });

    it('excludes inactive and injected editors and bounds automatic entries', () => {
        const doc = page(`<fieldset disabled><textarea name="comment[body]"></textarea></fieldset>
          <div inert><textarea name="comment[body]"></textarea></div>
          <div style="display:none"><textarea name="comment[body]"></textarea></div>
          <div style="visibility: hidden"><textarea name="comment[body]"></textarea></div>
          <template><textarea name="comment[body]"></textarea></template>
          <div class="immersive-translate-ai-writing-container"><textarea name="comment[body]"></textarea></div>
          ${'<textarea name="comment[body]"></textarea>'.repeat(15)}`);
        expect(findReplyEditors(doc, 'github')).toHaveLength(12);
        expect(isWritingEditor(doc.querySelector('fieldset textarea'), 'github')).toBe(false);
        expect(isWritingEditor(doc.querySelector('template textarea'), 'github')).toBe(false);
    });
});

describe('Writing context belongs to the selected conversation', () => {
    it('stops reading long source fragments once the context budget is filled without cloning the page subtree', () => {
        const doc = page(`<main><div class="js-comment-body">${'O'.repeat(15000)}<span class="beyond-budget">${'x'.repeat(15000)}</span></div></main>`);
        const source = doc.querySelector('.js-comment-body')!;
        const clone = vi.spyOn(source, 'cloneNode');
        const style = vi.fn((_element: Element) => ({display: 'block', visibility: 'visible'}));
        doc.defaultView!.getComputedStyle = style as never;
        expect(collectReplyContext(doc, 'github')).toBe('原帖：' + 'O'.repeat(11997));
        expect(clone).not.toHaveBeenCalled();
        expect(style.mock.calls.map(([element]) => element)).not.toContain(doc.querySelector('.beyond-budget'));
    });

    it('keeps issue 421 about duplicate translations separate from the repository linked in its image-only body', () => {
        const doc = page(`<main><div data-testid="issue-header"><h1><bdi data-testid="issue-title">同一段话出现了两次翻译</bdi></h1></div>
          <div data-testid="issue-metadata-fixed"><span data-testid="header-state"><svg><title>icon</title></svg>Open</span></div>
          <div data-testid="issue-body"><a data-testid="issue-body-header-author">reporter-fixture</a><div data-testid="markdown-body">
            <img src="https://example.test/screenshot.png"><a href="https://github.com/planetscale/vtprotobuf">https://github.com/planetscale/vtprotobuf</a>
          </div></div>${githubComposer}</main><aside><a class="author">unrelated-account</a></aside>`);
        const context = collectReplyContext(doc, 'github', findReplyEditors(doc, 'github')[0], 'https://github.com/FluentRead/FluentRead/issues/421?view=test#issuecomment-fixture');
        expect(context).toBe('当前项目：FluentRead/FluentRead\n帖子类型：Issue #421\n页面地址：https://github.com/FluentRead/FluentRead/issues/421\n帖子标题：同一段话出现了两次翻译\n帖子状态：Open\n发起人：reporter-fixture\n\n原帖：https://github.com/planetscale/vtprotobuf');
        expect(context).not.toContain('unrelated-account');
        expect(context).not.toContain('screenshot.png');
    });

    it('supports legacy PR titles, status, and authors while keeping inline replies inside their own thread', () => {
        const doc = page(`<main><h1 class="gh-header-title"><bdi class="js-issue-title">Preserve the selected source</bdi></h1>
          <div class="gh-header-meta"><span class="State">Merged</span></div>
          <div class="js-issue timeline-comment"><div class="timeline-comment-header"><a class="author">starter-fixture</a></div><div class="js-comment-body">Original proposal</div></div>
          <div data-testid="review-thread"><div class="timeline-comment"><div class="timeline-comment-header"><a class="author">reviewer-fixture</a></div><div class="js-comment-body">Selected review</div></div>
            <form class="js-inline-comment-form"><textarea name="comment[body]"></textarea></form></div>
          <div data-testid="review-thread"><div class="js-comment-body">Other review</div></div>${githubComposer}</main>`);
        const [inline, main] = findReplyEditors(doc, 'github');
        const url = 'https://github.com/example/project/pull/7/files?diff=split#discussion-fixture';
        const context = collectReplyContext(doc, 'github', inline, url);
        expect(context).toBe('当前项目：example/project\n帖子类型：Pull Request #7\n页面地址：https://github.com/example/project/pull/7\n帖子标题：Preserve the selected source\n帖子状态：Merged\n发起人：starter-fixture\n\n当前讨论：回复作者：reviewer-fixture\nSelected review');
        expect(context).not.toContain('Original proposal');
        expect(context).not.toContain('Other review');
        expect(collectReplyContext(doc, 'github', main, url)).toContain('发起人：starter-fixture\n\n原帖：Original proposal');
    });

    it('collects visible React reply authors only from their corresponding comment headers', () => {
        const doc = page(`<main><div data-testid="issue-body"><div data-testid="markdown-body">Initial report</div></div>
          <div data-testid="issue-comment"><a data-testid="issue-comment-header-author">first-reviewer</a><div data-testid="markdown-body">First reply</div></div>
          <div data-testid="issue-comment"><a data-testid="comment-author">second-reviewer</a><div data-testid="markdown-body">Latest reply<a href="/someone" class="author">Body mention</a></div></div>
          <div class="js-comment"><a data-testid="comment-author" hidden>hidden-reviewer</a><div class="js-comment-body">Anonymous visible reply</div></div>${githubComposer}</main>`);
        expect(collectReplyContext(doc, 'github', findReplyEditors(doc, 'github')[0])).toBe('原帖：Initial report\n\n当前讨论：回复作者：first-reviewer\nFirst reply\n\n回复作者：second-reviewer\nLatest replyBody mention\n\nAnonymous visible reply');
    });

    it('omits hidden and injected titles, uses visible legacy fallback, and never copies the generic document title', () => {
        const doc = page(`<main><bdi data-testid="issue-title" hidden>Hidden title</bdi><div data-fluent-read-ui><bdi data-testid="issue-title">Injected title</bdi></div>
          <bdi data-testid="issue-title"> </bdi><div class="gh-header-title"><span class="js-issue-title">Visible title<span hidden>Private detail</span><font class="immersive-translate-target-wrapper">Duplicate title</font></span></div>
          <div class="js-comment-body">Visible body</div>${githubComposer}</main>`);
        doc.title = 'Unrelated generic page title';
        expect(collectReplyContext(doc, 'github', findReplyEditors(doc, 'github')[0])).toBe('帖子标题：Visible title\n\n原帖：Visible body');
        doc.querySelector('.gh-header-title')!.remove();
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Visible body');
        for (const url of ['https://github.com.evil.test/a/b/issues/3', 'http://github.com/a/b/issues/3', 'https://github.com/a/b', '!']) {
            expect(collectReplyContext(doc, 'github', undefined, url)).toBe('原帖：Visible body');
        }
    });

    it('excludes stylesheet-hidden snippet roots without calling getComputedStyle on inline code tokens', () => {
        const tokens = Array.from({length: 30}, (_, i) => `<span class="tok-${i}">t${i}</span>`).join('');
        const doc = page(`<main><bdi data-testid="issue-title" class="css-hidden">Invisible title</bdi><bdi class="js-issue-title">Visible title<span hidden>Private title fragment</span></bdi>
          <div class="js-comment-body">Visible<!-- private comment metadata --> body<span style="display:none">Display-none detail</span><pre><code>${tokens}</code></pre></div>
          <div class="js-comment-body css-hidden">Invisible reply</div>
          <div class="js-comment-body css-none">None reply</div>
          <div class="js-comment-body css-collapse">Collapsed reply</div></main>`);
        const computedSpy = vi.fn((element: Element) => ({
            display: element.classList.contains('css-none') ? 'none' : 'block',
            visibility: element.classList.contains('css-hidden') ? 'hidden' : element.classList.contains('css-collapse') ? 'collapse' : 'visible',
        }));
        doc.defaultView!.getComputedStyle = computedSpy as never;
        const result = collectReplyContext(doc, 'github');
        expect(result).toContain('帖子标题：Visible title');
        expect(result).toContain('Visible body');
        expect(result).not.toContain('Display-none detail');
        expect(result).not.toContain('Invisible reply');
        expect(result).not.toContain('None reply');
        expect(result).not.toContain('Collapsed reply');
        // Must NOT call getComputedStyle on inline syntax-highlighted <span> tokens!
        const styledTags = computedSpy.mock.calls.map(([el]) => el.className);
        expect(styledTags.some(name => name.startsWith('tok-'))).toBe(false);

        Reflect.deleteProperty(doc.defaultView!, 'getComputedStyle');
        const noWindow = page('<main><div class="js-comment-body">Available source</div></main>');
        Object.defineProperty(noWindow, 'defaultView', {value: null});
        expect(collectReplyContext(noWindow, 'github')).toBe('原帖：Available source');
    });

    it('reserves title and identity before long original posts and keeps the newest comment within the total budget', () => {
        const doc = page(`<main><bdi data-testid="issue-title">${'T'.repeat(1400)}</bdi><div data-testid="issue-body"><div data-testid="markdown-body">${'O'.repeat(15000)}</div></div>
          <div class="js-comment-body">${'C'.repeat(15000)}</div><div class="js-comment-body">Latest question?</div>${githubComposer}</main>`);
        const editor = findReplyEditors(doc, 'github')[0];
        const context = collectReplyContext(doc, 'github', editor, 'https://github.com/current/project/issues/4');
        expect(context).toHaveLength(12000);
        expect(context).toContain('帖子标题：' + 'T'.repeat(1000) + '\n\n原帖：' + 'O'.repeat(4000));
        expect(context.endsWith('\n\nLatest question?')).toBe(true);
        expect(context).not.toContain('T'.repeat(1001));
        doc.querySelectorAll('.js-comment-body').forEach(element => element.remove());
        expect(collectReplyContext(doc, 'github', editor)).toHaveLength(12000);
    });

    it('reads Gmail inline reply thread context even inside .M9 while keeping standalone compose dialogs isolated', () => {
        const doc = page(`<main role="main"><h2 class="hP">First conversation</h2><div class="a3s">First mail</div>
          <div class="M9"><div role="textbox" contenteditable="true"></div></div></main>
          <main role="main"><h2 class="hP">Second conversation</h2><div class="a3s">Second mail</div><div role="textbox" contenteditable="true"></div></main>
          <div role="dialog"><div class="M9"><input name="subjectbox" value="Own compose subject"><div role="textbox" contenteditable="true"></div></div></div>
          <div role="dialog"><input name="subjectbox" value=""><input name="subjectbox" hidden value="Hidden subject"><div role="textbox" contenteditable="true"></div></div>`);
        const editors = findReplyEditors(doc, 'gmail');
        expect(editors.map(editor => collectReplyContext(doc, 'gmail', editor))).toEqual([
            '邮件主题：First conversation\n\n当前邮件：First mail',
            '邮件主题：Second conversation\n\n当前邮件：Second mail',
            '邮件主题：Own compose subject',
            '',
        ]);
        const compose = editors[2].closest('[role="dialog"]')!;
        compose.querySelector('input')!.setAttribute('hidden', '');
        expect(collectReplyContext(doc, 'gmail', editors[2])).toBe('');
    });

    it('collects React issue markdown once and removes controls and duplicate translation injections without mutating the page', () => {
        const doc = page(`<main><div data-testid="issue-body"><div data-testid="issue-body-viewer">
          <div data-testid="markdown-body" class="markdown-body"><div class="markdown-body js-comment-body">Source issue.
            <font class="immersive-translate-target-wrapper">Duplicate translation.</font>
            <span class="fluent-read-bilingual-content">Second translation.</span>
            <span data-fr-translation-owned="true">Owned result.</span>
            <span role="button">Expand</span><select><option>Internal choice</option></select>
            <template><div data-testid="markdown-body">Injected template</div></template>
            <div class="read-frog-react-shadow-host"><div data-testid="markdown-body">Injected UI</div></div>
            <div contenteditable="true">Private draft</div><span style="display: none">Hidden detail</span>
          </div></div>
        </div></div>${githubComposer}</main>`);
        const editor = findReplyEditors(doc, 'github')[0];
        const originalHtml = doc.body.innerHTML;
        expect(collectReplyContext(doc, 'github', editor)).toBe('原帖：Source issue.');
        expect(doc.body.innerHTML).toBe(originalHtml);
    });

    it('reads a nested GitHub comment body once when both wrappers match', () => {
        const doc = page('<main><div class="js-comment-body">Outer <span class="js-comment-body">Inner</span></div></main>');
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Outer Inner');
    });

    it('limits PR replies to the containing review thread for current and legacy thread wrappers', () => {
        for (const marker of ['data-testid="review-thread"', 'class="js-resolvable-timeline-thread-container"', 'class="js-inline-comments-container"']) {
            const doc = page(`<main><div class="js-comment-body">Unrelated issue summary</div>
              <div ${marker}><div class="js-comment-body">Selected review thread</div>
                <form class="js-inline-comment-form"><textarea name="comment[body]"></textarea></form></div>
              <div data-testid="review-thread"><div class="js-comment-body">Another review thread</div></div>
            </main>`);
            expect(collectReplyContext(doc, 'github', findReplyEditors(doc, 'github')[0])).toBe('当前讨论：Selected review thread');
        }
    });

    it('keeps original source text across bilingual translation, single-slot translation, and restore', () => {
        const doc = page('<main><div class="js-comment-body">Original comment</div></main>');
        const body = doc.querySelector('.js-comment-body')!;
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Original comment');
        body.innerHTML = 'Original comment<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">Translated comment</span>';
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Original comment');
        body.innerHTML = '<span class="fluent-read-single-slot" data-fr-translation-owned="true" translate="no">Original comment</span>';
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Original comment');
        body.textContent = 'Original comment';
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Original comment');
    });

    it('uses empty context for a new inline review instead of unrelated page discussion', () => {
        const doc = page('<main><div class="js-comment-body">Other discussion</div><form class="js-inline-comment-form"><textarea name="comment[body]"></textarea></form></main>');
        expect(collectReplyContext(doc, 'github', findReplyEditors(doc, 'github')[0])).toBe('');
        const detachedThread = page('<main><bdi data-testid="issue-title">Background title</bdi><div class="js-comment-body">Background issue</div></main><form class="js-inline-comment-form"><textarea name="comment[body]"></textarea></form>');
        expect(collectReplyContext(detachedThread, 'github', findReplyEditors(detachedThread, 'github')[0])).toBe('');
    });

    it('omits image-only and control-only replies instead of adding empty discussion sections', () => {
        const doc = page('<main><div class="js-comment-body">Original report</div><div class="js-comment-body"><img src="https://example.test/image.png"></div><div class="js-comment-body"><button>Reply controls</button></div></main>');
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Original report');
    });

    it('separates visible Gmail conversations, reads inline .M9 replies, and keeps dialog drafts isolated', () => {
        const doc = page(`<main role="main"><div class="a3s">Selected mail conversation</div>
          <div class="M9"><div role="textbox" contenteditable="true"></div></div></main>
          <main role="main"><div class="a3s">Other mail conversation</div><div role="textbox" contenteditable="true"></div></main>
          <div role="dialog"><div role="textbox" contenteditable="true"></div></div>`);
        const editors = findReplyEditors(doc, 'gmail');
        expect(editors.map(editor => collectReplyContext(doc, 'gmail', editor))).toEqual([
            '当前邮件：Selected mail conversation',
            '当前邮件：Other mail conversation',
            '',
        ]);
    });

    it('rejects disconnected, foreign-document, hidden, and unscoped context targets', () => {
        const doc = page('<main><div class="js-comment-body">Page discussion</div></main><textarea name="comment[body]"></textarea>');
        const editor = findReplyEditors(doc, 'github')[0];
        expect(collectReplyContext(doc, 'github', editor)).toBe('');
        expect(collectReplyContext(doc, 'gmail', editor)).toBe('');
        const foreign = page('<textarea></textarea>').querySelector('textarea')!;
        expect(collectReplyContext(doc, 'github', foreign)).toBe('');
        editor.setAttribute('hidden', '');
        expect(collectReplyContext(doc, 'github', editor)).toBe('');
        editor.removeAttribute('hidden'); editor.remove();
        expect(collectReplyContext(doc, 'github', editor)).toBe('');
    });

    it('keeps the latest twelve bodies, excludes non-visible bodies, and enforces the existing context limit', () => {
        const doc = page(`<main>${Array.from({length: 14}, (_, index) => `<div class="CommentBody">Comment ${index}</div>`).join('')}
          <div class="CommentBody" hidden>Hidden</div><div data-fluent-read-ui><div class="CommentBody">Own UI</div></div></main>`);
        expect(collectReplyContext(doc, 'github')).toBe('原帖：Comment 0\n\n当前讨论：' + Array.from({length: 12}, (_, index) => `Comment ${index + 2}`).join('\n\n'));
        doc.querySelectorAll<HTMLElement>('.CommentBody').forEach(element => { element.textContent = 'x'.repeat(2000); });
        expect(collectReplyContext(doc, 'github')).toHaveLength(12000);
    });

    it('budgets recent questions before old long comments while counting the separators', () => {
        const doc = page(`<main><div class="js-comment-body">${'O'.repeat(15000)}</div>
          <div class="js-comment-body">Latest question?</div><div class="js-comment-body">Newest clarification.</div></main>`);
        const context = collectReplyContext(doc, 'github');
        expect(context).toBe('原帖：' + 'O'.repeat(4000) + '\n\n当前讨论：Latest question?\n\nNewest clarification.');
        const latest = doc.querySelectorAll('.js-comment-body')[2];
        latest.textContent = 'N'.repeat(11999);
        const prefix = '原帖：' + 'O'.repeat(4000) + '\n\n当前讨论：';
        expect(collectReplyContext(doc, 'github')).toBe(prefix + 'N'.repeat(12000 - prefix.length));
        latest.textContent = 'N'.repeat(12000);
        expect(collectReplyContext(doc, 'github')).toBe(prefix + 'N'.repeat(12000 - prefix.length));
    });

    it('keeps Gmail multi-paragraph range end inside preceding block sibling before signature', () => {
        const doc = page('<div contenteditable="true" role="textbox" class="Am Al editable"><div>First line</div><div>Second line</div><div class="gmail_signature">-- Alice</div></div>');
        const box = doc.querySelector<HTMLElement>('[contenteditable]')!;
        const secondDiv = box.querySelectorAll('div')[1]!;
        let capturedEnd: Node | null = null;
        let activeRange: {endContainer?: Node} | null = null;
        doc.createRange = vi.fn(() => {
            const range = {
                endContainer: undefined as Node | undefined,
                setStart: vi.fn(),
                setEnd: vi.fn((node: Node) => { range.endContainer = node; }),
                setEndBefore: vi.fn((node: Node) => { range.endContainer = node.parentNode ?? undefined; }),
                selectNodeContents: vi.fn(),
                collapse: vi.fn(),
            };
            return range;
        }) as never;
        doc.getSelection = vi.fn(() => ({
            rangeCount: activeRange ? 1 : 0,
            removeAllRanges: vi.fn(() => { activeRange = null; }),
            addRange: vi.fn((range: {endContainer?: Node}) => { activeRange = range; }),
            getRangeAt: vi.fn(() => activeRange),
        })) as never;
        doc.execCommand = vi.fn(() => {
            capturedEnd = activeRange?.endContainer ?? null;
            box.querySelectorAll('div')[0]!.textContent = 'Updated body';
            secondDiv.remove();
            return true;
        });
        const snap = captureEditor(box, 'https://mail.google.com/mail/u/0/#inbox');
        expect(applyWritingDraft(snap, 'Updated body', snap.url, 'replace')).toBeUndefined();
        expect(capturedEnd).toBe(secondDiv);
        expect(box.querySelector('.gmail_signature')?.textContent).toBe('-- Alice');
    });
});
