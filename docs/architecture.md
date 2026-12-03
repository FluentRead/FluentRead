# FluentRead 架构设计

> 本文描述当前架构、依赖规则和后续演进约束。迁移清单用于区分本轮已经验证的结果与仍需继续偿还的历史复杂度。

FluentRead 继续使用 WXT 0.21、Vue 3、TypeScript 和 pnpm。架构目标不是简单移动文件，而是建立可由编译、单测、功能测试和真实浏览器回归持续验证的模块边界。

## 设计目标

1. **入口薄**：WXT entrypoint 只声明 manifest 选项、绑定生命周期并组装模块。
2. **业务聚合**：单词本、划词、悬浮、图片、视频等功能各自拥有协议、运行时、UI 和测试。
3. **核心可测**：翻译算法、候选发现、文本识别算法、语言与热键规则尽量保持纯函数。
4. **边界可执行**：核心、provider、feature 内部与 WXT 入口等关键依赖方向由 fitness tests 约束。
5. **静态插件化**：各运行上下文使用静态注册表，兼顾 WXT 构建、MV2/MV3 与 tree-shaking。
6. **渐进演进**：按真实职责迁移完整实现和消费者，不保留只为旧目录服务的兼容壳；每次迁移都能独立编译和回归。
7. **开源友好**：目录、公共入口、注释、测试命令和扩展方式对新贡献者可发现、可复现。

## 与 Go 项目的对应关系

| FluentRead | Go 项目中的近似概念 | 职责 |
| --- | --- | --- |
| `entrypoints/` | `cmd/*` | WXT 文件式入口与运行时启动 |
| `src/app/` | application bootstrap | 组装 feature、消息路由和生命周期 |
| `src/features/` | 业务 package | 用户可感知的纵向功能 |
| `src/core/` | 纯领域 package | 算法、类型、不可变规则 |
| `src/services/` | use case/service | 跨 feature 的应用编排 |
| `src/providers/` | interface implementation | 翻译厂商和外部服务适配 |
| `src/platform/` | infrastructure/syscall wrapper | 浏览器、存储、offscreen、网络边界 |
| `src/shared/` | 小型公共 package | 无业务语义、无副作用的通用工具 |
| `src/ui/` | UI kit | 跨 feature 复用的 Vue 组件与设计 token |
| `userscript/`、测试 runner | 外部进程/插件 | 独立发布出口、Harness 与第三方集成边界 |

## 目标目录

```text
entrypoints/                         # WXT 只发现这里的入口
  background.ts
  content.ts
  popup/
  options/
  document/
  offscreen/
  *.content.ts

src/
  app/
    background/                      # 静态 message handler registry
    content/
      featureRegistry.ts             # content feature 生命周期契约
      featureLifecycle.ts
    popup/
    options/
    document-translation/
    offscreen/

  features/
    full-page-translation/
    hover-translation/
    selection-translation/
      services/
        edgeTtsPolicy.ts             # 音色、SSML、UTF-8 分段与 token 时效纯规则
        edgeTts.ts                   # Web Crypto、网络与取消边界
        wordDictionary.ts            # 词条归一化、开放数据 provider、缓存与并发去重
    input-translation/
    floating-ball/
    vocabulary/
    document-translation/
      core/                           # 格式识别、结构解析、渲染与安全预览
      services/                       # 二进制读写和可注入的翻译编排
      ui/                             # 纯展示模型与 PDF Canvas 浏览器适配
    image-translation/
    area-translation/
    video-subtitle/
    site-rules/
    settings/

  core/
    translation/                     # 纯翻译/候选/序列化算法
    language/                        # 统一语言判断：标签规范、标识符遮蔽、文字/统计/中日韩识别与同目标跳过
    hotkey/
    site-rules/

  services/
    translation/
      broker.ts                      # provider 调度、pending 去重、摘要编排
      cache.ts                       # 翻译缓存
      context/                       # 页面上下文纯策略与 Defuddle/DOM 适配
      legacyPageCache.ts             # 仅迁移 FluentRead 自有旧缓存键
      queue.ts
    config/                          # 配置读取、迁移、写入协调

  providers/
    translation/
      registry.ts
      microsoft.ts
      google.ts
      deepl.ts
      ai-sdk/
      ...

  platform/
    browser/
    storage/
    offscreen/
    http/
    shadow-ui/

  shared/
    dom/
    function/
    geometry/
    image/

  ui/
    components/
    styles/
      tokens.css
    view-model/

userscript/                          # 独立发布出口，复用 core/service/provider

tests/
  *.test.ts                         # 由 test-matrix 唯一归入 unit/functional/regression
  architecture/                    # 架构 fitness tests
  test-matrix.json
```

旧 `entrypoints/utils/` 兼容层已经删除；业务代码和测试必须直接依赖 `src` 公共契约，不能重新创建入口工具目录、`components/Main.vue` 或巨型 entrypoint。

## 依赖方向

```text
entrypoints
    |
    v
src/app ---------> src/features ---------> src/services ---------> src/providers
    |                    |                       |                       |
    |                    +-------> src/core <----+                       |
    |                    |                                               |
    +--------------------+---------------> src/platform <----------------+
                                             |
                                             v
                                         src/shared

src/ui 只能依赖 feature 的公开 view-model/contract、core 类型和 shared。
外部 Harness 或本机 bridge 通过版本化协议与 extension 通信，不能被扩展运行时代码反向依赖。
```

硬规则：

- `src/core/**` 不得 import `entrypoints`、Vue、WXT、browser API、feature 或 platform。
- `src/shared/**` 不得 import 任何业务层。
- feature 不得 import 另一个 feature 的内部文件；确需协作时通过公开 contract 或 service。
- provider 只处理供应商协议，不直接操作 DOM、Vue、配置页面或 runtime message。
- entrypoint 不直接 import feature 内部实现，只 import app composition root。
- 禁止新增跨层循环依赖。
- 兼容 re-export 只能位于明确的迁移白名单，并带 `@deprecated`。

跨 feature 的翻译客户端位于 `src/services/translation/client.ts`，通用后台路由及 handler 类型位于 `src/services/messaging/backgroundRouter.ts`。Feature 不得反向依赖 app 的实现或类型，静态依赖测试检查相对路径、公开导出、动态 import 和类型 import。App 只负责装配这些契约与各运行上下文的生命周期。

## WXT 边界

WXT 会把 `entrypoints/` 下零层或一层的入口作为构建输入，并在构建阶段于 Node 环境导入 TypeScript entrypoint。因此：

- background/content 的浏览器运行时代码必须放在 `main()` 内，或放在被 `main()` 调用、且模块顶层无浏览器副作用的模块中。
- 不使用运行时扫描目录或未知动态 import 自动发现 feature。
- background、content、popup/options、offscreen 分别拥有静态注册表；不能创建一个会把所有上下文代码打进同一 bundle 的万能 barrel。
- content 和仅包含 popup/options/unlisted-page 的构建组将配置存储解析为远端运行时，Dexie、加密仓库和旧配置迁移由 background 持有；配置写入仍经过后台权威持久化协议。包含 background 的构建组不进行替换，保留 Firefox MV2 后台页面的数据库能力。非中文界面语言包（含 legacy 精确文案与动态模板）作为 `i18n/<lang>.json` 按需 fetch，不进入 content 主包。内容脚本不能 `import()` 以 `use_dynamic_url` 暴露的扩展脚本：动态 ID 地址不满足隔离环境的 `script-src 'self'`，而固定地址会让网页探测扩展，因此 Defuddle 仍随内容脚本打包。
- 页面上下文使用 Defuddle core 提取已清洗的脱离文档，由独立 Markdown 适配器复用 Turndown 与 MathML 转换；不为文本上下文引入公式渲染器。复杂表格和无法转换的公式保留结构，资源地址继续移除。捕获预算、失效代次、缓存和失败回退由 browser 适配器持有，投影模块不读取 live DOM、配置或网络。翻译客户端的调用信号只结束本调用对自动上下文的等待，不取消共享提取或缓存；取消、成功、失败均移除本监听并消费迟到结果，未开始请求不发送后台取消消息，不提前释放传输队列租约。
- 默认中文目录从多语言模块直接引用独立中文常量，避免对完整七语对象取属性使其他语言进入内容脚本和首屏共享包；完整七语汇总只用于其他语言目录、构建期资源与 Userscript 全集。语言键、回退和按需 fetch 契约保持一致。
- 本地翻译的模型目录、下载状态和静态元数据位于 `core/config/localTranslation.ts`，不导入语言检测；指定与自动语言解析位于 `core/language/localTranslation.ts`，只由本地翻译 offscreen 运行路径调用。设置与配置初始化无需加载统计语料，模型语言映射和识别算法保持同一来源。
- 中文语言标签与正文证据分离：`core/language/chinese.ts` 只归一化标签与解析书写体系，`chineseText.ts` 持有原有字形规则并由统一识别器消费。配置、语言目录和供应商标签映射无需初始化正文字符表、正则或集合；两者不建立反向导出。
- 视频本地模型设置通过 `video-subtitle/domain/public.ts` 复用模型与缓存消息的纯契约；播放器生命周期仍由根 public 装配。设置模型卡片无需加载字幕播放器、翻译客户端或正文检测，模型推理与状态协议仍使用原定义。
- 字幕调度器在三路真实在途占用已满时直接返回，不再整理无法启动的等待队列；当前句提升仍先更新优先级，任务完成后继续原排序与调度。清理只取消旧请求，不提前归还尚未结束的传输占用，两路预取仍为当前句保留第三路。
- YouTube 原生字幕在一次同步更新内共享过期检查的选择结果，仍读取第二次播放时间，只有字幕数组、原文和时间全同才复用。跨句界、非有限时间、字幕偏移与异步回写按原路径重新选择；没有跨帧缓存或轨道索引，人工字幕命中仍优先显示。
- 识图探测和取消的消息名称只定义在 `services/translation/types.ts`，该契约只持有类型与字面量。设置组件和后台 handler 直接消费，不经探测实现或 handler 再出口读取；读取消息名称不应初始化正文候选与站点适配规则。探测实现仍由后台注入原存储和翻译端口。
- 翻译 broker 与请求快照直接从已有 `core/translation/slotProtocol.ts` 消费纯文本槽函数，不通过 DOM 候选总出口初始化网站规则。原 `serialization.ts` 与 `public.ts` 继续为候选消费者重导出同一函数，标记、缓存身份及严格解析规则保持单一来源。
- 划词纯算法直接从 `core/translation/dom.ts` 使用已有标签读取与应用外壳守卫，避免阅读数据、朗读和学习中心仅为这两个判断初始化网站规则。DOM 候选仍使用完整总出口，守卫定义与公开再出口保持同一函数身份，语言检测继续按原算法加载。
- 请求快照获取优先返回可信进程内 symbol 绑定的原对象；兜底参数兼容已有对象与同步工厂，只有缺少快照时调用工厂。Broker 在原 ready 与取消检查之后同步创建缺失的快照，仍先于 cache/provider 等待，不重复复制已附着配置，不引入跨请求缓存或改变配置身份。
- 阅读助手配置只通过 `core/harness/promptDefaults.ts` 使用原中文默认数据、长度和格式契约；六语模板及旧格式识别位于 `prompts.ts` / `promptLocales.ts`，仅由实际提示词编辑和请求组装直接消费。配置模块不反向导出 resolver，规范化仍原样保留合法空白与自定义正文。
- 阅读的纯答案解析、客户端、答案组件和完整阅读卡分别使用职责明确的公开出口；写作设置通过 `writing-assistant/ui/public.ts` 复用选项组件。纯文本与设置消费者不通过内容生命周期或完整卡片取得单个组件，真实网页卡片仍加载自身样式。
- 收藏学习页与阅读时的再次遇见浮层共用 `core/config/harness.ts` 的纯讲解配置比较，补齐目标语言、完整学习偏好、凭据校验、轮换恢复与请求头规则；这些输入变化继续取消旧讲解，无关计数、主题、动画、翻译术语库及同值通知保留当前回答。旧模型缓存标识维持独立语义；比较结果含凭据，只在内存使用，不展示、记录或持久化。订阅仍更新外观、启用与原句授权，来源变化、主动停止和卸载继续使用原代次与清理，站点和再次遇见功能资格仍由内容生命周期负责。
- Options 首次只挂载当前设置分区，访问后的分区保留实例和编辑状态；学习中心与设置表单的 `KeepAlive` 必须使用不同缓存键。表单挂载前等待配置和界面语言就绪，避免默认值闪现及额外重渲染。Popup/Options 按实际使用的 Element Plus 组件引入样式。
- 自定义兼容服务弹窗在首次请求打开时才加载和挂载，之后保留实例及原关闭动画；切换分区、缓存失活、配置上下文替换和卸载仍由原有活跃上下文保护草稿与提交，不能以关闭时销毁实例替代这些规则。
- 首启语言卡片保持现有单选呈现，所选卡片为唯一 Tab 入口，方向键及 Home/End 改变预览并同步焦点；按键不直接保存。确认继续冻结提交语言，旧事件和排队焦点受步骤、活跃代次、忙时及外部焦点保护。
- 共享色板的按键选择先登记待清理帧，再发出颜色更新，使同步父级卸载也能取消焦点任务；回调只在原控件仍连接、原焦点归属和当前颜色一致时移动焦点。点击、取色器及文本输入继续使用同一归一化路径，非法草稿不写配置，色板替换、KeepAlive 失活与卸载沿用原清理。
- 连续设置表单使用顶部同页导航：点击模块名称滚动到该模块，滚动时同步高亮，折叠模块按需展开；入口按可见 DOM 顺序排列，窄屏导航横向滚动。定位只操作内容容器，不修改 URL 或配置、不隐藏其他模块；翻译统计与网站规则继续使用原有视图切换。页内入口使用 `data-settings-panel` 或带标题的 `data-settings-anchor` 标记，搜索也支持同级 continuation 分区中的目标。
- 软件语言搜索在各类结果合并后将已有通用设置入口排在首项；其他结果内容与相对顺序保持原有过滤规则，点击复用原选择器定位与焦点，不创建第二份语言设置。同次搜索计算内复用原查询、小写值和语言判断，页内分类继续匹配原始查询，公共导航保留自己的 trim/NFKC 规则；不跨查询、语言资源更新或点击缓存结果。
- ONNX Runtime 的 WASM 随扩展以原始 `.wasm` 保存，由发布 ZIP 统一压缩，避免 Edge Partner Center 拒绝包内嵌套 `.gz` 文件。首次模型初始化时读取并校验 WASM 后注入 `env.wasm.wasmBinary`；静态 MJS 仍从扩展自身加载，CSP 不允许远程代码或 blob 脚本。CPU 和 WebGPU 初始化共用这个入口，成功或失败后都释放注入的二进制引用。OPUS/Whisper 使用 ORT 1.22 的 JSEP pair，Kokoro 使用其 Transformers 精确依赖 ORT 1.26 的 Asyncify pair；两者不能混用版本或 WASM/MJS 类型。wllama 是另一套独立引擎。打包方式不改变模型及原有 GPU 启用策略；共享加载器仍兼容旧 gzip 资源。
- PDF 文本导出字体作为静态数据按需下载，固定已发布的提交路径并校验容量与 SHA-256；按浏览器语言排序，简体中文优先 JSDMirror / onmicrosoft 镜像，其他语言优先 jsDelivr / GitHub Raw，不判断用户所在地，失败时自动切换来源。成功校验后写入扩展 CacheStorage，后续导出先读取并校验本机缓存；请求不带文档、译文或凭据。维护源与测试夹具保留在 `assets/pdf-fonts/`，不进入扩展安装包；运行时代码与字体授权说明仍随包提供。
- MV3 background 是 service worker，内存状态必须允许重启；需要持久化的数据进入 storage/IndexedDB。
- 扩展自有 DOM 运行时由 background 管理，content 和 UI 只通过类型化消息协议请求能力。Chrome/Edge MV3 使用原生 Offscreen，Firefox MV2 使用后台页面中的隐藏扩展 iframe；两者加载同一个 `offscreen.html`，复用同一份消息路由、OCR、图片/区域绘制、字幕推理和 TTS 播放逻辑。
- `extensionDomClient` 只选择文档容器，并共用 `createOffscreenClient` 的准备、握手、截止时间、取消和重建。Firefox 特有代码仅负责 iframe 创建、查询和移除，不另写 feature handler、算法或配置。
- `offscreenDocument` 仅表示原生 API 与权限；`extensionDom` 表示共享运行时可用。Firefox 的图片、区域、本地字幕和扩展朗读可用，但 Chrome Translator 仍单独受 `chromeTranslation` 约束；Firefox MV3 尚未开放此适配。
- content 生命周期使用 WXT `ContentScriptContext` 与 `AbortSignal`，扩展失效后不得继续回写页面。上下文失效核查在可见页每秒运行，后台页降为每 5 秒，往返缓存暂停时停止，恢复前先核查；受支持 iframe 的状态通知合并为单个在途读取，并以失效代次拒绝迟到响应。默认关闭的输入翻译和段落复制不挂载监听器，由独立子 signal 随配置启停；图片悬浮的连续 pointermove 每帧仅检测最新事件，关闭和卸载时取消待处理帧。
- 全文翻译的根公共出口只提供控制与状态，进度面板由 `full-page-translation/ui/public.ts` 单独公开，防止不显示面板的 frame 收集其 Vue 样式。网易邮件的 app 装配器静态导入划词 UI 并注入共享邮件运行时；QQ 与其他受限 frame 只使用控制能力及原有 inline 网页样式。WXT 入口仍只调用 app 装配器，不直接依赖 feature UI。

参考：[WXT Entrypoints](https://wxt.dev/guide/essentials/entrypoints)、[Content Scripts](https://wxt.dev/guide/essentials/content-scripts)、[Project Structure](https://wxt.dev/guide/essentials/project-structure)。

## 什么时候用单文件，什么时候建目录

单文件适合同时满足以下条件的能力：

- 只有一个清晰职责；
- 不跨 background/content/UI 等运行上下文；
- 没有独立协议、样式或持久化模型；
- 文件仍容易阅读和完整单测。

例如翻译缓存可以先是 `src/services/translation/cache.ts`，无需为了形式再建空的 repository/model 子目录。

出现任一情况时应建立 feature 目录：

- 同一能力跨两个以上运行上下文；
- 同时包含 domain、协议、运行时、Vue UI 或 CSS；
- 有独立持久化模型和迁移；
- 需要多个贡献者并行维护；
- 单文件已经混合多种变化原因。

禁止使用 `common.ts`、`misc.ts`、`helpers.ts` 作为新垃圾桶。通用函数应按语义进入 `shared/text`、`shared/time` 等小包。

## Feature 结构

复杂 feature 采用按需子目录，不创建空目录：

```text
src/features/vocabulary/
  domain/
    entry.ts
    reviewSchedule.ts
  application/
    vocabularyService.ts
  background/
    handlers.ts
  content/
    selectionAction.ts
  ui/
    VocabularyBook.vue
    vocabularyBook.css
  protocol.ts
  index.ts
  README.md
```

较小 feature 可以保持扁平：

```text
src/features/hover-translation/
  content.ts
  rules.ts
  hoverTranslation.css
  index.ts
```

每个 feature 通过 `public.ts`、`protocol.ts` 或明确的领域出口公开 API。内部文件可以互相 import，外部模块只能从这些公开契约导入。

## 插件契约

插件化是“编译期注册 + 运行时生命周期”，不是通用 IoC 容器。

content feature 的最小契约：

```ts
interface ContentFeatureDefinition {
  id: string
  isEnabled(): boolean
  mount(runtime: ContentFeatureRuntime): void | Promise<void>
  unmount?(): void
  isMounted?(): boolean
}
```

运行时负责：

1. 检查 feature 是否启用以及激活是否仍有效。
2. 按静态注册顺序挂载。
3. 隔离单个可选功能的失败，不让它阻断后续功能。
4. 激活失效时反向卸载，释放 DOM、listener、timer、observer 和 pending session。
5. 对异步 UI 做所有权校验，避免旧请求回写新页面。

background 使用独立的类型化 handler 契约：

```ts
interface BackgroundMessageHandler<TMessage, TResult> {
  type: TMessage['type']
  parse(value: unknown): TMessage
  handle(message: TMessage, context: BackgroundContext): Promise<TResult>
}
```

handler registry 必须静态 import。每个 feature 保存自己的 protocol 与 handler，app/background 只负责注册、分发和统一错误序列化。

## 翻译链路

目标调用链：

```text
feature
  -> services/translation/client (跨上下文请求)
  -> broker (凭据校验、上下文、pending 去重、缓存)
  -> provider registry
  -> provider adapter
  -> platform/http
```

约束：

- 翻译算法与 DOM 候选发现不读取 provider 配置。
- provider 不直接读 UI 状态。
- 缓存 key 必须包含会改变结果的 service、model、endpoint、语言、prompt/context 与 transport profile。
- background 与 userscript 共用同一 broker，不维护两份相似实现。
- Provider 必须消费入口绑定的配置快照，不直接或通过提示词、语言、端点 helper 间接读取全局配置 store。没有快照的内部直调在开始网络前失败；连接测试和免费服务二级路由同样传递配置、取消与传输租约。
- `requestIdentity.ts` 单独维护结果缓存的模型、端点、上下文与保护策略维度；它不持有请求或缓存状态。Broker 仍拥有在途去重、取消、剩余 deadline 与真实传输结算，结果身份和在途身份不能混为一谈。
- cache 失败只能降级为未命中，不能让翻译功能整体失效。
- 翻译结果缓存默认及可调上限为 10,000 条、10 MiB（10 × 1024 × 1024 字节），任一达到上限就先清理过期项，再按 LRU 淘汰；有效期为 24 小时。保留已有较小配置，超出新上限的配置自动收敛。
- 缓存通过 Dexie 存入扩展 IndexedDB，browser.storage 只承载容量配置，不承载整份翻译结果。容量统计为 UTF-8 键与译文之和，不包含数据库记录和索引开销，不能视作磁盘占用硬上限。正常统计增量更新、读取按键查询，内存热层最多 128 条；命中的访问时间只作为 LRU 排序提示，短窗口内合并为一次 bulkGet/bulkPut 事务，在依赖 LRU 顺序的写入和维护前先落盘，已清空、替换或删除的记录不会被写回。
- Chrome storage.local 的 10 MB 配额不等同于 IndexedDB 配额；扩展已有 unlimitedStorage 权限，但磁盘不足仍可能使写入失败。容量扩大不需要增加权限，缓存写入失败时仍继续翻译。
- MV3 重启后仍需复用的数据进入 IndexedDB；仅请求内去重可以保存在内存。

### 动态页面的翻译稳定性

悬浮和全文翻译共用候选、节点状态和渲染链路。稳定性分别由手势、请求、提交和 DOM 所有权保证，不能只靠防抖延长等待时间：

- **手势有效性**：按键集合必须与当前配置精确匹配，部分释放期间不再响应移动。额外按键、选区接管、失焦或卸载取消当前悬浮手势；被取消的组合不能在下一次鼠标移动时自行恢复。
- **异步样式资源**：共享内容脚本的同步与异步 CSS 按依赖图合并到各入口的 Shadow UI 样式。合并后、Vite 预加载分析前清空中间 CSS 导入元数据，避免继续请求已删除的分块，不向宿主文档插入冗余样式。
- **属性依赖与影响范围**：关系选择器（如 `:has()`）仍保留祖先、兄弟范围复验，但另行编译其实际属性依赖。菜单的展开、焦点与展示属性不命中规则依赖时只做局部处理，避免一次菜单操作同步检查全部正文；未知伪类、转义及旧适配器继续保守回退。
- **长文本槽**：首尾空白使用与原有 Unicode 空白规则等价的原生裁剪，保留精确前后缀，避免只为截取边界反复用正则扫描整段正文。
- **非局部复验预算**：结构变化或属性关系影响其他 owner 时，按会话合并待复验目标，每片使用八毫秒预算、余下工作交由后续任务；每片重建读取快照，停止会话同步取消计时器与节点引用，避免门户菜单插入、删除或挂载后的属性变更同步阻塞整页。单个 owner 的检查不可中断；恢复或骨架写入改变关系边界时重新认证此前通过的目标。直接改动的 owner、合成段及应用外壳例外保留即时检查。
- 宿主改动属性时，先核对候选资格、来源槽和译文工件。链接提示或地址变化后，仍有效的原位译文继续显示。对话框在挂载后走普通候选发现，搜索框的提示文字复用控件属性的翻译与恢复流程，用户输入独立保留。
- **原位文字复验**：仅译文控件依据仍由本代持有的精确 Text 节点投影原文，用原文判断文字有效性、实时数值保护、链接标识符和标签形态。不能因为译文变成单字、数字或长句而恢复重译；宿主真实改字、节点换代、新增来源及当前隐藏、可编辑、禁译和站点规则仍使旧代失效。复验不临时向真实 DOM 写回英文。
- **变更过滤与复验**：宿主同值属性或文本写入不撤销当前译文。一次 MutationObserver 检查点内，对同一影响根已通过来源与范围复验的普通 owner 合并无关属性检查，避免记录数乘以整页 owner 数的同步遍历；特殊 owner、译文工件和资格属性仍即时检查，状态写入使临时快照失效。GitHub README 的折叠/展开若未改变原文和候选资格，双语与仅译文模式均保留当前 generation，同时扫描新展开内容。
- **请求复用**：相同请求按完整调用身份去重。共享结果的等待者仍保留自己的取消和截止时间；页面路由提交代次与内容缓存代次分开，过期结果不能回写新页面。
- **队列位置读取**：一次同步只读的优先级收集内，共用锚点复用成功且有限的位置读数；断开连接和无布局 API 仍先检查，失败或非有限值不缓存。下一次计划重新读取，位置表不进入计划游标或队列状态；候选身份、等待序号、可见优先与后台公平配额保持原语义。
- **字幕片段读取**：原生片段优先于 fallback，每次用候选身份集合与父链排除嵌套内层，保留外层完整文本及 DOM 顺序；容器自身和候选集外的祖先不参与排除。没有跨调用节点缓存，滚动窗口的裁剪和位置读取保持原规则，下一次读取立即采用新的 DOM 关系。片段边界不等于字幕行或台词边界，不以文本前后两半相同为由截断；强调、歌词和整句重复均保留。实际被滚动窗口裁掉的旧行由几何过滤排除；渐进字幕显示在匹配当前时间轴时使用对应 cue 的完整文本，没有时间轴依据时保留全部可见原文。
- **字幕响应交接**：YouTube MAIN-world 桥先于等待配置与 DOM 就绪的字幕 runtime 启动，使用现有回放缓存暂存早到响应；消费方完成监听和页面状态初始化后请求回放，再按媒体时钟选择当前 cue。缓存最多 16 个资源、合计 200 万字符，只回放捕获时地址与当前地址一致的响应，停用桥时清空；仍沿用 URL 与视频身份校验。回放不重发原生网络请求，也不按同文截断字幕。
- **提交校验**：异步返回后同时检查当前 owner、generation、候选资格及每个文本槽的原文。Text 对象相同或整段拼接原文相同都不足以证明结果有效。等价 Text 重建可以重绑，但必须同步更新恢复原文的快照，并使用当前空白前后缀。
- **翻译单元**：正文双语的多槽候选若只被链接、加粗、斜体等内联包装与 `<br>` 切开（上下标仅限 `[1]` 这类脚注标记），作为一次整块请求送出：整段原文按渲染骨架重建，内联格式无缝拼接、源码空白折叠，`<br>` 以及 pre 系列宿主里的文本换行保留为换行。整段译文落在首个槽位、其余槽位留空，渲染为纯译文（换行还原为 `<br>`）而不是塞进首个内联元素；整段请求以整段原文为缓存身份，行内文本变化会重译整段。严格交替的普通正文和简单行内代码可先用不含代码内容的标记试探整句翻译；只有标记完整且顺序不变、来源与保护状态仍一致时才按原骨架回填，无法确认时继续逐槽请求。启用缓存时，这类请求使用独立身份，并在缓存写入和读取时校验标记与译文。术语、公式、图片、复杂代码及其他无法无损表达的结构继续保留原骨架逐槽翻译。首次仅译文和控件仍使用原有槽路径。
- **DOM 所有权**：MutationObserver 根据精确目标和最后写入值识别扩展自己的事务。同值属性写入是无操作；后代的 class/style 改动不能拿祖先快照抵消。真正的原文、保护区或候选资格变化仍会失效并重新发现。
- **其他翻译器共存**：页面已有的译文节点及其直属原文单元作为外部翻译边界；正文与全部节点范围都避免叠加译文。该边界进入来源与提交校验，后出现的外部译文会使 FluentRead 释放自身译文；移除外部译文后，活动全文会话可重新发现原文。快照省略已被接管的单元，避免净化 HTML 时去掉对方标记又复制其译文；恢复只清理 FluentRead 的工件，普通 `notranslate` 术语、代码和未翻译的相邻段落不受影响。
- **原文保全**：仅译文的轻 DOM 槽保存宿主原文。宿主克隆槽后会丢失闭合 ShadowRoot，清理必须先解包其中的原文，再删除失去所有权的容器，且不能拆掉其他活动翻译拥有的槽。
- **展示稳定性**：等价双语重挂按来源、结构和译文工件验证后接管；鼠标高亮仅改变绘制，不改变宿主布局。持续与宿主争抢 DOM 时使用已有修复预算收敛，避免无限恢复和重译。悬停预览增删改复制链接的 `title` 时，工件按“链接提示属性漂移”保留且不计熔断，继续兼容 roving tabindex 的 `-1/0` 和已确认的字体标记。译文内部的 `href`、事件、隐藏样式、ARIA、其他属性及结构和文本仍需匹配可信模板；不能因为原文未变就放行译文副本的语义变化。原文骨架属性变化时可按当前 DOM 重建骨架并复用已提交译文；篡改仍走有界修复预算。

回归需同时断言请求数、工件唯一性、原文恢复、迟到结果隔离和连续帧可见性；缓存命中导致请求数不增，仍可能发生 DOM 闪切。

## 配置与消息

配置分为三层：

- `core/config`：类型、默认值、纯 normalize/validate/migrate 与字段补丁规则。
- `services/config`：latest-write-wins、历史记录、保存队列、凭据协调。
- `platform/storage`：后台专属加密 IndexedDB、旧 WXT storage/会话凭据迁移与跨上下文只读代理。

### 配置实例与编辑会话

每个运行上下文由 `services/config/application.ts` 组装一个配置应用。工厂构造不读写存储；`start()` 才注册权威端观察并开始水合，重复启动复用同一就绪结果。默认 `store.ts` 绑定平台端口后立即启动，保留已有消费者的“导入即启动”语义；需要控制生命周期的测试和编排使用工厂显式启动。

| 模块 | 状态与职责 |
| --- | --- |
| `services/config/authority.ts` | 唯一公开 `config`、revision、已提交影子及持久化队列；负责水合、凭据、原子提交和存储观察，通过受限端口与客户端协作。 |
| `services/config/mutationClient.ts` | 实例私有的提交队列、pending 字段、ACK 代次、失败回读和关闭交接；读取同一权威视图，不创建另一份公开配置。 |
| `services/config/historyRuntime.ts` | 独立的历史快照、游标、去抖及写队列；首次等待或订阅时水合，恢复通过 `ports.commit` 回到权威提交路径。 |
| `services/config/application.ts`、`store.ts` | 前者通过显式端口组装实例，后者只绑定默认运行环境和稳定服务出口。 |
| `services/config/protocol.ts` | 配置消息、请求和保存选项的纯契约。 |
| `core/config/mutations.ts` | 字段筛选、旧 token 协调、凭据目的地和 CAS 的共享纯策略；规范字段集合由 authority 从初始 `Config` 固定后传入，不再额外构造默认配置或读取全局状态。 |

设置页、Popup 与文档页通过 `services/config/editor.ts` 管理独立草稿、权威快照和在途字段所有权，Vue 观察由 `features/settings/model/useConfigEditor.ts` 适配。精简 Userscript 直接使用同一纯 editor，保留手动保存，提交期间仍可编辑或恢复默认；保存成功只应用已接受的运行时配置，后继草稿继续等待下一次提交。页面只决定提交字段、`sync/post` 时机和保存反馈，不重复实现水合 guard、dirty 基线或迟到反馈代次。提交解除字段所有权后，必须协调请求期间收到的新权威快照，并保留后继编辑；没有新确认时不能用请求前的旧快照回滚草稿。模型删除使用 `core/config/modelEditing.ts` 的同一条领域命令，扩展与精简 Userscript 均清理选择、思考、凭据要求及请求限制。

### 文档工作流

文档队列中的每个任务是译文、人工确认、设置指纹和修订的唯一状态来源，`useDocumentTasks` 仅切换当前任务引用，不在页面与队列之间复制这些字段。`DocumentApp.vue` 连接阅读器、翻译会话与展示交互，异步文件操作由 feature 的三个独立控制器管理：

- `services/importWorkflow.ts`：统一文件、在线 PDF 与历史重新打开的导入代次和取消信号；校验格式/大小，解析后恢复 OCR 与旧校订，再交接完整任务。失败导入独立入队，不清除已有译文或改写当前任务的翻译错误。
- `services/recognitionWorkflow.ts`：持有 OCR 子信号并清理父翻译会话监听，使用调用时的原文和语言；进度与结果必须仍属于捕获的翻译会话，才可交回页面。
- `services/exportWorkflow.ts`：持有单文件/ZIP 导出的代次、取消和下载资源；捕获任务、文档、译文与修订，编码完成及下载交接时复核资格，只确认实际导出的修订，并清理对象 URL 与提示计时器。

控制器通过任务读取、提交、进度展示和格式适配端口协作，不维护另一份队列、进度或 revision。切换、重置、取消和卸载显式撤销操作资格，迟到读取不能新增旧任务，迟到 OCR 不能改新文档，迟到导出不能下载旧内容。格式解析/编码仍在既有服务中，PDF 绘制与 OCR 运行时适配仍由 app `runtime.ts` 注入。

阅读预览可维护独立的已结算快照，导入错误与翻译错误分别保存。文档历史仍只由 `historyCommitter` 按文件串行提交；只有数据库事务实际提交才推进 `savedRevision`，拒绝或失败后相同修订仍可重试。存储操作超时会撤销后续写入资格并中止活动写事务，旧操作不能迟到覆盖新校订。最后一段返回后，任务及完成计数仍等待整个翻译调用结算。

全文会话的初始化与资源释放配对位于 `fullPageSession.ts`，每次会话有独立的候选索引、取消域、结果缓存与计时器，销毁首先撤销提交资格，且重复销毁不会重复结束进度。视频 AI 字幕的缓存/完整生成所有权由 `video-ai/subtitleSession.ts` 持有；直播与完整采集保留各自 PCM 生命周期，并由 `video-ai/requestSession.ts` 映射到同一 stream 内单调递增的后台请求代次，旧取消不能命中新请求。

后台首次读取先检查 IndexedDB 的 `local:config` 主记录：存在时直接解密使用，完全不再读取旧
storage；只有主记录不存在时，才加载旧配置、原子写入并读回验证 IndexedDB，成功后清理旧键。
加密清理标记的检查优先于主记录，因此仅含历史或凭据的旧快照在清理中断后也只恢复既有迁移，
不会重新扫描残缺旧 storage 或删除已经成功迁入的记录。若旧快照没有主配置，标记在清理完成后
仍作为 durable authority 保留到默认主配置建立，保证并发事务检查期间不会同时缺少主记录和标记。
迁移会在同一个写事务内再次检查主记录，只允许一个完整旧快照胜出，避免并发后台把不同
快照的配置、历史和凭据逐键拼接。迁移记录和“待验证”加密清理标记同事务提交；该阶段只为
持久记录保存内容摘要，会话凭据只做 AES-GCM 认证，不在持久标记中保留普通摘要。读回成功后
先把标记改为只含实际待删键的“已验证”状态，再开始删除旧载体。清理被后台退出打断或配置随后
发生变化时，后续启动仍可按已验证键执行幂等删除，绝不重新读取或回灌旧 storage，全部删除
成功后再清除标记。

扩展页面提交整份配置时必须通过 background 的 mutation coordinator，不能在 popup、文档页或
content 上下文直接写配置记录。翻译计数使用独立增量消息；最近的 operationId 与 count
放在同一个存储记录中原子提交，但不会进入配置历史、导出文件或运行时 UI 对象。
后台保存普通配置时，公开配置、持久凭据、历史脱敏和旧会话凭据清理会先完成加密，
再通过同一个 IndexedDB 事务提交，避免后台在多条记录之间退出时留下新旧状态混合。

userscript 没有跨站点共享的原子后台，因此计数采用每个顶层文档独占的单调 GM 副本：总数等于
迁移基数加所有副本绝对值，`local:config.count` 只是可重建的显示投影。热路径只写当前副本，
启动、页面重新可见和打开设置时才聚合全部副本；经典 GM API 没有 CAS，不能在保持跨标签精确性的
同时安全自动压缩旧副本，因此不得用有竞争的读改写“优化”掉这些键。

消息必须使用版本化、可解析的 discriminated union。禁止在多个 feature 中散落同名字符串和 `any` payload。隐私或本机 bridge 协议还必须定义大小上限、TTL、URL 清洗、错误码和 stale-version 防护。

### 本地推理 IPC 与 Worker

本地视频转写、翻译和 TTS 复用现有消息名称与 Offscreen client。`core/messaging/inference.ts`、`video.ts`、`offscreen.ts` 定义序列化 DTO、按消息 type 关联的请求/响应及解析器；`validation.ts` 的字段表在类型层覆盖 DTO 的全部键，运行时检查必需/可选字段、枚举和有限数值。视频 content 只读取视频公共契约，避免仅为发消息加载翻译和 TTS 实现。

`platform/offscreen/requests.ts` 在发送前和接收实际 `unknown` 回包后校验关联契约，也校验取消消息。文档准备、截止时间、取消、重建及 absent 时不创建文档的语义仍由同一个 `OffscreenClient` 持有。视频 `content/backgroundClient.ts` 只适配注入的 runtime 发送端口和回包解析；后台 handler 与 offscreen router 消费相同 DTO，并继续使用已有请求所有者和代次，不另建消息系统或 pending 缓存。

本地翻译、TTS、Whisper 的 Worker 契约分别位于 `local-translation/workerProtocol.ts`、`local-tts/protocol.ts`、`video-subtitle/workerProtocol.ts`。拥有者和执行端共用请求、回复解析器，实际事件载荷从 `unknown` 开始，先校验请求编号并定位在途任务，再解析响应；非法或已结束的编号不关联请求，损坏的已知请求回包走拒绝和清理路径。契约模块不创建 Worker、不加载模型或拥有取消状态。可选诊断与语音时间标记沿用已有规范化规则，业务结果与生命周期继续由各自运行时处理。

普通 Tesseract OCR 在自身串行队列内复用同一 Offscreen 推理预算，避免独立 Worker 绕过全局并发上限。可选图片文字分割只把本帧有界 RGBA 快照交给现有漫画 Worker；低通缩放和 12 MiB 张量构造都在该 Worker 中完成，离屏主线程不扫描浮点张量。原像素不转移所有权，继续用于原图保护、绘字与单次 CPU 重试；消息额外像素快照最多 64 MiB，返回的量化分割结果仍转移所有权。

## CSS 与 Vue

- 全局颜色、间距、层级进入 `src/ui/styles/tokens.css`。
- extension page 的布局样式跟随对应 page/feature。
- 仅设置页使用的组件从 feature 的 `ui/public.ts` 导出；网页运行入口不重导出这些组件，避免 Vue 的样式副作用把设置样式带入内容脚本。
- content overlay 的 CSS 跟随 feature，并继续通过 Shadow DOM 或 WXT UI 工具隔离。
- 可复用无业务组件进入 `src/ui/components`；只服务一个 feature 的组件留在 feature 的 `ui/`。
- 本组件同步模板中的日期列表通过 `src/ui/dateFormat.ts` 复用同一轮渲染的原生格式器。组件更新前丢弃上一轮实例，首次日期调用再读取语言与系统默认时区；不把格式器或日期字符串缓存到跨组件、异步回调、子组件 slot 或 SSR 请求中。
- 固定数字规则直接复用 `core/i18n/numberFormat.ts` 的有界语言缓存；模型统计在组件 setup 中分别拥有速度、秒与分钟规则，每套最多八个语言实例，不缓存数值或改变单位阈值，独立组件和 SSR setup 各有自己的实例。
- Vue 页面只负责组合和交互，不直接实现翻译、存储或消息业务规则。

## 注释规范

注释以中文为主，保留必要的协议名、标准名和用户可检索的英文错误上下文。

`src/` 下的 TypeScript、Vue、CSS 与 Markdown 文件必须从第一个字符开始提供可独立阅读的文件级长注释。注释统一写明精确的 `@file` 相对路径、`文件职责`、`主要内容` 与 `模块边界`：职责解释文件解决的问题，主要内容列出它维护的关键类型、流程或 UI，模块边界说明允许依赖和不得承担的职责。Vue/Markdown 使用 HTML 注释，TypeScript/CSS 使用 TSDoc 风格块注释；职责发生变化时必须同步维护，禁止复制不含文件语义的占位模板。

非平凡的编排函数使用有意义的 step 注释：

```ts
async function runTranslation(): Promise<Result> {
  // Step 1: 校验输入并创建本次请求的所有权标识。
  // Step 2: 读取缓存；命中时直接返回。
  // Step 3: 调用 provider，并在仍持有所有权时提交结果。
}
```

不为一行 getter、显然的类型守卫或简单映射机械添加 Step 1。注释解释“为什么、边界和所有权”，不复述语法。导出的公共契约需要 TSDoc；临时兼容导出必须标注 `@deprecated` 与新路径。

## 测试契约

测试分为四层：

1. **unit**：纯函数、状态机、parser、cache identity、feature registry、provider request builder。
2. **functional**：多个真实模块协作，但替换网络、浏览器或时间边界。
3. **regression**：每个历史 bug 至少一个最小复现，名称说明过去的失败条件。
4. **browser**：隔离的真实 Edge/Firefox 验证 manifest、WXT 生命周期、DOM、Shadow UI、快捷键与跨页面行为。

覆盖率采用两部分且都必须达到 100%：

- **可执行代码覆盖**：纳入测试边界的 TypeScript 业务代码在 statements、branches、functions、lines 四个维度均为 100%。
- **仓库验证归属覆盖**：每个被排除于 V8 覆盖率的 entrypoint、Vue、CSS、HTML、兼容 shim 或浏览器脚本，都必须在清单中拥有构建、组件测试、静态契约或真实浏览器测试，不能存在未分类文件。

不允许通过新增 `v8 ignore`、排除难测业务代码或无断言执行制造 100%。应先把 entrypoint/Vue 中的业务逻辑抽到可测模块，再扩大严格覆盖范围。

测试命令目标：

```text
pnpm test:unit                 # 精准单测
pnpm test:functional           # 功能测试
pnpm test:regression           # 历史回归
pnpm test:coverage             # 四维 100% 门槛
pnpm test:regression:all       # 一键确定性流水线：静态检查、测试、构建与文档
pnpm test:regression:all -- --browser  # 追加屏幕外隔离浏览器 fixtures
```

自动测试审计检查矩阵漏项/重复归类、重复 suite/case 名、`.only`、无说明的 `.skip` 和 coverage ignore pragma。mock 是否停留在外部边界、静态源码契约是否需要补行为测试，继续由 code review 与 verification ownership 审计共同负责。

## 迁移顺序

- [x] 建立重构前测试、TypeScript 与 Chrome MV3 构建基线。
- [x] 固化目标目录、依赖方向、WXT 与插件契约。
- [x] 建立架构 fitness tests、覆盖率边界清单和一键测试入口。
- [x] 合并 background/userscript 的翻译 broker 与缓存实现。
- [x] 拆分 background typed message router。
- [x] 拆分 content feature composition root。
- [x] 迁移配置、provider、platform 与 shared。
- [x] 迁移全文、悬浮、划词、输入框、单词本、文档、图片、区域和视频 feature。
- [x] 拆分 WXT 页面 composition、主要 Vue 页面和 feature CSS。
- [x] 全量单测/功能/回归、Chrome/Firefox/userscript 构建、文档构建。
- [x] 在屏幕外隔离 Edge 完成六组确定性 fixture 功能验收。
- [ ] 真实 Firefox 与真实网络站点矩阵作为独立后续门禁，不由本轮 Edge fixture 替代。
- [ ] 下游调用迁移完成后删除兼容导出；当前兼容集合由架构测试精确锁定。
- [x] 完成本轮逐条需求审计。

## 变更规则

## 阅读助手 Harness 核心

阅读助手采用浏览器内的有界 ledger 和独立工具循环，参考 DeepSeek Harness `dsh-v0.1.3-alpha.1`（commit `d347e703908d0406b7a7ef80e3a0e594d86b2215`）的 `packages/core/session/src/surface.ts` 消息投影思想。FluentRead 只保留选区、已授权段落、追问历史和只读 `read_context` 工具，不引入上游桌面 host、bridge、Cordis、插件、文件系统、进程、沙箱或动态执行能力；模型仍由现有 AI SDK gateway 选择。兼容模型与原生 Anthropic/Google 模型均通过各自协议接入，不能假设任意模型都支持工具调用或流式输出。

阅读卡通过 `fluentReadHarnessStream` port 接收模型、正文和会话进度，正文按模型返回的增量快照更新；停止、错误、关闭、换选区和 worker 中断会取消当前请求，已收到正文仍保留在卡片中。普通模式的会话按问答保存在本机 30 天，历史可从阅读卡或设置页折叠查看、恢复、删除和清空；恢复只加载已有 turns，不自动发起模型请求，后台重建上下文时最多使用最近四轮。隐私窗口不保存也不读取历史。

阅读依据采用 `core/harness/evidence` 的有界纯文本协议，引用身份由实际送入模型的选区/许可上下文及句段位置派生，后台与显示端分别核对身份和连续引文。回答中的有效引用经卡片的窄定位端口进入 `reading-assistant/evidenceAnchor`；DOM 锚点只保留原选区所属正文块、已许可快照、选区偏移及本地摘要，不接受模型的选择器、URL 或页码。等价正文重建可重绑，正文改写和 SPA 导航永久失效；历史记录保留引用快照而不重用当前 DOM 锚点。每次进度和结果写入前同步检查归属，取消、关闭、换选区和卸载清理临时绘制及监听。

每个迁移批次必须：

1. 保持旧公开行为，或在同一批次更新产品文档。
2. 增加或迁移对应单测，历史 bug 保留回归用例。
3. 运行目标模块测试、`pnpm compile`、`git diff --check`。
4. 涉及入口、manifest、offscreen 或样式时运行对应浏览器构建。
5. 不在同一批次混入无关功能改动。
6. 在 PR 描述中列出迁移前后路径、兼容层、验证证据与剩余阶段。
