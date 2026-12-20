#!/usr/bin/env node
/**
 * @file scripts/monitoring/canary-check.mjs
 * 文件职责：执行 FluentRead 免费翻译服务健康探活、官方站点适配规则目录/夹具契约检查与实站漂移监测，输出结构化 JSON/Markdown 报告并支持去重 GitHub Issue 告警。
 * 主要内容：
 * - 无密钥免费翻译端点契约探活（Microsoft Edge、Google translate_a/t、MyMemory、Wikimedia MinT、Lara、Volcengine），支持可注入 fetch 与超时控制；
 * - 校验官方站点适配目录（established.json、websites.json、profiles.json）的架构、核心站规则覆盖、全部 CSS 选择器语法及 core-sites 离线 HTML 夹具契约；
 * - 实站模式探测核心站点结构漂移，严格区分反爬/验证码/登录墙（blocked）、限流/网络/超时（degraded）与真实契约退化（failed），绝不尝试绕过反爬或验证码；
 * - 生成 JSON/Markdown 报告与去重 GitHub 告警 Issue（通过无 shell 的 gh spawnSync 复用稳定 marker 更新已有打开 Issue，支持 --dry-run 与凭据脱敏）。
 * 模块边界：独立运维监控脚本，不修改仓库业务代码或用户配置，不依赖外部密钥或付费接口。
 */

import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const DEFAULT_ROOT_DIR = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 128 * 1024;

export const CANARY_ISSUE_MARKER = '<!-- fluentread-live-canary-alert -->';
export const CANARY_ISSUE_LABEL = 'canary-alert';
export const CORE_CATALOG_RULE_IDS = Object.freeze(['x', 'youtube', 'bilibili', 'github', 'arxiv']);

const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/u;
const ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}$/u;
const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/u;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SELECTOR_ARRAY_KEYS = ['protect', 'exclude', 'watchIgnore', 'forceTranslate', 'omit', 'literalLabels', 'literalTokens'];
const VALID_MODES = new Set(['offline', 'live']);
const SAMPLE_TEXT = 'Hello world';

const ANTI_BOT_BODY_PATTERNS = [
  /cf-browser-verification/iu,
  /challenges\.cloudflare\.com/iu,
  /cdn-cgi\/challenge-platform/iu,
  /<title[^>]*>\s*Just a moment\.\.\.\s*<\/title>/iu,
  /verify you are human/iu,
  /are you a robot/iu,
  /g-recaptcha/iu,
  /www\.google\.com\/recaptcha/iu,
  /unusual traffic from your computer network/iu,
  /h-captcha|hcaptcha\.com/iu,
  /px-captcha|perimeterx/iu,
  /datadome/iu,
  /enable javascript and cookies to continue/iu,
  /\/sorry\/index/iu,
];

const LOGIN_WALL_PATTERNS = [
  /<title[^>]*>\s*(?:Log in|Sign in)\s*(?:to|\/)\s*(?:X|Twitter)/iu,
  /Sign in to X/iu,
  /Log in to continue/iu,
];

/**
 * 脱敏常见令牌、密钥与敏感查询参数，防止报告或 Issue 泄漏凭据。
 */
export function redactSecrets(input) {
  if (typeof input !== 'string' || !input) return '';
  return input
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, '$1[REDACTED]')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/gu, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/gu, '[REDACTED_GH_PAT]')
    .replace(/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/gu, '[REDACTED_API_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/gu, '[REDACTED_GOOGLE_KEY]')
    .replace(/([?&](?:token|key|api_key|apikey|secret|auth|access_token)=)[^&#\s]+/giu, '$1[REDACTED]');
}

function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) ?? '');
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return String(value ?? '');
  }
  return '';
}

/**
 * 识别反爬、WAF 挑战、CAPTCHA 或登录墙；绝不尝试绕过，仅做干净分类。
 */
export function classifyAntiBotResponse({status = 0, headers = null, body = '', url = ''} = {}) {
  const cfMitigated = getHeader(headers, 'cf-mitigated').toLowerCase();
  const wafAction = getHeader(headers, 'x-amzn-waf-action').toLowerCase();
  const server = getHeader(headers, 'server').toLowerCase();
  const sample = typeof body === 'string' ? body.slice(0, 16_384) : '';
  const targetUrl = typeof url === 'string' ? url : '';

  if (status === 451) {
    return {blocked: true, reason: 'legal_or_geo_block', detail: 'HTTP 451 unavailable for legal/regional reasons'};
  }
  if (cfMitigated.includes('challenge')) {
    return {blocked: true, reason: 'anti_bot_challenge', detail: 'Cloudflare challenge header detected'};
  }
  if (wafAction.includes('captcha') || wafAction.includes('challenge')) {
    return {blocked: true, reason: 'anti_bot_challenge', detail: `WAF challenge header detected (${wafAction})`};
  }
  if (/\/sorry\/|\/cdn-cgi\/challenge-platform|\/captcha\b/iu.test(targetUrl)) {
    return {blocked: true, reason: 'anti_bot_challenge', detail: 'Redirected to anti-bot/CAPTCHA challenge URL'};
  }
  for (const pattern of ANTI_BOT_BODY_PATTERNS) {
    if (pattern.test(sample)) {
      return {blocked: true, reason: 'anti_bot_challenge', detail: 'Anti-bot or CAPTCHA challenge page detected'};
    }
  }
  if ((status === 403 || status === 503) && server.includes('cloudflare')) {
    return {blocked: true, reason: 'anti_bot_challenge', detail: `Cloudflare HTTP ${status} block`};
  }
  for (const pattern of LOGIN_WALL_PATTERNS) {
    if (pattern.test(sample)) {
      return {blocked: true, reason: 'login_wall', detail: 'Site requires sign-in wall'};
    }
  }
  return {blocked: false, reason: null, detail: null};
}

function hasBalancedDelimiters(selector) {
  let paren = 0;
  let bracket = 0;
  let quote = null;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      paren += 1;
    } else if (ch === ')') {
      paren -= 1;
      if (paren < 0) return false;
    } else if (ch === '[') {
      bracket += 1;
    } else if (ch === ']') {
      bracket -= 1;
      if (bracket < 0) return false;
    }
  }
  return quote === null && paren === 0 && bracket === 0;
}

/**
 * 校验 CSS 选择器语法：结合基础结构检查与 linkedom DOM 匹配编译校验。
 */
export function validateCssSelector(selector, probeElement = null) {
  if (typeof selector !== 'string') {
    return {valid: false, error: 'Selector must be a string'};
  }
  const trimmed = selector.trim();
  if (!trimmed) {
    return {valid: false, error: 'Selector must not be empty'};
  }
  if (trimmed.length > 1024) {
    return {valid: false, error: 'Selector exceeds 1024 characters'};
  }
  if (/[\u0000-\u001f\u007f]/u.test(trimmed)) {
    return {valid: false, error: 'Selector contains control characters'};
  }
  if (!hasBalancedDelimiters(trimmed)) {
    return {valid: false, error: 'Selector has unbalanced quotes, parentheses, or brackets'};
  }
  const withoutStrings = trimmed.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gu, '""');
  if (/\.\.|[>+~]\s*$|,\s*$|^\s*,/u.test(withoutStrings)) {
    return {valid: false, error: 'Selector contains malformed class or combinator syntax'};
  }
  if (probeElement && typeof probeElement.matches === 'function') {
    try {
      probeElement.matches(trimmed);
    } catch (error) {
      return {valid: false, error: error instanceof Error ? error.message : String(error)};
    }
  }
  return {valid: true, error: null};
}

async function loadLinkedom(override) {
  if (override !== undefined) return override;
  try {
    return await import('linkedom');
  } catch {
    return null;
  }
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function collectRecipeSelectors(recipe, prefix, out) {
  if (!recipe || typeof recipe !== 'object') return;
  for (const key of SELECTOR_ARRAY_KEYS) {
    if (Array.isArray(recipe[key])) {
      recipe[key].forEach((selector, index) => {
        out.push({path: `${prefix}.${key}[${index}]`, selector});
      });
    }
  }
  if (Array.isArray(recipe.content)) {
    recipe.content.forEach((entry, contentIndex) => {
      if (Array.isArray(entry?.css)) {
        entry.css.forEach((selector, cssIndex) => {
          out.push({path: `${prefix}.content[${contentIndex}].css[${cssIndex}]`, selector});
        });
      }
    });
  }
}

function extractRuleContentSelectors(rule, profiles) {
  const selectors = [];
  const profile = rule?.profile && profiles ? profiles[rule.profile] : null;
  for (const source of [profile, rule]) {
    if (!Array.isArray(source?.content)) continue;
    for (const entry of source.content) {
      if (Array.isArray(entry?.css)) selectors.push(...entry.css);
    }
  }
  return [...new Set(selectors)];
}

/**
 * 校验 FluentRead 官方站点适配目录（established / websites / profiles）及 core-sites 离线 HTML 夹具契约。
 */
export async function validateSiteCatalog({rootDir = DEFAULT_ROOT_DIR, linkedom} = {}) {
  const startedAt = Date.now();
  const issues = [];
  const catalogDir = path.join(rootDir, 'src/core/site-adaptation/catalog');
  const establishedPath = path.join(catalogDir, 'established.json');
  const websitesPath = path.join(catalogDir, 'websites.json');
  const profilesPath = path.join(catalogDir, 'profiles.json');
  const baselinePath = path.join(rootDir, 'scripts/site-translation/core-sites-baseline.json');

  let established = [];
  let websites = [];
  let profiles = {};
  try {
    established = readJsonFile(establishedPath);
    websites = readJsonFile(websitesPath);
    profiles = readJsonFile(profilesPath);
  } catch (error) {
    return {
      id: 'site-catalog',
      status: 'failed',
      reason: 'catalog_load_error',
      durationMs: Date.now() - startedAt,
      summary: `Failed to load site-adaptation catalog: ${error instanceof Error ? error.message : String(error)}`,
      metrics: {profiles: 0, establishedRules: 0, websiteRules: 0, totalRules: 0, totalSelectors: 0, invalidSelectors: 0},
      coreRules: {},
      fixtures: [],
      issues: [{path: 'catalog', message: error instanceof Error ? error.message : String(error)}],
    };
  }

  if (!Array.isArray(established)) issues.push({path: 'established.json', message: 'Expected JSON array'});
  if (!Array.isArray(websites)) issues.push({path: 'websites.json', message: 'Expected JSON array'});
  if (!profiles || typeof profiles !== 'object' || Array.isArray(profiles)) {
    issues.push({path: 'profiles.json', message: 'Expected JSON object'});
  }

  const domLib = await loadLinkedom(linkedom);
  const probeElement = domLib ? domLib.parseHTML('<!doctype html><html><body><div></div></body></html>').document.createElement('div') : null;

  const selectorsToCheck = [];
  const profileNames = profiles && typeof profiles === 'object' && !Array.isArray(profiles) ? Object.keys(profiles) : [];
  for (const name of profileNames) {
    if (!ID_PATTERN.test(name) || DANGEROUS_KEYS.has(name)) {
      issues.push({path: `profiles.${name}`, message: 'Invalid profile identifier'});
    }
    collectRecipeSelectors(profiles[name], `profiles.${name}`, selectorsToCheck);
  }

  const allRules = [
    ...(Array.isArray(established) ? established : []),
    ...(Array.isArray(websites) ? websites : []),
  ];
  const seenIds = new Map();
  const rulesById = new Map();

  for (let i = 0; i < allRules.length; i += 1) {
    const rule = allRules[i];
    const rulePath = `rules[${i}]`;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      issues.push({path: rulePath, message: 'Rule must be an object'});
      continue;
    }
    const id = typeof rule.id === 'string' ? rule.id.trim() : '';
    if (!id || !ID_PATTERN.test(id) || DANGEROUS_KEYS.has(id)) {
      issues.push({path: `${rulePath}.id`, message: `Invalid rule id: ${String(rule.id)}`});
    } else if (seenIds.has(id)) {
      issues.push({path: `${rulePath}.id`, message: `Duplicate rule id "${id}" (first seen at index ${seenIds.get(id)})`});
    } else {
      seenIds.set(id, i);
      rulesById.set(id, rule);
    }

    if (typeof rule.name !== 'string' || !rule.name.trim()) {
      issues.push({path: `${rulePath}.name`, message: 'Rule name must be a non-empty string'});
    }
    if (rule.mode !== undefined && rule.mode !== 'augment' && rule.mode !== 'focus') {
      issues.push({path: `${rulePath}.mode`, message: `Invalid mode "${String(rule.mode)}"`});
    }
    if (rule.profile !== undefined && !Object.hasOwn(profiles, rule.profile)) {
      issues.push({path: `${rulePath}.profile`, message: `Unknown profile "${String(rule.profile)}"`});
    }
    const hosts = rule.match?.hosts;
    if (!Array.isArray(hosts) || hosts.length === 0) {
      issues.push({path: `${rulePath}.match.hosts`, message: 'Rule must declare at least one host'});
    } else {
      hosts.forEach((host, hostIndex) => {
        if (typeof host !== 'string' || !host.trim()) {
          issues.push({path: `${rulePath}.match.hosts[${hostIndex}]`, message: 'Host must be a non-empty string'});
          return;
        }
        const normalized = host.trim().toLowerCase().replace(/\.$/u, '');
        const domain = normalized.startsWith('*.') ? normalized.slice(2) : normalized;
        if (!DOMAIN_PATTERN.test(domain)) {
          issues.push({path: `${rulePath}.match.hosts[${hostIndex}]`, message: `Invalid host pattern "${host}"`});
        }
      });
    }
    for (const pathKey of ['paths', 'excludePaths']) {
      if (rule.match?.[pathKey] !== undefined) {
        const patterns = rule.match[pathKey];
        if (!Array.isArray(patterns) || patterns.length === 0) {
          issues.push({path: `${rulePath}.match.${pathKey}`, message: `${pathKey} must be a non-empty array`});
        } else {
          patterns.forEach((pattern, pIndex) => {
            if (typeof pattern !== 'string' || !pattern.startsWith('/') || /[?#\\]/u.test(pattern)) {
              issues.push({path: `${rulePath}.match.${pathKey}[${pIndex}]`, message: `Invalid path pattern "${String(pattern)}"`});
            }
          });
        }
      }
    }
    const effectiveMode = rule.mode ?? (rule.profile ? profiles[rule.profile]?.mode : undefined);
    if (effectiveMode === 'focus' && extractRuleContentSelectors(rule, profiles).length === 0) {
      issues.push({path: `${rulePath}.content`, message: 'focus mode requires at least one content selector'});
    }
    collectRecipeSelectors(rule, `rules.${id || i}`, selectorsToCheck);
  }

  let invalidSelectors = 0;
  for (const item of selectorsToCheck) {
    const check = validateCssSelector(item.selector, probeElement);
    if (!check.valid) {
      invalidSelectors += 1;
      issues.push({path: item.path, message: `Invalid CSS selector "${item.selector}": ${check.error}`});
    }
  }

  const coreRules = {};
  for (const coreId of CORE_CATALOG_RULE_IDS) {
    const rule = rulesById.get(coreId);
    const present = Boolean(rule);
    const contentSelectors = present ? extractRuleContentSelectors(rule, profiles) : [];
    coreRules[coreId] = {
      present,
      hosts: rule?.match?.hosts ?? [],
      contentSelectorCount: contentSelectors.length,
    };
    if (!present) {
      issues.push({path: `coreRules.${coreId}`, message: `Missing required official core site rule "${coreId}"`});
    }
  }

  // 验证 core-sites-baseline.json 与离线核心站 HTML 夹具 DOM 契约。
  const fixtures = [];
  if (existsSync(baselinePath)) {
    try {
      const baseline = readJsonFile(baselinePath);
      const sites = Array.isArray(baseline?.sites) ? baseline.sites : [];
      for (const site of sites) {
        const fixtureAbs = path.join(rootDir, site.fixtureFile);
        if (!existsSync(fixtureAbs)) {
          fixtures.push({id: site.id, status: 'failed', reason: 'missing_fixture', missingRequired: [], missingProtected: []});
          issues.push({path: `fixtures.${site.id}`, message: `Missing fixture file: ${site.fixtureFile}`});
          continue;
        }
        if (!domLib) {
          fixtures.push({id: site.id, status: 'skipped', reason: 'dom_parser_unavailable', missingRequired: [], missingProtected: []});
          continue;
        }
        const html = readFileSync(fixtureAbs, 'utf8');
        const {document} = domLib.parseHTML(html);
        const missingRequired = (site.requiredSelectors ?? []).filter((sel) => {
          try {
            return !document.querySelector(sel);
          } catch {
            return true;
          }
        });
        const missingProtected = (site.protectedSelectors ?? []).filter((sel) => {
          try {
            return !document.querySelector(sel);
          } catch {
            return true;
          }
        });
        const catalogRule = rulesById.get(site.id);
        const catalogContentSelectors = catalogRule ? extractRuleContentSelectors(catalogRule, profiles) : [];
        let catalogMatchedCount = 0;
        for (const sel of catalogContentSelectors) {
          try {
            if (document.querySelector(sel)) catalogMatchedCount += 1;
          } catch {
            // 已由上方选择器校验统一记录。
          }
        }
        const fixtureOk = missingRequired.length === 0 && missingProtected.length === 0;
        if (!fixtureOk) {
          issues.push({
            path: `fixtures.${site.id}`,
            message: `Fixture DOM contract drift (missingRequired=${missingRequired.join(',') || 'none'}, missingProtected=${missingProtected.join(',') || 'none'})`,
          });
        }
        fixtures.push({
          id: site.id,
          fixtureFile: site.fixtureFile,
          status: fixtureOk ? 'ok' : 'failed',
          requiredChecked: (site.requiredSelectors ?? []).length,
          protectedChecked: (site.protectedSelectors ?? []).length,
          missingRequired,
          missingProtected,
          catalogContentMatches: catalogMatchedCount,
        });
      }
    } catch (error) {
      issues.push({path: 'fixtures.baseline', message: `Failed to parse core-sites-baseline.json: ${error instanceof Error ? error.message : String(error)}`});
    }
  }

  return {
    id: 'site-catalog',
    status: issues.length === 0 ? 'ok' : 'failed',
    reason: issues.length === 0 ? 'ok' : 'catalog_contract_failed',
    durationMs: Date.now() - startedAt,
    summary: issues.length === 0
      ? `Validated ${allRules.length} rules, ${profileNames.length} profiles, ${selectorsToCheck.length} selectors, ${fixtures.length} core fixtures`
      : `Found ${issues.length} catalog/fixture contract issue(s)`,
    metrics: {
      profiles: profileNames.length,
      establishedRules: Array.isArray(established) ? established.length : 0,
      websiteRules: Array.isArray(websites) ? websites.length : 0,
      totalRules: allRules.length,
      totalSelectors: selectorsToCheck.length,
      invalidSelectors,
      domValidator: domLib ? 'linkedom' : 'syntax-only',
    },
    coreRules,
    fixtures,
    issues,
  };
}

/**
 * FluentRead 免费/内置翻译服务探活定义（均无需 API Key）。
 */
export const DEFAULT_PROVIDER_PROBES = Object.freeze([
  {
    id: 'microsoft',
    name: 'Microsoft Edge Free Translate',
    sourceFile: 'src/providers/translation/microsoftTransport.ts',
    buildRequest(sample = SAMPLE_TEXT) {
      return {
        url: 'https://edge.microsoft.com/translate/translatetext?from=en&to=zh-Hans&isEnterpriseClient=false',
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify([sample]),
        },
      };
    },
    validatePayload(data) {
      if (!Array.isArray(data) || data.length !== 1) {
        return {ok: false, reason: 'malformed_payload', detail: 'Expected array of length 1'};
      }
      const text = data[0]?.translations?.[0]?.text;
      if (typeof text !== 'string' || !text.trim()) {
        return {ok: false, reason: 'malformed_payload', detail: 'Missing translations[0].text string'};
      }
      return {ok: true, translatedText: text.trim()};
    },
  },
  {
    id: 'google',
    name: 'Google Free Web Translate (translate_a/t)',
    sourceFile: 'src/providers/translation/google.ts',
    buildRequest(sample = SAMPLE_TEXT) {
      const params = new URLSearchParams({client: 'gtx', sl: 'en', tl: 'zh-CN', dt: 't'});
      const body = new URLSearchParams();
      body.append('q', sample);
      return {
        url: `https://translate.googleapis.com/translate_a/t?${params.toString()}`,
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            Accept: 'application/json',
          },
          body: body.toString(),
        },
      };
    },
    validatePayload(data) {
      if (!Array.isArray(data) || data.length !== 1) {
        return {ok: false, reason: 'malformed_payload', detail: 'Expected JSON array of length 1'};
      }
      const item = Array.isArray(data[0]) ? data[0][0] : data[0];
      if (typeof item !== 'string' || !item.trim()) {
        return {ok: false, reason: 'malformed_payload', detail: 'Missing translated text string at index 0'};
      }
      return {ok: true, translatedText: item.trim()};
    },
  },
  {
    id: 'mymemory',
    name: 'MyMemory Public Translate',
    sourceFile: 'src/providers/translation/mymemory.ts',
    buildRequest(sample = SAMPLE_TEXT) {
      const url = new URL('https://api.mymemory.translated.net/get');
      url.searchParams.set('q', sample);
      url.searchParams.set('langpair', 'en|zh-CN');
      return {
        url: url.toString(),
        init: {
          method: 'GET',
          headers: {Accept: 'application/json'},
        },
      };
    },
    validatePayload(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {ok: false, reason: 'malformed_payload', detail: 'Expected JSON object'};
      }
      if (data.quotaFinished === true) {
        return {ok: false, status: 'degraded', reason: 'quota_exhausted', detail: 'MyMemory anonymous quota exhausted'};
      }
      if (String(data.responseStatus) !== '200') {
        const numeric = Number(data.responseStatus);
        if (numeric === 429) {
          return {ok: false, status: 'degraded', reason: 'rate_limited', detail: 'MyMemory responseStatus=429'};
        }
        return {ok: false, reason: 'malformed_payload', detail: `Unexpected responseStatus=${String(data.responseStatus)}`};
      }
      const text = data.responseData?.translatedText;
      if (typeof text !== 'string' || !text.trim()) {
        return {ok: false, reason: 'malformed_payload', detail: 'Missing responseData.translatedText'};
      }
      return {ok: true, translatedText: text.trim()};
    },
  },
  {
    id: 'wikimediaMint',
    name: 'Wikimedia MinT Open Translate',
    sourceFile: 'src/providers/translation/free-public-web.ts',
    buildRequest(sample = SAMPLE_TEXT) {
      return {
        url: 'https://translate.wmcloud.org/api/translate',
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({content: sample, source_language: 'en', target_language: 'zh', format: 'text'}),
        },
      };
    },
    validatePayload(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {ok: false, reason: 'malformed_payload', detail: 'Expected JSON object'};
      }
      if (typeof data.translation !== 'string' || !data.translation.trim()) {
        return {ok: false, reason: 'malformed_payload', detail: 'Missing translation string'};
      }
      return {ok: true, translatedText: data.translation.trim()};
    },
  },
  {
    id: 'lara',
    name: 'Lara Official Free Web Translate',
    sourceFile: 'src/providers/translation/free-official-web.ts',
    buildRequest(sample = SAMPLE_TEXT) {
      return {
        url: 'https://webapi.laratranslate.com/translate/segmented',
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Lara-Client': 'Webapp',
          },
          body: JSON.stringify({
            q: sample,
            source: 'en',
            target: 'zh-CN',
            source_hint: '',
            style: 'faithful',
            content_type: 'text/plain',
            adapt_to: [],
            glossaries: [],
            instructions: [],
          }),
        },
      };
    },
    validatePayload(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {ok: false, reason: 'malformed_payload', detail: 'Expected JSON object'};
      }
      if (data.status === 429) {
        return {ok: false, status: 'degraded', reason: 'rate_limited', detail: 'Lara status=429'};
      }
      if (data.status !== 200) {
        return {ok: false, reason: 'malformed_payload', detail: `Unexpected Lara status=${String(data.status)}`};
      }
      const list = data.content?.translations;
      if (!Array.isArray(list) || list.length === 0 || list.some((entry) => typeof entry?.translation !== 'string' || !entry.translation.trim())) {
        return {ok: false, reason: 'malformed_payload', detail: 'Missing content.translations[].translation'};
      }
      return {ok: true, translatedText: list.map((entry) => entry.translation).join('').trim()};
    },
  },
  {
    id: 'volcengine',
    name: 'Volcengine Free Web Translate',
    sourceFile: 'src/providers/translation/free-web.ts',
    buildRequest(sample = SAMPLE_TEXT) {
      return {
        url: 'https://translate.volcengine.com/crx/translate/v1/',
        init: {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({source_language: 'en', target_language: 'zh', text: sample}),
        },
      };
    },
    validatePayload(data) {
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return {ok: false, reason: 'malformed_payload', detail: 'Expected JSON object'};
      }
      if (data.base_resp?.status_code !== 0) {
        return {ok: false, reason: 'malformed_payload', detail: `Unexpected base_resp.status_code=${String(data.base_resp?.status_code)}`};
      }
      if (typeof data.translation !== 'string' || !data.translation.trim()) {
        return {ok: false, reason: 'malformed_payload', detail: 'Missing translation string'};
      }
      return {ok: true, translatedText: data.translation.trim()};
    },
  },
]);

/**
 * 核心站点实站探测目标：区分服务端渲染（校验真实 DOM 选择器）与客户端 SPA 壳页（仅检可达性与反爬状态）。
 */
export const DEFAULT_SITE_TARGETS = Object.freeze([
  {
    id: 'github',
    name: 'GitHub',
    catalogRuleId: 'github',
    url: 'https://github.com/FluentRead/FluentRead',
    requiresJsHydration: false,
    expectedSelectors: ['.markdown-body', 'main'],
  },
  {
    id: 'arxiv',
    name: 'arXiv',
    catalogRuleId: 'arxiv',
    url: 'https://arxiv.org/abs/1706.03762',
    requiresJsHydration: false,
    expectedSelectors: ['blockquote.abstract', 'h1.title'],
  },
  {
    id: 'mdn',
    name: 'MDN Web Docs',
    catalogRuleId: 'mdn',
    url: 'https://developer.mozilla.org/en-US/docs/Web/HTML',
    requiresJsHydration: false,
    expectedSelectors: ['main p', 'main h1'],
  },
  {
    id: 'wikipedia',
    name: 'Wikipedia',
    catalogRuleId: 'wikipedia',
    url: 'https://en.wikipedia.org/wiki/Machine_translation',
    requiresJsHydration: false,
    expectedSelectors: ['.mw-parser-output p', '#firstHeading'],
  },
  {
    id: 'x',
    name: 'X / Twitter',
    catalogRuleId: 'x',
    url: 'https://x.com/NASA',
    requiresJsHydration: true,
    shellMarkers: ['react-root', 'twitter', 'x.com', '<html'],
  },
  {
    id: 'youtube',
    name: 'YouTube',
    catalogRuleId: 'youtube',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    requiresJsHydration: true,
    shellMarkers: ['ytInitialData', 'ytd-app', 'youtube'],
  },
  {
    id: 'bilibili',
    name: 'Bilibili',
    catalogRuleId: 'bilibili',
    url: 'https://www.bilibili.com/',
    requiresJsHydration: true,
    shellMarkers: ['bilibili', 'bili'],
  },
]);

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      ...init,
      signal: controller.signal,
    });
    const text = typeof response.text === 'function'
      ? (await response.text()).slice(0, MAX_BODY_BYTES)
      : '';
    return {response, text, timedOut: false};
  } catch (error) {
    if (timedOut || error?.name === 'AbortError') {
      const timeoutError = new Error(`Request timed out after ${timeoutMs}ms`);
      timeoutError.code = 'CANARY_TIMEOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测单个免费翻译服务契约。
 */
export async function probeTranslationProvider(probeDef, {fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, sampleText = SAMPLE_TEXT} = {}) {
  const startedAt = Date.now();
  const req = probeDef.buildRequest(sampleText);
  if (typeof fetchImpl !== 'function') {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'degraded',
      reason: 'transport_unavailable',
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      detail: 'No fetch implementation available',
      translatedSample: null,
    };
  }

  let response;
  let bodyText;
  try {
    ({response, text: bodyText} = await fetchWithTimeout(fetchImpl, req.url, req.init, timeoutMs));
  } catch (error) {
    const isTimeout = error?.code === 'CANARY_TIMEOUT' || error?.name === 'AbortError';
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'degraded',
      reason: isTimeout ? 'timeout' : 'network_error',
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      detail: redactSecrets(error instanceof Error ? error.message : String(error)),
      translatedSample: null,
    };
  }

  const httpStatus = Number(response.status ?? 0);
  const antiBot = classifyAntiBotResponse({
    status: httpStatus,
    headers: response.headers,
    body: bodyText,
    url: response.url || req.url,
  });
  if (antiBot.blocked) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'blocked',
      reason: antiBot.reason,
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: antiBot.detail,
      translatedSample: null,
    };
  }

  if (httpStatus === 429) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'degraded',
      reason: 'rate_limited',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: 'HTTP 429 rate limited by upstream provider',
      translatedSample: null,
    };
  }
  if (httpStatus >= 500 && httpStatus <= 599) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'degraded',
      reason: 'upstream_5xx',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `Upstream HTTP ${httpStatus}`,
      translatedSample: null,
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'degraded',
      reason: 'http_forbidden',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `Upstream HTTP ${httpStatus} access restriction`,
      translatedSample: null,
    };
  }
  if (!response.ok) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'failed',
      reason: 'endpoint_contract_error',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `Unexpected HTTP ${httpStatus} contract error`,
      translatedSample: null,
    };
  }

  // HTTP 200 但返回 HTML 页面通常为反爬或网关拦截。
  if (/^\s*(?:<!doctype\s+html|<html\b)/iu.test(bodyText)) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'blocked',
      reason: 'unexpected_html_gate',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: 'Expected JSON payload but received HTML response (possible anti-bot gate)',
      translatedSample: null,
    };
  }

  let payload;
  try {
    payload = JSON.parse(bodyText);
  } catch (error) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: 'failed',
      reason: 'malformed_payload',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `Invalid JSON response: ${error instanceof Error ? error.message : String(error)}`,
      translatedSample: null,
    };
  }

  const verdict = probeDef.validatePayload(payload);
  if (!verdict.ok) {
    return {
      id: probeDef.id,
      name: probeDef.name,
      kind: 'provider',
      status: verdict.status ?? 'failed',
      reason: verdict.reason ?? 'malformed_payload',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: verdict.detail ?? 'Payload contract validation failed',
      translatedSample: null,
    };
  }

  return {
    id: probeDef.id,
    name: probeDef.name,
    kind: 'provider',
    status: 'ok',
    reason: 'ok',
    httpStatus,
    latencyMs: Date.now() - startedAt,
    detail: 'Contract verified',
    translatedSample: verdict.translatedText.slice(0, 80),
  };
}

/**
 * 探测单个核心站点的实站可达性与 DOM/结构契约。
 */
export async function probeLiveSite(siteDef, {fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, linkedom} = {}) {
  const startedAt = Date.now();
  if (typeof fetchImpl !== 'function') {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'degraded',
      reason: 'transport_unavailable',
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      detail: 'No fetch implementation available',
      matchedSelectors: [],
      missingSelectors: siteDef.expectedSelectors ?? [],
    };
  }

  let response;
  let bodyText;
  try {
    ({response, text: bodyText} = await fetchWithTimeout(fetchImpl, siteDef.url, {
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'FluentRead-Canary-Monitor/1.0 (+https://github.com/FluentRead/FluentRead)',
      },
    }, timeoutMs));
  } catch (error) {
    const isTimeout = error?.code === 'CANARY_TIMEOUT' || error?.name === 'AbortError';
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'degraded',
      reason: isTimeout ? 'timeout' : 'network_error',
      httpStatus: null,
      latencyMs: Date.now() - startedAt,
      detail: redactSecrets(error instanceof Error ? error.message : String(error)),
      matchedSelectors: [],
      missingSelectors: siteDef.expectedSelectors ?? [],
    };
  }

  const httpStatus = Number(response.status ?? 0);
  const antiBot = classifyAntiBotResponse({
    status: httpStatus,
    headers: response.headers,
    body: bodyText,
    url: response.url || siteDef.url,
  });
  if (antiBot.blocked) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'blocked',
      reason: antiBot.reason,
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: antiBot.detail,
      matchedSelectors: [],
      missingSelectors: [],
    };
  }

  if (httpStatus === 429) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'degraded',
      reason: 'rate_limited',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: 'HTTP 429 rate limited',
      matchedSelectors: [],
      missingSelectors: [],
    };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'blocked',
      reason: 'http_forbidden',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `HTTP ${httpStatus} blocked by site edge`,
      matchedSelectors: [],
      missingSelectors: [],
    };
  }
  if (httpStatus >= 500 && httpStatus <= 599) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'degraded',
      reason: 'upstream_5xx',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `Upstream HTTP ${httpStatus}`,
      matchedSelectors: [],
      missingSelectors: [],
    };
  }
  if (!response.ok) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'failed',
      reason: 'http_not_found',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `Unexpected HTTP ${httpStatus} on probe URL`,
      matchedSelectors: [],
      missingSelectors: siteDef.expectedSelectors ?? [],
    };
  }

  if (siteDef.requiresJsHydration) {
    const markers = siteDef.shellMarkers ?? [];
    const lowerBody = bodyText.toLowerCase();
    const matchedMarkers = markers.filter((marker) => lowerBody.includes(marker.toLowerCase()));
    if (!bodyText.trim() || (markers.length > 0 && matchedMarkers.length === 0)) {
      return {
        id: siteDef.id,
        name: siteDef.name,
        kind: 'site',
        url: siteDef.url,
        status: 'degraded',
        reason: 'spa_shell_unexpected',
        httpStatus,
        latencyMs: Date.now() - startedAt,
        detail: 'SPA shell did not contain expected markers (non-fatal without JS runtime)',
        matchedSelectors: matchedMarkers,
        missingSelectors: [],
      };
    }
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'ok',
      reason: 'spa_shell_reachable',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `SPA shell reachable (${matchedMarkers.length}/${markers.length} shell markers)`,
      matchedSelectors: matchedMarkers,
      missingSelectors: [],
    };
  }

  const expectedSelectors = siteDef.expectedSelectors ?? [];
  const domLib = await loadLinkedom(linkedom);
  if (!domLib) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: bodyText.trim().length > 0 ? 'ok' : 'failed',
      reason: bodyText.trim().length > 0 ? 'http_reachable_no_dom' : 'empty_body',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: bodyText.trim().length > 0 ? 'HTTP 200 received (DOM parser unavailable)' : 'Empty HTML body',
      matchedSelectors: [],
      missingSelectors: [],
    };
  }

  const {document} = domLib.parseHTML(bodyText);
  const matchedSelectors = [];
  const missingSelectors = [];
  for (const selector of expectedSelectors) {
    try {
      if (document.querySelector(selector)) matchedSelectors.push(selector);
      else missingSelectors.push(selector);
    } catch {
      missingSelectors.push(selector);
    }
  }

  if (expectedSelectors.length > 0 && matchedSelectors.length === 0) {
    return {
      id: siteDef.id,
      name: siteDef.name,
      kind: 'site',
      url: siteDef.url,
      status: 'failed',
      reason: 'dom_drift',
      httpStatus,
      latencyMs: Date.now() - startedAt,
      detail: `None of expected selectors matched live HTML (${expectedSelectors.join(', ')})`,
      matchedSelectors,
      missingSelectors,
    };
  }

  return {
    id: siteDef.id,
    name: siteDef.name,
    kind: 'site',
    url: siteDef.url,
    status: 'ok',
    reason: 'ok',
    httpStatus,
    latencyMs: Date.now() - startedAt,
    detail: `Matched ${matchedSelectors.length}/${expectedSelectors.length} expected selectors`,
    matchedSelectors,
    missingSelectors,
  };
}

function resolveTargetSelection(targetsInput, providerDefs, siteDefs) {
  const tokens = (Array.isArray(targetsInput) ? targetsInput : String(targetsInput || 'all').split(','))
    .map((item) => item.trim())
    .filter(Boolean);
  if (tokens.length === 0 || tokens.includes('all')) {
    return {
      includeCatalog: true,
      providers: [...providerDefs],
      sites: [...siteDefs],
      unknown: [],
    };
  }
  const providerById = new Map(providerDefs.map((item) => [item.id, item]));
  const siteById = new Map(siteDefs.map((item) => [item.id, item]));
  let includeCatalog = false;
  const selectedProviders = new Map();
  const selectedSites = new Map();
  const unknown = [];

  for (const token of tokens) {
    if (token === 'catalog') {
      includeCatalog = true;
    } else if (token === 'providers') {
      for (const provider of providerDefs) selectedProviders.set(provider.id, provider);
    } else if (token === 'sites') {
      for (const site of siteDefs) selectedSites.set(site.id, site);
    } else if (providerById.has(token)) {
      selectedProviders.set(token, providerById.get(token));
    } else if (siteById.has(token)) {
      selectedSites.set(token, siteById.get(token));
    } else {
      unknown.push(token);
    }
  }
  return {
    includeCatalog,
    providers: [...selectedProviders.values()],
    sites: [...selectedSites.values()],
    unknown,
  };
}

function summarizeResults({catalog, providers, sites, strictDegraded = false}) {
  const items = [
    ...(catalog ? [catalog] : []),
    ...providers,
    ...sites,
  ];
  const counts = {total: items.length, ok: 0, degraded: 0, blocked: 0, failed: 0, skipped: 0};
  for (const item of items) {
    if (item.status in counts) counts[item.status] += 1;
  }
  const hasFailures = counts.failed > 0 || (strictDegraded && counts.degraded > 0);
  let overallStatus = 'ok';
  if (hasFailures) overallStatus = 'failed';
  else if (counts.degraded > 0) overallStatus = 'degraded';
  else if (counts.blocked > 0) overallStatus = 'blocked';
  return {overallStatus, ...counts, hasFailures};
}

/**
 * 运行完整金丝雀检查并返回结构化报告对象。
 */
export async function runCanaryChecks({
  mode = 'offline',
  targets = ['all'],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  strictDegraded = false,
  dryRun = false,
  rootDir = DEFAULT_ROOT_DIR,
  fetchImpl = globalThis.fetch,
  providerDefs = DEFAULT_PROVIDER_PROBES,
  siteDefs = DEFAULT_SITE_TARGETS,
  linkedom,
  now = () => new Date().toISOString(),
} = {}) {
  if (!VALID_MODES.has(mode)) {
    throw new Error(`Invalid mode "${mode}". Expected "offline" or "live".`);
  }
  const selection = resolveTargetSelection(targets, providerDefs, siteDefs);
  if (selection.unknown.length > 0) {
    throw new Error(`Unknown canary target(s): ${selection.unknown.join(', ')}`);
  }

  const catalog = selection.includeCatalog
    ? await validateSiteCatalog({rootDir, linkedom})
    : {
      id: 'site-catalog',
      status: 'skipped',
      reason: 'target_filtered',
      durationMs: 0,
      summary: 'Skipped by target filter',
      metrics: null,
      coreRules: {},
      fixtures: [],
      issues: [],
    };

  const providers = [];
  for (const providerDef of selection.providers) {
    if (mode === 'offline') {
      providers.push({
        id: providerDef.id,
        name: providerDef.name,
        kind: 'provider',
        status: 'skipped',
        reason: 'offline_mode',
        httpStatus: null,
        latencyMs: 0,
        detail: 'Skipped live HTTP probe in offline mode',
        translatedSample: null,
      });
    } else {
      providers.push(await probeTranslationProvider(providerDef, {fetchImpl, timeoutMs}));
    }
  }

  const sites = [];
  for (const siteDef of selection.sites) {
    if (mode === 'offline') {
      sites.push({
        id: siteDef.id,
        name: siteDef.name,
        kind: 'site',
        url: siteDef.url,
        status: 'skipped',
        reason: 'offline_mode',
        httpStatus: null,
        latencyMs: 0,
        detail: 'Skipped live HTTP probe in offline mode',
        matchedSelectors: [],
        missingSelectors: [],
      });
    } else {
      sites.push(await probeLiveSite(siteDef, {fetchImpl, timeoutMs, linkedom}));
    }
  }

  const summary = summarizeResults({catalog, providers, sites, strictDegraded});
  return {
    schemaVersion: 1,
    generatedAt: now(),
    mode,
    dryRun: Boolean(dryRun),
    strictDegraded: Boolean(strictDegraded),
    targets: Array.isArray(targets) ? targets : [String(targets)],
    summary,
    catalog,
    providers,
    sites,
  };
}

function statusBadge(status) {
  switch (status) {
    case 'ok': return '✅ ok';
    case 'failed': return '❌ failed';
    case 'degraded': return '⚠️ degraded';
    case 'blocked': return '🛡️ blocked';
    case 'skipped': return '⏭️ skipped';
    default: return String(status);
  }
}

function escapeMarkdownCell(value) {
  return redactSecrets(String(value ?? '')).replaceAll('|', '\\|').replaceAll(/\r?\n/gu, ' ');
}

/**
 * 渲染适合 GitHub Step Summary 与归档文件的 Markdown 报告。
 */
export function formatCanaryMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# FluentRead Live Canary Monitor Report',
    '',
    `- **Generated at**: \`${report.generatedAt}\``,
    `- **Mode**: \`${report.mode}\`${report.dryRun ? ' (dry-run)' : ''}`,
    `- **Overall status**: ${statusBadge(s.overallStatus)}`,
    `- **Counts**: ok=${s.ok}, degraded=${s.degraded}, blocked=${s.blocked}, failed=${s.failed}, skipped=${s.skipped} (total=${s.total})`,
    '',
    '## Site Adaptation Catalog & Fixtures',
    '',
    `- **Status**: ${statusBadge(report.catalog.status)} — ${escapeMarkdownCell(report.catalog.summary)}`,
  ];

  if (report.catalog.metrics) {
    const m = report.catalog.metrics;
    lines.push(`- **Metrics**: ${m.totalRules} rules (${m.establishedRules} established + ${m.websiteRules} websites), ${m.profiles} profiles, ${m.totalSelectors} CSS selectors (${m.invalidSelectors} invalid, validator=${m.domValidator})`);
  }
  if (Array.isArray(report.catalog.fixtures) && report.catalog.fixtures.length > 0) {
    lines.push('', '| Core Fixture | Status | Required | Protected | Catalog Matches |', '| --- | --- | ---: | ---: | ---: |');
    for (const fix of report.catalog.fixtures) {
      lines.push(`| \`${escapeMarkdownCell(fix.id)}\` | ${statusBadge(fix.status)} | ${fix.requiredChecked ?? 0} | ${fix.protectedChecked ?? 0} | ${fix.catalogContentMatches ?? 0} |`);
    }
  }
  if (Array.isArray(report.catalog.issues) && report.catalog.issues.length > 0) {
    lines.push('', '### Catalog Issues', '');
    for (const item of report.catalog.issues.slice(0, 25)) {
      lines.push(`- \`${escapeMarkdownCell(item.path)}\`: ${escapeMarkdownCell(item.message)}`);
    }
  }

  lines.push('', '## Free Translation Provider Probes', '');
  if (report.providers.length === 0) {
    lines.push('_No translation provider probes selected._');
  } else {
    lines.push('| Provider | Status | Reason | HTTP | Latency | Detail |', '| --- | --- | --- | ---: | ---: | --- |');
    for (const p of report.providers) {
      lines.push(`| \`${escapeMarkdownCell(p.id)}\` | ${statusBadge(p.status)} | \`${escapeMarkdownCell(p.reason)}\` | ${p.httpStatus ?? '-'} | ${p.latencyMs}ms | ${escapeMarkdownCell(p.detail)} |`);
    }
  }

  lines.push('', '## Live Site Structural Probes', '');
  if (report.sites.length === 0) {
    lines.push('_No live site probes selected._');
  } else {
    lines.push('| Site | Status | Reason | HTTP | Latency | Detail |', '| --- | --- | --- | ---: | ---: | --- |');
    for (const site of report.sites) {
      lines.push(`| \`${escapeMarkdownCell(site.id)}\` | ${statusBadge(site.status)} | \`${escapeMarkdownCell(site.reason)}\` | ${site.httpStatus ?? '-'} | ${site.latencyMs}ms | ${escapeMarkdownCell(site.detail)} |`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function formatCanaryIssueTitle(report) {
  const failedIds = [
    ...(report.catalog?.status === 'failed' ? ['site-catalog'] : []),
    ...report.providers.filter((p) => p.status === 'failed').map((p) => p.id),
    ...report.sites.filter((s) => s.status === 'failed').map((s) => s.id),
  ];
  const suffix = failedIds.length > 0 ? `: ${failedIds.slice(0, 5).join(', ')}` : '';
  return `[Canary Alert] Live site / provider contract regression${suffix}`;
}

export function formatCanaryIssueBody(report, {marker = CANARY_ISSUE_MARKER, runUrl = ''} = {}) {
  const lines = [
    marker,
    '',
    'Automated canary monitoring detected one or more contract regressions.',
    '',
  ];
  if (runUrl) {
    lines.push(`- **Workflow run**: ${redactSecrets(runUrl)}`, '');
  }
  lines.push(formatCanaryMarkdown(report).trim(), '', '---', '_This issue is deduplicated automatically by `scripts/monitoring/canary-check.mjs`._', '');
  return lines.join('\n');
}

function defaultRunGh(args, {env = process.env} = {}) {
  return spawnSync('gh', args, {
    env: {...env, GH_PROMPT_DISABLED: '1'},
    encoding: 'utf8',
    shell: false,
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
}

function formatRunUrl(env) {
  if (env?.GITHUB_SERVER_URL && env?.GITHUB_REPOSITORY && env?.GITHUB_RUN_ID) {
    return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  }
  return '';
}

/**
 * 去重 GitHub 告警 Issue 同步：存在带 marker 的 open issue 时原地更新并评论，不重复刷屏；恢复时可自动关闭。
 */
export function syncCanaryAlertIssue(report, {
  dryRun = false,
  repository = process.env.GITHUB_REPOSITORY,
  label = CANARY_ISSUE_LABEL,
  marker = CANARY_ISSUE_MARKER,
  autoCloseResolved = true,
  runGh = defaultRunGh,
  env = process.env,
} = {}) {
  const hasFailures = Boolean(report?.summary?.hasFailures);
  const runUrl = formatRunUrl(env);
  const title = formatCanaryIssueTitle(report);
  const body = formatCanaryIssueBody(report, {marker, runUrl});

  if (dryRun) {
    return {
      action: 'dry-run',
      hasFailures,
      wouldDo: hasFailures ? 'create-or-update-issue' : 'noop-or-close-resolved',
      repository: repository || null,
      title,
      body,
    };
  }

  if (typeof repository !== 'string' || !REPO_PATTERN.test(repository)) {
    throw new Error(`Invalid or missing repository for --report-issue: "${String(repository ?? '')}"`);
  }

  const listResult = runGh([
    'issue', 'list',
    '--repo', repository,
    '--state', 'open',
    '--limit', '50',
    '--json', 'number,title,body,url',
  ], {env});
  if (!listResult || listResult.error || listResult.status !== 0) {
    throw new Error(`gh issue list failed: ${redactSecrets(listResult?.stderr || listResult?.error?.message || 'unknown error')}`);
  }
  const openIssues = JSON.parse(String(listResult.stdout || '[]'));
  if (!Array.isArray(openIssues)) {
    throw new Error('gh issue list returned non-array JSON');
  }
  const existing = openIssues.find((issue) => typeof issue?.body === 'string' && issue.body.includes(marker)) ?? null;

  if (!hasFailures) {
    if (existing && autoCloseResolved) {
      const recoveryMsg = [
        `Canary run at \`${report.generatedAt}\` passed with 0 failures (status=\`${report.summary.overallStatus}\`).`,
        ...(runUrl ? [`Run: ${redactSecrets(runUrl)}`] : []),
        'Closing this deduplicated alert issue automatically.',
      ].join('\n\n');
      const closeRes = runGh([
        'issue', 'close', String(existing.number),
        '--repo', repository,
        '--comment', recoveryMsg,
      ], {env});
      if (!closeRes || closeRes.error || closeRes.status !== 0) {
        throw new Error(`gh issue close failed: ${redactSecrets(closeRes?.stderr || closeRes?.error?.message || 'unknown error')}`);
      }
      return {action: 'closed', issueNumber: existing.number, url: existing.url ?? null};
    }
    return {action: 'noop', reason: 'no_failures', issueNumber: existing?.number ?? null};
  }

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'fluentread-canary-'));
  try {
    const bodyFile = path.join(tempDir, 'issue-body.md');
    writeFileSync(bodyFile, body, 'utf8');

    if (existing) {
      const editRes = runGh([
        'issue', 'edit', String(existing.number),
        '--repo', repository,
        '--title', title,
        '--body-file', bodyFile,
      ], {env});
      if (!editRes || editRes.error || editRes.status !== 0) {
        throw new Error(`gh issue edit failed: ${redactSecrets(editRes?.stderr || editRes?.error?.message || 'unknown error')}`);
      }

      const commentFile = path.join(tempDir, 'issue-comment.md');
      const commentBody = [
        `Canary regression still active at \`${report.generatedAt}\` (failed=${report.summary.failed}, degraded=${report.summary.degraded}, blocked=${report.summary.blocked}).`,
        ...(runUrl ? [`Workflow run: ${redactSecrets(runUrl)}`] : []),
      ].join('\n\n');
      writeFileSync(commentFile, `${commentBody}\n`, 'utf8');
      const commentRes = runGh([
        'issue', 'comment', String(existing.number),
        '--repo', repository,
        '--body-file', commentFile,
      ], {env});
      if (!commentRes || commentRes.error || commentRes.status !== 0) {
        throw new Error(`gh issue comment failed: ${redactSecrets(commentRes?.stderr || commentRes?.error?.message || 'unknown error')}`);
      }
      return {action: 'updated', issueNumber: existing.number, url: existing.url ?? null};
    }

    const createArgs = [
      'issue', 'create',
      '--repo', repository,
      '--title', title,
      '--body-file', bodyFile,
    ];
    let createRes = label
      ? runGh([...createArgs, '--label', label], {env})
      : runGh(createArgs, {env});
    if (label && createRes && createRes.status !== 0 && /label/iu.test(String(createRes.stderr || ''))) {
      createRes = runGh(createArgs, {env});
    }
    if (!createRes || createRes.error || createRes.status !== 0) {
      throw new Error(`gh issue create failed: ${redactSecrets(createRes?.stderr || createRes?.error?.message || 'unknown error')}`);
    }
    return {action: 'created', url: String(createRes.stdout || '').trim() || null};
  } finally {
    rmSync(tempDir, {recursive: true, force: true});
  }
}

export function writeCanaryReports(report, outDir) {
  const resolved = path.resolve(outDir);
  mkdirSync(resolved, {recursive: true});
  const jsonPath = path.join(resolved, 'canary-report.json');
  const mdPath = path.join(resolved, 'canary-report.md');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(mdPath, formatCanaryMarkdown(report), 'utf8');
  return {jsonPath, mdPath};
}

export function parseCanaryArgs(argv) {
  const options = {
    mode: 'offline',
    targets: ['all'],
    outDir: null,
    fromReport: null,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    reportIssue: false,
    repo: null,
    strictDegraded: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    if (arg === '--dry-run') {
      options.dryRun = true;
      continue;
    }
    if (arg === '--report-issue') {
      options.reportIssue = true;
      continue;
    }
    if (arg === '--strict-degraded') {
      options.strictDegraded = true;
      continue;
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (['--mode', '--targets', '--out-dir', '--from-report', '--timeout-ms', '--repo'].includes(arg)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      if (arg === '--mode') {
        if (!VALID_MODES.has(value)) {
          throw new Error(`Invalid --mode "${value}". Expected "offline" or "live".`);
        }
        options.mode = value;
      } else if (arg === '--targets') {
        options.targets = value.split(',').map((item) => item.trim()).filter(Boolean);
      } else if (arg === '--out-dir') {
        options.outDir = value;
      } else if (arg === '--from-report') {
        options.fromReport = value;
      } else if (arg === '--timeout-ms') {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 60_000) {
          throw new Error(`Invalid --timeout-ms "${value}". Expected number in (0, 60000].`);
        }
        options.timeoutMs = parsed;
      } else if (arg === '--repo') {
        options.repo = value;
      }
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

export function formatHelpText() {
  return [
    'Usage: node scripts/monitoring/canary-check.mjs [options]',
    '',
    'Options:',
    '  --mode <offline|live>     Execution mode (default: offline)',
    '  --targets <csv>           Targets: all, catalog, providers, sites, or specific IDs',
    '  --out-dir <dir>           Write canary-report.json and canary-report.md to directory',
    '  --from-report <file>      Reuse an existing canary-report.json (e.g. for --report-issue)',
    '  --timeout-ms <ms>         Per-probe HTTP timeout in ms (default: 8000)',
    '  --report-issue            Create/update deduplicated GitHub alert issue on failures',
    '  --repo <owner/repo>       GitHub repository override (default: GITHUB_REPOSITORY)',
    '  --strict-degraded         Treat degraded probes as failing exit status',
    '  --dry-run                 Skip side effects such as GitHub issue creation/updates',
    '  --json                    Print JSON report to stdout',
    '  --help, -h                Show this help message',
    '',
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const options = parseCanaryArgs(argv);
  if (options.help) {
    process.stdout.write(formatHelpText());
    return {exitCode: 0, report: null};
  }

  let report;
  if (options.fromReport) {
    report = JSON.parse(readFileSync(path.resolve(options.fromReport), 'utf8'));
  } else {
    report = await runCanaryChecks({
      mode: options.mode,
      targets: options.targets,
      timeoutMs: options.timeoutMs,
      strictDegraded: options.strictDegraded,
      dryRun: options.dryRun,
      rootDir: deps.rootDir ?? DEFAULT_ROOT_DIR,
      fetchImpl: deps.fetchImpl ?? globalThis.fetch,
      linkedom: deps.linkedom,
    });
  }

  if (options.outDir) {
    writeCanaryReports(report, options.outDir);
  }

  if (options.reportIssue) {
    report.issueSync = syncCanaryAlertIssue(report, {
      dryRun: options.dryRun,
      repository: options.repo ?? (deps.env ?? process.env).GITHUB_REPOSITORY,
      runGh: deps.runGh ?? defaultRunGh,
      env: deps.env ?? process.env,
    });
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatCanaryMarkdown(report));
  }

  const exitCode = report.summary?.hasFailures && !options.fromReport ? 1 : 0;
  return {exitCode, report};
}

const isDirectEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectEntry) {
  runCli().then(({exitCode}) => {
    process.exitCode = exitCode;
  }).catch((error) => {
    process.stderr.write(`[canary-check] ${redactSecrets(error instanceof Error ? error.message : String(error))}\n`);
    process.exitCode = 1;
  });
}
