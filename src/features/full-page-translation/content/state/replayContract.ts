/**
 * @file src/features/full-page-translation/content/state/replayContract.ts
 * 文件职责：封装双语重放对象组装、整句行内代码协议骨架校验及自动应用外壳策略时效判断。
 * 主要内容：导出 createBilingualTranslationReplay、inlineCodeReplaySourceIsCurrent 与 isTranslationApplicationShellPolicyCurrent，确保重放复验仅接受当前状态登记的单语槽、代码节点与策略来源。
 * 模块边界：只执行纯对象构建与只读 DOM 校验，不修改 DOM 或持有状态表；依赖同目录 types.ts 与 core/translation 只读协议工具。
 */
import {getInlineCodeClass, inlineCodeNodesAreAllowed} from '@/src/core/translation/inlineCodeProtocol';
import {getCurrentTranslationCore} from '@/src/core/translation/public';
import {
    OWNED_SINGLE_TEXT_SOURCE_SELECTOR,
    type BilingualTranslationReplay,
    type TranslationState,
} from './types';

/** 组装当前请求的重放输入；状态登记时再复制数组，userscript 不保存扩展校订语言。 */
export function createBilingualTranslationReplay(
    sources: readonly string[],
    translations: readonly string[],
    options: Pick<BilingualTranslationReplay, 'targetLanguage' | 'style' | 'longParagraphLineBreak' | 'translationBeforeOriginal' | 'service' | 'displayModeOverridden' | 'inlineCodeTexts' | 'inlineCodeSourceTexts' | 'inlineCodeClasses'> & {sourceLanguage: string},
): BilingualTranslationReplay {
    return {sources, translations,
        ...(options.inlineCodeTexts ? {inlineCodeTexts: [...options.inlineCodeTexts]} : {}),
        ...(options.inlineCodeClasses ? {inlineCodeClasses: [...options.inlineCodeClasses]} : {}),
        ...(options.inlineCodeSourceTexts ? {inlineCodeSourceTexts: [...options.inlineCodeSourceTexts]} : {}),
        ...(import.meta.env.BROWSER !== 'userscript' ? {sourceLanguage: options.sourceLanguage} : {}),
        targetLanguage: options.targetLanguage, style: options.style,
        longParagraphLineBreak: options.longParagraphLineBreak,
        translationBeforeOriginal: options.translationBeforeOriginal,
        service: options.service, displayModeOverridden: options.displayModeOverridden};
}

/** 校验整句译文依赖的代码骨架；仅接受本状态登记的单语槽与双语工件。 */
export function inlineCodeReplaySourceIsCurrent(node: HTMLElement, state: TranslationState): boolean {
    const replay = state.bilingualReplay;
    const expected = replay?.inlineCodeTexts;
    if (!expected) return !replay?.inlineCodeSourceTexts && !replay?.inlineCodeClasses;
    const expectedSourceTexts = replay.inlineCodeSourceTexts;
    const expectedClasses = replay.inlineCodeClasses;
    if (node.localName !== 'p' || !node.isConnected || expected.length === 0 ||
        !expectedSourceTexts || expectedSourceTexts.length !== expected.length + 1 ||
        !expectedClasses || expectedClasses.length !== expected.length ||
        replay.sources.length !== expected.length + 1) return false;
    const hosts = state.singleTextSlotHosts ?? [];
    if (state.mode === 'single' ? hosts.length !== replay.sources.length : hosts.length !== 0) return false;
    const hostSources = new Map(hosts.map(({host, source, sourceValue}) => [host, {source, sourceValue}] as const));
    if (hostSources.size !== hosts.length) return false;
    const children = Array.from(node.childNodes).filter(child => child !== state.spinner && child !== state.bilingualContent);
    if (children.length !== replay.sources.length + expected.length) return false;
    const texts: Text[] = [];
    const codes: Element[] = [];
    for (let index = 0; index < children.length; index += 1) {
        const child = children[index]!;
        if (index % 2 === 0) {
            let text: Text;
            if (hosts.length) {
                const record = hostSources.get(child as HTMLElement);
                if (!record || child.nodeType !== 1 ||
                    !(child as Element).matches(OWNED_SINGLE_TEXT_SOURCE_SELECTOR) ||
                    child.childNodes.length !== 1 ||
                    child.firstChild !== record.source || record.source.data !== record.sourceValue ||
                    hosts[index / 2]?.host !== child) return false;
                text = record.source;
            } else {
                if (child.nodeType !== 3) return false;
                text = child as Text;
            }
            const parts = /^(\s*)([\s\S]*?\S)(\s*)$/u.exec(text.data);
            if (!parts || text.data !== expectedSourceTexts[index / 2] ||
                parts[2] !== replay.sources[index / 2] || /[^\S ]/u.test(text.data)) return false;
            texts.push(text);
        } else {
            if (child.nodeType !== 1) return false;
            const code = child as Element;
            const currentClass = getInlineCodeClass(code);
            if (currentClass === undefined || currentClass !== expectedClasses[(index - 1) / 2] || code.childNodes.length !== 1 ||
                code.firstChild?.nodeType !== 3 || code.textContent !== expected[(index - 1) / 2]) return false;
            codes.push(code);
        }
    }
    const core = getCurrentTranslationCore(state.scope);
    return inlineCodeNodesAreAllowed(node, texts, codes, core.shouldStayOriginal, {
        protectionOptions: core.textOptions({
            ...(state.allowTopLevelApplicationShell === true ? {allowTopLevelApplicationShell: true, protectedElement: node} : {}),
            ...(hosts.length ? {sourceTextSlotHosts: new Set(hosts.map(({host}) => host))} : {}),
        }),
    });
}

/** 仅自动发现候选携带站点策略；手动悬浮沿用既有保护语义。 */
export function isTranslationApplicationShellPolicyCurrent(
    owner: HTMLElement,
    state: Pick<TranslationState, 'scope' | 'applicationShellPolicyId'>,
): boolean {
    return !state.applicationShellPolicyId || getCurrentTranslationCore(state.scope)
        .isApplicationShellPolicyCurrent(owner, state.applicationShellPolicyId);
}
