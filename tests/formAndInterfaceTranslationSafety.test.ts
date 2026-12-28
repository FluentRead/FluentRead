import {parseHTML} from 'linkedom';
import {describe, expect, it} from 'vitest';
import {
    IMPLICIT_OPTION_VALUE_ATTR,
    collectLiveTranslationTextSlots,
    extractTranslationText,
    getImplicitOptionValue,
    getTranslatableControlValueAttribute,
    isLongOrMultiSentenceProseText,
    preserveImplicitOptionValue,
    restoreImplicitOptionValue,
    shouldUseSingleTranslationInBilingualMode,
    TranslationCandidateCore,
} from '@/src/core/translation/public';
import {
    createSynchronousDomReadCache,
    readControlValueSource,
    withSynchronousDomReadCache,
} from '@/src/core/translation/dom';
import {
    classifyGenericCandidate,
    findTranslationControlOwner,
    isTranslationControlElement,
} from '@/src/core/translation/layout';
import {
    beginTranslation,
    discardTranslation,
    markTranslationComplete,
    restoreTranslation,
    setControlValueApplied,
    setLiveTranslationSourceSnapshot,
    setTextSlotsApplied,
} from '@/src/features/full-page-translation/content/state';
import {isOwnStateArtifactMutation} from '@/src/features/full-page-translation/content/translationStability';

function createFixture(bodyHTML: string, options: {
    scope?: 'content' | 'all';
    includeSidebarRegions?: boolean;
} = {}) {
    const {document, window} = parseHTML(`<!doctype html><html><head></head><body>${bodyHTML}</body></html>`);
    Object.defineProperty(window, 'getComputedStyle', {
        configurable: true,
        value: (element: Element) => ({
            display: element.getAttribute('data-display') ??
                (['SPAN', 'A', 'EM', 'STRONG', 'LABEL'].includes(element.tagName) ? 'inline' : 'block'),
            visibility: 'visible',
            fontFamily: 'system-ui',
            getPropertyValue: () => '',
        }),
    });
    const core = new TranslationCandidateCore({
        url: new URL('https://example.test/form-and-controls'),
        scope: options.scope ?? 'content',
        includeSidebarRegions: options.includeSidebarRegions === true,
    });
    return {document, window, core};
}

/** 与全文翻译运行时一致：beginTranslation → 提交属性译文 → restore，返回提交后的快照以便断言。 */
function translateControlValueOnNode(node: HTMLElement, translated: string) {
    const attempt = beginTranslation(node, 'bilingual', 'control', false, extractTranslationText(node), [])!;
    expect(markTranslationComplete(node, attempt.state, attempt.generation, false)).toBe(true);
    node.setAttribute(attempt.state.controlValue!.attribute, translated);
    setControlValueApplied(node, translated);
    return attempt;
}

describe('form-safe control value attributes in the real engine', () => {
    it('never exposes named submit values, user input values or textarea drafts, but keeps UI attributes translatable', () => {
        const {document, core} = createFixture(`
            <main><form>
                <input id="submit-named" type="submit" name="commit" value="Save changes">
                <input id="submit-unnamed" type="submit" value="Create issue">
                <input id="submit-blank-name" type="submit" name="  " value="Publish">
                <input id="submit-empty" type="submit" value="  ">
                <input id="button-input" type="button" value="Preview">
                <input id="reset-input" type="reset" value="Reset form">
                <input id="text-input" value="User typed text" placeholder="Search issues">
                <input id="text-no-placeholder" value="Private query">
                <input id="hidden-input" type="hidden" name="csrf" value="token-123">
                <textarea id="comment" placeholder="Write a comment">Private user draft</textarea>
                <textarea id="plain-textarea">Private note</textarea>
            </form></main>
        `);
        const attribute = (id: string) => getTranslatableControlValueAttribute(document.getElementById(id)!);

        expect(attribute('submit-named')).toBeNull();
        expect(attribute('submit-unnamed')).toBe('value');
        expect(attribute('submit-blank-name')).toBe('value');
        expect(attribute('submit-empty')).toBeNull();
        expect(attribute('button-input')).toBe('value');
        expect(attribute('reset-input')).toBe('value');
        expect(attribute('text-input')).toBe('placeholder');
        expect(attribute('text-no-placeholder')).toBeNull();
        expect(attribute('hidden-input')).toBeNull();
        expect(attribute('comment')).toBe('placeholder');
        expect(attribute('plain-textarea')).toBeNull();

        // 用户输入内容永不进入请求文本；textarea 只读取 placeholder。
        expect(extractTranslationText(document.getElementById('text-input')!)).toBe('Search issues');
        expect(extractTranslationText(document.getElementById('comment')!)).toBe('Write a comment');
        expect(extractTranslationText(document.getElementById('plain-textarea')!)).toBe('');
        expect(collectLiveTranslationTextSlots(document.getElementById('comment')!, core.shouldStayOriginal)).toEqual([]);

        const candidates = core.discover(document);
        const byId = (id: string) => candidates.find((candidate) => candidate.element.id === id);
        for (const id of ['submit-unnamed', 'submit-blank-name', 'button-input', 'reset-input', 'text-input', 'comment']) {
            expect(byId(id), id).toMatchObject({kind: 'control', reason: 'generic-control-value'});
        }
        for (const id of ['submit-named', 'submit-empty', 'text-no-placeholder', 'hidden-input', 'plain-textarea']) {
            expect(byId(id), id).toBeUndefined();
        }
    });

    it('translates and restores an unnamed submit, a placeholder textarea and a compact button without touching form payloads', () => {
        const {document, core} = createFixture(`
            <main><form>
                <input id="publish-named" type="submit" name="action" value="Publish">
                <input id="publish" type="submit" value="Publish now">
                <textarea id="comment" placeholder="Write a comment" name="body">Private draft</textarea>
                <button id="submit-button" type="submit">Submit</button>
            </form></main>
        `);
        const form = document.querySelector('form')!;
        const pristine = form.innerHTML;

        // 具名 submit 既不是候选，也不会被写入：POST 载荷里的 action=Publish 保持原样。
        const named = document.getElementById('publish-named')!;
        expect(core.inspect(named).candidate).toBeNull();
        expect(core.resolve(named)).toBeNull();

        const publish = document.getElementById('publish')! as HTMLElement;
        expect(core.inspect(publish).candidate).toMatchObject({kind: 'control', reason: 'generic-control-value'});
        translateControlValueOnNode(publish, '立即发布');
        expect(publish.getAttribute('value')).toBe('立即发布');

        const comment = document.getElementById('comment')! as HTMLElement;
        translateControlValueOnNode(comment, '写下评论');
        expect(comment.getAttribute('placeholder')).toBe('写下评论');
        expect(comment.textContent).toBe('Private draft');

        const button = document.getElementById('submit-button')! as HTMLElement;
        expect(core.inspect(button).candidate).toMatchObject({kind: 'control'});
        const slots = collectLiveTranslationTextSlots(button, core.shouldStayOriginal);
        const nodes = slots.map((slot) => slot.node);
        const attempt = beginTranslation(button, 'bilingual', 'control', false, 'Submit', nodes)!;
        expect(markTranslationComplete(button, attempt.state, attempt.generation, false)).toBe(true);
        setLiveTranslationSourceSnapshot(button, nodes);
        slots[0]!.node.nodeValue = '提交';
        setTextSlotsApplied(button, nodes);
        expect(button.textContent).toBe('提交');
        expect(button.querySelector('.fluent-read-bilingual-content')).toBeNull();

        expect(named.getAttribute('value')).toBe('Publish');
        for (const node of [publish, comment, button]) expect(restoreTranslation(node)).toBe(true);
        expect(form.innerHTML).toBe(pristine);
    });

    it('translates option labels through the engine while the implicit submission value stays intact and restore is lossless', () => {
        const {document, core} = createFixture(`
            <main><form>
                <label for="country">Country</label>
                <select id="country" name="country">
                    <option id="implicit">  United   States  </option>
                    <option id="explicit" value="ca" label="Canada">Canada</option>
                    <option id="empty-value" value="">Choose a country</option>
                    <option id="symbols">---</option>
                </select>
                <p id="prose">Pick <select id="inline-select"><option id="inline-option">Inline choice</option></select> to continue with this long sentence.</p>
            </form></main>
        `);
        const select = document.getElementById('country')!;
        const pristine = select.outerHTML;
        const candidates = core.discover(document);
        const byId = (id: string) => candidates.find((candidate) => candidate.element.id === id);

        // select 自身从不成为候选；非字母占位项不翻译；其余 option 逐项成为单译文控件。
        expect(byId('country')).toBeUndefined();
        expect(byId('inline-select')).toBeUndefined();
        expect(byId('symbols')).toBeUndefined();
        for (const id of ['implicit', 'explicit', 'empty-value', 'inline-option']) {
            expect(byId(id), id).toMatchObject({kind: 'control', reason: 'generic-control-value'});
        }
        // 正文段落的请求文本继续排除 option 文字。
        expect(extractTranslationText(document.getElementById('prose')!, core.shouldStayOriginal)).not.toContain('Inline choice');

        const implicit = document.getElementById('implicit')! as HTMLElement;
        const attempt = beginTranslation(implicit, 'bilingual', 'control', false, extractTranslationText(implicit), [])!;
        // beginTranslation 已固化隐式提交值，表单仍提交原始选项值而非译文。
        expect(implicit.getAttribute('value')).toBe('United States');
        expect(implicit.getAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe('true');
        expect(attempt.state.controlValue).toMatchObject({
            attribute: 'label', original: '  United   States  ', originalAbsent: true, implicitOptionValue: true,
        });
        // 固化写入属于插件自身，不会被当作宿主改写。
        const ownWrite = (attributeName: string) =>
            ({type: 'attributes', target: implicit, attributeName} as unknown as MutationRecord);
        expect(isOwnStateArtifactMutation(ownWrite('value'), implicit, attempt.state)).toBe(true);
        expect(isOwnStateArtifactMutation(ownWrite(IMPLICIT_OPTION_VALUE_ATTR), implicit, attempt.state)).toBe(true);
        expect(isOwnStateArtifactMutation(ownWrite('label'), implicit, attempt.state)).toBe(false);
        expect(markTranslationComplete(implicit, attempt.state, attempt.generation, false)).toBe(true);
        implicit.setAttribute('label', '美国');
        setControlValueApplied(implicit, '美国');
        expect(implicit.textContent).toBe('  United   States  ');
        expect(implicit.getAttribute('value')).toBe('United States');
        expect(restoreTranslation(implicit)).toBe(true);
        expect(implicit.hasAttribute('label')).toBe(false);
        expect(implicit.hasAttribute('value')).toBe(false);
        expect(implicit.hasAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe(false);

        // 显式 value 与既有 label 不被固化，恢复时回到原 label。
        const explicit = document.getElementById('explicit')! as HTMLElement;
        const explicitAttempt = beginTranslation(explicit, 'bilingual', 'control', false, 'Canada', [])!;
        expect(explicitAttempt.state.controlValue).toEqual({attribute: 'label', original: 'Canada'});
        expect(explicit.hasAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe(false);
        expect(isOwnStateArtifactMutation(ownWrite('value'), explicit, explicitAttempt.state)).toBe(false);
        expect(markTranslationComplete(explicit, explicitAttempt.state, explicitAttempt.generation, false)).toBe(true);
        explicit.setAttribute('label', '加拿大');
        setControlValueApplied(explicit, '加拿大');
        expect(explicit.getAttribute('value')).toBe('ca');
        restoreTranslation(explicit);
        expect(explicit.getAttribute('label')).toBe('Canada');

        // 请求被丢弃（译文与原文相同）时，同样撤销固化值；value="" 保持不变。
        const emptyValue = document.getElementById('empty-value')! as HTMLElement;
        const discarded = beginTranslation(emptyValue, 'bilingual', 'control', false, 'Choose a country', [])!;
        expect(emptyValue.getAttribute('value')).toBe('');
        expect(discardTranslation(emptyValue, discarded.state)).toBe(true);
        const implicitAgain = document.getElementById('inline-option')! as HTMLElement;
        const discardedImplicit = beginTranslation(implicitAgain, 'bilingual', 'control', false, 'Inline choice', [])!;
        expect(implicitAgain.getAttribute('value')).toBe('Inline choice');
        expect(discardTranslation(implicitAgain, discardedImplicit.state)).toBe(true);
        expect(implicitAgain.hasAttribute('value')).toBe(false);
        expect(implicitAgain.hasAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe(false);

        // 宿主在已译期间改写 value 时，恢复只撤销标记并保留宿主的值。
        const hostOwned = document.getElementById('inline-option')! as HTMLElement;
        const hostAttempt = beginTranslation(hostOwned, 'bilingual', 'control', false, 'Inline choice', [])!;
        expect(markTranslationComplete(hostOwned, hostAttempt.state, hostAttempt.generation, false)).toBe(true);
        hostOwned.setAttribute('label', '内联选项');
        setControlValueApplied(hostOwned, '内联选项');
        hostOwned.setAttribute('value', 'host-value');
        restoreTranslation(hostOwned);
        expect(hostOwned.getAttribute('value')).toBe('host-value');
        expect(hostOwned.hasAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe(false);
        hostOwned.removeAttribute('value');

        expect(select.outerHTML).toBe(pristine);
    });

    it('keeps options opaque to pointer hover while textareas with placeholders behave like input controls', () => {
        const {document, core} = createFixture(`
            <main><div id="form">Pick a country below. <select id="country"><optgroup id="group" label="Regions"><option id="opt">United States</option></optgroup></select>
            <textarea id="comment" placeholder="Write a comment"></textarea><textarea id="bare"></textarea></div></main>
        `);
        const form = document.getElementById('form')!;
        const hit = (...elements: Element[]) => Object.defineProperty(document, 'elementsFromPoint', {
            configurable: true, value: () => [...elements, form, document.body],
        });
        Object.defineProperty(document, 'caretPositionFromPoint', {configurable: true, value: () => null});
        for (const id of ['country', 'group', 'opt', 'bare']) {
            hit(document.getElementById(id)!);
            expect(core.resolveAtPoint(document, 1, 1), id).toBeNull();
        }
        const comment = document.getElementById('comment')!;
        hit(comment);
        expect(core.resolveAtPoint(document, 1, 1)).toMatchObject({element: comment, kind: 'control'});
    });

    it('reads control sources from explicit labels, option text, and plain attributes', () => {
        const {document} = createFixture(`
            <select>
                <optgroup id="group" label="Regions"></optgroup>
                <optgroup id="bare-group"></optgroup>
                <option id="labelled" label="Canada">Ignored text</option>
                <option id="blank-label" label="   ">Fallback text</option>
                <option id="text-only">Plain text</option>
                <option id="digits">123</option>
            </select>
            <input id="button" type="button" value="Preview">
            <div id="other" label="not-an-option">text</div>
        `);
        const read = (id: string, attribute: string) => readControlValueSource(document.getElementById(id)!, attribute);
        expect(read('group', 'label')).toBe('Regions');
        expect(read('bare-group', 'label')).toBe('');
        expect(read('labelled', 'label')).toBe('Canada');
        expect(read('blank-label', 'label')).toBe('Fallback text');
        expect(read('text-only', 'label')).toBe('Plain text');
        expect(read('other', 'label')).toBe('not-an-option');
        expect(read('button', 'value')).toBe('Preview');
        expect(read('button', 'placeholder')).toBe('');
        expect(getTranslatableControlValueAttribute(document.getElementById('group')!)).toBe('label');
        expect(getTranslatableControlValueAttribute(document.getElementById('bare-group')!)).toBeNull();
        expect(getTranslatableControlValueAttribute(document.getElementById('digits')!)).toBeNull();
        expect(getTranslatableControlValueAttribute(document.getElementById('other')!)).toBeNull();
    });
});

describe('implicit option value protection', () => {
    it('preserves implicit values and restores a pristine DOM', () => {
        const {document} = createFixture(`
            <select>
                <option id="implicit">  United   States  </option>
                <option id="native-prop">Canada</option>
                <option id="explicit" value="uk">United Kingdom</option>
                <option id="explicit-empty" value="">Choose a country</option>
                <option id="host-mutated">Germany</option>
                <option id="pre-marked" value="France" data-fr-implicit-option-value="true">法国</option>
            </select>
            <div id="not-option">United States</div>
        `);
        const element = (id: string) => document.getElementById(id)!;

        Object.defineProperty(element('native-prop'), 'value', {configurable: true, get: () => 'Canada'});
        expect(getImplicitOptionValue(element('native-prop'))).toBe('Canada');
        expect(getImplicitOptionValue(element('implicit'))).toBe('United States');

        for (const id of ['not-option', 'explicit', 'explicit-empty']) {
            expect(getImplicitOptionValue(element(id)), id).toBeNull();
            expect(preserveImplicitOptionValue(element(id)), id).toBeNull();
            expect(restoreImplicitOptionValue(element(id)), id).toBe(false);
        }
        expect(element('explicit-empty').getAttribute('value')).toBe('');

        const implicit = element('implicit');
        expect(preserveImplicitOptionValue(implicit)).toBe('United States');
        expect(implicit.getAttribute('value')).toBe('United States');
        expect(implicit.getAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe('true');
        implicit.textContent = '美国';
        // 已固化后再次固化不会用译文覆盖原始提交值。
        expect(preserveImplicitOptionValue(implicit)).toBeNull();
        expect(implicit.getAttribute('value')).toBe('United States');
        expect(restoreImplicitOptionValue(implicit)).toBe(true);
        expect(implicit.hasAttribute('value')).toBe(false);
        expect(implicit.hasAttribute(IMPLICIT_OPTION_VALUE_ATTR)).toBe(false);
        expect(restoreImplicitOptionValue(implicit)).toBe(false);

        const hostMutated = element('host-mutated');
        expect(preserveImplicitOptionValue(hostMutated)).toBe('Germany');
        hostMutated.setAttribute('value', 'de-DE');
        expect(restoreImplicitOptionValue(hostMutated)).toBe(true);
        expect(hostMutated.getAttribute('value')).toBe('de-DE');

        // 没有本地记录的标记（例如页面克隆）仍能无损清理。
        expect(restoreImplicitOptionValue(element('pre-marked'))).toBe(true);
        expect(element('pre-marked').hasAttribute('value')).toBe(false);
    });
});

describe('interface-control auto-single-translation fallback in bilingual mode', () => {
    it('recognizes long and multi-sentence prose while keeping compact UI labels short', () => {
        expect(isLongOrMultiSentenceProseText('Save changes')).toBe(false);
        expect(isLongOrMultiSentenceProseText('Readable action label.')).toBe(false);
        expect(isLongOrMultiSentenceProseText('Version 2.1 release notes')).toBe(false);
        expect(isLongOrMultiSentenceProseText('保存更改。')).toBe(false);
        expect(isLongOrMultiSentenceProseText('A'.repeat(121))).toBe(true);
        expect(isLongOrMultiSentenceProseText(
            'This clickable card explains the update in full detail. Read both sentences side by side.',
        )).toBe(true);
        expect(isLongOrMultiSentenceProseText('这是第一句完整的卡片说明内容。这是第二句补充上下文说明。')).toBe(true);
    });

    it('renders compact controls and nav/toolbar labels as single-translation controls and keeps prose bilingual', () => {
        const {document, core} = createFixture(`
            <nav aria-label="Main navigation">
                <ul>
                    <li id="nav-active">Dashboard</li>
                    <li id="nav-nested"><span>User</span> <span>settings</span></li>
                    <li><a id="nav-link" href="/docs">Documentation</a></li>
                </ul>
                <h2 id="nav-heading">Quick Links</h2>
                <p id="nav-prose">Browse the complete API reference documentation for version 2.0.</p>
                <p id="nav-p-link-wrap"><a id="nav-p-inline-a" href="#nav-p">Nav paragraph link</a></p>
                <article><div id="nav-article-item">Article digest</div></article>
                <div role="article"><div id="nav-role-article-item">Role article digest</div></div>
            </nav>
            <main>
                <div role="toolbar">
                    <div id="toolbar-item">Export CSV</div>
                    <p id="toolbar-sentence">Select rows before exporting them as a spreadsheet.</p>
                </div>
                <div role="tablist">
                    <button id="tab-btn" role="tab">Overview</button>
                    <div id="tab-div" role="tab">Activity</div>
                </div>
                <div role="menu"><div id="menu-item" role="menuitem">Duplicate item</div></div>
                <div role="listbox"><div id="role-option" role="option">English (US)</div></div>
                <button id="save-btn"><span id="save-label">Save changes</span></button>
                <input id="input-btn" type="button" value="Preview">
                <div id="role-btn" role="button">Apply filter</div>
                <a id="btn-link" class="btn" href="#run">Run check</a>
                <a id="short-link" href="#help">Help center</a>
                <a id="sentence-link" href="#faq">How do I configure custom translation rules?</a>
                <span id="plain-inline">Plain inline text</span>
                <select id="select-box"><optgroup id="native-optgroup" label="Regions"><option id="native-option">United States</option></optgroup></select>
            </main>
        `, {scope: 'content', includeSidebarRegions: true});

        for (const id of [
            'nav-active', 'nav-nested', 'nav-link', 'toolbar-item', 'tab-btn', 'tab-div', 'menu-item', 'role-option',
            'save-btn', 'save-label', 'input-btn', 'role-btn', 'btn-link', 'native-optgroup', 'native-option',
        ]) {
            expect(shouldUseSingleTranslationInBilingualMode(document.getElementById(id)!), id).toBe(true);
        }
        expect(isTranslationControlElement(document.getElementById('input-btn')!)).toBe(true);
        for (const id of [
            'nav-heading', 'nav-prose', 'nav-p-inline-a', 'nav-article-item', 'nav-role-article-item',
            'toolbar-sentence', 'short-link', 'sentence-link', 'plain-inline',
        ]) {
            expect(shouldUseSingleTranslationInBilingualMode(document.getElementById(id)!), id).toBe(false);
        }
        expect(classifyGenericCandidate(document.getElementById('short-link')!)).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        expect(classifyGenericCandidate(document.getElementById('short-link')!, undefined, false, undefined, undefined, 'all'))
            .toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyGenericCandidate(document.getElementById('nav-p-inline-a')!, undefined, false, undefined, undefined, 'content', {includeSidebarRegions: true})).toBeNull();
        expect(classifyGenericCandidate(document.getElementById('nav-link')!, undefined, false, undefined, undefined, 'content', {includeSidebarRegions: true}))
            .toEqual({kind: 'control', reason: 'generic-control'});

        const candidates = core.discover(document);
        const kindOf = (id: string) => candidates.find((candidate) => candidate.element.id === id)?.kind;
        for (const id of ['nav-active', 'nav-nested', 'nav-link', 'toolbar-item', 'tab-btn', 'tab-div', 'menu-item',
            'role-option', 'save-btn', 'role-btn', 'btn-link', 'native-option']) {
            expect(kindOf(id), id).toBe('control');
        }
        for (const id of ['nav-heading', 'nav-prose', 'nav-article-item', 'nav-role-article-item', 'toolbar-sentence']) {
            expect(kindOf(id), id).toBe('content');
        }

        // 紧凑按钮在双语模式下原位替换文字，恢复后逐字节回到原始 DOM。
        const saveBtn = document.getElementById('save-btn')! as HTMLElement;
        const originalHTML = saveBtn.innerHTML;
        const slots = collectLiveTranslationTextSlots(saveBtn, core.shouldStayOriginal);
        const nodes = slots.map((slot) => slot.node);
        const attempt = beginTranslation(saveBtn, 'bilingual', 'control', false, 'Save changes', nodes)!;
        expect(markTranslationComplete(saveBtn, attempt.state, attempt.generation, false)).toBe(true);
        setLiveTranslationSourceSnapshot(saveBtn, nodes);
        slots[0]!.node.nodeValue = '保存更改';
        setTextSlotsApplied(saveBtn, nodes);
        expect(saveBtn.textContent).toBe('保存更改');
        expect(saveBtn.querySelector('.fluent-read-bilingual-content')).toBeNull();
        restoreTranslation(saveBtn);
        expect(saveBtn.innerHTML).toBe(originalHTML);
    });

    it.each(['content', 'all'] as const)(
        'preserves bilingual content mode for prose cards wrapped in <button> or [role="button"] in %s scope',
        (scope) => {
            const {document, core} = createFixture(`
                <main>
                    <div id="article-card" role="button">
                        <h3 id="card-heading">Why Browser Extensions Need Careful DOM Boundaries</h3>
                        <p id="card-body">Modern single-page applications often wrap entire article cards inside a clickable button container. Translating them bilingually keeps reading natural.</p>
                        <button id="card-action">Bookmark</button>
                    </div>
                    <button id="long-prose-btn">Browser extensions must balance compact button layout with bilingual reading quality. When a button directly contains a full multi-sentence summary, readers still want both languages side by side.</button>
                    <article id="tweet"><p id="tweet-body">Just shipped a major upgrade to our translation engine. Check out the full release notes!</p></article>
                    <ul><li id="prose-list-item">Body list items stay in full bilingual mode.</li></ul>
                </main>
            `, {scope});
            const element = (id: string) => document.getElementById(id)!;

            expect(isTranslationControlElement(element('article-card'))).toBe(false);
            expect(isTranslationControlElement(element('long-prose-btn'))).toBe(false);
            expect(isTranslationControlElement(element('card-action'))).toBe(true);
            for (const id of ['article-card', 'long-prose-btn', 'card-heading', 'card-body', 'tweet-body', 'prose-list-item']) {
                expect(shouldUseSingleTranslationInBilingualMode(element(id)), id).toBe(false);
            }
            expect(shouldUseSingleTranslationInBilingualMode(element('card-action'))).toBe(true);

            const candidates = core.discover(document);
            const byId = (id: string) => candidates.find((candidate) => candidate.element.id === id);
            expect(byId('article-card')).toBeUndefined();
            expect(byId('card-action')?.kind).toBe('control');
            for (const id of ['card-heading', 'card-body', 'long-prose-btn', 'tweet-body', 'prose-list-item']) {
                expect(byId(id)?.kind, id).toBe('content');
            }
        },
    );

    it('keeps translated compact controls stable under sourceTextValues revalidation and bounds deep prose probes', () => {
        const {document} = createFixture(`
            <main>
                <button id="compact-btn"><span id="inner-label">Save</span></button>
                <button id="wide-btn">Open details</button>
            </main>
        `);
        const compactBtn = document.getElementById('compact-btn')!;
        const innerLabel = document.getElementById('inner-label')!;
        const textNode = innerLabel.firstChild as Text;
        textNode.nodeValue = '这是一段很长的翻译结果，包含第一句完整说明。以及第二句补充说明，用来验证原位复验仍按原文判定。';
        const sourceTextValues = new Map<Text, string>([[textNode, 'Save']]);

        withSynchronousDomReadCache(createSynchronousDomReadCache(), () => {
            // 未提供来源投影时，译文本身看起来像多句正文。
            expect(findTranslationControlOwner(innerLabel)).toBeNull();
            // 投影原文后绕过缓存，按钮仍是紧凑控件。
            expect(findTranslationControlOwner(innerLabel, {sourceTextValues})).toBe(compactBtn);
            expect(classifyGenericCandidate(compactBtn, undefined, false, undefined, {sourceTextValues})).toEqual({
                kind: 'control', reason: 'generic-control',
            });
        });

        const wideBtn = document.getElementById('wide-btn')!;
        for (let index = 0; index < 80; index += 1) wideBtn.appendChild(document.createElement('span'));
        expect(isTranslationControlElement(wideBtn)).toBe(true);
    });

    it('removes empty synthetic style attributes on restored form controls when originally absent', () => {
        const {document} = createFixture(`
            <form id="f">
                <input id="submit-btn" type="submit" value="Save changes" />
                <textarea id="comment" placeholder="Write your comment here">draft</textarea>
                <input id="styled-btn" type="submit" value="Publish" style="color: red" />
            </form>
        `);
        const submitBtn = document.getElementById('submit-btn')! as HTMLElement;
        const textarea = document.getElementById('comment')! as HTMLElement;
        const styledBtn = document.getElementById('styled-btn')! as HTMLElement;

        const submitAttempt = beginTranslation(submitBtn, 'bilingual', 'control', false, 'Save changes')!;
        expect(markTranslationComplete(submitBtn, submitAttempt.state, submitAttempt.generation, false)).toBe(true);
        submitBtn.setAttribute('value', '保存更改');
        setControlValueApplied(submitBtn, '保存更改');
        // 模拟渲染或浏览器在无原 style 属性的表单控件上遗留空 style=""
        submitBtn.setAttribute('style', '');
        restoreTranslation(submitBtn);
        expect(submitBtn.getAttribute('value')).toBe('Save changes');
        expect(submitBtn.hasAttribute('style')).toBe(false);

        const taAttempt = beginTranslation(textarea, 'bilingual', 'control', false, 'Write your comment here')!;
        expect(markTranslationComplete(textarea, taAttempt.state, taAttempt.generation, false)).toBe(true);
        textarea.setAttribute('placeholder', '在此输入评论');
        setControlValueApplied(textarea, '在此输入评论');
        textarea.setAttribute('style', '');
        restoreTranslation(textarea);
        expect(textarea.getAttribute('placeholder')).toBe('Write your comment here');
        expect(textarea.hasAttribute('style')).toBe(false);

        // 原先存在非空 style 属性时恢复保持原样，不误删宿主样式
        const styledAttempt = beginTranslation(styledBtn, 'bilingual', 'control', false, 'Publish')!;
        expect(markTranslationComplete(styledBtn, styledAttempt.state, styledAttempt.generation, false)).toBe(true);
        styledBtn.setAttribute('value', '发布');
        setControlValueApplied(styledBtn, '发布');
        restoreTranslation(styledBtn);
        expect(styledBtn.getAttribute('style')).toBe('color: red');
    });
});

describe('flex/grid-blockified labels, compact UI region symmetry, and tight-clip single fallback', () => {
    type MockStyle = Record<string, unknown>;

    function createStyledFixture(
        bodyHTML: string,
        styleOverrides: Record<string, Partial<CSSStyleDeclaration> & {properties?: Record<string, string>}> = {},
        options: {
            scope?: 'content' | 'all';
            includeSidebarRegions?: boolean;
            omitStyleIds?: string[];
            rects?: Record<string, Partial<DOMRect>>;
            metrics?: Record<string, {clientHeight: number; scrollHeight: number}>;
        } = {},
    ) {
        const {document, window} = parseHTML(`<!doctype html><html><head></head><body>${bodyHTML}</body></html>`);
        const omitSet = new Set(options.omitStyleIds ?? []);
        const buildStyle = (element: Element): CSSStyleDeclaration | undefined => {
            if (omitSet.has(element.id)) return undefined;
            const override = styleOverrides[element.id] ?? {};
            const properties = override.properties ?? {};
            const tag = element.tagName;
            const inlineDisplay = (element as HTMLElement).style?.display;
            const display = override.display ?? element.getAttribute('data-display') ??
                (inlineDisplay || (['SPAN', 'A', 'EM', 'STRONG', 'LABEL', 'B', 'I'].includes(tag) ? 'inline' : 'block'));
            const style: MockStyle = {
                display,
                visibility: 'visible',
                fontFamily: 'system-ui',
                overflow: '',
                overflowX: '',
                overflowY: '',
                whiteSpace: '',
                textOverflow: '',
                maxHeight: '',
                height: '',
                lineHeight: '',
                fontSize: '',
                boxSizing: '',
                paddingTop: '',
                paddingBottom: '',
                borderTopWidth: '',
                borderBottomWidth: '',
                position: '',
                webkitLineClamp: '',
                ...override,
                getPropertyValue: (name: string) => properties[name] ?? '',
            };
            delete (style as Record<string, unknown>).properties;
            return style as unknown as CSSStyleDeclaration;
        };
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: buildStyle,
        });
        for (const [id, metric] of Object.entries(options.metrics ?? {})) {
            const el = document.getElementById(id)!;
            Object.defineProperty(el, 'clientHeight', {configurable: true, get: () => metric.clientHeight});
            Object.defineProperty(el, 'scrollHeight', {configurable: true, get: () => metric.scrollHeight});
        }
        for (const [id, rect] of Object.entries(options.rects ?? {})) {
            const el = document.getElementById(id)!;
            Object.defineProperty(el, 'getBoundingClientRect', {
                configurable: true,
                value: () => ({top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...rect}),
            });
        }
        const core = new TranslationCandidateCore({
            url: new URL('https://example.test/primer-controls'),
            scope: options.scope ?? 'content',
            includeSidebarRegions: options.includeSidebarRegions === true,
        });
        return {document, window, core, buildStyle};
    }

    it('ignores flex/grid-blockified inline children in control-label checks without changing hasReadableBlockChild', async () => {
        const {hasReadableBlockChild} = await import('@/src/core/translation/layout');
        const {createTranslationTextProtectionCache} = await import('@/src/core/translation/public');
        const {document} = createStyledFixture(`
            <main>
                <a id="tab-a" class="UnderlineNav-item" href="#code"><span id="tab-span">Code</span></a>
                <a id="nested-flex-a" class="UnderlineNav-item" href="#prs"><span id="nested-flex-span">Pull requests</span></a>
                <a id="grid-a" href="#grid"><strong id="grid-strong">Overview</strong></a>
                <a id="prose-span-a" href="#prose"><span id="prose-span"><p>Paragraph inside span</p></span></a>
                <a id="div-child-a" href="#div"><div id="div-child">Block child</div></a>
                <a id="block-parent-a" href="#block"><span id="block-parent-span">Not flex parent</span></a>
                <a id="wide-a" href="#wide"><span>Base</span></a>
                <a id="plain-flex-wrap-a" href="#wrap">Wrapped flex link</a>
                <a id="inline-nowrap-a" href="#nowrap">Inline nowrap</a>
                <a id="no-style-anchor" href="#nostyle">No style</a>
                <a id="hard-clip-a" href="#clip">Clipped link</a>
                <a id="tight-height-a" href="#tight" style="height: 32px">Fixed height link</a>
                <a id="tabindex-a" href="#focus" tabindex="0">Focusable link</a>
            </main>
        `, {
            'tab-a': {display: 'flex', whiteSpace: 'nowrap'},
            'tab-span': {display: 'block'},
            'nested-flex-a': {display: 'flex', whiteSpace: 'nowrap'},
            'nested-flex-span': {display: 'flex'},
            'grid-a': {display: 'inline-grid', whiteSpace: 'pre'},
            'grid-strong': {display: 'block'},
            'prose-span-a': {display: 'inline-flex'},
            'prose-span': {display: 'block'},
            'div-child-a': {display: 'flex'},
            'div-child': {display: 'block'},
            'block-parent-a': {display: 'block'},
            'block-parent-span': {display: 'block'},
            'wide-a': {display: 'flex'},
            'plain-flex-wrap-a': {display: 'flex', whiteSpace: 'normal'},
            'inline-nowrap-a': {display: 'inline', whiteSpace: 'nowrap'},
            'hard-clip-a': {display: 'inline', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'},
            'tight-height-a': {display: 'inline', overflow: 'visible', height: '32px', lineHeight: '20px'},
            'tabindex-a': {display: 'inline'},
        }, {omitStyleIds: ['no-style-anchor']});
        const wideA = document.getElementById('wide-a')!;
        for (let i = 0; i < 129; i += 1) wideA.appendChild(document.createElement('span'));

        const cache = createTranslationTextProtectionCache();
        // Default hasReadableBlockChild still treats blockified spans as readable block children.
        expect(hasReadableBlockChild(document.getElementById('tab-a')!, undefined, cache)).toBe(true);
        // Control-label check uses an isolated cache and exempts flex/grid-blockified inline labels.
        expect(classifyGenericCandidate(document.getElementById('tab-a')!, undefined, false, cache)).toEqual({
            kind: 'control', reason: 'generic-control',
        });
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('tab-a')!)).toBe(true);
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('nested-flex-a')!)).toBe(true);
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('grid-a')!)).toBe(true);
        // Plain flex/inline/un-styled anchors remain bilingual content, while hard-clip, tight-height, and tabindex>=0 anchors stay controls.
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('plain-flex-wrap-a')!)).toBe(false);
        expect(classifyGenericCandidate(document.getElementById('plain-flex-wrap-a')!, undefined, false, cache)).toEqual({
            kind: 'content', reason: 'generic-readable-block',
        });
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('inline-nowrap-a')!)).toBe(false);
        expect(classifyGenericCandidate(document.getElementById('inline-nowrap-a')!, undefined, false, cache)).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('no-style-anchor')!)).toBe(false);
        expect(classifyGenericCandidate(document.getElementById('no-style-anchor')!, undefined, false, cache)).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        for (const id of ['hard-clip-a', 'tight-height-a', 'tabindex-a']) {
            expect(shouldUseSingleTranslationInBilingualMode(document.getElementById(id)!), id).toBe(true);
            expect(classifyGenericCandidate(document.getElementById(id)!, undefined, false, cache), id).toEqual({
                kind: 'control', reason: 'generic-control',
            });
        }
        // Prose descendants, non-inline div children, non-flex parents, and over-wide probes still fail label surface.
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('prose-span-a')!)).toBe(false);
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('div-child-a')!)).toBe(false);
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('block-parent-a')!)).toBe(false);
        expect(shouldUseSingleTranslationInBilingualMode(wideA)).toBe(false);
    });

    it('keeps compact UI region controls consistent with classifyGenericCandidate and yields inner labels to compact anchors', async () => {
        const {maxComposedAncestorDepth} = await import('@/src/core/translation/public');
        const {document, core} = createStyledFixture(`
            <nav aria-label="Repository">
                <ul>
                    <li class="d-inline-flex"><a id="nav-tab" class="UnderlineNav-item" href="#code"><span id="nav-tab-span">Code</span></a></li>
                    <li><a id="nav-deep-a" href="#issues"><span id="nav-deep-wrap"><span id="nav-deep-span">Issues</span></span></a></li>
                    <li><a id="nav-tabindex-a" href="#pin"><span id="nav-tabindex-span" tabindex="0">Pin</span></a></li>
                    <li><a id="nav-mixed-a" href="#mixed"><button id="nav-inner-btn">Star</button><span id="nav-mixed-span">Fork</span></a></li>
                    <li><a id="nav-excluded-a" href="#excluded"><span id="nav-excluded-span">Excluded</span></a></li>
                    <li><a id="nav-prose-a" href="#long"><span id="nav-prose-a-span">Long sentence inside anchor.</span></a></li>
                </ul>
                <div><span id="nav-div-span">Export</span></div>
                <p><span id="nav-p-span">Short note</span></p>
                <p><a id="nav-p-link" href="#doc"><span id="nav-p-link-span">Doc</span></a></p>
                <article><a id="nav-art-a" href="#art"><span id="nav-art-span">Entry</span></a></article>
                <div id="nav-too-deep-host"></div>
                <div id="nav-nested-nav-host"><nav id="inner-nav"><span id="inner-nav-span">Sub</span></nav></div>
            </nav>
            <div role="tablist">
                <a id="tablist-a" href="#tab"><span id="tablist-span">Actions</span></a>
            </div>
        `, {
            'nav-tab': {display: 'flex'},
            'nav-tab-span': {display: 'block'},
            'nav-deep-a': {display: 'flex'},
            'nav-deep-wrap': {display: 'flex'},
            'nav-deep-span': {display: 'block'},
            'nav-tabindex-a': {display: 'flex'},
            'nav-tabindex-span': {display: 'block'},
            'nav-mixed-a': {display: 'flex'},
            'nav-mixed-span': {display: 'block'},
            'nav-excluded-a': {display: 'flex'},
            'nav-excluded-span': {display: 'block'},
            'nav-prose-a': {display: 'flex'},
            'nav-prose-a-span': {display: 'block'},
            'nav-div-span': {display: 'block'},
            'nav-p-span': {display: 'block'},
            'nav-p-link': {display: 'flex'},
            'nav-p-link-span': {display: 'block'},
            'nav-art-a': {display: 'flex'},
            'nav-art-span': {display: 'block'},
            'inner-nav-span': {display: 'block'},
            'tablist-a': {display: 'flex'},
            'tablist-span': {display: 'block'},
        }, {scope: 'content', includeSidebarRegions: true});

        // Build a subtree deeper than maxComposedAncestorDepth inside <nav>.
        let cursor: HTMLElement = document.getElementById('nav-too-deep-host')! as HTMLElement;
        const deepAnchor = document.createElement('a');
        deepAnchor.href = '#deep';
        cursor.appendChild(deepAnchor);
        cursor = deepAnchor;
        for (let i = 0; i <= maxComposedAncestorDepth; i += 1) {
            const next = document.createElement('div');
            cursor.appendChild(next);
            cursor = next;
        }
        const deepSpan = document.createElement('span');
        deepSpan.id = 'nav-too-deep-span';
        deepSpan.setAttribute('data-display', 'block');
        deepSpan.textContent = 'Deep';
        cursor.appendChild(deepSpan);

        const navTab = document.getElementById('nav-tab')!;
        const navTabSpan = document.getElementById('nav-tab-span')!;
        const classifyNav = (el: Element, shouldStayOriginal?: (element: Element) => boolean) =>
            classifyGenericCandidate(el, shouldStayOriginal, false, undefined, undefined, 'content', {includeSidebarRegions: true});
        expect(shouldUseSingleTranslationInBilingualMode(navTabSpan)).toBe(true);
        expect(shouldUseSingleTranslationInBilingualMode(navTab)).toBe(true);
        expect(classifyNav(navTabSpan)).toBeNull();
        expect(classifyNav(navTab)).toEqual({kind: 'control', reason: 'generic-control'});

        // Nested span yields to outer anchor; non-anchor nav div stays control.
        expect(classifyNav(document.getElementById('nav-deep-span')!)).toBeNull();
        expect(classifyNav(document.getElementById('nav-deep-wrap')!)).toBeNull();
        expect(classifyNav(document.getElementById('nav-deep-a')!)).toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyNav(document.getElementById('nav-div-span')!)).toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyNav(document.getElementById('tablist-span')!)).toBeNull();
        expect(classifyNav(document.getElementById('tablist-a')!)).toEqual({kind: 'control', reason: 'generic-control'});

        // Prose ancestors block compact UI control in both helpers.
        expect(shouldUseSingleTranslationInBilingualMode(document.getElementById('nav-p-span')!)).toBe(false);
        expect(classifyNav(document.getElementById('nav-p-span')!)).toEqual({kind: 'content', reason: 'generic-readable-block'});
        expect(classifyNav(document.getElementById('nav-p-link-span')!)).toEqual({kind: 'content', reason: 'generic-readable-block'});

        // Nested button prevents yielding; tabindex=0 keeps its own interactive slot; excluded anchor is skipped.
        expect(classifyNav(document.getElementById('nav-mixed-span')!)).toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyNav(document.getElementById('nav-tabindex-span')!)).toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyNav(
            document.getElementById('nav-excluded-span')!,
            (el) => el.id === 'nav-excluded-a',
        )).toBeNull();
        // Over-depth stop and article stop return null anchor owner cleanly.
        expect(classifyNav(deepSpan)).toBeNull();
        expect(classifyNav(document.getElementById('nav-art-span')!)).toEqual({kind: 'content', reason: 'generic-readable-block'});
        // Nested <nav> stops anchor walk cleanly and keeps inner label as control.
        expect(classifyNav(document.getElementById('inner-nav-span')!)).toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyNav(document.getElementById('nav-prose-a-span')!)).toEqual({kind: 'content', reason: 'generic-readable-block'});

        // Discovery picks nav-tab (control), not nav-tab-span (content).
        const discovered = core.discover(document);
        expect(discovered.find((item) => item.element.id === 'nav-tab')?.kind).toBe('control');
        expect(discovered.find((item) => item.element.id === 'nav-tab-span')).toBeUndefined();

        // Scope 'all' matches the same yielding contract for nav anchors.
        const allCore = createStyledFixture(`
            <nav aria-label="Repository">
                <ul>
                    <li class="d-inline-flex"><a id="nav-tab" class="UnderlineNav-item" href="#code"><span id="nav-tab-span">Code</span></a></li>
                </ul>
            </nav>
        `, {
            'nav-tab': {display: 'flex'},
            'nav-tab-span': {display: 'block'},
        }, {scope: 'all', includeSidebarRegions: true});
        expect(allCore.core.discover(allCore.document).find((item) => item.element.id === 'nav-tab')?.kind).toBe('control');
        expect(allCore.core.discover(allCore.document).find((item) => item.element.id === 'nav-tab-span')).toBeUndefined();
    });

    it('detects compact single-translation candidates pre-render while preserving headings, prose, and line-clamp cards', async () => {
        const {isCompactSingleTranslationCandidate} = await import('@/src/core/translation/public');
        const {document} = createStyledFixture(`
            <main>
                <h2 id="heading-nowrap">Heading</h2>
                <p id="prose-p">Short paragraph</p>
                <button id="prose-btn">First full sentence in a button card. Second full sentence stays bilingual.</button>
                <div id="missing-style">Missing style</div>
                <div id="clamped-card">Clamped card text</div>
                <div id="clamped-kebab">Clamped kebab</div>
                <div id="unclamped-zero">Not clamped</div>
                <div id="long-label">${'Word '.repeat(16).trim()}</div>
                <p><a id="link-in-p" href="#p"><span id="span-in-p">Rust</span></a></p>
                <div id="nowrap-ovx">Latest commit</div>
                <div id="nowrap-ovy">Branch badge</div>
                <div id="nowrap-ellipsis">Release title</div>
                <div id="pre-ov">Pre clipped</div>
                <div id="nowrap-visible">Not clipped</div>
                <div id="maxh-tight">Compact chip</div>
                <div id="maxh-border-box">Border box chip</div>
                <div id="maxh-tall">Tall container</div>
                <div id="maxh-none">Unbounded</div>
                <div id="inline-h-tight" style="height: 32px">Inline height btn</div>
                <div id="inline-blocksize-tight" style="block-size: 28px">Block size btn</div>
                <div id="inline-h-auto" style="height: auto">Auto height</div>
                <div id="inline-h-zero" style="height: 0px">Zero height</div>
                <div id="inline-h-tall" style="height: 100px">Tall inline height</div>
                <div id="sheet-h-only">Sheet height only</div>
                <span id="badge-self">Latest</span>
                <div id="flex-row"><span id="badge-in-flex">Public</span><label id="label-long-nowrap">${'Badge '.repeat(8).trim()}</label></div>
                <div id="inline-flex-row"><a id="row-link" href="#r">Tags</a></div>
                <a id="prc-btn" data-component="Button" href="#fork"><span id="prc-btn-span">Fork</span></a>
                <a id="nav-flex-a" href="#code"><span id="nav-flex-span">Code</span></a>
                <a id="nav-pre-a" href="#pre"><span id="nav-pre-span">Branches</span></a>
                <a id="nav-maxh-a" href="#maxh"><span id="nav-maxh-span">Tags</span></a>
                <li><a id="lang-a" href="#rust"><span id="lang-span">Rust</span></a></li>
                <a id="plain-flex-a" href="#plain"><span id="plain-flex-span">Normal</span></a>
                <a id="inline-a" href="#inline"><span id="inline-a-span">Inline</span></a>
                <a id="no-style-a" href="#nostyle"><span id="no-style-a-span">No style</span></a>
                <a id="prose-child-a" data-component="Button" href="#pc"><span id="prose-child-span">Label</span><p>Card body</p></a>
                <div id="block-tag-in-a-wrap"><a id="block-tag-in-a" data-component="Button" href="#bt"><div id="block-tag-child">Label</div></a></div>
                <div id="plain-div-wrap"><span id="span-in-plain-div">Normal</span></div>
                <div id="block-plain-div">Plain div</div>
                <div id="empty-surface">   </div>
                <div id="commit-msg-76">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</div>
                <div id="maxh-long-76">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</div>
                <div id="inline-h-long-76" style="height: 28px">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</div>
                <p id="long-p-76">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</p>
                <article id="long-article-76">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</article>
                <div id="long-clamped-76">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</div>
                <span id="long-nowrap-badge">feat: add dedicated virtual displays for AI agents with click-in takeover ok</span>
            </main>
        `, {
            'heading-nowrap': {whiteSpace: 'nowrap', overflow: 'hidden'},
            'prose-p': {whiteSpace: 'nowrap', overflow: 'hidden'},
            'prose-btn': {whiteSpace: 'nowrap', overflow: 'hidden'},
            'clamped-card': {overflowY: 'hidden', maxHeight: '28px', webkitLineClamp: '2'},
            'clamped-kebab': {overflowY: 'hidden', maxHeight: '28px', properties: {'line-clamp': '2'}},
            'unclamped-zero': {whiteSpace: 'nowrap', overflowX: 'hidden', webkitLineClamp: '0', properties: {'-webkit-line-clamp': 'none'}},
            'long-label': {whiteSpace: 'nowrap', overflow: 'hidden'},
            'link-in-p': {display: 'inline-flex', whiteSpace: 'nowrap'},
            'span-in-p': {display: 'block'},
            'nowrap-ovx': {whiteSpace: 'nowrap', overflowX: 'hidden'},
            'nowrap-ovy': {whiteSpace: 'nowrap', overflowY: 'clip'},
            'nowrap-ellipsis': {whiteSpace: 'nowrap', textOverflow: 'ellipsis'},
            'pre-ov': {whiteSpace: 'pre', overflow: 'hidden'},
            'nowrap-visible': {whiteSpace: 'nowrap', overflow: 'visible', display: 'block'},
            'maxh-tight': {overflowY: 'hidden', maxHeight: '28px', lineHeight: '20px'},
            'maxh-border-box': {
                overflowY: 'hidden', maxHeight: '44px', boxSizing: 'border-box',
                paddingTop: '6px', paddingBottom: '6px', borderTopWidth: '1px', borderBottomWidth: '1px', fontSize: '14px',
            },
            'maxh-tall': {overflowY: 'hidden', maxHeight: '80px', lineHeight: '20px'},
            'maxh-none': {overflowY: 'hidden', maxHeight: 'none', lineHeight: '20px'},
            'inline-h-tight': {overflowY: 'hidden', height: '32px'},
            'inline-blocksize-tight': {overflowY: 'clip', height: '28px', lineHeight: '20px'},
            'inline-h-auto': {overflowY: 'hidden', height: 'auto'},
            'inline-h-zero': {overflowY: 'hidden', height: '0px'},
            'inline-h-tall': {overflowY: 'hidden', height: '100px', lineHeight: '20px'},
            'sheet-h-only': {overflowY: 'hidden', height: '32px'},
            'badge-self': {display: 'inline-block', whiteSpace: 'nowrap'},
            'flex-row': {display: 'flex'},
            'badge-in-flex': {display: 'block', whiteSpace: 'nowrap'},
            'label-long-nowrap': {display: 'block', whiteSpace: 'nowrap'},
            'inline-flex-row': {display: 'inline-flex'},
            'row-link': {display: 'inline', whiteSpace: 'nowrap'},
            'prc-btn': {display: 'inline-flex'},
            'prc-btn-span': {display: 'block'},
            'nav-flex-a': {display: 'flex', whiteSpace: 'nowrap'},
            'nav-flex-span': {display: 'block'},
            'nav-pre-a': {display: 'inline-flex', whiteSpace: 'pre'},
            'nav-pre-span': {display: 'block'},
            'nav-maxh-a': {display: 'inline-flex', overflowY: 'hidden', maxHeight: '28px', lineHeight: '20px'},
            'nav-maxh-span': {display: 'block'},
            'lang-a': {display: 'inline-flex', whiteSpace: 'nowrap'},
            'lang-span': {display: 'block'},
            'plain-flex-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'plain-flex-span': {display: 'block'},
            'inline-a': {display: 'inline', whiteSpace: 'nowrap'},
            'inline-a-span': {display: 'inline'},
            'no-style-a-span': {display: 'inline'},
            'prose-child-a': {display: 'inline-flex'},
            'prose-child-span': {display: 'block'},
            'block-tag-in-a': {display: 'inline-flex'},
            'block-tag-child': {display: 'block'},
            'empty-surface': {whiteSpace: 'nowrap', overflow: 'hidden'},
            'commit-msg-76': {whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden', height: '21px'},
            'maxh-long-76': {maxHeight: '28px', overflowY: 'hidden', lineHeight: '20px'},
            'inline-h-long-76': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
            'long-p-76': {whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden'},
            'long-article-76': {whiteSpace: 'nowrap', textOverflow: 'ellipsis', overflow: 'hidden'},
            'long-clamped-76': {overflowY: 'hidden', maxHeight: '28px', webkitLineClamp: '2'},
            'long-nowrap-badge': {display: 'inline-block', whiteSpace: 'nowrap'},
        }, {omitStyleIds: ['missing-style', 'no-style-a']});

        const check = (id: string) => isCompactSingleTranslationCandidate(document.getElementById(id)!);
        for (const id of [
            'unclamped-zero', 'long-label', 'commit-msg-76', 'maxh-long-76', 'inline-h-long-76',
            'nowrap-ovx', 'nowrap-ovy', 'nowrap-ellipsis', 'pre-ov',
            'maxh-tight', 'maxh-border-box', 'inline-h-tight', 'inline-blocksize-tight',
            'badge-self', 'badge-in-flex', 'row-link',
            'prc-btn-span', 'nav-flex-span', 'nav-pre-span', 'nav-maxh-span', 'lang-span',
        ]) {
            expect(check(id), id).toBe(true);
        }
        for (const id of [
            'heading-nowrap', 'prose-p', 'prose-btn', 'missing-style', 'clamped-card', 'clamped-kebab',
            'empty-surface', 'long-p-76', 'long-article-76', 'long-clamped-76', 'long-nowrap-badge',
            'link-in-p', 'span-in-p', 'nowrap-visible', 'maxh-tall', 'maxh-none',
            'inline-h-auto', 'inline-h-zero', 'inline-h-tall', 'sheet-h-only', 'label-long-nowrap',
            'plain-flex-span', 'inline-a-span', 'no-style-a-span', 'prose-child-span',
            'block-tag-child', 'span-in-plain-div', 'block-plain-div',
        ]) {
            expect(check(id), id).toBe(false);
        }
        const detachedNowrap = document.createElement('span');
        detachedNowrap.id = 'detached-nowrap';
        detachedNowrap.setAttribute('data-display', 'inline-block');
        detachedNowrap.style.whiteSpace = 'nowrap';
        detachedNowrap.textContent = 'Detached';
        // Detached node without parent exercises parentDisplay fallback cleanly.
        expect(isCompactSingleTranslationCandidate(detachedNowrap)).toBe(false);
        // Attach style override directly on element via inline display & mock getComputedStyle.
        const win = document.defaultView!;
        const origGet = win.getComputedStyle;
        Object.defineProperty(win, 'getComputedStyle', {
            configurable: true,
            value: (el: Element) => el.id === 'detached-nowrap'
                ? ({display: 'inline-block', whiteSpace: 'nowrap', getPropertyValue: () => ''} as unknown as CSSStyleDeclaration)
                : origGet(el),
        });
        expect(isCompactSingleTranslationCandidate(detachedNowrap)).toBe(true);
        const blockWrap = document.createElement('div');
        const inlineNowrapInBlock = document.createElement('span');
        inlineNowrapInBlock.id = 'inline-nowrap-in-block';
        inlineNowrapInBlock.textContent = 'Plain nowrap';
        blockWrap.appendChild(inlineNowrapInBlock);
        document.body.appendChild(blockWrap);
        Object.defineProperty(win, 'getComputedStyle', {
            configurable: true,
            value: (el: Element) => el.id === 'inline-nowrap-in-block'
                ? ({display: 'inline', whiteSpace: 'nowrap', getPropertyValue: () => ''} as unknown as CSSStyleDeclaration)
                : origGet(el),
        });
        expect(isCompactSingleTranslationCandidate(inlineNowrapInBlock)).toBe(false);
    });

    it('detects post-render tight bilingual clipping while ignoring extension artifacts, line-clamp, scroll, and positioned boundaries', async () => {
        const {createTranslationLayoutMeasurements, hasTightBilingualClip} = await import('@/src/core/translation/public');
        const {document, buildStyle} = createStyledFixture(`
            <main>
                <h2 id="clip-heading">Heading</h2>
                <p id="clip-p">Short</p>
                <div id="clip-long-76">feat: add dedicated virtual displays for AI agents with click-in takeover ok.</div>
                <div id="clip-empty">   </div>
                <div id="clip-self" class="fixed-div-btn">Save<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">保存</span></div>
                <div id="clip-self-class-only">Edit<span class="fluent-read-loading">加载中</span><span class="fluent-read-retry-wrapper">重试</span></div>
                <div id="clip-parent"><span id="clip-child"><span class="fluent-read-source-line" data-fr-translation-segment="true">Settings<span class="fluent-read-bilingual-content" data-fr-translation-owned="true">设置</span></span></span></div>
                <div id="clip-rect-top"><span id="clip-rect-top-child">Top clip</span></div>
                <div id="clip-rect-bottom"><span id="clip-rect-bottom-child">Bottom clip</span></div>
                <div id="clip-zero-ch-no-rect">Detached</div>
                <div id="clip-zero-ch-rect">Rect clipped</div>
                <div id="clip-zero-ch-no-height">No height</div>
                <div id="clip-tall">Tall</div>
                <div id="clip-clamped"><span id="clip-clamped-child">Clamped</span></div>
                <div id="clip-scroll"><span id="clip-scroll-child">Scroll</span></div>
                <div id="clip-abs"><span id="clip-abs-child">Absolute</span></div>
                <div id="clip-missing-parent"><span id="clip-missing-child">No parent style</span></div>
                <div id="clip-no-overflow">Normal</div>
                <div id="clip-d5"><div id="clip-d4"><div id="clip-d3"><div id="clip-d2"><div id="clip-d1"><span id="clip-d0">Too deep</span></div></div></div></div></div>
            </main>
        `, {
            'clip-heading': {overflowY: 'hidden', height: '24px'},
            'clip-p': {overflowY: 'hidden', height: '24px'},
            'clip-long-76': {overflowY: 'hidden', height: '24px', lineHeight: '20px'},
            'clip-empty': {overflowY: 'hidden', height: '24px', lineHeight: '20px'},
            'clip-self': {overflowY: 'hidden', height: '32px', lineHeight: '20px'},
            'clip-self-class-only': {overflow: 'clip', height: '30px', lineHeight: '20px'},
            'clip-parent': {display: 'flex', overflowY: 'hidden', height: '28px', lineHeight: '20px'},
            'clip-child': {display: 'block'},
            'clip-rect-top': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
            'clip-rect-top-child': {display: 'block'},
            'clip-rect-bottom': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
            'clip-rect-bottom-child': {display: 'block'},
            'clip-zero-ch-no-rect': {overflowY: 'hidden', height: '28px', boxSizing: 'border-box', paddingTop: '2px'},
            'clip-zero-ch-rect': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
            'clip-zero-ch-no-height': {overflowY: 'hidden'},
            'clip-tall': {overflowY: 'hidden', height: '120px', lineHeight: '20px'},
            'clip-clamped': {overflowY: 'hidden', height: '28px', webkitLineClamp: '2'},
            'clip-clamped-child': {display: 'block'},
            'clip-scroll': {overflowY: 'auto', height: '28px'},
            'clip-scroll-child': {display: 'block'},
            'clip-abs': {overflowY: 'hidden', height: '28px', position: 'absolute'},
            'clip-abs-child': {display: 'block'},
            'clip-missing-child': {display: 'block'},
            'clip-d5': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
        }, {
            omitStyleIds: ['clip-missing-parent'],
            metrics: {
                'clip-heading': {clientHeight: 24, scrollHeight: 50},
                'clip-p': {clientHeight: 24, scrollHeight: 50},
                'clip-long-76': {clientHeight: 24, scrollHeight: 58},
                'clip-empty': {clientHeight: 24, scrollHeight: 58},
                'clip-self': {clientHeight: 30, scrollHeight: 44},
                'clip-self-class-only': {clientHeight: 30, scrollHeight: 48},
                'clip-parent': {clientHeight: 28, scrollHeight: 58},
                'clip-rect-top': {clientHeight: 28, scrollHeight: 28},
                'clip-rect-bottom': {clientHeight: 28, scrollHeight: 28},
                'clip-zero-ch-no-rect': {clientHeight: 0, scrollHeight: 44},
                'clip-zero-ch-rect': {clientHeight: 0, scrollHeight: 0},
                'clip-zero-ch-no-height': {clientHeight: 0, scrollHeight: 44},
                'clip-tall': {clientHeight: 120, scrollHeight: 160},
                'clip-clamped': {clientHeight: 28, scrollHeight: 60},
                'clip-scroll': {clientHeight: 28, scrollHeight: 60},
                'clip-abs': {clientHeight: 28, scrollHeight: 60},
                'clip-d5': {clientHeight: 28, scrollHeight: 60},
            },
            rects: {
                'clip-rect-top': {top: 10, bottom: 38, height: 28},
                'clip-rect-top-child': {top: 2, bottom: 38, height: 36},
                'clip-rect-bottom': {top: 10, bottom: 38, height: 28},
                'clip-rect-bottom-child': {top: 10, bottom: 56, height: 46},
                'clip-zero-ch-rect': {top: 0, bottom: 28, height: 28},
            },
        });

        const get = (id: string) => document.getElementById(id)! as HTMLElement;
        get('clip-self').appendChild(document.createTextNode(''));
        expect(hasTightBilingualClip(get('clip-long-76'))).toBe(true);
        expect(hasTightBilingualClip(get('clip-self'))).toBe(true);
        expect(hasTightBilingualClip(get('clip-self-class-only'))).toBe(true);
        expect(hasTightBilingualClip(get('clip-child'))).toBe(true);
        expect(hasTightBilingualClip(get('clip-rect-top-child'))).toBe(true);
        expect(hasTightBilingualClip(get('clip-rect-bottom-child'))).toBe(true);

        // With explicit TranslationLayoutMeasurements context.
        const measurements = createTranslationLayoutMeasurements();
        expect(hasTightBilingualClip(get('clip-child'), measurements)).toBe(true);

        // Custom measurements covering zero clientHeight + positive rect overflow (child clipped by parent).
        const clipRectOwner = get('clip-zero-ch-rect');
        expect(hasTightBilingualClip(clipRectOwner, {
            style: (el) => buildStyle(el) as unknown as ReturnType<typeof measurements.style>,
            rect: () => ({top: 0, bottom: 48, left: 0, right: 80, width: 80, height: 48, x: 0, y: 0, toJSON: () => ({})} as DOMRect),
        })).toBe(false);
        expect(hasTightBilingualClip(get('clip-zero-ch-no-rect'), {
            style: (el) => buildStyle(el) as unknown as ReturnType<typeof measurements.style>,
            rect: () => undefined,
        })).toBe(false);

        // Detached/throwing getBoundingClientRect degrades safely.
        Object.defineProperty(get('clip-zero-ch-no-rect'), 'getBoundingClientRect', {
            configurable: true,
            value: () => { throw new Error('no layout'); },
        });
        expect(hasTightBilingualClip(get('clip-zero-ch-no-rect'))).toBe(false);

        // Exclusions and stop boundaries.
        for (const id of [
            'clip-heading', 'clip-p', 'clip-empty', 'clip-zero-ch-no-height',
            'clip-tall', 'clip-clamped-child', 'clip-scroll-child', 'clip-abs-child',
            'clip-missing-child', 'clip-no-overflow', 'clip-d0',
        ]) {
            expect(hasTightBilingualClip(get(id)), id).toBe(false);
        }
        // documentElement/body stop cleanly.
        expect(hasTightBilingualClip(document.body as HTMLElement)).toBe(false);
    });

    it('classifies Primer data-component buttons and nested interactive wrappers while keeping prose cards bilingual', async () => {
        const {
            findTranslationControlOwner,
            isTranslationControlElement,
        } = await import('@/src/core/translation/layout');
        const {isCompactSingleTranslationCandidate} = await import('@/src/core/translation/public');
        const {document, core} = createStyledFixture(`
            <main>
                <a id="prc-fork-btn" class="prc-Button-ButtonBase-9n-Xk" data-component="Button" href="#fork">
                    <span id="prc-fork-content" data-component="buttonContent">
                        <span id="prc-fork-text" data-component="text">Fork</span>
                    </span>
                </a>
                <details>
                    <summary id="prc-code-summary" data-component="Button">
                        <span id="prc-code-content" data-component="buttonContent">
                            <span id="prc-code-text" data-component="text">Code</span>
                        </span>
                    </summary>
                </details>
                <a id="prc-link-btn" data-component="LinkButton" href="#docs"><span id="prc-link-btn-span">Docs</span></a>
                <a id="prc-icon-btn" data-component="IconButton" href="#star"><span id="prc-icon-btn-span">Star</span></a>
                <a id="prc-prose-card" data-component="Button" href="#card"><p id="prc-prose-body">First sentence in a button card. Second sentence stays bilingual.</p></a>
                <span id="prc-plain-text" data-component="Text">Plain text</span>
                <details><summary id="plain-summary"><span id="plain-summary-span">Watch</span></summary></details>
                <details><summary id="block-summary"><span id="block-summary-span">Watch</span></summary></details>
                <details><summary id="faq-summary"><span id="faq-summary-span">How does this work?</span></summary></details>
                <a id="nested-nav-a" href="#prs"><span id="nested-nav-mid"><span id="nested-nav-leaf">Pull requests</span></span></a>
                <a id="nested-depth3-a" href="#d3"><span id="nested-depth3-s1"><em id="nested-depth3-s2"><strong id="nested-depth3-leaf">Deep</strong></em></span></a>
                <a id="nested-depth4-a" href="#d4"><span><span><span><span id="nested-depth4-leaf">Too deep</span></span></span></span></a>
                <a id="nested-div-a" href="#div"><div><span id="nested-div-leaf">Blocked</span></div></a>
                <a id="inline-h-visible-a" href="#deploy" style="height: 28px"><svg width="16" height="16"></svg><span id="inline-h-visible-span">Deploy</span></a>
                <a id="maxh-visible-a" href="#rel"><span id="maxh-visible-span">Release</span></a>
                <a id="auto-h-flex-a" href="#norm"><span id="auto-h-flex-span">Normal link</span></a>
                <label id="flex-label"><span id="flex-label-span">Remember me</span></label>
            </main>
        `, {
            'prc-fork-btn': {display: 'inline-flex'},
            'prc-fork-content': {display: 'grid'},
            'prc-fork-text': {display: 'block'},
            'prc-code-summary': {display: 'inline-flex'},
            'prc-code-content': {display: 'grid'},
            'prc-code-text': {display: 'block'},
            'prc-link-btn': {display: 'inline-flex'},
            'prc-link-btn-span': {display: 'block'},
            'prc-icon-btn': {display: 'inline-flex'},
            'prc-icon-btn-span': {display: 'block'},
            'prc-prose-card': {display: 'inline-flex'},
            'plain-summary': {display: 'inline-flex'},
            'plain-summary-span': {display: 'block'},
            'block-summary': {display: 'block'},
            'block-summary-span': {display: 'block'},
            'faq-summary': {display: 'inline-flex'},
            'faq-summary-span': {display: 'block'},
            'nested-nav-a': {display: 'flex', whiteSpace: 'nowrap'},
            'nested-nav-mid': {display: 'flex'},
            'nested-nav-leaf': {display: 'block'},
            'nested-depth3-a': {display: 'flex', whiteSpace: 'nowrap'},
            'nested-depth3-leaf': {display: 'block'},
            'nested-depth4-a': {display: 'flex', whiteSpace: 'nowrap'},
            'nested-depth4-leaf': {display: 'block'},
            'nested-div-a': {display: 'flex', whiteSpace: 'nowrap'},
            'nested-div-leaf': {display: 'block'},
            'inline-h-visible-a': {display: 'inline-flex', overflow: 'visible', height: '28px', lineHeight: '20px'},
            'inline-h-visible-span': {display: 'block'},
            'maxh-visible-a': {display: 'inline-flex', overflow: 'visible', maxHeight: '28px', lineHeight: '20px'},
            'maxh-visible-span': {display: 'block'},
            'auto-h-flex-a': {display: 'inline-flex', overflow: 'visible', height: '21px', maxHeight: 'none', lineHeight: '20px'},
            'auto-h-flex-span': {display: 'block'},
            'flex-label': {display: 'inline-flex', whiteSpace: 'nowrap'},
            'flex-label-span': {display: 'block'},
        });

        const get = (id: string) => document.getElementById(id)!;
        // Primer Button / LinkButton / IconButton semantics grant control ownership to the outer button.
        expect(isTranslationControlElement(get('prc-fork-btn'))).toBe(true);
        expect(isTranslationControlElement(get('prc-code-summary'))).toBe(true);
        expect(isTranslationControlElement(get('prc-link-btn'))).toBe(true);
        expect(isTranslationControlElement(get('prc-icon-btn'))).toBe(true);
        expect(isTranslationControlElement(get('prc-prose-card'))).toBe(false);
        expect(isTranslationControlElement(get('prc-plain-text'))).toBe(false);

        expect(findTranslationControlOwner(get('prc-fork-text'))).toBe(get('prc-fork-btn'));
        expect(findTranslationControlOwner(get('prc-code-text'))).toBe(get('prc-code-summary'));
        expect(findTranslationControlOwner(get('prc-prose-body'))).toBeNull();

        expect(shouldUseSingleTranslationInBilingualMode(get('prc-fork-btn'))).toBe(true);
        expect(shouldUseSingleTranslationInBilingualMode(get('prc-fork-text'))).toBe(true);
        expect(shouldUseSingleTranslationInBilingualMode(get('prc-code-summary'))).toBe(true);
        expect(shouldUseSingleTranslationInBilingualMode(get('prc-code-text'))).toBe(true);

        expect(classifyGenericCandidate(get('prc-fork-text'))).toBeNull();
        expect(classifyGenericCandidate(get('prc-fork-btn'))).toEqual({kind: 'control', reason: 'generic-control'});
        expect(classifyGenericCandidate(get('prc-code-text'))).toBeNull();
        expect(classifyGenericCandidate(get('prc-code-summary'))).toEqual({kind: 'control', reason: 'generic-control'});

        const discovered = core.discover(document);
        expect(discovered.find((item) => item.element.id === 'prc-fork-btn')?.kind).toBe('control');
        expect(discovered.find((item) => item.element.id === 'prc-fork-text')).toBeUndefined();
        expect(discovered.find((item) => item.element.id === 'prc-code-summary')?.kind).toBe('control');
        expect(discovered.find((item) => item.element.id === 'prc-code-text')).toBeUndefined();

        for (const id of [
            'prc-fork-text', 'prc-code-text', 'prc-link-btn-span', 'prc-icon-btn-span',
            'plain-summary-span', 'nested-nav-leaf', 'nested-depth3-leaf',
            'inline-h-visible-span', 'maxh-visible-span', 'flex-label-span',
        ]) {
            expect(isCompactSingleTranslationCandidate(get(id)), id).toBe(true);
        }
        for (const id of [
            'block-summary-span', 'faq-summary-span', 'nested-depth4-leaf',
            'nested-div-leaf', 'auto-h-flex-span',
        ]) {
            expect(isCompactSingleTranslationCandidate(get(id)), id).toBe(false);
        }
    });

    it('supports grid/inline-div nowrap pills, hard-clipped list/table cells, padded clientHeight, and overflow:visible fixed-height overflow', async () => {
        const {hasTightBilingualClip, isCompactSingleTranslationCandidate} = await import('@/src/core/translation/public');
        const {document} = createStyledFixture(`
            <main>
                <span id="badge-grid">Grid pill</span>
                <span id="badge-inline-grid">Inline grid</span>
                <div id="grid-row"><span id="badge-in-grid">Fork</span></div>
                <div id="inline-grid-row"><span id="badge-in-inline-grid">Watch</span></div>
                <div id="pill-div-inline-flex">Beta</div>
                <div id="pill-div-inline-block">New</div>
                <div id="pill-div-inline-grid">Pro</div>
                <div id="flex-div-nowrap">Block flex div</div>
                <strong id="non-badge-strong">Strong</strong>
                <ul>
                    <li id="li-hard-clip">feat: add virtual display support</li>
                    <li id="li-nowrap-visible">Nowrap visible item</li>
                    <li id="li-prose">Install the package from the registry.</li>
                </ul>
                <table>
                    <thead><tr><th id="th-hard-clip">Status</th><th id="th-prose">Description</th></tr></thead>
                    <tbody>
                        <tr>
                            <td id="td-hard-clip">fix: race condition</td>
                            <td id="td-prose">This cell contains normal documentation text.</td>
                            <td id="td-with-children">
                                <div id="td-compact-div">feat: commit message inside table cell</div>
                                <span id="td-badge-span">Passing</span>
                                <a id="td-prose-link" href="#details">View full details</a>
                            </td>
                        </tr>
                    </tbody>
                </table>
                <div id="clip-padded">Padded tab</div>
                <div id="clip-over-padded">Tiny padded</div>
                <a id="clip-ov-visible-link" href="#deploy"><span id="clip-ov-visible-link-span">Deploy</span></a>
                <div id="clip-ov-visible-row"><span id="clip-ov-visible-row-span">Deploy</span></div>
                <div id="clip-ov-visible-expanded"><span id="clip-ov-visible-expanded-span">Expanded</span></div>
                <section id="clip-ov-visible-section"><span id="clip-ov-visible-section-span">Section child</span></section>
                <ul>
                    <li id="clip-li-hidden">Clipped list item</li>
                    <li id="clip-li-visible">Visible list item</li>
                    <li id="clip-li-visible-parent"><span id="clip-li-visible-child">Visible li child</span></li>
                </ul>
                <table><tbody><tr><td id="clip-td-hidden">Clipped table cell</td></tr></tbody></table>
            </main>
        `, {
            'badge-grid': {display: 'grid', whiteSpace: 'nowrap'},
            'badge-inline-grid': {display: 'inline-grid', whiteSpace: 'pre'},
            'grid-row': {display: 'grid'},
            'badge-in-grid': {display: 'block', whiteSpace: 'nowrap'},
            'inline-grid-row': {display: 'inline-grid'},
            'badge-in-inline-grid': {display: 'block', whiteSpace: 'nowrap'},
            'pill-div-inline-flex': {display: 'inline-flex', whiteSpace: 'nowrap'},
            'pill-div-inline-block': {display: 'inline-block', whiteSpace: 'nowrap'},
            'pill-div-inline-grid': {display: 'inline-grid', whiteSpace: 'nowrap'},
            'flex-div-nowrap': {display: 'flex', whiteSpace: 'nowrap'},
            'non-badge-strong': {display: 'inline-block', whiteSpace: 'nowrap'},
            'li-hard-clip': {whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'},
            'li-nowrap-visible': {display: 'inline-flex', whiteSpace: 'nowrap', overflow: 'visible'},
            'li-prose': {whiteSpace: 'normal', overflow: 'visible'},
            'th-hard-clip': {whiteSpace: 'nowrap', overflow: 'hidden'},
            'th-prose': {whiteSpace: 'normal', overflow: 'visible'},
            'td-hard-clip': {whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'},
            'td-prose': {whiteSpace: 'normal', overflow: 'visible'},
            'td-compact-div': {whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'},
            'td-badge-span': {display: 'inline-block', whiteSpace: 'nowrap'},
            'td-prose-link': {display: 'inline', whiteSpace: 'normal', overflow: 'visible'},
            'clip-padded': {overflowY: 'hidden', height: '44px', paddingTop: '11px', paddingBottom: '11px', lineHeight: '20px'},
            'clip-over-padded': {overflowY: 'hidden', height: '18px', paddingTop: '12px', paddingBottom: '12px', lineHeight: '20px'},
            'clip-ov-visible-link': {display: 'inline-flex', overflow: 'visible', height: '28px', lineHeight: '20px'},
            'clip-ov-visible-link-span': {display: 'block'},
            'clip-ov-visible-row': {display: 'inline-flex', overflow: 'visible', height: '28px', lineHeight: '20px'},
            'clip-ov-visible-row-span': {display: 'block'},
            'clip-ov-visible-expanded': {display: 'inline-flex', overflow: 'visible', lineHeight: '20px'},
            'clip-ov-visible-expanded-span': {display: 'block'},
            'clip-ov-visible-section': {display: 'block', overflow: 'visible', height: '28px', lineHeight: '20px'},
            'clip-ov-visible-section-span': {display: 'block'},
            'clip-li-hidden': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
            'clip-li-visible': {overflowY: 'visible', height: '28px', lineHeight: '20px'},
            'clip-li-visible-parent': {overflowY: 'visible', height: '28px', lineHeight: '20px'},
            'clip-li-visible-child': {display: 'block'},
            'clip-td-hidden': {overflowY: 'hidden', height: '28px', lineHeight: '20px'},
        }, {
            metrics: {
                'clip-padded': {clientHeight: 44, scrollHeight: 66},
                'clip-over-padded': {clientHeight: 18, scrollHeight: 44},
                'clip-ov-visible-link': {clientHeight: 28, scrollHeight: 43},
                'clip-ov-visible-row': {clientHeight: 28, scrollHeight: 43},
                'clip-ov-visible-expanded': {clientHeight: 56, scrollHeight: 56},
                'clip-ov-visible-section': {clientHeight: 28, scrollHeight: 52},
                'clip-li-hidden': {clientHeight: 28, scrollHeight: 72},
                'clip-li-visible': {clientHeight: 28, scrollHeight: 72},
                'clip-li-visible-parent': {clientHeight: 28, scrollHeight: 52},
                'clip-td-hidden': {clientHeight: 28, scrollHeight: 72},
            },
            rects: {
                'clip-ov-visible-link': {top: 10, bottom: 38, height: 28},
                'clip-ov-visible-link-span': {top: 10, bottom: 52, height: 42},
                'clip-ov-visible-row': {top: 10, bottom: 38, height: 28},
                'clip-ov-visible-row-span': {top: 10, bottom: 52, height: 42},
                'clip-ov-visible-expanded': {top: 10, bottom: 66, height: 56},
                'clip-ov-visible-expanded-span': {top: 10, bottom: 66, height: 56},
                'clip-ov-visible-section': {top: 10, bottom: 38, height: 28},
                'clip-ov-visible-section-span': {top: 10, bottom: 52, height: 42},
                'clip-li-visible-parent': {top: 10, bottom: 38, height: 28},
                'clip-li-visible-child': {top: 10, bottom: 52, height: 42},
            },
        });

        const get = (id: string) => document.getElementById(id)! as HTMLElement;
        for (const id of [
            'badge-grid', 'badge-inline-grid', 'badge-in-grid', 'badge-in-inline-grid',
            'pill-div-inline-flex', 'pill-div-inline-block', 'pill-div-inline-grid',
            'li-hard-clip', 'th-hard-clip', 'td-hard-clip',
            'td-compact-div', 'td-badge-span',
        ]) {
            expect(isCompactSingleTranslationCandidate(get(id)), id).toBe(true);
        }
        for (const id of [
            'flex-div-nowrap', 'non-badge-strong',
            'li-nowrap-visible', 'li-prose', 'th-prose', 'td-prose', 'td-prose-link',
        ]) {
            expect(isCompactSingleTranslationCandidate(get(id)), id).toBe(false);
        }

        for (const id of [
            'clip-padded', 'clip-over-padded',
            'clip-ov-visible-link-span', 'clip-ov-visible-row-span',
            'clip-li-hidden', 'clip-td-hidden',
        ]) {
            expect(hasTightBilingualClip(get(id)), id).toBe(true);
        }
        for (const id of [
            'clip-ov-visible-expanded-span', 'clip-ov-visible-section-span',
            'clip-li-visible', 'clip-li-visible-child',
        ]) {
            expect(hasTightBilingualClip(get(id)), id).toBe(false);
        }
    });

    it('yields blockified inline labels inside plain inline-flex/inline-grid anchors to the outer block candidate', () => {
        const {document, core} = createStyledFixture(`
            <main>
                <div id="if-wrap"><a id="if-a" href="/if"><span id="if-span">Getting started</span> <strong id="if-strong">guide</strong></a></div>
                <div id="ig-wrap"><a id="ig-a" href="/ig"><span id="ig-span">API</span> <strong id="ig-strong">reference</strong></a></div>
                <div id="div-child-wrap"><a id="div-child-if-a" href="/d"><div id="div-child-if">Block child</div></a></div>
                <div id="focus-wrap"><a id="focus-if-a" href="/f"><span id="focus-if-span" tabindex="0">Focusable sentence inside inline flex.</span></a></div>
                <div id="plain-div-wrap"><div id="plain-div-parent"><span id="plain-div-span">Child</span></div></div>
                <div id="block-flex-wrap"><a id="block-flex-a" href="/bf"><span id="block-flex-span">Flex block</span></a></div>
                <div id="inline-parent-wrap"><a id="inline-parent-a" href="/ip"><span id="inline-parent-span">Inline parent</span></a></div>
                <div id="omit-parent-wrap"><a id="omit-parent-a" href="/op"><span id="omit-parent-span">No parent style</span></a></div>
                <div id="raw-btn-wrap"><a id="raw-btn-a" class="btn" href="/rb"><span id="raw-btn-span">First sentence inside button card. Second sentence stays bilingual.</span></a></div>
                <div id="excl-wrap"><a id="excl-a" href="/ex"><span id="excl-span">Excluded anchor child</span></a></div>
                <div id="timer-wrap"><a id="timer-a" role="timer" href="/tm"><span id="timer-span">Elapsed time</span></a></div>
                <div id="compact-wrap"><a id="compact-a" href="/cp"><span id="compact-span">Compact tab</span></a></div>
                <div id="prose-desc-wrap"><a id="prose-desc-a" href="/pd"><span id="prose-desc-span"><p>Nested prose</p></span></a></div>
                <div id="nested-btn-wrap"><a id="nested-btn-a" href="/nb"><button id="nested-btn">Star</button><span id="nested-btn-span">Fork</span></a></div>
            </main>
        `, {
            'if-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'if-span': {display: 'block'},
            'if-strong': {display: 'block'},
            'ig-a': {display: 'inline-grid', whiteSpace: 'normal'},
            'ig-span': {display: 'block'},
            'ig-strong': {display: 'block'},
            'div-child-if-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'div-child-if': {display: 'block'},
            'focus-if-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'focus-if-span': {display: 'block'},
            'plain-div-span': {display: 'block'},
            'block-flex-a': {display: 'flex', whiteSpace: 'normal'},
            'block-flex-span': {display: 'block'},
            'inline-parent-a': {display: 'inline', whiteSpace: 'normal'},
            'inline-parent-span': {display: 'block'},
            'omit-parent-span': {display: 'block'},
            'raw-btn-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'raw-btn-span': {display: 'block'},
            'excl-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'excl-span': {display: 'block'},
            'timer-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'timer-span': {display: 'block'},
            'compact-a': {display: 'inline-flex', whiteSpace: 'nowrap'},
            'compact-span': {display: 'block'},
            'prose-desc-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'prose-desc-span': {display: 'block'},
            'nested-btn-a': {display: 'inline-flex', whiteSpace: 'normal'},
            'nested-btn-span': {display: 'block'},
        }, {omitStyleIds: ['omit-parent-a']});

        const get = (id: string) => document.getElementById(id)!;
        // Positive cases: inline-flex and inline-grid anchors keep one outer content candidate.
        expect(classifyGenericCandidate(get('if-span'))).toBeNull();
        expect(classifyGenericCandidate(get('if-strong'))).toBeNull();
        expect(classifyGenericCandidate(get('ig-span'))).toBeNull();
        expect(classifyGenericCandidate(get('ig-strong'))).toBeNull();
        const discovered = core.discover(document);
        for (const hostId of ['if-wrap', 'ig-wrap']) {
            const host = get(hostId);
            expect(discovered.filter((item) => host.contains(item.element)), hostId)
                .toEqual([expect.objectContaining({element: host, kind: 'content'})]);
        }

        // Detached blockified span does not yield.
        const detached = document.createElement('span');
        detached.setAttribute('data-display', 'block');
        detached.textContent = 'Detached';
        expect(classifyGenericCandidate(detached)).toEqual({kind: 'content', reason: 'generic-readable-block'});

        // Negative cases: none of these yield to a parent anchor as a plain inline-flex/inline-grid label.
        for (const id of [
            'div-child-if', 'focus-if-span', 'plain-div-span', 'block-flex-span',
            'inline-parent-span', 'omit-parent-span', 'raw-btn-span',
            'compact-span', 'nested-btn-span',
        ]) {
            expect(classifyGenericCandidate(get(id)), id).toEqual({kind: 'content', reason: 'generic-readable-block'});
        }
        // Excluded/protected parents and prose-block descendants also bypass yielding (then return null downstream).
        expect(classifyGenericCandidate(get('excl-span'), (el) => el.id === 'excl-a')).toBeNull();
        expect(classifyGenericCandidate(get('timer-span'))).toBeNull();
        expect(classifyGenericCandidate(get('prose-desc-span'))).toBeNull();
    });

    it('keeps orphan inline anchors discoverable as bilingual content while yielding inline-text and plain-div anchors', () => {
        const {document} = createStyledFixture(`
            <main>
                <section id="orphan-sec">
                    <div>Block sibling</div>
                    <a id="orphan-a" href="/orphan">Orphan link</a>
                    <span id="inline-wrap"><a id="wrapped-orphan-a" href="/wrapped">Wrapped orphan</a></span>
                </section>
                <section id="inline-text-sec">
                    <div>Block sibling</div>
                    <span id="inline-text-wrap">Prefix <a id="inline-text-a" href="/inline-text">inline link</a></span>
                </section>
                <section id="block-text-sec">
                    <div>Block sibling</div>
                    Intro <a id="block-text-a" href="/block-text">block text link</a>
                </section>
                <div id="plain-div">
                    <a id="plain-div-a" href="/plain">Plain div link</a>
                </div>
                <div id="action-bar">
                    <a id="sibling-btn-a" href="/comment">Comment</a>
                    <button>Share</button>
                </div>
            </main>
        `, {
            'orphan-a': {display: 'inline'},
            'inline-wrap': {display: 'inline'},
            'wrapped-orphan-a': {display: 'inline'},
            'inline-text-wrap': {display: 'inline'},
            'inline-text-a': {display: 'inline'},
            'block-text-a': {display: 'inline'},
            'plain-div-a': {display: 'inline'},
            'sibling-btn-a': {display: 'inline'},
        });
        const get = (id: string) => document.getElementById(id)!;

        // Orphan anchors beside block siblings keep content candidacy in default content scope.
        expect(classifyGenericCandidate(get('orphan-a'))).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        expect(classifyGenericCandidate(get('wrapped-orphan-a'))).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        // Action/control bar with sibling button control keeps the standalone anchor discoverable.
        expect(classifyGenericCandidate(get('sibling-btn-a'))).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        // Detached ordinary anchor has no block parent and stays discoverable as content.
        const detachedAnchor = document.createElement('a');
        detachedAnchor.setAttribute('href', '/detached');
        detachedAnchor.textContent = 'Detached link';
        expect(classifyGenericCandidate(detachedAnchor)).toEqual({
            kind: 'content', reason: 'generic-readable-label',
        });
        // Anchors with direct non-whitespace text siblings (inline or block) yield to inline runs.
        expect(classifyGenericCandidate(get('inline-text-a'))).toBeNull();
        expect(classifyGenericCandidate(get('block-text-a'))).toBeNull();
        // Plain div without readable block children owns the whole block itself.
        expect(classifyGenericCandidate(get('plain-div-a'))).toBeNull();
        // Punctuation-only direct text inside an inline wrapper skips prose ownership yet still prevents orphan candidacy.
        const {document: punctDoc} = createFixture('<div id="punct-host"><span id="punct-span"> / <a id="punct-a" href="/docs">Docs</a></span></div>');
        expect(classifyGenericCandidate(punctDoc.getElementById('punct-a')!)).toBeNull();
    });
});

describe('inline prose block ownership for div paragraphs', () => {
    it('keeps ScienceDirect-style div paragraphs with inline citation links as single content candidates in content and all scopes', () => {
        const html = `
            <main id="main">
                <section id="sec0001">
                    <div class="u-margin-s-bottom" id="p0004">
                        Compared with multimodal settings that use depth (<a id="cite-1" class="anchor anchor-primary" data-xocs-content-type="reference" href="#bib0007"><span class="anchor-text-container"><span class="anchor-text">Fang, Fang, Xu, &amp; Lu, 2022</span></span></a>), polarization (<a id="cite-2" class="anchor anchor-primary" data-xocs-content-type="reference" href="#bib0002"><span class="anchor-text-container"><span class="anchor-text">Chen, Han, &amp; Wong, 2018</span></span></a>), or multi-view geometry (<a id="cite-3" class="anchor anchor-primary" data-xocs-content-type="reference" href="#bib0033"><span class="anchor-text-container"><span class="anchor-text">Naik et al., 2015</span></span></a>), monocular RGB perception provides limited direct physical information.
                    </div>
                </section>
            </main>
        `;
        for (const scope of ['content', 'all'] as const) {
            const {document, core} = createFixture(html, {scope});
            const discovered = core.discover(document);
            expect(discovered.map((item) => item.element.id), scope).toEqual(['p0004']);
            expect(discovered[0]!.kind, scope).toBe(scope === 'content' ? 'content' : 'control');
            expect(discovered[0]!.nodes, scope).toBeUndefined();
            for (const citeId of ['cite-1', 'cite-2', 'cite-3']) {
                const resolved = core.resolve(document.getElementById(citeId)!);
                expect(resolved?.element.id, `${scope}:${citeId}`).toBe('p0004');
                expect(resolved?.kind, `${scope}:${citeId}`).toBe(scope === 'content' ? 'content' : 'control');
                expect(resolved?.nodes, `${scope}:${citeId}`).toBeUndefined();
            }
        }
    });

    it('keeps nested inline wrappers inside prose divs whole and isolates mixed block runs', () => {
        const {document, core} = createFixture(`
            <main>
                <div id="nested-outer">See <span>(<a id="nested-cite" href="#bib">Smith, 2024</a>)</span> for details.</div>
                <div id="nested-inner"><span>See (<a id="inner-text-cite" href="#bib">Smith, 2024</a>) for details.</span></div>
                <div id="mixed-block">Following (<a id="pre-list-cite" href="#bib">Smith, 2024</a>), contributions:<ul id="mixed-list"><li id="mixed-li">Item one</li></ul><a id="after-list" href="#more">Learn more</a></div>
            </main>
        `);
        expect(core.discover(document).map((item) => item.element.id)).toEqual([
            'nested-outer', 'nested-inner', 'mixed-li', 'mixed-block', 'mixed-block',
        ]);
        expect(core.resolve(document.getElementById('nested-cite'))?.element.id).toBe('nested-outer');
        expect(core.resolve(document.getElementById('inner-text-cite'))?.element.id).toBe('nested-inner');
        const preList = core.resolve(document.getElementById('pre-list-cite'));
        expect(preList?.element.id).toBe('mixed-block');
        expect(preList?.nodes).toBeDefined();
        // In content scope (#1794), ordinary inline links keep bilingual text as part of the trailing inline run.
        const afterList = core.resolve(document.getElementById('after-list'));
        expect(afterList?.element.id).toBe('mixed-block');
        expect(afterList?.kind).toBe('content');
        expect(afterList?.nodes).toBeDefined();
        // In all scope, the block boundary (<ul>) still isolates trailing links as standalone controls.
        expect(classifyGenericCandidate(
            document.getElementById('after-list')!,
            undefined,
            false,
            undefined,
            undefined,
            'all',
        )).toEqual({
            kind: 'control',
            reason: 'generic-control',
        });
    });

    it('preserves standalone controls, breadcrumbs, flex links, native buttons, UI regions, and body-level inline wrappers', () => {
        const {document, window, core} = createFixture(`
            <div id="solo-wrap"><a id="solo-link" href="#rights">Get rights and content</a></div>
            <div id="crumbs"><a id="crumb-home" href="/">Home</a> / <a id="crumb-docs" href="/docs">Docs</a></div>
            <div id="flex-wrap">Intro text <a id="flex-link" href="#open"><span>Open</span></a></div>
            <div id="btn-wrap">Status: <button id="inline-btn">Retry</button></div>
            <nav><span>Go to: <a id="nav-inline-link" href="#all">All</a></span></nav>
            <div role="toolbar"><span>Filter: <a id="toolbar-inline-link" href="#active">Active</a></span></div>
            Loose text <span><a id="body-inline-link" href="#top">Back to top</a></span>
        `, {scope: 'all', includeSidebarRegions: true});
        Object.defineProperty(window, 'getComputedStyle', {
            configurable: true,
            value: (el: Element) => ({
                display: el.id === 'flex-link' ? 'flex' : (['SPAN', 'A'].includes(el.tagName) ? 'inline' : 'block'),
                visibility: 'visible',
                getPropertyValue: () => '',
            }),
        });

        for (const id of [
            'solo-link', 'crumb-home', 'crumb-docs', 'flex-link',
            'inline-btn', 'nav-inline-link', 'toolbar-inline-link', 'body-inline-link',
        ]) {
            const el = document.getElementById(id)!;
            expect(classifyGenericCandidate(el, undefined, false, undefined, undefined, 'all', {includeSidebarRegions: true}), id)
                .toEqual({kind: 'control', reason: 'generic-control'});
        }
        expect(core.resolve(document.getElementById('flex-link'))?.element.id).toBe('flex-link');
        expect(core.resolve(document.getElementById('inline-btn'))?.element.id).toBe('inline-btn');
    });

    it('handles comment siblings, sibling node limits, max ancestor depth, and shadow boundaries safely', async () => {
        const {maxComposedAncestorDepth} = await import('@/src/core/translation/public');
        const {document} = createFixture(`
            <div id="comment-div"><!-- lead comment --><a id="comment-link" href="#c">Cite</a><!-- tail comment --> and readable prose text.</div>
            <div id="wide-div"></div>
            <div id="deep-div"></div>
            <div id="shadow-host"></div>
        `);

        expect(classifyGenericCandidate(document.getElementById('comment-link')!, undefined, false, undefined, undefined, 'all')).toBeNull();

        // Exceeding maxDirectRunNodes (2048) stops scanning before reaching trailing prose text.
        const wideDiv = document.getElementById('wide-div')!;
        const wideLink = document.createElement('a');
        wideLink.href = '#wide';
        wideLink.textContent = 'Wide';
        wideDiv.appendChild(wideLink);
        for (let i = 0; i < 2050; i += 1) wideDiv.appendChild(document.createComment('pad'));
        wideDiv.appendChild(document.createTextNode('Trailing prose text beyond cap.'));
        expect(classifyGenericCandidate(wideLink, undefined, false, undefined, undefined, 'all')).toEqual({kind: 'control', reason: 'generic-control'});

        // Exceeding maxComposedAncestorDepth (512) inline nesting stops cleanly.
        let cursor: Element = document.getElementById('deep-div')!;
        for (let i = 0; i <= maxComposedAncestorDepth; i += 1) {
            const span = document.createElement('span');
            cursor.appendChild(span);
            cursor = span;
        }
        const deepLink = document.createElement('a');
        deepLink.href = '#deep';
        deepLink.textContent = 'Deep';
        cursor.appendChild(deepLink);
        expect(classifyGenericCandidate(deepLink, undefined, false, undefined, undefined, 'all')).toBeNull();

        // ShadowRoot boundary (current.parentElement === null) does not treat host siblings as direct run siblings.
        const shadowHost = document.getElementById('shadow-host')!;
        const shadow = shadowHost.attachShadow({mode: 'open'});
        shadow.innerHTML = '<a id="shadow-link" href="#s">Shadow link</a>';
        shadowHost.appendChild(document.createTextNode('Light DOM sibling text'));
        expect(classifyGenericCandidate(shadow.getElementById('shadow-link')!, undefined, false, undefined, undefined, 'all')).toEqual({
            kind: 'control',
            reason: 'generic-control',
        });
    });
});


