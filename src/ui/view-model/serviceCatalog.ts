/**
 * @file src/ui/view-model/serviceCatalog.ts
 * 本地服务入口：Rapid-MLX 指向官方安装与运行文档，复用现有服务目录和搜索机制。
 * 启用边界：只把 machine/cloud/ai 标记视为目录标题；关闭的真实服务保留在原分组，供目录重新启用。
 * 文件职责：为服务与模型选择界面提供无框架的视图模型转换，把扁平配置选项整理成可搜索、可分层和可稳定展示的数据。
 * 主要内容：定义服务目录分组与官方网站入口，提供云服务厂商的免费额度与开通指引，安全派生自定义服务站点，按服务与模型关键词搜索，并把选择面板的服务拆成按使用意图排序的常用区与更多区。
 * 模块边界：这些函数不读取 Vue 状态、不修改 Config，也不判断平台能力或发起连接测试；原始目录由 core/config 提供，Popup/Options 等调用方负责交互与渲染。
 */
import { resolveConfiguredModel, services } from '@/src/core/config/catalog'
import { isCustomOpenAIProviderId } from '@/src/core/config/customOpenAI'
import { isCustomScriptProviderId } from '@/src/core/config/customScriptProvider'
import { isCompositeTranslationProviderId } from '@/src/core/config/compositeTranslation'

export interface ServiceWebsite {
  url: string
  kind: 'website' | 'documentation'
}

const serviceGuide = 'https://read.thinkstu.com/config/translation-engines'

// 这里只保存供人操作的官网/控制台，不使用翻译 API endpoint 或推广链接。
const serviceWebsites = {
  microsoft: 'https://www.bing.com/translator',
  freeTranslation: serviceGuide,
  bilibili: 'https://github.com/bilibili/Index-Translate',
  myMemory: 'https://mymemory.translated.net/doc/spec.php',
  deepL: 'https://www.deepl.com/en/products/api',
  deeplx: 'https://deeplx.owo.network/',
  google: 'https://translate.google.com/',
  xiaoniu: 'https://niutrans.com/',
  youdao: 'https://ai.youdao.com/',
  tencent: 'https://console.cloud.tencent.com/tmt',
  googleCloudTranslation: 'https://console.cloud.google.com/apis/library/translate.googleapis.com',
  azureTranslator: 'https://portal.azure.com/',
  aliyunTranslation: 'https://mt.console.aliyun.com/',
  baiduTranslation: 'https://fanyi-api.baidu.com/',
  volcTranslation: 'https://console.volcengine.com/translate',
  chromeTranslator: 'https://developer.chrome.com/docs/ai/translator-api',
  localTranslation: serviceGuide,
  openai: 'https://platform.openai.com/',
  chatgptPlan: 'https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt',
  azureOpenai: 'https://ai.azure.com/',
  gemini: 'https://aistudio.google.com/',
  yiyan: 'https://console.bce.baidu.com/qianfan/',
  tongyi: 'https://bailian.console.aliyun.com/',
  zhipu: 'https://bigmodel.cn/',
  moonshot: 'https://platform.kimi.com/',
  claude: 'https://platform.claude.com/',
  custom: serviceGuide,
  infini: 'https://cloud.infini-ai.com/',
  baichuan: 'https://platform.baichuan-ai.com/',
  lingyi: 'https://platform.lingyiwanwu.com/',
  deepseek: 'https://platform.deepseek.com/',
  minimax: 'https://platform.minimaxi.com/',
  mimo: 'https://platform.xiaomimimo.com/',
  jieyue: 'https://platform.stepfun.com/',
  groq: 'https://console.groq.com/',
  huanYuan: 'https://console.cloud.tencent.com/tokenhub/',
  huanYuanTranslation: 'https://console.cloud.tencent.com/hunyuan',
  doubao: 'https://console.volcengine.com/ark/',
  siliconCloud: 'https://cloud.siliconflow.cn/',
  openrouter: 'https://openrouter.ai/',
  grok: 'https://console.x.ai/',
  newapi: 'https://docs.newapi.pro/',
  ollama: 'https://ollama.com/',
  rapidmlx: 'https://rapidmlx.com',
  mistral: 'https://console.mistral.ai/',
  cohere: 'https://dashboard.cohere.com/',
  togetherai: 'https://api.together.ai/',
  fireworks: 'https://app.fireworks.ai/',
  cerebras: 'https://cloud.cerebras.ai/',
  deepinfra: 'https://deepinfra.com/dash',
  perplexity: 'https://www.perplexity.ai/account/api',
  runcrate: 'https://www.runcrate.ai/dashboard/api-keys',
  cloudgpu: 'https://cloudgpu.app/api/console',
  cheaperinference: 'https://cheaperinference.com',
  cheapaimodel: 'https://console.cheapaimodel.ai/keys',
  opencodeZen: 'https://opencode.ai/console',
  opencodeGo: 'https://opencode.ai/docs/console/go/',
  commandcode: 'https://commandcode.ai/docs/provider',
  opendesign: 'https://open-design.ai/',
} satisfies Record<keyof typeof services, string>

/**
 * 云服务厂商的开通指引。这些服务都要先在控制台开通产品、再签发密钥，
 * 目录里只给一个官网链接不足以让人走完整个流程，所以把额度、步骤和
 * 控制台入口一起交给设置页展示。
 */
export interface ServiceCredentialGuide {
  /** 官方公布的免费额度，用于帮助用户判断是否够用。 */
  freeQuota: string
  /** 申请密钥的控制台地址。 */
  consoleUrl: string
  /** 控制台按钮文案。 */
  consoleLabel: string
  /** 官方文档或计费说明地址。 */
  docsUrl: string
  /** 文档按钮文案。 */
  docsLabel: string
  /** 从零到可用的最小步骤，按顺序展示。 */
  steps: readonly string[]
}

const serviceCredentialGuides: Record<string, ServiceCredentialGuide> = {
  [services.tencent]: {
    freeQuota: '每月 500 万字符免费额度',
    consoleUrl: 'https://console.cloud.tencent.com/tmt',
    consoleLabel: '前往腾讯云控制台',
    docsUrl: 'https://cloud.tencent.com/document/product/551/35017',
    docsLabel: '额度与计费',
    steps: [
      '在腾讯云控制台开通「机器翻译 TMT」',
      '在访问管理中新建 API 密钥，复制 SecretId 与 SecretKey',
      '把两段密钥填入下方，再点连接测试',
    ],
  },
  [services.googleCloudTranslation]: {
    freeQuota: '每月 50 万字符免费额度（结算账号内）',
    consoleUrl: 'https://console.cloud.google.com/apis/library/translate.googleapis.com',
    consoleLabel: '前往 Google Cloud 控制台',
    docsUrl: 'https://cloud.google.com/products/translate/pricing',
    docsLabel: '额度与计费',
    steps: [
      '在 Google Cloud 项目中启用 Cloud Translation API',
      '在「凭据」页创建 API 密钥，并限制为 Cloud Translation API',
      '把密钥填入下方 API Key，再点连接测试',
    ],
  },
  [services.azureTranslator]: {
    freeQuota: 'F0 免费层每月 200 万字符',
    consoleUrl: 'https://portal.azure.com/#create/Microsoft.CognitiveServicesTextTranslation',
    consoleLabel: '创建 Translator 资源',
    docsUrl: 'https://learn.microsoft.com/en-us/azure/ai-services/translator/text-translation/reference/v3/translate',
    docsLabel: '接口文档',
    steps: [
      '在 Azure 门户创建「Translator」资源并选择 Free F0 定价层',
      '在「密钥和终结点」页复制密钥与位置/区域',
      '把密钥填入下方并选择同一区域，再点连接测试',
    ],
  },
  [services.aliyunTranslation]: {
    freeQuota: '通用版每月 100 万字符免费额度',
    consoleUrl: 'https://mt.console.aliyun.com/',
    consoleLabel: '前往阿里云控制台',
    docsUrl: 'https://help.aliyun.com/zh/machine-translation/developer-reference/api-alimt-2018-10-12-translategeneral',
    docsLabel: '接口文档',
    steps: [
      '在阿里云控制台开通「机器翻译」并领取免费额度',
      '在 RAM 访问控制中创建 AccessKey',
      '把 AccessKey ID 与 Secret 填入下方，选择地域后点连接测试',
    ],
  },
  [services.baiduTranslation]: {
    freeQuota: '标准版每月 5 万字符免费额度',
    consoleUrl: 'https://fanyi-api.baidu.com/manage/developer',
    consoleLabel: '前往百度翻译开放平台',
    docsUrl: 'https://fanyi-api.baidu.com/doc/23',
    docsLabel: '接口文档',
    steps: [
      '在百度翻译开放平台注册开发者并开通「通用文本翻译」',
      '在开发者信息页复制 APP ID 与密钥',
      '把两项填入下方，再点连接测试',
    ],
  },
  [services.volcTranslation]: {
    freeQuota: '每月 200 万字符免费额度',
    consoleUrl: 'https://console.volcengine.com/translate',
    consoleLabel: '前往火山引擎控制台',
    docsUrl: 'https://docs.volcengine.com/docs/4640/65067?lang=zh',
    docsLabel: '接口文档',
    steps: [
      '在火山引擎控制台开通「机器翻译」',
      '在访问控制中创建 Access Key',
      '把 Access Key ID 与 Secret Access Key 填入下方，再点连接测试',
    ],
  },
}

const DOCUMENTATION_SERVICES: ReadonlySet<string> = new Set([
  services.freeTranslation,
  services.bilibili,
  services.myMemory,
  services.localTranslation,
])

const NON_ASCII_PATTERN = /[^\x00-\x7f]/
const SEARCH_COMPACT_PATTERN = /[\s._/()-]+/gu
const MAX_SEARCH_NORMALIZE_CACHE = 2048

interface NormalizedSearchEntry {
  readonly lower: string
  readonly compact: string
}

const searchNormalizeCache = new Map<string, NormalizedSearchEntry>()

function normalizeSearchEntry(value: string): NormalizedSearchEntry {
  const cached = searchNormalizeCache.get(value)
  if (cached) return cached
  const lower = NON_ASCII_PATTERN.test(value)
    ? value.normalize('NFKC').toLocaleLowerCase()
    : value.toLowerCase()
  const compact = lower.replace(SEARCH_COMPACT_PATTERN, '')
  const entry: NormalizedSearchEntry = {lower, compact}
  if (searchNormalizeCache.size >= MAX_SEARCH_NORMALIZE_CACHE) searchNormalizeCache.clear()
  searchNormalizeCache.set(value, entry)
  return entry
}

/** 只有云服务厂商需要这段开通指引；其余服务返回 undefined，由调用方隐藏整块区域。 */
export function getServiceCredentialGuide(service: string): ServiceCredentialGuide | undefined {
  return Object.hasOwn(serviceCredentialGuides, service) ? serviceCredentialGuides[service] : undefined
}

/** 自建服务只打开 HTTP(S) origin，避免把 API 路径、账号、密钥或查询参数带入跳转。 */
export function getServiceWebsite(
  service: string,
  context: { endpoint?: string; minimaxRegion?: string; browser?: string } = {},
): ServiceWebsite | undefined {
  if (isCompositeTranslationProviderId(service)) return {url: serviceGuide, kind: 'documentation'}
  if (service === services.chromeTranslator) {
    const url = context.browser === 'edge' ? 'https://learn.microsoft.com/microsoft-edge/web-platform/translator-api'
      : context.browser === 'firefox' ? 'https://support.mozilla.org/kb/website-translation'
        : serviceWebsites.chromeTranslator
    return {url, kind: 'documentation'}
  }
  if (isCustomOpenAIProviderId(service) || isCustomScriptProviderId(service) || service === services.custom || service === services.newapi) {
    try {
      const endpoint = new URL(context.endpoint || '')
      if (endpoint.protocol === 'https:' || endpoint.protocol === 'http:') {
        return { url: `${endpoint.origin}/`, kind: 'website' }
      }
    } catch {
      // 正在输入、尚未配置或无效地址仍提供配置说明入口。
    }
    return {
      url: service === services.newapi ? serviceWebsites.newapi : serviceGuide,
      kind: 'documentation',
    }
  }

  if (!Object.hasOwn(serviceWebsites, service)) return undefined
  return {
    url: service === services.minimax && context.minimaxRegion === 'global'
      ? 'https://platform.minimax.io/login'
      : serviceWebsites[service as keyof typeof serviceWebsites],
    kind: DOCUMENTATION_SERVICES.has(service)
      ? 'documentation'
      : 'website',
  }
}

export interface ServiceOption {
  value: string
  label: string
  description?: string
  searchTerms?: string[]
  disabled?: boolean
  catalogKind?: string
}

/** 目录和恢复列表共用服务关键词，无需解析模型选项。 */
export function serviceDirectorySearchText(item: ServiceOption): string {
  return [item.label, item.value, item.description, ...(item.searchTerms || [])].join(' ').normalize('NFKC').toLocaleLowerCase()
}

export interface ServiceGroup {
  id: string
  label: string
  items: ServiceOption[]
}

export interface ServiceSubgroup extends ServiceGroup {
  itemKind: string
}

export interface ServiceSection {
  id: string
  label: string
  collapsible: boolean
  groups: ServiceSubgroup[]
}

export interface ServiceSearchOption extends ServiceOption {
  matchingModels: string[]
}

export function cleanServiceLabel(label: string) {
  return label.replace(/[⭐️★]+/gu, '').trim()
}

export function buildServiceGroups(options: ServiceOption[]): ServiceGroup[] {
  const groups: ServiceGroup[] = []
  let current: ServiceGroup = { id: 'other', label: '其他服务', items: [] }

  for (const option of options) {
    if (option.disabled && (option.value === 'machine' || option.value === 'cloud' || option.value === 'ai')) {
      if (current.items.length) groups.push(current)
      current = {
        id: option.value,
        label: cleanServiceLabel(option.label),
        items: [],
      }
      continue
    }
    current.items.push({ ...option, label: cleanServiceLabel(option.label) })
  }

  if (current.items.length) groups.push(current)
  return groups
}

export function buildServiceSections(options: ServiceOption[]): ServiceSection[] {
  return buildServiceGroups(options).map((group) => {
    if (group.id === 'ai') {
      const providers = group.items.filter((item) => item.catalogKind !== 'platform')
      const platforms = group.items.filter((item) => item.catalogKind === 'platform')
      return {
        id: group.id,
        label: group.label,
        collapsible: false,
        groups: [
          { id: 'ai-providers', label: '模型服务商', itemKind: '模型服务商', items: providers },
          { id: 'ai-platforms', label: '聚合平台与接口', itemKind: '聚合平台', items: platforms },
        ].filter((subgroup) => subgroup.items.length > 0),
      }
    }

    return {
      id: group.id,
      label: group.label,
      // 机器翻译与云服务厂商都是长列表，允许收起；AI 分组保持常驻展开。
      collapsible: group.id === 'machine' || group.id === 'cloud',
      groups: [{
        id: `${group.id}-services`,
        label: '',
        itemKind: group.id === 'machine' ? '机器翻译' : group.label,
        items: group.items,
      }],
    }
  })
}

function searchTextMatches(value: string, rawKeyword: string, compactKeyword: string): boolean {
  const {lower, compact} = normalizeSearchEntry(value)
  if (lower.includes(rawKeyword)) return true
  if (!compactKeyword) return false
  return compact.includes(compactKeyword)
}

export function searchServiceOptions(
  serviceOptions: ServiceOption[],
  query: string,
  modelOptions: ReadonlyMap<string, readonly string[]>,
  selectedModels: Record<string, string> = {},
  activeCustomModels: Record<string, string> = {},
): ServiceSearchOption[] {
  const trimmed = query.trim()
  if (!trimmed) return serviceOptions.map((item) => ({ ...item, matchingModels: [] }))

  const {lower: rawKeyword, compact: compactKeyword} = normalizeSearchEntry(trimmed)
  const results: ServiceSearchOption[] = []
  for (let i = 0; i < serviceOptions.length; i += 1) {
    const item = serviceOptions[i]!
    const baseModels = modelOptions.get(item.value)
    const selectedModel = selectedModels[item.value]
    const configuredModel = resolveConfiguredModel(selectedModel, activeCustomModels[item.value])
    const matchingModels: string[] = []
    const checkModel = (model: string | undefined) => {
      if (model && !matchingModels.includes(model) && searchTextMatches(model, rawKeyword, compactKeyword)) {
        matchingModels.push(model)
      }
    }
    if (baseModels) {
      for (let m = 0; m < baseModels.length; m += 1) checkModel(baseModels[m])
    }
    checkModel(selectedModel)
    checkModel(configuredModel)

    if (matchingModels.length > 0 || searchTextMatches(
      `${item.label} ${item.value} ${item.description || ''} ${item.searchTerms?.join(' ') || ''}`,
      rawKeyword,
      compactKeyword,
    )) {
      results.push({ ...item, matchingModels })
    }
  }
  return results
}

/** 常用区的默认容量；用户已配置的服务不受此限制，只限制用来补位的热门服务。 */
const COMMON_SERVICE_LIMIT = 8

// 免费翻译开箱即用，始终排第一；微软、谷歌同样无需密钥，排在用户已配置的服务之后。
const keylessCommonServices: readonly string[] = [services.microsoft, services.google]
const popularFallbackServices: readonly string[] = [
  services.bilibili,
  services.deepL,
  services.deepseek,
  services.tongyi,
  services.openai,
  services.gemini,
]

/**
 * 把选择面板的服务拆成常用区与更多区。常用区顺序固定为：免费翻译、用户已配置或正在使用的服务、
 * 微软与谷歌、当前选中的服务，最后用热门服务补满；其余服务保持目录顺序进入更多区。
 * 尚缺凭据的服务（needsSetup）一律留在更多区，常用区只放可以直接使用的服务；
 * 唯一例外是当前选中项，它始终留在常用区，面板打开时不必展开更多区或滚动才能看到它。
 */
export function splitServiceChoices<T extends ServiceOption>(
  options: readonly T[],
  context: { configured: ReadonlySet<string>; needsSetup?: ReadonlySet<string>; selected?: string; limit?: number },
): { common: T[]; more: T[] } {
  const limit = context.limit ?? COMMON_SERVICE_LIMIT
  const byValue = new Map(options.map((option) => [option.value, option]))
  const common = new Map<string, T>()
  const add = (value: string | undefined) => {
    const option = value ? byValue.get(value) : undefined
    if (option && (value === context.selected || !context.needsSetup?.has(option.value))) common.set(option.value, option)
  }

  add(services.freeTranslation)
  for (const option of options) if (context.configured.has(option.value)) add(option.value)
  keylessCommonServices.forEach(add)
  add(context.selected)
  for (const value of popularFallbackServices) {
    if (common.size >= limit) break
    add(value)
  }

  return {
    common: [...common.values()],
    more: options.filter((option) => !common.has(option.value)),
  }
}
