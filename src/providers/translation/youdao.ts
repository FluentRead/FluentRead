/**
 * @file src/providers/translation/youdao.ts
 *
 * 文件职责：适配有道智云翻译 API，生成 v3 签名并解析普通翻译响应。
 * 主要内容：从配置快照读取应用凭据，按语言和时间戳构造 SHA-256 签名请求，通过 runtimeFetch 调用并根据 errorCode 返回 translation；保留 HTTP 限流与调用方取消元数据。 可核对的公开符号包括 default:youdao。
 * 模块边界：本文件位于 provider 适配层，只把统一翻译请求转换为外部或浏览器服务协议；不管理页面 DOM、UI 生命周期或配置持久化，缓存、去重和超时总预算由 translation broker 统一协调。
 */

import {normalizeChineseLanguageCode} from '@/src/core/language/chinese';
import { method } from "@/src/core/config/constants";
import {sha256Hex} from '@/src/shared/function/sha256';
import {getTranslationProviderLanguages, requireTranslationProviderConfig} from '@/src/services/translation/requestSnapshot';
import {createHttpStatusError, readJsonResponse} from '@/src/platform/http/errors';
import {cancelUnreadResponseBody, runtimeFetch} from '@/src/platform/http/runtime';
import type {TranslationProviderRequest} from '@/src/services/translation/types';

interface YoudaoResponse {
  errorCode: string;
  translation: string[];
}

async function youdao(message: TranslationProviderRequest<string>): Promise<string> {
  const current = requireTranslationProviderConfig(message);
  // 检查必需的配置
  if (!current.youdaoAppKey || !current.youdaoAppSecret) {
    throw new Error('请先配置有道翻译的 App Key 和 App Secret');
  }

  const appKey = current.youdaoAppKey;
  const appSecret = current.youdaoAppSecret;
  const query = message.origin;
  const now = Date.now();
  const salt = now.toString();
  const curtime = Math.floor(now / 1000).toString();

  // 生成签名
  function generateSign(appKey: string, query: string, salt: string, curtime: string, appSecret: string): string {
    const str1 = appKey + truncate(query) + salt + curtime + appSecret;
    return sha256Hex(str1);
  }

  // 截取函数（用于签名计算）
  function truncate(q: string): string {
    const len = q.length;
    if (len <= 20) return q;
    return q.substring(0, 10) + len + q.substring(len - 10, len);
  }

  // 语言代码映射
  const langMap: { [key: string]: string } = {
    'auto': 'auto',
    'zh-Hans': 'zh-CHS',
    'zh-Hant': 'zh-CHT',
    'en': 'en',
    'ja': 'ja',
    'ko': 'ko',
    'fr': 'fr',
    'es': 'es',
    'pt': 'pt',
    'it': 'it',
    'vi': 'vi',
    'de': 'de',
    'ar': 'ar',
    'id': 'id',
    'af': 'af',
    'bs': 'bs',
    'bg': 'bg',
    'ca': 'ca',
    'hr': 'hr',
    'cs': 'cs',
    'da': 'da',
    'nl': 'nl',
    'et': 'et',
    'fj': 'fj',
    'fi': 'fi',
    'el': 'el',
    'ht': 'ht',
    'he': 'he',
    'hi': 'hi',
    'mww': 'mww',
    'hu': 'hu',
    'sw': 'sw',
    'tlh': 'tlh',
    'lv': 'lv',
    'lt': 'lt',
    'ms': 'ms',
    'mt': 'mt',
    'no': 'no',
    'fa': 'fa',
    'pl': 'pl',
    'otq': 'otq',
    'ro': 'ro',
    'ru': 'ru',
    'sr-Cyrl': 'sr-Cyrl',
    'sr-Latn': 'sr-Latn',
    'sk': 'sk',
    'sl': 'sl',
    'sv': 'sv',
    'ty': 'ty',
    'th': 'th',
    'to': 'to',
    'tr': 'tr',
    'uk': 'uk',
    'ur': 'ur',
    'cy': 'cy',
    'yua': 'yua',
    'yue': 'yue'
  };

  const {sourceLanguage, targetLanguage} = getTranslationProviderLanguages(message);
  const normalizedSource = normalizeChineseLanguageCode(sourceLanguage);
  const normalizedTarget = normalizeChineseLanguageCode(targetLanguage);
  const fromLang = Object.hasOwn(langMap, normalizedSource) ? langMap[normalizedSource] : sourceLanguage;
  const toLang = Object.hasOwn(langMap, normalizedTarget) ? langMap[normalizedTarget] : targetLanguage;

  const sign = generateSign(appKey, query, salt, curtime, appSecret);

  // 构建请求参数
  const params = new URLSearchParams({
    q: query,
    from: fromLang,
    to: toLang,
    appKey: appKey,
    salt: salt,
    sign: sign,
    signType: 'v3',
    curtime: curtime
  });

  const response = await runtimeFetch('https://openapi.youdao.com/api', {
    method: method.POST,
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: params.toString(),
    signal: message.abortSignal,
  });

  if (!response.ok) {
    cancelUnreadResponseBody(response);
    throw createHttpStatusError(response, '有道翻译请求失败');
  }

  const result = await readJsonResponse<YoudaoResponse>(response, '有道翻译返回的不是有效 JSON', message.abortSignal);

  // 处理错误码
  if (result?.errorCode !== '0') {
    const errorMeta: Record<string, {message: string; kind: 'authentication' | 'bad-request' | 'rate-limit' | 'provider'; retryable: boolean}> = {
      '101': {message: '缺少必填的参数', kind: 'bad-request', retryable: false},
      '102': {message: '不支持的语言类型', kind: 'bad-request', retryable: false},
      '103': {message: '翻译文本过长', kind: 'bad-request', retryable: false},
      '104': {message: '不支持的API类型', kind: 'bad-request', retryable: false},
      '105': {message: '不支持的签名类型', kind: 'bad-request', retryable: false},
      '106': {message: '不支持的响应类型', kind: 'bad-request', retryable: false},
      '107': {message: '不支持的传输加密类型', kind: 'bad-request', retryable: false},
      '108': {message: 'appKey无效', kind: 'authentication', retryable: false},
      '109': {message: 'batchLog格式不正确', kind: 'bad-request', retryable: false},
      '110': {message: '无相关服务的有效实例', kind: 'bad-request', retryable: false},
      '111': {message: '开发者账号无效', kind: 'authentication', retryable: false},
      '113': {message: 'q不能为空', kind: 'bad-request', retryable: false},
      '201': {message: '解密失败', kind: 'provider', retryable: true},
      '202': {message: '签名检验失败', kind: 'authentication', retryable: false},
      '203': {message: '访问IP地址不在可访问IP列表', kind: 'authentication', retryable: false},
      '301': {message: '辞典查询失败', kind: 'provider', retryable: true},
      '302': {message: '翻译查询失败', kind: 'provider', retryable: true},
      '303': {message: '服务端的其它异常', kind: 'provider', retryable: true},
      '401': {message: '账户已经欠费', kind: 'authentication', retryable: false},
      '411': {message: '访问频率受限', kind: 'rate-limit', retryable: true},
      '412': {message: '长请求过于频繁', kind: 'rate-limit', retryable: true},
    };

    const code = typeof result?.errorCode === 'string' ? result.errorCode : '';
    const info = Object.hasOwn(errorMeta, code) ? errorMeta[code]! : undefined;
    throw Object.assign(new Error(`有道翻译API错误: ${info?.message ?? '未知错误'}`), {
      kind: info?.kind ?? 'provider',
      retryable: info?.retryable ?? true,
      ...(code ? {code} : {}),
    });
  }

  // 返回翻译结果
  if (Array.isArray(result.translation) && result.translation.length > 0
      && result.translation.every(item => typeof item === 'string')) {
    return result.translation.join(' ');
  } else {
    throw new Error('翻译结果为空');
  }

}

export default youdao;
