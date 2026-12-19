/**
 * @file src/core/config/customScriptTemplates.ts
 *
 * 文件职责：提供脚本翻译服务的内置起步模板，让用户几秒内得到可运行的请求构造与响应解析脚本。
 * 主要内容：通用 JSON REST、DeepL 兼容与 LibreTranslate 兼容三套模板，各含示例端点与两段沙箱脚本；脚本只使用 `input` 参数并返回请求描述或译文数组，不访问宿主对象。
 * 模块边界：纯静态数据与查找函数，不读写配置、不执行脚本、不发起网络请求；模板内容必须始终通过 validateCustomScriptProviderDraft，由单元测试守护。
 */

export type CustomScriptTemplateId = 'generic-json' | 'deepl' | 'libretranslate';

export interface CustomScriptTemplate {
    readonly id: CustomScriptTemplateId;
    /** 品牌/协议名称，不随界面语言翻译。 */
    readonly label: string;
    readonly endpoint: string;
    readonly buildRequestScript: string;
    readonly parseResponseScript: string;
}

const GENERIC_JSON_BUILD = [
    "var headers = {'Content-Type': 'application/json'};",
    "if (input.apiKey) headers.Authorization = 'Bearer ' + input.apiKey;",
    "return {url: input.endpoint, method: 'POST', headers: headers, body: {text: input.texts, source: input.from, target: input.to}};",
].join('\n');

const GENERIC_JSON_PARSE = [
    'var json = input.json || {};',
    'var out = json.translations || json.translation || json.translatedText || json.text;',
    "if (typeof out === 'string') out = [out];",
    "if (!Array.isArray(out)) throw new Error('Unexpected response shape');",
    "return out.map(function (item) { return typeof item === 'string' ? item : item && item.text; });",
].join('\n');

const DEEPL_BUILD = [
    'function lang(code) {',
    "  var lower = String(code || '').toLowerCase();",
    "  if (!lower || lower === 'auto') return undefined;",
    "  if (lower === 'zh-hans' || lower === 'zh-cn') return 'ZH';",
    "  if (lower === 'zh-hant' || lower === 'zh-tw') return 'ZH-HANT';",
    "  return lower.split('-')[0].toUpperCase();",
    '}',
    'var body = {text: input.texts, target_lang: lang(input.to)};',
    'var source = lang(input.from);',
    'if (source) body.source_lang = source;',
    "return {url: input.endpoint, method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'DeepL-Auth-Key ' + input.apiKey}, body: body};",
].join('\n');

const DEEPL_PARSE = [
    'var list = (input.json && input.json.translations) || [];',
    'return list.map(function (item) { return item.text; });',
].join('\n');

const LIBRETRANSLATE_BUILD = [
    'function lang(code) {',
    "  var lower = String(code || '').toLowerCase();",
    "  if (!lower || lower === 'auto') return 'auto';",
    "  if (lower === 'zh-hans' || lower === 'zh-cn') return 'zh';",
    "  if (lower === 'zh-hant' || lower === 'zh-tw') return 'zt';",
    "  return lower.split('-')[0];",
    '}',
    'var body = {q: input.texts, source: lang(input.from), target: lang(input.to), format: \'text\'};',
    'if (input.apiKey) body.api_key = input.apiKey;',
    "return {url: input.endpoint, method: 'POST', headers: {'Content-Type': 'application/json'}, body: body};",
].join('\n');

const LIBRETRANSLATE_PARSE = [
    'var out = input.json && input.json.translatedText;',
    'return Array.isArray(out) ? out : [out];',
].join('\n');

export const CUSTOM_SCRIPT_TEMPLATES: readonly CustomScriptTemplate[] = Object.freeze([
    {
        id: 'generic-json',
        label: 'JSON REST',
        endpoint: 'https://api.example.com/translate',
        buildRequestScript: GENERIC_JSON_BUILD,
        parseResponseScript: GENERIC_JSON_PARSE,
    },
    {
        id: 'deepl',
        label: 'DeepL',
        endpoint: 'https://api-free.deepl.com/v2/translate',
        buildRequestScript: DEEPL_BUILD,
        parseResponseScript: DEEPL_PARSE,
    },
    {
        id: 'libretranslate',
        label: 'LibreTranslate',
        endpoint: 'https://libretranslate.com/translate',
        buildRequestScript: LIBRETRANSLATE_BUILD,
        parseResponseScript: LIBRETRANSLATE_PARSE,
    },
]);

export function getCustomScriptTemplate(id: string): CustomScriptTemplate | undefined {
    return CUSTOM_SCRIPT_TEMPLATES.find((template) => template.id === id);
}
