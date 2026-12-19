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
            'save-btn', 'save-label', 'input-btn', 'role-btn', 'btn-link', 'short-link', 'native-optgroup', 'native-option',
        ]) {
            expect(shouldUseSingleTranslationInBilingualMode(document.getElementById(id)!), id).toBe(true);
        }
        expect(isTranslationControlElement(document.getElementById('input-btn')!)).toBe(true);
        for (const id of [
            'nav-heading', 'nav-prose', 'nav-article-item', 'nav-role-article-item',
            'toolbar-sentence', 'sentence-link', 'plain-inline',
        ]) {
            expect(shouldUseSingleTranslationInBilingualMode(document.getElementById(id)!), id).toBe(false);
        }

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
