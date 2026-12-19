/**
 * @file src/core/translation/formSafety.ts
 *
 * 文件职责：保护 `<option>` 在翻译显示文案期间的表单提交值，避免网页翻译改变 select 提交给服务端的数据。
 * 主要内容：在无显式 `value` 属性的 `<option>` 被翻译前，把浏览器隐式提交值（元素文本归一化结果）固化为显式 `value` 并写入可逆标记 `data-fr-implicit-option-value`；恢复原文或丢弃请求时只移除自己写入的合成值，宿主在期间改写过 value 时保持宿主权威；显式 `value`（含空串）与非 option 元素始终原样保留。 可核对的公开符号包括 IMPLICIT_OPTION_VALUE_ATTR、getImplicitOptionValue、preserveImplicitOptionValue、restoreImplicitOptionValue。
 * 模块边界：本文件属于可独立测试的 core 候选安全领域；仅依赖同级 `./dom` 的标签读取能力，不访问配置存储、不调用翻译 provider，也不管理页面会话、请求状态或译文渲染；调用方（全文翻译状态机）负责决定何时固化与恢复。
 */

import {getElementTagName} from './dom';

/** 标记由 FluentRead 为无显式 value 的 `<option>` 写入的合成提交值，便于恢复时无损移除。 */
export const IMPLICIT_OPTION_VALUE_ATTR = 'data-fr-implicit-option-value';

// 记录本扩展写入的合成值；宿主在已译期间改写 value 时，恢复阶段据此保持宿主权威。
const syntheticImplicitOptionValues = new WeakMap<Element, string>();

/**
 * 读取 `<option>` 在缺少显式 `value` 属性时的隐式提交值。
 * 非 option 元素或已声明显式 `value`（含 `value=""`）时返回 `null`。
 * 原生 DOM 的 `option.value` 已按 HTML 规则剥离并折叠空白；
 * 缺少该属性的受限 DOM（如无 value getter）按同一规则从文本归一化。
 */
export function getImplicitOptionValue(element: Element): string | null {
    if (getElementTagName(element) !== 'option' || element.hasAttribute('value')) return null;
    const native = (element as HTMLOptionElement).value;
    if (typeof native === 'string' && native.length > 0) return native;
    return element.textContent!.replace(/[\t\n\f\r ]+/gu, ' ').trim();
}

/**
 * 在翻译 `<option>` 显示文案前，把隐式提交值固化为显式 `value` 并写入可逆标记，
 * 返回被固化的值；无需处理的元素返回 `null` 且 DOM 保持不变。
 */
export function preserveImplicitOptionValue(element: Element): string | null {
    const implicitValue = getImplicitOptionValue(element);
    if (implicitValue === null) return null;
    element.setAttribute('value', implicitValue);
    element.setAttribute(IMPLICIT_OPTION_VALUE_ATTR, 'true');
    syntheticImplicitOptionValues.set(element, implicitValue);
    return implicitValue;
}

/**
 * 撤销 `preserveImplicitOptionValue`：移除标记与合成 `value`，使 DOM 回到翻译前的原始状态。
 * 宿主在翻译期间改写过 `value` 时只移除标记并保留宿主新值；返回是否确有标记被清理。
 */
export function restoreImplicitOptionValue(element: Element): boolean {
    if (element.getAttribute(IMPLICIT_OPTION_VALUE_ATTR) !== 'true') return false;
    const synthetic = syntheticImplicitOptionValues.get(element);
    syntheticImplicitOptionValues.delete(element);
    element.removeAttribute(IMPLICIT_OPTION_VALUE_ATTR);
    if (synthetic === undefined || element.getAttribute('value') === synthetic) {
        element.removeAttribute('value');
    }
    return true;
}
