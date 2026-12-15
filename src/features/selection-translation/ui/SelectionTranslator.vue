<!--
 * @file src/features/selection-translation/ui/SelectionTranslator.vue
 协作共存：自动翻译卡给实际可见的 Hypothesis 选区工具栏预留上下空间，保留原有选区、事件和手动窗口几何。
 * 弹窗定位：自动卡片避开完整选区的纵向范围，优先放在其上方，必要时切换下方或按较大空间限高并保留滚动；仅在用户拖动或调整尺寸后固定手动位置。
 * 局部限高：整卡滚动跟随实际写入的 maxHeight，加载内容尚短时也保留后续滚动空间，不只依赖定位算法的可选限高结果。
 * 失败呈现：无结果时以简短原因、下一步提示和一个主操作展示；当前鉴权错误优先配置服务，重试按需展开，已有结果仍保留行内提示。
 * 来源提交：读取原生输入控件的选中子串及组合 DOM 中的显式文本选区，支持跨编辑宿主；右键目标必须关联冻结来源。控件 Range 只负责定位，不投射或修改值。翻译与词典异步结果交付前复核冻结值或已克隆选区的正文、连接和适配器边界，不依赖原生高亮仍然存在；来源失效时撤销旧卡片，词书保存仍保留失联上下文回退。
 * 两点选取：默认关闭及文档适配器跳过快捷键冲突计算，快捷键开启单次起终点选择并放行开放 Shadow DOM 编辑区；复用原生选区与现有划词入口，完成后的首次选区读取保留同轮延迟滚动，随后恢复普通滚动收起，取消、编辑与卸载撤销首帧保护；短状态提示不捕获页面指针，未命中文字或起终点重合时说明可继续操作，配置变更和卸载释放控制器。
 * 通知布局：收藏与语音设置通知沿用安全可见视口订阅，触摸动作保留完整命中区；通知不增加独立监听或请求。
 * 极矮视口：同一卡片改为整卡滚动并收紧顶栏间距，保留输入与请求、手动几何和语音状态；Safari 键盘视口变化后仅在当前有限窗口内滚动卡片自身显露原聚焦输入，主动操作取消待处理显露；恢复尺寸后沿用原定位，不增加监听或计时器。
 * 文件职责：实现划词翻译的主要页面组件，覆盖选区捕获、触摸原生句柄稳定等待、避开原生菜单上下区域的行侧入口、可见视口与安全区定位、后台及宿主恢复来源校验、图标/小点/悬停/快捷键/仅右键菜单/直接弹出、原生菜单可信选区恢复与重复请求复用、翻译与词卡展示、免费 AI 讲解的显式启用、朗读、收藏选中的单词/表达/句子、双语分享卡片、鉴权服务配置入口、重试和关闭。
 * 主要内容：相同译文保留原文且不重复展示；Firefox 触摸入口为原生手柄保留独立侧距，以绑定来源快照的可信触摸处理缺少 click 的情况并取消拖动；Safari/Firefox 触摸入口成功开卡后保留当前快照并清空同一原生选区，异步空选区不误关卡片；组件管理可信手势、已关闭选区与选择丢失宽限、继续阅读或复制原文时自动收起、请求 token、按既有错误种类显示有限提示并仅为当前鉴权失败提供通用设置入口、行内代码保护与纯文本安全渲染、按标签页页面缩放补偿的弹窗定位、空白拖动、边角缩放、主题及可换行的多语言标题；双语卡片先展示原文再展示译文；导航标签按卡片宽度换行，极矮视口使用单行滚动，保留分享、收藏、关闭和学习入口；指针移动按帧合并并在结束时提交最后位置，已定位卡片不重复读取选区几何；富文本 UTF-16 跟读偏移一次计算并复用；默认过滤同语言选区，按配置开放中英反向入口，并在卡片顶栏提供仅对本次划词生效的译文语言切换，不修改默认设置；统一卡片默认显示翻译并以同一导航进入学习；首次定位后保持弹窗锚点，手动尺寸下内容与播放状态变化只影响内部布局；闲置语音栏不占空间，自动卡生成与播放期间按底栏实际高度自然增高，达到视口上限后正文独立滚动；学习短回答自然收拢、长回答受高度上限约束，完整原文和译文按需对照并允许翻译继续完成；单词先展示原文与可用词卡，再补充辅助释义，以紧凑状态提示等待、未命中与网络失败；关闭或更换选区取消等待并阻止旧响应覆盖新结果；区分语音生成和播放，按实际音频时钟或浏览器词边界显示完整词高亮，并提供真实音频时间与前后 5 秒跳转。
 * 原生标注：PDF 专用控件仅在扩展构建中保留，脚本构建不包含其按钮和动作。
 * 材料关联：主动收藏与阅读时捕获当前选区的稳定来源和文本位置，词书真实保存后才关联材料引用，隐私窗口不采集。
 * 词典来源：配置切换时只撤销并重查词卡，保留普通译文与学习会话，旧来源的迟到结果不能覆盖新来源。
 * 语音边界：单词朗读在仅本地模式下跳过词典外部音频，由既有后台本地语音链路处理失败与模型提示。
 * 模块边界：组件只通过公共客户端和 runtime 消息触达后台及现有设置入口，不直接持有 provider、IndexedDB 或 Offscreen 资源；纯选区算法在 core，活动 Range 通过回调交给 content/runtime 管理 modal 挂载所有权；扩展 PDF 文档页通过可选来源适配器复用同一卡片、标题和阅读上下文，并把有效当前选区的高亮、下划线动作交还文档拥有者，来源失效时取消当前请求，词书协议独立维护；Safari 仅为可信聚焦的同一追问框、卡片和原文保留初次键盘缩高或明确旋转后的有限宿主页平移窗口，明确方向先于可见视口宽度更新时也保留该固定窗口，宽度追上不续期；极矮可滚动卡片内的可信纵向触摸另有不续期的400ms尾窗，只容许累计2px宿主页偏移，不拦截原生滚动；输入与框内编辑键结束当前窗口，外部手势、缩放、失焦与关闭撤销身份，普通滚动仍收卡；阅读依据的 DOM 锚点只属于当前选区，关闭、换区或卸载释放临时绘制和监听。
 -->
<template>
  <div v-ui-i18n v-show="showIndicator || showTooltip || noticeMessage || copySuccess || clickSelectionState !== 'idle'" class="fr-selection-translator-root" :class="{'fr-touch-selection': touchInteraction}" :data-display-delay="selectionSettings.delay" @pointerdown.capture="dismissReadingToolsOutside" @pointerdown.stop @focusin="handleReadingInputFocus" @focusout="dismissReadingToolsOnFocusOut" @input="clearReadingKeyboardFocus" @wheel.stop="handleUiWheel">
    <div v-if="clickSelectionState !== 'idle'" class="fr-click-selection-hint" :data-click-selection-state="clickSelectionState" :class="{'fr-click-selection-hint--dark': isDarkTheme}" role="status" aria-live="polite">{{ clickSelectionNotice || (clickSelectionState === 'start' ? '点击文字起点' : '点击文字终点') }} · Esc 取消</div>
    <button v-if="showIndicator && !showTooltip && triggerMode !== 'contextMenu'" class="fr-selection-indicator" :class="[`fr-selection-indicator--${triggerMode}`, { 'fr-dark-theme': isDarkTheme }]" :style="indicatorStyle" type="button" aria-label="打开划词翻译" title="打开划词翻译" @pointerdown.prevent.stop="beginIndicatorTouch" @pointermove="trackIndicatorTouch" @pointerup="finishIndicatorTouch" @pointercancel="cancelIndicatorTouch" @contextmenu="cancelIndicatorTouch" @pointerenter="scheduleIndicatorHover" @pointerleave="leaveIndicator" @click="openTooltipFromIndicator">
      <span class="fr-selection-indicator-glyph" aria-hidden="true">译</span>
    </button>

    <section v-if="showTooltip" ref="tooltip-ref" class="fr-translation-tooltip" :class="{ 'fr-dark-theme': isDarkTheme, 'fr-reading-tooltip': readingMode, 'fr-popup-manipulating': popupManipulating, 'fr-tooltip-animated': config.animations, 'fr-short-viewport': isShortViewport() || Number.parseFloat(tooltipStyle.maxHeight) < 140, 'fr-compact-toolbar': Number.parseFloat(tooltipStyle.height ?? tooltipStyle.maxHeight) < 180 }" :data-placement="popupPlacement" :style="[tooltipScaleStyle, tooltipStyle]" role="dialog" aria-label="划词翻译结果" data-presentation="card" @pointerdown.stop="beginPopupGesture" @pointermove="movePopupGesture" @pointerup="stopPopupGesture" @pointercancel="stopPopupGesture" @lostpointercapture="stopPopupGesture">
      <div class="fr-study-navigation">
        <img class="fr-tooltip-brand-icon" :src="selectionTranslatorIconUrl" alt="" aria-hidden="true" draggable="false" />
        <div class="fr-study-toolbar" role="group" aria-label="划词卡片内容" @focusin="handleStudyToolbarFocus">
          <button type="button" :aria-pressed="!readingMode" @click="openTooltip()">翻译</button>
          <template v-if="readingEnabled">
            <button v-for="action in readingActions" :key="action.id" type="button" :data-reading-action="action.id" :aria-label="action.label" :title="action.description" :aria-pressed="readingMode && !readingHistoryOnly && readingInitialAction === action.id" @click="openReading(action.id)">{{ action.id === 'grammar' ? '句法' : action.label }}</button>
          </template>
          <button v-else-if="canEnableFreeReading || freeReadingPending" type="button" class="fr-study-cta-tab" :disabled="freeReadingPending" title="B站免费基础读懂/用法，无需 API Key；完整语法、练习和追问可切换 AI 服务" @click="enableFreeReading">{{ freeReadingPending ? '正在启用…' : '免费 AI 讲解' }}</button>
          <button v-else type="button" class="fr-study-cta-tab" @click="openSelectionSettings">配置 AI 讲解</button>
        </div>
        <div class="fr-tooltip-actions">
          <button v-if="readingEnabled && !isPrivateContext" class="fr-action-btn fr-history-btn" type="button" title="阅读记录" :aria-pressed="readingMode && readingHistoryOnly" @click="openReadingHistory"><UiIcon name="history" :size="15" /><span class="fr-sr-only">记录</span></button>
          <div ref="reading-tools-target" v-show="readingMode && !readingHistoryOnly" class="fr-study-reading-tools" />
          <button class="fr-close-btn" type="button" title="关闭" aria-label="关闭翻译结果" @click="closeTooltip"><UiIcon name="close" :size="15" /></button>
        </div>
      </div>
      <div v-if="readingSelection" v-show="readingMode" class="fr-tooltip-content fr-reading-content">
        <ReadingPanel ref="reading-panel-ref" :external-navigation="true" :tools-target="readingToolsTarget" @view-change="syncReadingView" :selection="readingSelection" :locate-evidence="locateReadingEvidence" :clear-evidence="clearReadingEvidence" :source-revision="readingSourceRevision" :check-evidence="checkReadingEvidence" :source-translation="{source: selectedText, text: translationResult, pending: isLoading, error}" :preferences="readingPreferences" :service="readingService" :active="readingMode" :initial-action="readingInitialAction" :history-only="readingHistoryOnly" :source-language="effectiveSourceLanguage" :target-language="effectiveTargetLanguage" :playing-source-text="(isPlaying || isPreparingAudio) && currentAudioKind === 'source' ? currentAudioText : ''" :model-revision="readingModelRevision" :vocabulary-enabled="config.vocabularyBookEnabled" :private-context="isPrivateContext" :animations="config.animations" @play-source="toggleAudio($event, 'source')" @source-change="stopAudio()" @resize="schedulePositionUpdate" />
      </div>
      <div v-show="!readingMode" class="fr-tooltip-content" aria-live="polite">
        <div v-if="isLoading && !translationResult && !wordCard && !wordCardError && !isWordSelection" class="fr-loading-state"><span :class="['fr-loading-spinner', { 'fr-static': !config.animations }]" aria-hidden="true" /><span>正在查询…</span></div>
        <div v-else-if="error && !translationResult && !wordCard" class="fr-error-state">
          <div role="alert"><h3>{{ error }}</h3><p data-i18n-ignore>{{ t(isAuthenticationErrorCurrent(authenticationError) ? 'feedback.serviceHint' : 'feedback.retryHint') }}</p></div>
          <div class="fr-recovery-actions">
            <button v-if="isAuthenticationErrorCurrent(authenticationError)" class="fr-recovery-primary" type="button" :disabled="!!openingAuthenticationSettings" @click="openAuthenticationSettings">{{ translateLegacy('配置服务') }}</button>
            <button v-else class="fr-recovery-primary" type="button" @click="retryTranslation">重试</button>
            <details v-if="isAuthenticationErrorCurrent(authenticationError)" class="fr-recovery-more"><summary>{{ translateLegacy('更多操作') }}<UiIcon name="chevron-down" :size="14" /></summary><button type="button" @click="retryTranslation">重试</button></details>
          </div>
        </div>
        <div v-else class="fr-translation-container">
          <section v-if="isWordSelection && (wordCard || isWordCardLoading)" class="fr-word-learning-card" aria-label="单词学习卡">
            <div v-if="isWordCardLoading && !wordCard" class="fr-word-card-loading" role="status"><span :class="['fr-loading-spinner', { 'fr-static': !config.animations }]" aria-hidden="true" /><span>{{ hasDistinctTranslationResult ? '译文已显示，正在补充词典…' : '正在查询词典，译文会先显示…' }}</span></div>
            <template v-else-if="wordCard">
              <div class="fr-word-hero">
                <div class="fr-word-heading">
                  <div>
                    <h3 data-i18n-ignore><SpeechFollowText :text="selectedText" :offset="0" :progress="audioProgressFor('word')" /></h3>
                    <span class="fr-word-normalized" v-if="selectedText.toLowerCase() !== wordCard.normalizedWord">词典词形：<span data-i18n-ignore>{{ wordCard.word }}</span></span>
                  </div>
                  <div class="fr-word-heading-actions">
                    <button class="fr-text-copy-btn" :class="{ 'fr-copied': isCopied('source') }" data-copy-kind="source" type="button" :title="copyButtonTitle('source')" :aria-label="copyButtonTitle('source')" @click="copyText(selectedText, 'source')">
                      <svg v-if="isCopied('source')" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
                      <svg v-else viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                      <span>{{ isCopied('source') ? '已复制' : '复制' }}</span>
                    </button>
                    <button v-if="wordCard.phonetics.length === 0" class="fr-text-audio-btn fr-word-heading-audio" :class="{ 'is-playing': isCurrentWordAudio({ text: wordCard.word }), 'is-loading': isPreparingWordAudio({ text: wordCard.word }) }" type="button" :aria-label="wordAudioLabel({ text: wordCard.word })" :title="wordAudioLabel({ text: wordCard.word })" :aria-pressed="isActiveOrPreparingAudio('word', wordAudioKey({ text: wordCard.word }))" :aria-busy="isPreparingWordAudio({ text: wordCard.word })" @click="toggleWordAudio({ text: wordCard.word })">
                      <svg v-if="isPreparingWordAudio({ text: wordCard.word })" :class="['fr-audio-spinner', { 'fr-static': !config.animations }]" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke-dasharray="36 16" /></svg>
                      <svg v-else-if="isCurrentWordAudio({ text: wordCard.word })" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>
                      <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M16 9.5a4.5 4.5 0 0 1 0 5M18.5 7a8 8 0 0 1 0 10" /></svg>
                    </button>
                  </div>
                </div>
                <div v-if="wordCard.phonetics.length > 0" class="fr-word-pronunciations" aria-label="发音">
                  <div v-for="(pronunciation, index) in wordCard.phonetics.slice(0, 4)" :key="`${pronunciation.text || ''}-${pronunciation.audio || ''}-${index}`" class="fr-word-pronunciation" :class="{ 'is-playing': isCurrentWordAudio(pronunciation), 'is-loading': isPreparingWordAudio(pronunciation) }" @click="toggleWordAudio(pronunciation)">
                    <span class="fr-word-pronunciation-label">{{ pronunciation.label || (index === 0 ? '发音' : '变体') }}</span>
                    <span class="fr-word-ipa">{{ pronunciation.text || '点击播放' }}</span>
                    <button class="fr-text-audio-btn" :class="{ 'is-playing': isCurrentWordAudio(pronunciation), 'is-loading': isPreparingWordAudio(pronunciation) }" type="button" :aria-label="wordAudioLabel(pronunciation)" :title="wordAudioLabel(pronunciation)" :aria-pressed="isActiveOrPreparingAudio('word', wordAudioKey(pronunciation))" :aria-busy="isPreparingWordAudio(pronunciation)" @click.stop="toggleWordAudio(pronunciation)">
                      <svg v-if="isPreparingWordAudio(pronunciation)" :class="['fr-audio-spinner', { 'fr-static': !config.animations }]" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke-dasharray="36 16" /></svg>
                      <svg v-else-if="isCurrentWordAudio(pronunciation)" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>
                      <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M16 9.5a4.5 4.5 0 0 1 0 5M18.5 7a8 8 0 0 1 0 10" /></svg>
                    </button>
                  </div>
                </div>
                <div v-if="hasDistinctTranslationResult" class="fr-word-translation">
                  <pre dir="auto"><template v-for="(part, index) in translatedTextParts" :key="index"><code v-if="part.kind === 'code'" class="fr-inline-code">{{ part.text }}</code><SpeechFollowText v-else :text="part.text" :offset="part.offset" :progress="translationAudioProgress" /></template></pre>
                  <div class="fr-word-translation-header">
                    <span class="fr-text-label">译文</span>
                    <button class="fr-text-copy-btn" :class="{ 'fr-copied': isCopied('translation') }" data-copy-kind="translation" type="button" :title="copyButtonTitle('translation')" :aria-label="copyButtonTitle('translation')" @click="copyText(translationResult, 'translation')">
                      <svg v-if="isCopied('translation')" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
                      <svg v-else viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                      <span>{{ isCopied('translation') ? '已复制' : '复制' }}</span>
                    </button>
                    <button class="fr-text-audio-btn" :class="{ 'is-playing': isCurrentAudio('translation'), 'is-loading': isPreparingCurrentAudio('translation') }" type="button" :aria-label="audioLabel('translation')" :title="audioLabel('translation')" :aria-pressed="isActiveOrPreparingAudio('translation')" :aria-busy="isPreparingCurrentAudio('translation')" @click="toggleAudio(translationResult, 'translation')">
                      <svg v-if="isPreparingCurrentAudio('translation')" :class="['fr-audio-spinner', { 'fr-static': !config.animations }]" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke-dasharray="36 16" /></svg>
                      <svg v-else-if="isCurrentAudio('translation')" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>
                      <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M16 9.5a4.5 4.5 0 0 1 0 5M18.5 7a8 8 0 0 1 0 10" /></svg>
                    </button>
                  </div>
                </div>
                <div v-else-if="isLoading" class="fr-word-translation-loading">正在翻译释义…</div>
              </div>
              <div v-if="wordCard.meanings.length > 0 && hasWordChineseSupport && !wordCard.dictionaryEntry" class="fr-word-meaning-toolbar">
                <span>英文释义 · 中文辅助</span>
                <button type="button" @click="showChineseSupport = !showChineseSupport">{{ showChineseSupport ? '隐藏中文辅助' : '显示中文辅助' }}</button>
              </div>
              <div v-if="isWordCardSupportLoading" class="fr-word-support-loading" role="status">正在补充辅助释义…</div>
              <div v-if="wordCard.meanings.length > 0" class="fr-word-meanings">
                <div v-for="meaning in wordCard.meanings.slice(0, 4)" :key="meaning.partOfSpeech" class="fr-word-meaning" :class="{ 'fr-word-meaning--single': meaning.definitions.length === 1 }">
                  <strong v-if="meaning.partOfSpeech" class="fr-pos-label" :title="translateLegacy(describePartOfSpeech(meaning.partOfSpeech).description)">{{ translateLegacy(meaning.partOfSpeech) }}</strong>
                  <ol>
                    <li v-for="definition in meaning.definitions.slice(0, 4)" :key="`${meaning.partOfSpeech}-${definition.definition}`">
                      <span class="fr-word-definition-en" data-i18n-ignore>{{ definition.definition }}</span>
                      <span v-if="showChineseSupport && definition.translatedDefinition && definition.translatedDefinition !== definition.definition" class="fr-word-definition-zh" data-i18n-ignore>{{ definition.translatedDefinition }}</span>
                      <em v-if="definition.example">
                        <span class="fr-word-example-en">例句：<span data-i18n-ignore>{{ definition.example }}</span></span>
                        <span v-if="showChineseSupport && definition.translatedExample && definition.translatedExample !== definition.example" class="fr-word-example-zh">译：<span data-i18n-ignore>{{ definition.translatedExample }}</span></span>
                      </em>
                    </li>
                  </ol>
                </div>
              </div>
              <div v-else class="fr-word-empty">暂未找到详细释义，可查看译文。</div>
              <div v-if="wordCard.sources.length > 0 || !wordCard.dictionaryEntry || (extensionDictionaryWorkspace && dictionaryToolEntry && dictionaryWorkspace)" class="fr-word-card-meta">
                <footer v-if="wordCard.sources.length > 0 || !wordCard.dictionaryEntry" class="fr-word-card-footer">
                  <span v-if="wordCard.sources.length === 0 && !wordCard.dictionaryEntry">数据来自开放词典</span>
                  <template v-for="(source, index) in wordCard.sources" :key="source.id"><span v-if="index > 0" class="fr-word-source-sep" aria-hidden="true">·</span><a v-if="source.url" :href="source.url" target="_blank" rel="noopener noreferrer">{{ source.label }}</a><span v-else>{{ source.label }}</span></template>
                </footer>
                <DictionaryCardTools v-if="extensionDictionaryWorkspace && dictionaryToolEntry && dictionaryWorkspace" :key="`${wordLookupRequestId}-${wordCard.normalizedWord}`" :entry="dictionaryToolEntry" :workspace="dictionaryWorkspace" :context="dictionaryContext" :explanation="readingPanelRef?.getCompletedAnswer?.() || ''" :dark="isDarkTheme" />
              </div>
            </template>
          </section>
          <div v-if="isWordSelection && wordCardError" class="fr-word-fallback-note" role="status"><span>{{ wordCardError }}</span><button type="button" @click="retryWordCard">重查词典</button></div>
          <div v-if="(selectionSettings.mode === 'bilingual' || (translationResult && !hasDistinctTranslationResult)) && !isWordCardVisible" class="fr-text-block fr-original-text">
            <div class="fr-text-block-header">
              <span class="fr-text-label">原文</span>
              <div class="fr-text-actions">
                <button class="fr-text-copy-btn" :class="{ 'fr-copied': isCopied('source') }" data-copy-kind="source" type="button" :title="copyButtonTitle('source')" :aria-label="copyButtonTitle('source')" @click="copyText(selectedText, 'source')">
                  <svg v-if="isCopied('source')" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                  <span>{{ isCopied('source') ? '已复制' : '复制' }}</span>
                </button>
                <button class="fr-text-audio-btn" :class="{ 'is-playing': isCurrentAudio('source'), 'is-loading': isPreparingCurrentAudio('source') }" type="button" :aria-label="audioLabel('source')" :title="audioLabel('source')" :aria-pressed="isActiveOrPreparingAudio('source')" :aria-busy="isPreparingCurrentAudio('source')" @click="toggleAudio(selectedText, 'source')">
                  <svg v-if="isPreparingCurrentAudio('source')" :class="['fr-audio-spinner', { 'fr-static': !config.animations }]" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke-dasharray="36 16" /></svg>
                  <svg v-else-if="isCurrentAudio('source')" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M16 9.5a4.5 4.5 0 0 1 0 5M18.5 7a8 8 0 0 1 0 10" /></svg>
                </button>
              </div>
            </div>
            <pre dir="auto"><template v-for="(part, index) in sourceTextParts" :key="index"><code v-if="part.kind === 'code'" class="fr-inline-code">{{ part.text }}</code><SpeechFollowText v-else :text="part.text" :offset="part.offset" :progress="sourceAudioProgress" /></template></pre>
          </div>
          <div v-if="(selectionSettings.mode === 'bilingual' || selectionSettings.mode === 'translation-only') && hasDistinctTranslationResult && !isWordCardVisible" class="fr-text-block fr-translation-result">
            <div class="fr-text-block-header">
              <span class="fr-text-label">译文</span>
              <div class="fr-text-actions">
                <button class="fr-text-copy-btn" :class="{ 'fr-copied': isCopied('translation') }" data-copy-kind="translation" type="button" :title="copyButtonTitle('translation')" :aria-label="copyButtonTitle('translation')" @click="copyText(translationResult, 'translation')">
                  <svg v-if="isCopied('translation')" viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6" /></svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
                  <span>{{ isCopied('translation') ? '已复制' : '复制' }}</span>
                </button>
                <button class="fr-text-audio-btn" :class="{ 'is-playing': isCurrentAudio('translation'), 'is-loading': isPreparingCurrentAudio('translation') }" type="button" :aria-label="audioLabel('translation')" :title="audioLabel('translation')" :aria-pressed="isActiveOrPreparingAudio('translation')" :aria-busy="isPreparingCurrentAudio('translation')" @click="toggleAudio(translationResult, 'translation')">
                  <svg v-if="isPreparingCurrentAudio('translation')" :class="['fr-audio-spinner', { 'fr-static': !config.animations }]" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke-dasharray="36 16" /></svg>
                  <svg v-else-if="isCurrentAudio('translation')" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" /></svg>
                  <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" /><path d="M16 9.5a4.5 4.5 0 0 1 0 5M18.5 7a8 8 0 0 1 0 10" /></svg>
                </button>
              </div>
            </div>
            <pre dir="auto"><template v-for="(part, index) in translatedTextParts" :key="index"><code v-if="part.kind === 'code'" class="fr-inline-code">{{ part.text }}</code><SpeechFollowText v-else :text="part.text" :offset="part.offset" :progress="translationAudioProgress" /></template></pre>
          </div>
          <div v-if="error && (translationResult || wordCard)" class="fr-inline-error"><span>{{ error }}</span><span class="fr-error-actions"><button type="button" @click="retryTranslation">重试</button><button v-if="isAuthenticationErrorCurrent(authenticationError)" type="button" :disabled="!!openingAuthenticationSettings" @click="openAuthenticationSettings">{{ translateLegacy('配置服务') }}</button></span></div>
        </div>
      </div>
      <div v-if="!readingMode" class="fr-card-footer">
        <div class="fr-selection-target" :class="{ 'is-overridden': selectionTargetOverride !== null, 'is-open': targetMenuOpen }">
          <button
            ref="target-trigger-ref"
            class="fr-selection-target-trigger"
            type="button"
            :title="t('selection.targetLanguageHint')"
            :aria-label="t('selection.targetLanguage')"
            aria-haspopup="listbox"
            :aria-expanded="targetMenuOpen ? 'true' : 'false'"
            @click="toggleTargetMenu"
            @keydown="handleTargetTriggerKeydown"
          >
            <UiIcon name="globe" :size="13" class="fr-selection-target-globe" />
            <span class="fr-selection-target-text" data-i18n-ignore>{{ effectiveTargetLabel }}</span>
            <UiIcon name="chevron-down" :size="12" class="fr-selection-target-chevron" />
          </button>
        </div>
        <div class="fr-card-footer-actions">
          <template v-if="DOCUMENT_ANNOTATIONS && canMarkDocumentSelection">
            <button class="fr-action-btn fr-selection-highlight" type="button" :title="t('document.pdfReading.annotationHighlight')" :aria-label="t('document.pdfReading.annotationHighlight')" @pointerdown.prevent @click="markDocumentSelection('highlight')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 16 9-12 4 3-9 12H8v-3ZM3 21h16" /></svg></button>
            <button class="fr-action-btn fr-selection-underline" type="button" :title="t('document.pdfReading.annotationUnderline')" :aria-label="t('document.pdfReading.annotationUnderline')" @pointerdown.prevent @click="markDocumentSelection('underline')"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3v8a6 6 0 0 0 12 0V3M4 21h16" /></svg></button>
          </template>
          <button v-if="shareCardAvailable && translationResult && !isLoading" class="fr-action-btn fr-share-card-entry" type="button" :title="t('shareCard.create')" :aria-label="t('shareCard.create')" @click="openShareCard({original: selectedText, translation: translationResult})"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 3h7v7M21 3l-9 9M10 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5" /></svg></button>
          <button
            v-if="config.vocabularyBookEnabled && selectedText && !isPrivateContext"
            class="fr-action-btn fr-vocabulary-btn"
            :class="{ 'fr-saved': isVocabularySaved }"
            type="button"
            :disabled="vocabularyBusy || !vocabularyAnswer"
            :title="vocabularyButtonTitle"
            :aria-label="vocabularyButtonTitle"
            :aria-pressed="isVocabularySaved"
            @click="saveVocabularyEntry"
          ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2.7 2.86 5.8 6.4.93-4.63 4.51 1.09 6.38L12 17.3l-5.72 3.02 1.09-6.38-4.63-4.51 6.4-.93L12 2.7Z" /></svg></button>
        </div>
      </div>
      <div class="fr-playing-status" :class="{'is-idle': !isPlaying && !isPreparingAudio, 'is-paused': isPaused}" :aria-hidden="!isPlaying && !isPreparingAudio" :aria-busy="isPreparingAudio" role="status">
        <template v-if="isPlaying || isPreparingAudio">
          <div v-if="audioPosition && !isPreparingAudio" class="fr-playback-progress-track" :class="{ 'is-seekable': Boolean(audio) }" role="progressbar" :aria-valuemin="0" :aria-valuemax="Math.round(audioPosition.duration)" :aria-valuenow="Math.round(audioPosition.currentTime)" @click="seekAudioToTrackClick">
            <span class="fr-playback-progress-fill" :style="{ width: `${playbackProgressPercent}%` }" />
          </div>
          <div class="fr-playing-meta">
            <span class="fr-playing-label">
              <svg v-if="isPreparingAudio" :class="['fr-audio-spinner fr-status-spinner', { 'fr-static': !config.animations }]" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8" stroke-dasharray="36 16" /></svg>
              <template v-if="isPreparingAudio">正在生成语音…</template>
              <template v-else-if="isPaused">{{ t('selectionTts.paused') }}</template>
              <template v-else>正在播放{{ currentAudioKind === 'source' ? '原文' : currentAudioKind === 'word' ? '单词' : '译文' }}</template>
            </span>
            <span v-if="isPlaying && !isPreparingAudio && activeAudioSourceLabel" class="fr-playback-source" :class="{ 'is-cached': currentAudioCached }" :title="activeAudioSourceTitle">
              <span v-if="currentAudioCached" class="fr-playback-cached-dot" aria-hidden="true" />
              <span>{{ activeAudioSourceLabel }}</span>
            </span>
          </div>
          <div class="fr-playback-controls">
            <span v-if="audioPosition && !isPreparingAudio" class="fr-playback-time" aria-hidden="true">{{ playbackTime(audioPosition.currentTime) }} / {{ playbackTime(audioPosition.duration) }}</span>
            <template v-if="isPlaying && !isPreparingAudio">
              <button class="fr-pause-btn" type="button" :aria-label="isPaused ? t('selectionTts.resume') : t('selectionTts.pause')" :title="isPaused ? t('selectionTts.resume') : t('selectionTts.pause')" :aria-pressed="isPaused" @click="togglePauseAudio">
                <svg v-if="isPaused" viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor" stroke="none" /></svg>
                <svg v-else viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6v12M15 6v12" /></svg>
              </button>
              <button v-for="control in seekControls" :key="control.offset" class="fr-seek-btn" type="button" :aria-label="control.label" :title="audioPosition ? control.label : '当前语音不支持按秒跳转'" :disabled="!audioPosition || (control.offset < 0 ? audioPosition.currentTime <= 0 : audioPosition.currentTime >= audioPosition.duration)" @click="seekAudio(control.offset)"><svg viewBox="0 0 24 24" aria-hidden="true"><path :d="control.offset < 0 ? 'M4 9a8 8 0 1 1 0 7M4 4v5h5' : 'M20 9a8 8 0 1 0 0 7M20 4v5h-5'" /><text x="12" y="16">5</text></svg></button>
              <button class="fr-rate-btn" type="button" :aria-label="t('selectionTts.speed', {rate: playbackRateLabel})" :title="t('selectionTts.speed', {rate: playbackRateLabel})" @click="cyclePlaybackRate">{{ playbackRateLabel }}x</button>
            </template>
            <button type="button" :aria-label="isPreparingAudio ? '停止生成语音' : '停止播放'" :title="isPreparingAudio ? '停止生成语音' : '停止播放'" @click="stopAudioFromUi">停止</button>
          </div>
        </template>
      </div>
      <div v-for="edge in popupResizeEdges" :key="edge" class="fr-popup-resize-handle" :class="`fr-popup-resize-${edge}`" :data-resize-edge="edge" aria-hidden="true" />
    </section>

    <div
      v-if="showTooltip && !readingMode && targetMenuOpen"
      ref="target-menu-ref"
      class="fr-selection-target-menu"
      :class="{ 'fr-dark-theme': isDarkTheme }"
      :style="targetMenuStyle"
      @pointerdown.stop
      @keydown="handleTargetMenuKeydown"
    >
      <div class="fr-selection-target-search-wrap">
        <UiIcon name="search" :size="13" class="fr-selection-target-search-icon" />
        <input
          ref="target-search-ref"
          :value="targetSearchQuery"
          class="fr-selection-target-search"
          type="text"
          data-i18n-ignore
          :placeholder="t('select.search')"
          :aria-label="t('select.search')"
          autocomplete="off"
          spellcheck="false"
          @focus="suppressSelectionRead()"
          @input="handleTargetSearchInput"
          @keydown.stop="handleTargetMenuKeydown"
          @keyup.stop
        />
      </div>
      <div ref="target-list-ref" class="fr-selection-target-list" role="listbox" :aria-label="t('selection.targetLanguage')">
        <div v-if="filteredTargetOptions.length === 0" class="fr-selection-target-empty" data-i18n-ignore>{{ t('select.noMatch') }}</div>
        <button
          v-for="(option, index) in filteredTargetOptions"
          :key="option.value"
          type="button"
          role="option"
          class="fr-selection-target-option"
          :class="{ 'is-selected': option.value === effectiveTargetLanguage, 'is-highlighted': index === highlightedTargetIndex }"
          :data-value="option.value"
          :aria-selected="option.value === effectiveTargetLanguage ? 'true' : 'false'"
          data-i18n-ignore
          @pointerenter="highlightedTargetIndex = index"
          @click="selectTargetOption(option.value)"
        >
          <span class="fr-selection-target-option-names">
            <span class="fr-selection-target-option-primary">{{ option.shortLabel }}</span>
            <span v-if="option.secondaryLabel" class="fr-selection-target-option-secondary">{{ option.secondaryLabel }}</span>
          </span>
          <span v-if="selectionTargetOverride !== null && option.value === selectionSettings.to" class="fr-selection-target-default-badge">{{ translateLegacy('默认') }}</span>
          <UiIcon v-if="option.value === effectiveTargetLanguage" name="check" :size="14" class="fr-selection-target-check" />
        </button>
      </div>
    </div>

    <div v-if="noticeMessage" class="fr-action-toast" :class="{ 'fr-dark-theme': isDarkTheme }" :style="noticeViewportStyle" role="status"><span>{{ noticeMessage }}</span><button v-if="noticeAction === 'open-vocabulary'" type="button" @click="openNoticeSettings">查看</button><button v-else-if="noticeAction === 'open-local-tts'" type="button" @click="openNoticeSettings">设置</button></div>
    <div v-else-if="copySuccess" class="fr-copy-success-toast" :class="{ 'fr-dark-theme': isDarkTheme }" role="status">{{ copySuccessMessage }}</div>
  </div>
</template>

<script setup lang="ts">
import {audioSpeechProgress, boundarySpeechProgress, parseSpeechCues, parseSpeechProgress, parseSpeechPlaybackPosition, seekSpeechTime, speechTextTokens, type SpeechProgress, type SpeechPlaybackPosition, type SpeechCue} from '@/src/core/tts/speechProgress';
import {nextSelectionTtsRatePreset, normalizeSelectionTtsRate} from '@/src/core/config/selectionTts';
import type {TtsSourceId} from '@/src/core/tts/backoff';
import {inferWordSpeechLanguage, loadBrowserSpeechVoices, selectBrowserSpeechVoice} from '@/src/features/selection-translation/speech/public';
import SpeechFollowText from './SpeechFollowText.vue';
import {hasDistinctTranslation} from '@/src/core/translation/result';
import {hypothesisSelectionAnchor} from '@/src/features/hypothesis/public';
import { computed, defineAsyncComponent, h, markRaw, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, toRaw, useTemplateRef, watch } from 'vue';
import browser from 'webextension-polyfill';
import {addRuntimeMessageListener} from '@/src/platform/browser/runtimeMessages';
import {getSafeVisualViewportRect, getVisualViewportRect, observeVisualViewport} from '@/src/platform/dom/visualViewport';
import {openShareCard, isShareCardMounted} from '@/src/features/share-card/public';
import {createClickSelectionController} from '@/src/features/selection-translation/content/clickSelection';
import {findClickSelectionHotkeyConflict, isClickSelectionAvailable, matchesClickSelectionShortcut} from '@/src/core/config/clickSelection';
import { config, configReady, requestConfigPatch, subscribeConfig } from '@/src/services/config/store';
import { translateText, translateTextBatch } from '@/src/services/translation/client';
import {BROWSER_TRANSLATION_PREPARATION_REQUIRED, BROWSER_TRANSLATION_UNAVAILABLE, serializeTranslationError} from '@/src/services/translation/errors';
import {detectlang, shouldSkipChineseSelection, shouldSkipTranslationForTarget} from '@/src/core/language/detect';
import { matchesConfiguredHotkey, matchesModifierOnlyHotkey, resolveConfiguredHotkey } from '@/src/core/hotkey';
import {describePartOfSpeech} from '@/src/core/language/partOfSpeech';
import type { WordCardData, WordPronunciation } from '@/src/features/selection-translation/services/wordDictionary';
import {EMPTY_DICTIONARY_FIELDS} from '@/src/core/config/dictionaryWorkspace';
import {normalizeDictionaryWord} from '../dictionary/model';
import { isSingleEnglishWord, normalizeEnglishWord } from '@/src/features/selection-translation/services/wordNormalization';
import { buildSelectionTargetOptions, calculateSelectionPopupPosition, chooseSelectionRect, collectEventShadowRoots, createMouseSelectionGestureTracker, createPendingModifierShortcutTracker, filterSelectionClientRects, getSelectionPopupAnchor, getEditableSelectionRoot, getSelectionPresentationDelayRemaining, isKeyboardSelectionKeydown, isPureModifierSelectionShortcut, isSingleStrayLetterSelection, normalizeSelectionText, readSelectionParts, resolveActiveSelection, resolveSelectionDirection, translateSelectionParts, normalizeSpeechLanguage, reconcileSelectionPresentation, resolveSelectionDictionaryFallback, resolveSelectionVocabularyAnswer, selectionReverseTarget, selectionTargetShortLabel, SelectionRequestTokenGate, shouldIgnoreSelection, summarizeSelectionContext, type SelectionAnswerCandidate, type SelectionContentRequest, type SelectionRect, type SelectionTextPart } from '@/src/features/selection-translation/core';
import {
  createSelectionTtsClientRequestId,
} from '@/src/features/selection-translation/protocol';
import { createSelectionTtsContentController } from '@/src/features/selection-translation/content/selectionTtsContentController';
import { setSelectionContextMenuHandler } from '@/src/features/selection-translation/content/contextMenuBridge';
import {normalizeSelectionPageZoom, SELECTION_PAGE_ZOOM_CHANGED, SELECTION_PAGE_ZOOM_REQUEST} from '@/src/features/selection-translation/pageZoom';
import { VOCABULARY_BOOK_CHANGED_MESSAGE, VOCABULARY_BOOK_MESSAGE, type VocabularyBookResponse } from '@/src/features/vocabulary/protocol';
import type {ReadingPanel as ReadingPanelComponent} from '@/src/features/reading-assistant/ui/panel/public';
import {captureReadingSelection, createReadingEvidenceAnchor, type ReadingEvidenceAnchor, type ReadingSelection} from '@/src/features/reading-assistant/public';
import {getSelectionActiveElement, isSelectionTextControl, isTextControlSelectionCurrent, readTextControlSelection,
  type SelectionTextControl, type TextControlSelection} from '@/src/features/selection-translation/core/selectionSource';
import {captureMaterialSelection, beginMaterialCapture, completeMaterialCapture} from '@/src/features/vocabulary/material/public';
import {projectMaterialOriginalText} from '@/src/features/vocabulary/material/text/public';
import {HARNESS_ACTIONS, getHarnessModelCacheKey, isReadingActionSupported, isReadingService, normalizeHarnessPreferences, type HarnessActionId} from '@/src/core/config/harness';
import {services} from '@/src/core/config/catalog';
import {getFeatureModelOverrideById} from '@/src/core/config/featureServices';
import {useUiI18n} from '@/src/ui/i18n';
import UiIcon from '@/src/ui/components/UiIcon.vue';

const props = defineProps<{
  onSelectionRangeChange?: (range: Range | null) => void;
  onFocusedCardDismiss?: () => void;
  /** 扩展自有文档页可提供更严格的来源范围及纯文本上下文；普通网页继续使用默认规则。 */
  selectionAdapter?: {
    acceptsRange: (range: Range) => boolean;
    extractText?: (range: Range, nativeText: string) => string;
    normalizeText?: (text: string) => string;
    context?: (range: Range, text: string, limit: number) => {
      text: string;
      title: string;
      sourceUrl: string;
      document?: {fingerprint: string; page?: number; section?: string};
    };
    captureReading?: (range: Range, text: string, limit: number) => ReadingSelection;
    captureMaterial?: (range: Range, quote: string) => ReturnType<typeof captureMaterialSelection>;
    markSelection?: (range: Range, kind: 'highlight' | 'underline') => boolean;
    canMarkSelection?: (range: Range) => boolean;
    subscribeInvalidation?: (listener: () => void) => () => void;
  };
}>();
const uiI18n = useUiI18n();
const {t, translateLegacy} = uiI18n;
const dictionaryToolsFallback = {
  setup() {
    return () => h('p', {
      class: 'fr-word-fallback-note',
      'data-async-load-error': 'dictionary',
      'data-i18n-ignore': '',
      role: 'status',
    }, [h('span', t('diagnostics.context-invalid.title'))]);
  },
};
const DictionaryCardTools = defineAsyncComponent({
  loader: () => import('./DictionaryCardTools.vue').then(mod => mod.default).catch(() => dictionaryToolsFallback),
  onError(_error, _retry, fail) { fail(); },
  errorComponent: dictionaryToolsFallback,
});
const readingPanelFallback = {
  setup() {
    return () => h('div', {
      class: 'fr-error-state',
      'data-async-load-error': 'reading',
      'data-i18n-ignore': '',
    }, [
      h('div', {role: 'alert'}, [
        h('h3', t('diagnostics.context-invalid.title')),
        h('p', t('diagnostics.context-invalid.detail')),
      ]),
    ]);
  },
};
const ReadingPanel = defineAsyncComponent({
  loader: () => import('@/src/features/reading-assistant/ui/panel/public').then(mod => mod.ReadingPanel).catch(() => readingPanelFallback),
  onError(_error, _retry, fail) { fail(); },
  errorComponent: readingPanelFallback,
});
const shareCardAvailable = computed(() => {
  void selectionConfigVersion.value;
  return showTooltip.value && isShareCardMounted();
});

type SelectionTrigger = 'direct' | 'icon' | 'dot' | 'shortcut' | 'contextMenu';
type AudioKind = 'source' | 'translation' | 'word';
type CopyKind = 'source' | 'translation';
interface SelectionSnapshot { text: string; nativeText: string; rangeText: string; parts: SelectionTextPart[]; range: Range; control?: TextControlSelection; anchor: SelectionRect; popupAnchor?: SelectionRect; isForward: boolean; }
interface ContextMenuSelection { snapshot: SelectionSnapshot; rangeText: string; }
interface SelectionAuthenticationError { request: SelectionContentRequest; requestId: number; service?: string; }

const tooltipRef = useTemplateRef<HTMLElement>('tooltip-ref');
const readingPanelRef = useTemplateRef<InstanceType<typeof ReadingPanelComponent>>('reading-panel-ref');
const readingToolsTarget = useTemplateRef<HTMLElement>('reading-tools-target');
const targetTriggerRef = useTemplateRef<HTMLButtonElement>('target-trigger-ref');
const targetMenuRef = useTemplateRef<HTMLElement>('target-menu-ref');
const targetSearchRef = useTemplateRef<HTMLInputElement>('target-search-ref');
const targetListRef = useTemplateRef<HTMLElement>('target-list-ref');
const targetMenuOpen = ref(false);
const targetSearchQuery = ref('');
const highlightedTargetIndex = ref(0);
const targetMenuStyle = ref<Record<string, string>>({});
const selectionTranslatorIconUrl = browser.runtime.getURL('/icon/128.png');
const selectedText = ref('');
const selectionTargetOverride = ref<string | null>(null);
const manuallyRequestedSelection = ref(false);
const activeContentRequest = ref<SelectionContentRequest | null>(null);
const translationAnswer = ref<SelectionAnswerCandidate | null>(null);
const dictionaryAnswer = ref<SelectionAnswerCandidate | null>(null);
const translationResult = ref('');
const translationParts = ref<SelectionTextPart[]>([]);
const isLoading = ref(false);
const error = ref('');
const authenticationError = shallowRef<SelectionAuthenticationError | null>(null);
const openingAuthenticationSettings = shallowRef<{authentication: SelectionAuthenticationError} | null>(null);
const showIndicator = ref(false);
const showTooltip = ref(false);
const readingMode = ref(false);
const readingInitialAction = ref<HarnessActionId>();
const readingHistoryOnly = ref(false);
const readingSelection = ref<ReadingSelection | null>(null);
const freeReadingPending = ref(false);
let componentDisposed = false;
let freeReadingEnable: {selection: SelectionSnapshot; text: string; previousPreferences: string; nextPreferences: string; cancelled: boolean} | undefined;
function cancelFreeReadingEnable(): void { freeReadingEnable = undefined; freeReadingPending.value = false; }
function invalidateFreeReadingEnable(): void {
  // 保存不能取消，但失去选区所有权立即阻止迟到打开；确认前仍锁住乐观启用的讲解入口。
  if (freeReadingEnable) freeReadingEnable.cancelled = true;
}
let readingEvidenceAnchor: ReadingEvidenceAnchor | undefined;
const readingSourceRevision = ref(0);
let readingEvidenceScrollFrame: number | undefined;
function clearReadingEvidenceScroll(): void {
  if (readingEvidenceScrollFrame !== undefined) window.cancelAnimationFrame(readingEvidenceScrollFrame);
  readingEvidenceScrollFrame = undefined;
}
const locateReadingEvidence: ReadingEvidenceAnchor['locate'] = citation => {
  clearReadingEvidenceScroll();
  // instant scrollIntoView 的 scroll 事件在下一次绘制前派发；仅保留本次定位的两帧。
  readingEvidenceScrollFrame = window.requestAnimationFrame(() => {
    readingEvidenceScrollFrame = window.requestAnimationFrame(() => { readingEvidenceScrollFrame = undefined; });
  });
  const result = readingEvidenceAnchor?.locate(citation) ?? 'unavailable';
  if (result !== 'located') clearReadingEvidenceScroll();
  return result;
};
const clearReadingEvidence = () => { clearReadingEvidenceScroll(); readingEvidenceAnchor?.suspend(); };
const checkReadingEvidence = () => readingEvidenceAnchor?.check() ?? 'unavailable';
function disposeReadingEvidence(): void { clearReadingEvidenceScroll(); readingEvidenceAnchor?.dispose(); readingEvidenceAnchor = undefined; }
watch(readingSelection, selection => { if (!selection) disposeReadingEvidence(); }, {flush: 'sync'});
const copySuccess = ref(false);
const copiedTextKind = ref<CopyKind | null>(null);
const isDarkTheme = ref(false);
const indicatorStyle = ref<Record<string, string>>({});
const tooltipStyle = ref<Record<string, string>>({});
const popupPlacement = ref<'top' | 'bottom'>('bottom');
const pageZoom = ref(1);
const viewportKey = (rect: {left: number; top: number; right: number; bottom: number}) => `${rect.left},${rect.top},${rect.right},${rect.bottom}`;
const initialRawViewport = getVisualViewportRect();
let safeViewportInsets = {left: 0, top: 0, right: 0, bottom: 0};
let safeViewportInsetsMeasured = false;
let lastRawViewportKey = viewportKey(initialRawViewport);
function readSafeViewportAndCacheInsets() {
  const raw = getVisualViewportRect();
  lastRawViewportKey = viewportKey(raw);
  const safe = getSafeVisualViewportRect();
  safeViewportInsetsMeasured = true;
  safeViewportInsets = {
    left: Math.max(0, safe.left - raw.left),
    top: Math.max(0, safe.top - raw.top),
    right: Math.max(0, raw.right - safe.right),
    bottom: Math.max(0, raw.bottom - safe.bottom),
  };
  return safe;
}
function refreshViewportSize(): void {
  const raw = getVisualViewportRect();
  const key = viewportKey(raw);
  if (!safeViewportInsetsMeasured) {
    const rawChanged = key !== lastRawViewportKey;
    const unchangedFromInitial = toRaw(viewportSize.value) === initialRawViewport;
    const safe = readSafeViewportAndCacheInsets();
    if (unchangedFromInitial || rawChanged) viewportSize.value = safe;
    return;
  }
  if (key === lastRawViewportKey) return;
  lastRawViewportKey = key;
  const left = raw.left + safeViewportInsets.left;
  const top = raw.top + safeViewportInsets.top;
  const right = Math.max(left + 1, raw.right - safeViewportInsets.right);
  const bottom = Math.max(top + 1, raw.bottom - safeViewportInsets.bottom);
  viewportSize.value = {left, top, right, bottom, width: right - left, height: bottom - top};
}
const viewportSize = ref(initialRawViewport);
const touchInteraction = ref(false);
const px = (value: number) => value + 'px';
const noticeViewportStyle = computed(() => {
  const viewport = viewportSize.value, gap = touchInteraction.value ? 12 : 18;
  // 44px 动作加两侧9px内边距；先收外边距，极矮时再收内边距，不压小动作。
  const gapY = Math.min(gap, Math.max(0, (viewport.height - 62) / 2));
  const height = Math.max(1, viewport.height - gapY * 2), padding = Math.min(9, Math.max(0, (height - 44) / 2));
  // 与主卡使用相同的布局坐标；不假设键盘出现后的 innerHeight 仍是布局视口高度。
  return {
    left: px(viewport.right - gap), top: px(viewport.bottom - gapY),
    right: 'auto', bottom: 'auto', transform: 'translate(-100%, -100%)',
    maxWidth: px(Math.max(1, viewport.width - gap * 2)),
    maxHeight: px(height), paddingBlock: px(padding),
    '--fr-notice-content-height': px(Math.max(1, height - padding * 2)),
    alignItems: height < 44 ? 'flex-start' : 'center',
  };
});
const popupScale = computed(() => 1 / pageZoom.value);
const anchoredPopupMaxHeight = ref<number | null>(null);
// 正常卡至少保留140px内容外框和上下12px间距；不足时让整卡成为滚动所有者。
const isShortViewport = () => viewportSize.value.height < 140 * popupScale.value + 24
  || anchoredPopupMaxHeight.value !== null && anchoredPopupMaxHeight.value < 52 * popupScale.value;
const tooltipScaleStyle = computed(() => {
  const {width, height} = viewportSize.value, scale = popupScale.value, compact = isShortViewport();
  return {
    transform: `scale(${scale})`, transformOrigin: 'top left',
    maxWidth: px(Math.max(1, width - 24) / scale),
    maxHeight: px(Math.min(520, Math.max(1, height - (compact ? 0 : 20)) / scale)),
    ...(compact ? {'--fr-pad': px(Math.min(4, Math.max(0, (height / scale - 44) / 2)))} : {}),
  };
});
const snapshot = ref<SelectionSnapshot | null>(null);
const DOCUMENT_ANNOTATIONS = import.meta.env.BROWSER !== 'userscript';
const canMarkDocumentSelection = /*@__PURE__*/ computed(() => Boolean(props.selectionAdapter?.markSelection && snapshot.value
  && (props.selectionAdapter.canMarkSelection?.(snapshot.value.range) ?? true)));
function markDocumentSelection(kind: 'highlight' | 'underline'): void {
  const current = snapshot.value;
  if (!current || !isSelectionRangeConnected(current.range) || current.range.toString() !== current.rangeText
    || !props.selectionAdapter?.acceptsRange(current.range) || props.selectionAdapter.canMarkSelection?.(current.range) === false) return;
  if (props.selectionAdapter.markSelection?.(current.range, kind) === false) showNotice(t('document.pdfReading.annotationSelectionHint'));
}
watch(snapshot, current => {
  if (readingKeyboardFocus && current !== readingKeyboardFocus.selection) clearReadingKeyboardFocus();
  if (import.meta.env.BROWSER === 'safari' && readingCardPan && current !== readingCardPan.focus.selection) clearReadingKeyboardFocus();
  if (freeReadingEnable && current !== freeReadingEnable.selection) invalidateFreeReadingEnable();
}, {flush: 'sync'});
const isPlaying = ref(false);
const isPreparingAudio = ref(false);
const isPaused = ref(false);
const playbackRate = ref(normalizeSelectionTtsRate(config.selectionTtsRate));
const playbackRateLabel = computed(() => String(playbackRate.value));
const currentAudioSource = ref<TtsSourceId | 'dictionary' | null>(null);
const currentAudioVoice = ref('');
const currentAudioCached = ref(false);
const audioProgress = ref<SpeechProgress | null>(null);
const audioPosition = ref<SpeechPlaybackPosition | null>(null);
const playbackProgressPercent = computed(() => {
  const position = audioPosition.value;
  if (!position || position.duration <= 0) return 0;
  return Math.min(100, Math.max(0, (position.currentTime / position.duration) * 100));
});
const seekControls = [{offset:-5, label:'后退 5 秒'}, {offset:5, label:'前进 5 秒'}] as const;
const audioTextOffset = ref(0);
// 一次遍历计算 UTF-16 偏移；音频每帧更新只复用这些片段，不重新切片累计。
function textPartsWithOffsets(parts: readonly SelectionTextPart[] | undefined) {
  let offset = 0;
  return (parts ?? []).map(part => {
    const positioned = {...part, offset};
    offset += part.text.length;
    return positioned;
  });
}
const sourceTextParts = computed(() => textPartsWithOffsets(snapshot.value?.parts));
const translatedTextParts = computed(() => textPartsWithOffsets(translationParts.value));
function audioProgressFor(kind: AudioKind) {
  const progress = isPlaying.value && currentAudioKind.value === kind ? audioProgress.value : null;
  return progress ? {...progress,start:progress.start+audioTextOffset.value,end:progress.end+audioTextOffset.value} : null;
}
const sourceAudioProgress = computed(() => audioProgressFor('source'));
const translationAudioProgress = computed(() => audioProgressFor('translation'));
const currentAudioKind = ref<AudioKind | null>(null);
const currentAudioText = ref('');
const currentAudioKey = ref('');
const wordCard = ref<WordCardData | null>(null);
const isWordCardLoading = ref(false);
const isWordCardSupportLoading = ref(false);
const wordCardError = ref('');
const showChineseSupport = ref(true);
const noticeMessage = ref('');
const noticeAction = ref<'open-vocabulary' | 'open-local-tts' | null>(null);
const isVocabularySaved = ref(false);
const vocabularyBusy = ref(false);

let readingHoverTimer: number | null = null;
let entryDismissTimer: number | null = null;
let selectionFrame: number | null = null;
let clickSelectionFirstReadPending = false;
let positionFrame: number | null = null;
let positionRevision = 0;
let pendingPositionRefreshSelection = true;
let pendingPopupAnchorRefresh = false;
let zoomRequestGeneration = 0;
let selectionLossTimer: number | null = null;
let selectionPresentationTimer: number | null = null;
let selectionPresentationVersion = 0;
let selectionSettledAt = 0;
let pendingSelectionPresentation: 'indicator' | 'tooltip' | null = null;
let translationAbortController: AbortController | null = null;
let translationRequestId = 0;
let wordLookupRequestId = 0;
let wordLookupAbortController: AbortController | null = null;
let copyTimer: number | null = null;
const vocabularyLookupGate = new SelectionRequestTokenGate();
const vocabularySaveGate = new SelectionRequestTokenGate();
let contentRequestGeneration = 0;
let noticeTimer: number | null = null;
let lastTrustedSelectionInteractionAt = 0;
let selectionPointerAnchor: {x: number; y: number; source?: SelectionSnapshot} | null = null;
const TRUSTED_SELECTION_INTERACTION_GRACE_MS = 1_500;
// 原生选区句柄可能由系统处理而不向网页继续派发 pointer 事件；只给明确的触摸会话有限宽限。
const TOUCH_SELECTION_GRACE_MS = 30_000;
const TOUCH_SELECTION_SETTLE_MS = 250;
let touchSelectionActiveUntil = 0;
let touchSelectionTimer: number | null = null;
let unsubscribeVisualViewport: (() => void) | null = null;
let readingFocusGestureAt: number | undefined;
let readingKeyboardTimer: number | undefined;
let readingKeyboardFocus: {input: HTMLElement; card: HTMLElement; selection: SelectionSnapshot;
  expiresAt: number; width: number; height: number; scale: number; landscape: boolean; rotating: boolean;
  revealViewport: typeof viewportSize.value; reveal?: boolean} | undefined;
let readingCardPan: {focus: NonNullable<typeof readingKeyboardFocus>; pointerId: number | undefined;
  x: number; y: number; local: boolean; expiresAt: number; width: number; scale: number; scrollY: number; travel: number} | undefined;

let audio: HTMLAudioElement | null = null;
let audioUrl = '';
let pageAudioProgressTimer: ReturnType<typeof setInterval> | undefined;
let pageAudioProgressTick: (() => void) | null = null;
let utterance: SpeechSynthesisUtterance | null = null;
let browserSpeechWatchdog: number | null = null;
let activeAudioSynthesizedRate = 1;
let pauseOpSeq = 0;
let currentAudioLanguage = '';
const ttsContentController = createSelectionTtsContentController({
  createClientRequestId: createSelectionTtsClientRequestId,
  stopRemote: (clientRequestId) => browser.runtime.sendMessage({
    type: 'selectionTtsStop',
    clientRequestId,
  }),
});
let isSelecting = false;
let activePointerId: number | null = null;
let selectionBeforeGesture: SelectionSnapshot | null = null;
let selectionChangedDuringGesture = false;
let clearTrustedGraceAfterRead = false;
const mouseSelectionTracker = createMouseSelectionGestureTracker();
const pendingModifierShortcut = createPendingModifierShortcutTracker();
let modifierWheelArmed = false;
let dismissedSelection: SelectionSnapshot | null = null;
// Safari/Firefox 触摸入口明确消费的快照拥有卡片；不复用会影响反向目标语言的手动翻译标志。
let touchOpenedSelection: SelectionSnapshot | null = null;
// Firefox 原生菜单可能只交付 pointerdown/up 而不合成 click；只记录入口本身的触摸手势。
let indicatorTouchGesture: {pointerId: number; x: number; y: number; selection: SelectionSnapshot; element: EventTarget | null} | null = null;
let ignoreIndicatorTouchClick = false;
let pendingSelectionShortcutUntil = 0;
let selectionShortcutHeld = false;
let uiPointerInteraction = false;
let suppressSelectionUntil = 0;
let systemThemeMedia: MediaQueryList | null = null;
let unsubscribeConfig: (() => void) | null = null;
let unsubscribeSelectionSource: (() => void) | null = null;
const runtimeMessageUnsubscribers: Array<() => void> = [];
let releaseContextMenuHandler: (() => void) | null = null;
// 原生菜单可能让 Selection 暂时折叠；只保存 trusted contextmenu 已审核的 Range，不从浏览器文本猜测 DOM 位置。
let contextMenuSelection: ContextMenuSelection | null = null;
// 部分站点在右键 pointerdown/mousedown 阶段清空原生选区；在 contextmenu 前暂存同一右键手势的已连接 Range。
let pendingContextMenuSelection: ContextMenuSelection | null = null;
let contextMenuSourceRejected = false;
const MAX_RECENT_SHADOW_ROOTS = 8;
let recentShadowRoots: ShadowRoot[] = [];
let tooltipResizeObserver: ResizeObserver | null = null;
const selectionConfigVersion = ref(0);
const clickSelectionState = ref<'idle' | 'start' | 'end'>('idle');
const clickSelectionNotice = ref('');
const clickSelection = createClickSelectionController({
  onStateChange: state => { clickSelectionState.value = state; clickSelectionNotice.value = ''; },
  onReject: reason => {
    clickSelectionNotice.value = {
      'range-too-large': '选区过长，请点击较近的终点',
      'protected-content': '此范围不支持，请换一个终点',
      'text-miss': clickSelectionState.value === 'start' ? '未点中文字，请点击起点' : '未点中文字，请点击终点',
      'same-point': '起点与终点相同，请换一个位置',
    }[reason];
  },
  onComplete: () => {
    isSelecting = false;
    uiPointerInteraction = false;
    suppressSelectionUntil = 0;
    dismissedSelection = null;
    lastTrustedSelectionInteractionAt = Date.now();
    scheduleSelectionRead();
    clickSelectionFirstReadPending = selectionFrame !== null;
  },
});
// 文档阅读器有自己的选区模型；此处只在普通网页启用两点选取。
watch(() => {
  selectionConfigVersion.value;
  if (props.selectionAdapter || !isClickSelectionAvailable(config)) return '';
  return `${config.selectionClickSelectHotkey}:${findClickSelectionHotkeyConflict(config, config.selectionClickSelectHotkey)}`;
}, () => clickSelection.cancel());
const readingPreferences = computed(() => {
  selectionConfigVersion.value;
  return normalizeHarnessPreferences(config.harness, config.customOpenAIProviders);
});
// 配置通知也包含外观等无关变更，只有模型输入变化才使阅读结果失效。
const readingModelRevision = ref(0);
watch(() => {
  selectionConfigVersion.value;
  return getHarnessModelCacheKey(config);
}, () => { readingModelRevision.value += 1; });
const readingEnabled = computed(() => selectionSettings.value.mode !== 'disabled' && readingPreferences.value.enabled && !freeReadingPending.value);
const canEnableFreeReading = computed(() => {
  selectionConfigVersion.value;
  // 新免费入口依赖扩展流式端口；不改 userscript 已有阅读配置。显式 AI 偏好不能被替换，默认B站可启用同一服务。
  return import.meta.env.BROWSER !== 'userscript' && selectionSettings.value.mode !== 'disabled' && !readingPreferences.value.enabled
    && !config.harness.service.trim() && !config.harness.model.trim()
    && (config.service === services.bilibili || !isReadingService(config.service, config.customOpenAIProviders));
});
const readingService = computed(() => {
  selectionConfigVersion.value;
  return readingPreferences.value.service || config.service;
});
const readingActions = computed(() => HARNESS_ACTIONS.filter(action => readingPreferences.value.actions.includes(action.id) && isReadingActionSupported(readingService.value, action.id)));
// 仅临时选择当前服务可用的动作；切换服务不会改写用户保存的动作和默认值。
const readingDefaultAction = computed(() => readingActions.value.find(action => action.id === readingPreferences.value.defaultAction)?.id
  || readingActions.value.find(action => action.id === 'meaning')?.id || readingActions.value[0]?.id || 'meaning');

watch(() => snapshot.value?.range ?? null, (range) => {
  props.onSelectionRangeChange?.(range);
}, { flush: 'post' });

const extensionDictionaryWorkspace = import.meta.env.BROWSER !== 'userscript';
const selectionShortcutTriggers = new Set(['Control', 'Alt', 'Shift', 'custom']);
const selectionSettings = computed(() => {
  // `config` 与内容脚本运行时共享，且会在 Vue 外部变更；用本地响应式版本让 Popup/Options
  // 的配置变化立即刷新当前选词界面，无需重新加载页面。
  selectionConfigVersion.value;
  return {
    trigger: config.selectionTranslatorTrigger,
    customHotkey: config.customSelectionTranslatorHotkey,
    delay: config.selectionTranslatorDelay,
    autoDismiss: config.selectionTranslatorAutoDismiss,
    mode: config.selectionTranslatorMode,
    theme: config.theme,
    from: config.from,
    to: config.to,
    bidirectional: config.selectionTranslatorBidirectional,
    dictionarySource: extensionDictionaryWorkspace && config.selectionDictionaryRecipe ? JSON.stringify([config.selectionDictionaryRecipe, config.selectionDictionaryWorkspace?.revision, config.selectionDictionaryWorkspace?.recipes.find(item => item.id === config.selectionDictionaryRecipe)]) : config.selectionDictionarySource,
    dictionaryRecipe: extensionDictionaryWorkspace ? config.selectionDictionaryRecipe || '' : '',
    dictionaryWorkspace: extensionDictionaryWorkspace ? config.selectionDictionaryWorkspace : undefined,
    service: config.selectionTranslationService || config.service,
    modelOverride: getFeatureModelOverrideById(config, 'selection', config.selectionTranslationService || config.service),
    model: `${getFeatureModelOverrideById(config, 'selection', config.selectionTranslationService || config.service) || config.model?.[config.selectionTranslationService || config.service] || ''}:${getFeatureModelOverrideById(config, 'selection', config.selectionTranslationService || config.service) ? '' : (config.customModel?.[config.selectionTranslationService || config.service] || '')}`,
  };
});
const selectionShortcutConfig = computed(() => selectionShortcutTriggers.has(selectionSettings.value.trigger)
  && selectionSettings.value.mode !== 'disabled'
  ? selectionSettings.value.trigger
  : 'none');
const selectionShortcut = computed(() => {
  const resolved = resolveConfiguredHotkey(selectionShortcutConfig.value, selectionSettings.value.customHotkey);
  return resolved === 'none' ? '' : resolved;
});
const triggerMode = computed<SelectionTrigger>(() => {
  if (selectionSettings.value.trigger === 'contextMenu') return 'contextMenu';
  if (selectionShortcut.value) return 'shortcut';
  if (selectionSettings.value.trigger === 'direct' || selectionSettings.value.trigger === 'dot') return selectionSettings.value.trigger;
  return 'icon';
});
const UI_SELECTION_SUPPRESSION_MS = 350;
const SELECTION_LOSS_GRACE_MS = 160;
const PENDING_SELECTION_SHORTCUT_MS = 250;

const selectedWord = computed(() => extensionDictionaryWorkspace && selectionSettings.value.dictionaryRecipe ? normalizeDictionaryWord(selectedText.value) : normalizeEnglishWord(selectedText.value));
const dictionaryWorkspace = computed(() => selectionSettings.value.dictionaryWorkspace);
const dictionaryContext = extensionDictionaryWorkspace ? computed(() => {
  if (!snapshot.value) return selectedText.value;
  try {return (props.selectionAdapter?.captureReading ?? captureReadingSelection)(snapshot.value.range, selectedText.value, 2000).sentence || selectedText.value;}
  catch {return selectedText.value;}
}) : '';
const dictionaryToolEntry = extensionDictionaryWorkspace ? computed(() => wordCard.value ? wordCard.value.dictionaryEntry || {...EMPTY_DICTIONARY_FIELDS,
  word: wordCard.value.word, phonetic: wordCard.value.phonetics[0]?.text || '', audio: wordCard.value.phonetics[0]?.audio || '',
  definition: wordCard.value.meanings.flatMap(item => item.definitions.map(definition => definition.definition)).join('\n'),
  example: wordCard.value.meanings.flatMap(item => item.definitions.map(definition => definition.example || '')).filter(Boolean).join('\n'),
  etymology: wordCard.value.origin || '', inflections: wordCard.value.inflections || '', source: wordCard.value.sources.map(item => item.label).join(', '), sourceUrl: wordCard.value.sources[0]?.url || ''} : null) : null;
const hasDistinctTranslationResult = computed(() => hasDistinctTranslation(selectedText.value, translationResult.value));
const selectionDirection = computed(() => resolveSelectionDirection({
  text: selectedText.value,
  configuredFrom: selectionSettings.value.from,
  configuredTo: selectionSettings.value.to,
  bidirectional: selectionSettings.value.bidirectional,
  manuallyRequested: manuallyRequestedSelection.value,
  targetOverride: selectionTargetOverride.value,
}));
const effectiveTargetLanguage = computed(() => selectionDirection.value.targetLanguage);
const effectiveSourceLanguage = computed(() => selectionDirection.value.sourceLanguage);
const selectionTargetOptions = computed(() => buildSelectionTargetOptions(effectiveTargetLanguage.value, selectionSettings.value.to));
const effectiveTargetLabel = computed(() => selectionTargetShortLabel(effectiveTargetLanguage.value));
const formattedTargetOptions = computed(() => {
  const activeUiLanguage = uiI18n.language?.value || config.uiLanguage || 'zh-CN';
  const isChineseUi = activeUiLanguage.toLowerCase().startsWith('zh');
  return selectionTargetOptions.value.map(option => {
    const segments = option.label.split(' / ').map(part => part.trim()).filter(Boolean);
    const preferredSecondary = segments.length > 1
      ? (isChineseUi ? segments[segments.length - 1] : segments[1])
      : '';
    const secondaryLabel = preferredSecondary && preferredSecondary.toLowerCase() !== option.shortLabel.toLowerCase()
      ? preferredSecondary
      : '';
    return {...option, secondaryLabel};
  });
});
const filteredTargetOptions = computed(() => {
  if (!targetMenuOpen.value) return [];
  const query = targetSearchQuery.value.trim().toLowerCase();
  if (!query) return formattedTargetOptions.value;
  return formattedTargetOptions.value.filter(option => (
    option.shortLabel.toLowerCase().includes(query)
    || option.label.toLowerCase().includes(query)
    || option.value.toLowerCase().includes(query)
  ));
});
watch(filteredTargetOptions, options => {
  if (!targetMenuOpen.value) return;
  const selectedIndex = options.findIndex(item => item.value === effectiveTargetLanguage.value);
  highlightedTargetIndex.value = selectedIndex >= 0 ? selectedIndex : 0;
});
const isWordSelection = computed(() => Boolean(selectedWord.value) && (Boolean(selectionSettings.value.dictionaryRecipe) || effectiveTargetLanguage.value !== 'en'
  && (effectiveSourceLanguage.value === 'auto' || /^en(?:-|$)/i.test(effectiveSourceLanguage.value))));
const isWordCardVisible = computed(() => isWordSelection.value && wordCard.value !== null);
const hasWordChineseSupport = computed(() => Boolean(wordCard.value?.meanings.some(meaning =>
  meaning.definitions.some(definition => (
    Boolean(definition.translatedDefinition && definition.translatedDefinition !== definition.definition)
    || Boolean(definition.translatedExample && definition.translatedExample !== definition.example)
  )),
)));
const isPrivateContext = browser.extension.inIncognitoContext === true;
const currentContentRequest = computed<SelectionContentRequest | null>(() => {
  const request = activeContentRequest.value;
  if (!request || snapshot.value?.text !== request.text || selectedText.value !== request.text
    || effectiveTargetLanguage.value !== request.targetLanguage) return null;
  return request;
});
const vocabularyAnswer = computed(() => resolveSelectionVocabularyAnswer(currentContentRequest.value, translationAnswer.value, dictionaryAnswer.value));
const vocabularyButtonTitle = computed(() => {
  if (vocabularyBusy.value) return t('reading.savingSource');
  if (!vocabularyAnswer.value) return '译文准备完成后可收藏';
  if (isVocabularySaved.value) return '已收藏；再次点击更新当前阅读上下文';
  return t('reading.saveSourceTitle');
});
const copySuccessMessage = computed(() => copiedTextKind.value === 'source' ? '已复制原文' : '已复制译文');

function updateTheme(): void {
  isDarkTheme.value = config.theme === 'dark' || (config.theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function toSelectionRect(rect: DOMRect | DOMRectReadOnly): SelectionRect {
  return { top: rect.top, right: rect.right, bottom: rect.bottom, left: rect.left, width: rect.width, height: rect.height };
}

function getComposedEventTarget(event: Event): EventTarget | null {
  return event.composedPath?.()[0] ?? event.target;
}

function rememberEventShadowRoots(event: Event | null | undefined): void {
  const roots = collectEventShadowRoots(event, document);
  if (roots.length === 0) return;
  const merged = [...roots];
  for (const existing of recentShadowRoots) {
    if (existing.host?.isConnected && existing.host.ownerDocument === document && !merged.includes(existing)) {
      merged.push(existing);
    }
    if (merged.length >= MAX_RECENT_SHADOW_ROOTS) break;
  }
  recentShadowRoots = merged.slice(0, MAX_RECENT_SHADOW_ROOTS);
}

function getCandidateShadowRoots(event?: Event): ShadowRoot[] {
  const roots = collectEventShadowRoots(event, document);
  const pruned: ShadowRoot[] = [];
  for (const existing of recentShadowRoots) {
    if (existing.host?.isConnected && existing.host.ownerDocument === document) pruned.push(existing);
  }
  recentShadowRoots = pruned;
  if (roots.length === 0) return pruned;
  const merged = [...roots];
  for (const existing of pruned) {
    if (!merged.includes(existing)) merged.push(existing);
  }
  return merged;
}

function isExtensionSelection(selection: Selection): boolean {
  const host = document.getElementById('fluent-read-selection-translator-container');
  return Boolean(host && typeof selection.containsNode === 'function' && selection.containsNode(host, true));
}

function readSelectionSnapshot(explicitRange?: Range, event?: Event, preferredControl?: SelectionTextControl): SelectionSnapshot | null {
  try {
    const active = explicitRange ? null : (preferredControl ?? getSelectionActiveElement(document));
    const control = !explicitRange && !props.selectionAdapter && isSelectionTextControl(active)
      ? readTextControlSelection(active)
      : undefined;
    if (control === null) return null;
    const resolved = explicitRange || control
      ? null
      : resolveActiveSelection(window, document, {
        shadowRoots: getCandidateShadowRoots(event),
        isIgnoredSelection: isExtensionSelection,
      });
    if (!explicitRange && !control && !resolved) return null;
    // 控件内部的文字来自值和明确的字符边界，DOM Range 仅锚定控件以定位浮层与原生 dialog。
    const range = control
      ? markRaw(document.createRange())
      : (explicitRange ?? resolved!.range).cloneRange();
    if (control) range.selectNode(control.element);
    if (!isSelectionRangeConnected(range)
      || !control && (props.selectionAdapter ? !props.selectionAdapter.acceptsRange(range) : shouldIgnoreSelection(range, true))) return null;
    const nativeText = control ? control.text : resolved ? resolved.nativeText : range.toString();
    const sourceText = props.selectionAdapter?.extractText?.(range, nativeText) ?? nativeText;
    const parts = control || props.selectionAdapter?.normalizeText
      ? [{kind: 'text' as const, text: props.selectionAdapter?.normalizeText?.(sourceText) ?? normalizeSelectionText(sourceText)}]
      : readSelectionParts(range, sourceText);
    const text = parts.map(part => part.text).join('');
    if (!text || text.length > 4096) return null;

    const isForward = control ? control.isForward : resolved ? resolved.isForward : true;
    const candidate = {text, nativeText, rangeText: range.toString(), parts, range, control: control ? markRaw(control) : undefined, isForward};
    if (selectionPointerAnchor?.source && !isSameSelection(selectionPointerAnchor.source, candidate as SelectionSnapshot)) selectionPointerAnchor = null;
    const rects = filterSelectionClientRects(Array.from(range.getClientRects()).map(toSelectionRect));
    const visualRects = rects.length > 0 ? rects : [toSelectionRect(range.getBoundingClientRect())];
    if (visualRects.every(rect => rect.width === 0 && rect.height === 0) && selectionPointerAnchor) {
      const {x, y} = selectionPointerAnchor;
      visualRects.splice(0, visualRects.length, {left: x, right: x + 1, top: y, bottom: y + 1, width: 1, height: 1});
    }
    const anchor = chooseSelectionRect(visualRects, isForward);
    if (!anchor || (anchor.width === 0 && anchor.height === 0)) return null;
    // 跨段时 Selection 会插入段落换行，Range 的序列化则可能直接拼接文本；各自只与同一种序列化核对。
    const result = {...candidate, anchor, popupAnchor: getSelectionPopupAnchor(visualRects, isForward)!};
    if (selectionPointerAnchor) selectionPointerAnchor.source = result;
    return result;
  } catch {
    // 文档/Range 在导航或宿主重绘期间失效时，据实返回缺选区，不让页面事件或菜单消息抛错。
    return null;
  }
}

function translateExplicitRange(range: Range): boolean {
  if (clickSelection.active || !config.on || config.disableSelectionTranslator || selectionSettings.value.mode === 'disabled') return false;
  const next = readSelectionSnapshot(range);
  if (!next) return false;
  isSelecting = false;
  activePointerId = null;
  cancelTouchSelectionRead();
  suppressSelectionRead();
  applySelection(next, true, false, true);
  return showTooltip.value;
}

function syncCurrentSelection(options?: {shortcutTriggered?: boolean; pointerAnchor?: {x: number; y: number} | null}): boolean {
  if (clickSelection.active || !config.on || config.disableSelectionTranslator || selectionSettings.value.mode === 'disabled') return false;
  if (options?.pointerAnchor) selectionPointerAnchor = {...options.pointerAnchor};
  const current = readSelectionSnapshot();
  if (!current) return false;
  suppressSelectionUntil = 0;
  isSelecting = false;
  activePointerId = null;
  cancelTouchSelectionRead();
  lastTrustedSelectionInteractionAt = Date.now();
  clearTrustedGraceAfterRead = false;
  applySelection(current, options?.shortcutTriggered === true);
  return snapshot.value !== null;
}

function isSelectionRangeConnected(range: Range): boolean {
  return Boolean(range.startContainer.isConnected && range.endContainer.isConnected
    && range.startContainer.ownerDocument === document && range.endContainer.ownerDocument === document
    && !range.collapsed);
}

function scheduleSelectionRead(shortcutTriggered = false): void {
  if (clickSelection.active) return;
  if (shortcutTriggered) pendingSelectionShortcutUntil = performance.now() + PENDING_SELECTION_SHORTCUT_MS;
  if (isSelecting || isSelectionReadSuppressed()) return;
  if (selectionFrame !== null) return;
  selectionFrame = window.requestAnimationFrame(() => {
    selectionFrame = null;
    clickSelectionFirstReadPending = false;
    const shouldTriggerShortcut = pendingSelectionShortcutUntil >= performance.now();
    const shouldClearGrace = clearTrustedGraceAfterRead;
    clearTrustedGraceAfterRead = false;
    pendingSelectionShortcutUntil = 0;
    if (!isSelecting && !isSelectionReadSuppressed()) {
      applySelection(readSelectionSnapshot(), shouldTriggerShortcut);
      if (shouldClearGrace && !isTouchSelectionActive()) lastTrustedSelectionInteractionAt = 0;
    }
  });
}

function cancelTouchSelectionRead(): void {
  if (touchSelectionTimer !== null) window.clearTimeout(touchSelectionTimer);
  touchSelectionTimer = null;
}

function isTouchSelectionActive(): boolean {
  return touchInteraction.value && Date.now() < touchSelectionActiveUntil;
}

function scheduleTouchSelectionRead(): void {
  cancelTouchSelectionRead();
  if (!isTouchSelectionActive() || isSelecting || isSelectionReadSuppressed() || contextMenuSourceRejected) return;
  touchSelectionTimer = window.setTimeout(() => {
    touchSelectionTimer = null;
    if (!componentDisposed && isTouchSelectionActive() && document.visibilityState !== 'hidden') scheduleSelectionRead();
  }, TOUCH_SELECTION_SETTLE_MS);
}

function suppressSelectionRead(duration = UI_SELECTION_SUPPRESSION_MS): void {
  clickSelectionFirstReadPending = false;
  suppressSelectionUntil = Math.max(suppressSelectionUntil, performance.now() + duration);
  if (selectionFrame !== null) {
    window.cancelAnimationFrame(selectionFrame);
    selectionFrame = null;
  }
}

function isSelectionReadSuppressed(): boolean {
  return uiPointerInteraction || performance.now() < suppressSelectionUntil;
}

function isSelectionInTargetLanguage(text: string): boolean {
  if (extensionDictionaryWorkspace && selectionSettings.value.dictionaryRecipe && normalizeDictionaryWord(text)) return false;
  if (selectionSettings.value.bidirectional && selectionReverseTarget(text, config.to, config.from)) return false;
  return shouldSkipChineseSelection(text, config.to) || shouldSkipTranslationForTarget(text, config.to);
}

function isSameSelection(left: SelectionSnapshot | null, right: SelectionSnapshot): boolean {
  if (!left || left.text !== right.text || left.parts?.length !== right.parts?.length
    || left.parts?.some((part, index) => part.kind !== right.parts[index].kind || part.text !== right.parts[index].text)) return false;
  if (left.control || right.control) return Boolean(left.control && right.control
    && left.control.element === right.control.element && left.control.start === right.control.start && left.control.end === right.control.end
    && left.control.value === right.control.value);
  return left.range.startContainer === right.range.startContainer
    && left.range.startOffset === right.range.startOffset
    && left.range.endContainer === right.range.endContainer
    && left.range.endOffset === right.range.endOffset;
}

function cancelSelectionLoss(): void {
  if (selectionLossTimer === null) return;
  window.clearTimeout(selectionLossTimer);
  selectionLossTimer = null;
}

function cancelSelectionPresentation(): void {
  cancelReadingHover();
  cancelEntryDismiss();
  if (selectionPresentationTimer !== null) {
    window.clearTimeout(selectionPresentationTimer);
    selectionPresentationTimer = null;
  }
  pendingSelectionPresentation = null;
  selectionPresentationVersion += 1;
}

function clearCopyFeedback(): void {
  if (copyTimer !== null) window.clearTimeout(copyTimer);
  copyTimer = null;
  copySuccess.value = false;
  copiedTextKind.value = null;
}

function resetSelectionContentState(clearSelectionText = false): void {
  clearReadingKeyboardFocus();
  translationRequestId += 1;
  translationAbortController?.abort();
  translationAbortController = null;
  wordLookupRequestId += 1;
  wordLookupAbortController?.abort();
  wordLookupAbortController = null;
  isLoading.value = false;
  activeContentRequest.value = null;
  translationAnswer.value = null;
  dictionaryAnswer.value = null;
  translationResult.value = '';
  translationParts.value = [];
  error.value = '';
  authenticationError.value = null;
  openingAuthenticationSettings.value = null;
  wordCard.value = null;
  isWordCardLoading.value = false;
  isWordCardSupportLoading.value = false;
  wordCardError.value = '';
  showChineseSupport.value = true;
  clearCopyFeedback();
  vocabularyLookupGate.invalidate();
  vocabularySaveGate.invalidate();
  isVocabularySaved.value = false;
  vocabularyBusy.value = false;
  if (clearSelectionText) selectedText.value = '';
  stopAudio();
}

function revealSelectionPresentation(
  presentation: 'indicator' | 'tooltip',
  expectedVersion: number,
): void {
  if (expectedVersion !== selectionPresentationVersion
    || pendingSelectionPresentation !== presentation
    || !snapshot.value) return;

  const expectedSelection = snapshot.value;
  const currentSelection = readSelectionSnapshot();
  if (!currentSelection || !isSameSelection(expectedSelection, currentSelection)) {
    hideAll();
    return;
  }

  snapshot.value = currentSelection;
  pendingSelectionPresentation = null;
  if (presentation === 'tooltip') {
    openTooltip();
    return;
  }
  showIndicator.value = true;
  showTooltip.value = false;
  updatePosition(false);
}

function scheduleSelectionPresentation(presentation: 'indicator' | 'tooltip'): void {
  if (!snapshot.value) return;
  if (selectionPresentationTimer !== null) {
    window.clearTimeout(selectionPresentationTimer);
    selectionPresentationTimer = null;
  }
  pendingSelectionPresentation = presentation;
  const expectedVersion = ++selectionPresentationVersion;
  const remaining = getSelectionPresentationDelayRemaining(
    selectionSettings.value.delay,
    selectionSettledAt,
    performance.now(),
  );
  if (remaining === 0) {
    revealSelectionPresentation(presentation, expectedVersion);
    return;
  }
  selectionPresentationTimer = window.setTimeout(() => {
    selectionPresentationTimer = null;
    revealSelectionPresentation(presentation, expectedVersion);
  }, remaining);
}

function scheduleSelectionLoss(): void {
  if (touchOpenedSelection && touchOpenedSelection === snapshot.value && showTooltip.value) {
    restoreSelectionSource();
    return;
  }
  // 明确打开的卡片拥有自己的选区快照，不因原生菜单收起或网页清除高亮取消请求。
  if (!snapshot.value || import.meta.env.BROWSER !== 'userscript'
    && (contextMenuSelection || manuallyRequestedSelection.value && showTooltip.value)) return;
  if (selectionLossTimer !== null) return;
  selectionLossTimer = window.setTimeout(() => {
    selectionLossTimer = null;
    if (isSelecting || isSelectionReadSuppressed()) return;
    const recoveredSelection = readSelectionSnapshot();
    if (recoveredSelection && isSameSelection(snapshot.value, recoveredSelection)) {
      applySelection(recoveredSelection);
      return;
    }
    hideAll();
  }, SELECTION_LOSS_GRACE_MS);
}

function applySelection(next: SelectionSnapshot | null, shortcutTriggered = false, readingTriggered = false, forced = false): void {
  if (!next) {
    if (!isSelecting) scheduleSelectionLoss();
    return;
  }
  if (!shortcutTriggered && isSameSelection(dismissedSelection, next)) return;
  dismissedSelection = null;
  cancelSelectionLoss();
  // 右键菜单是用户明确下达的指令：即使选区已是目标语言也照常出卡片，不静默丢弃。
  if (!forced && !shortcutTriggered && isSingleStrayLetterSelection(next.text)) { hideAll(); return; }
  if (!forced && !selectionSettings.value.dictionaryRecipe && shouldSkipChineseSelection(next.text, config.to)
    && !(selectionSettings.value.bidirectional && selectionReverseTarget(next.text, config.to, config.from))) { hideAll(); return; }
  if (isSameSelection(snapshot.value, next)) {
    if (forced) manuallyRequestedSelection.value = true;
    if (readingTriggered) openReading();
    else if (forced) openTooltip(true);
    else if (shortcutTriggered) scheduleSelectionPresentation('tooltip');
    return;
  }
  if (!forced && isSelectionInTargetLanguage(next.text)) { hideAll(); return; }
  cancelSelectionPresentation();
  selectionSettledAt = performance.now();
  touchOpenedSelection = null;
  resetSelectionContentState();
  selectionTargetOverride.value = null;
  manuallyRequestedSelection.value = forced;
  readingMode.value = false;
  readingSelection.value = null;
  resetPopupGeometry();
  snapshot.value = next;
  selectedText.value = next.text;
  ensurePageZoomSynced();
  const waitingForManualTrigger = !shortcutTriggered && (triggerMode.value === 'shortcut' || triggerMode.value === 'contextMenu' || selectionSettings.value.mode === 'disabled');
  showIndicator.value = false;
  showTooltip.value = false;
  updatePosition(false);
  if (readingTriggered) { openReading(); return; }
  if (forced) { openTooltip(true); return; }
  if (waitingForManualTrigger) return;
  scheduleSelectionPresentation(shortcutTriggered || triggerMode.value === 'direct' ? 'tooltip' : 'indicator');
}

// 指针只在本卡片内捕获；页面原有文本、按钮和滚动条不参与拖动。
const popupResizeEdges = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'] as const;
const popupManipulating = ref(false);
let manualPopupPosition: {left: number; top: number} | null = null;
let manualPopupSize: {width: number; height: number} | null = null;
let lockedPopupPlacement: 'top' | 'bottom' | null = null;
let lastMeasuredPopupSize: {width: number; height: number} | null = null;
let popupPositionManuallyAdjusted = false;
let popupGesture: {pointerId: number; x: number; y: number; rect: DOMRect; edge: string; element: HTMLElement} | null = null;
let pendingPopupPoint: {x: number; y: number} | null = null;
let popupGestureFrame: number | null = null;
let popupGestureRevision = 0;

function stopPopupGesture(event?: PointerEvent): void {
  const gesture = popupGesture;
  if (event && gesture && event.pointerId !== gesture.pointerId) return;
  // 松开时提交最后一个已接受的移动；取消、失焦和卸载直接作废未绘制的旧手势。
  if (event?.type === 'pointerup' && gesture) flushPopupGesture(gesture);
  popupGestureRevision += 1;
  if (popupGestureFrame !== null) window.cancelAnimationFrame(popupGestureFrame);
  popupGestureFrame = null;
  pendingPopupPoint = null;
  popupGesture = null;
  popupManipulating.value = false;
  if (gesture?.element.hasPointerCapture(gesture.pointerId)) gesture.element.releasePointerCapture(gesture.pointerId);
}

function resetPopupGeometry(): void {
  stopPopupGesture();
  cancelPositionUpdate();
  manualPopupPosition = null;
  manualPopupSize = null;
  lockedPopupPlacement = null;
  lastMeasuredPopupSize = null;
  anchoredPopupMaxHeight.value = null;
  popupPositionManuallyAdjusted = false;
}

function applyManualPopupGeometry(measured?: Pick<DOMRect, 'width'>): void {
  const element = tooltipRef.value;
  if (!element || !manualPopupPosition) return;
  refreshViewportSize();
  const scale = popupScale.value;
  const viewport = viewportSize.value;
  const width = Math.min(manualPopupSize?.width ?? measured?.width ?? element.getBoundingClientRect().width, Math.max(1, viewport.width - 24));
  const left = Math.max(viewport.left + 12, Math.min(manualPopupPosition.left, viewport.right - width - 12));
  const compact = isShortViewport();
  // 临时退化只改变呈现，不写回用户几何；常规卡仍保留左上角和原高度限制。
  const minimumHeight = popupPositionManuallyAdjusted || manualPopupSize ? 140 * scale : 1;
  const top = compact ? viewport.top : Math.max(viewport.top + 12, Math.min(manualPopupPosition.top, viewport.bottom - Math.min(minimumHeight, Math.max(1, viewport.height - 24)) - 12));
  const availableHeight = compact ? viewport.height : Math.max(1, viewport.bottom - top - 12);
  const height = manualPopupSize ? Math.min(manualPopupSize.height, availableHeight) : undefined;
  const maxHeight = compact ? availableHeight : Math.min(anchoredPopupMaxHeight.value ?? 520 * scale, availableHeight);
  if (!compact) {
    manualPopupPosition = {left, top};
    if (manualPopupSize) manualPopupSize = {width, height: height!};
  }
  tooltipStyle.value = {
    left: px(left), top: px(top),
    maxHeight: px((compact || manualPopupSize ? availableHeight : maxHeight) / scale),
    ...(manualPopupSize ? {width: px(width / scale)} : {}),
    ...(height !== undefined ? {height: px(height / scale)} : {}),
  };
  if (targetMenuOpen.value) void nextTick(updateTargetMenuPosition);
}

// 自动卡保留自然高度，为生成/播放底栏留出真实空间；手动尺寸仍由用户控制。
watch([readingMode, showTooltip], () => {
  if (readingMode.value || !showTooltip.value) {
    openingAuthenticationSettings.value = null;
    closeTargetMenu(false);
  }
}, {flush: 'sync'});

function beginPopupGesture(event: PointerEvent): void {
  const element = tooltipRef.value;
  const target = event.target;
  // document capture 先保存原焦点身份；只有实际卡片本地收到同一次按下才确认，不凭 Shadow host 猜目标。
  if (import.meta.env.BROWSER === 'safari' && readingCardPan) {
    if (event.isTrusted && event.pointerId === readingCardPan.pointerId && event.currentTarget === readingCardPan.focus.card
      && target instanceof Node && readingCardPan.focus.card.contains(target)) readingCardPan.local = true;
    else clearReadingKeyboardFocus();
  }
  if (isShortViewport() || !event.isTrusted || !event.isPrimary || event.button !== 0 || !element || !(target instanceof HTMLElement)) return;
  if (target.closest('button, summary, a, input, textarea, select, [contenteditable]')) return;
  const edge = target.dataset.resizeEdge ?? '';
  // 阅读工具菜单保留原生指针；顶栏空白（含 tab 条背景）与正文 <pre> 空白都可拖。
  if (target.matches('.fr-reading-tool-list') || target.closest('.fr-study-reading-tools')) return;
  const blank = target.matches('.fr-translation-tooltip, .fr-tooltip-content, .fr-translation-container, .fr-text-block, pre, .fr-study-toolbar, .fr-card-footer');
  // 触摸正文应滚动或选词，不让空白拖动吞掉原生平移；触摸仅从明确的标题栏移动卡片。
  if (event.pointerType === 'touch' && (edge || blank)) return;
  if (!edge && !target.closest('.fr-study-navigation') && !blank) return;
  // client 尺寸未经过卡片缩放；换到指针坐标后保留横向/纵向滚动条。
  if (!edge && blank) {
    const box = target.getBoundingClientRect();
    if (event.clientX >= box.left + (target.clientLeft + target.clientWidth) * popupScale.value
      || event.clientY >= box.top + (target.clientTop + target.clientHeight) * popupScale.value) return;
  }
  closeTargetMenu(false);
  event.preventDefault();
  stopPopupGesture();
  // 用户开始拖动或调整尺寸后，解除自动锚点的限高，仍由视口边缘约束手动卡片。
  anchoredPopupMaxHeight.value = null;
  popupPositionManuallyAdjusted = true;
  const rect = element.getBoundingClientRect();
  popupGesture = {pointerId: event.pointerId, x: event.clientX, y: event.clientY, rect, edge, element};
  element.setPointerCapture(event.pointerId);
  popupManipulating.value = true;
}

function movePopupGesture(event: PointerEvent): void {
  const gesture = popupGesture;
  if (!event.isTrusted || !gesture || event.pointerId !== gesture.pointerId) return;
  event.preventDefault();
  event.stopPropagation();
  pendingPopupPoint = {x: event.clientX, y: event.clientY};
  if (popupGestureFrame !== null) return;
  const revision = ++popupGestureRevision;
  popupGestureFrame = window.requestAnimationFrame(() => {
    if (revision !== popupGestureRevision) return;
    popupGestureFrame = null;
    flushPopupGesture(gesture);
  });
}

function flushPopupGesture(gesture: NonNullable<typeof popupGesture>): void {
  const point = pendingPopupPoint;
  if (popupGesture !== gesture || !point) return;
  pendingPopupPoint = null;
  const dx = point.x - gesture.x;
  const dy = point.y - gesture.y;
  const {rect, edge} = gesture;
  if (!edge) {
    manualPopupPosition = {left: rect.left + dx, top: rect.top + dy};
  } else {
    const viewport = viewportSize.value;
    const minWidth = Math.min(280 * popupScale.value, viewport.width - 24);
    const minHeight = Math.min(140 * popupScale.value, viewport.height - 24);
    let {left, top, right, bottom} = rect;
    if (edge.includes('w')) left = Math.max(viewport.left + 12, Math.min(rect.left + dx, right - minWidth));
    if (edge.includes('e')) right = Math.min(viewport.right - 12, Math.max(rect.right + dx, left + minWidth));
    if (edge.includes('n')) top = Math.max(viewport.top + 12, Math.min(rect.top + dy, bottom - minHeight));
    if (edge.includes('s')) bottom = Math.min(viewport.bottom - 12, Math.max(rect.bottom + dy, top + minHeight));
    manualPopupPosition = {left, top};
    manualPopupSize = {width: right - left, height: bottom - top};
  }
  // 手势从按下时的矩形算绝对位移，移动帧不用再读取写入后的卡片布局。
  applyManualPopupGeometry(rect);
}


function updatePosition(refreshSelection = true, refreshAnchor = false): void {
  const current = snapshot.value;
  if (!current) return;
  refreshViewportSize();
  const revision = positionRevision;
  // 内容尺寸变化复用选区缓存；视口和缩放变化只合帧重测自动卡，手动卡始终保留用户几何。
  if (showTooltip.value && manualPopupPosition && (popupPositionManuallyAdjusted || manualPopupSize || refreshSelection && !refreshAnchor || !current.anchor)) { applyManualPopupGeometry(); return; }
  const rects = refreshSelection
    ? filterSelectionClientRects(Array.from(current.range.getClientRects()).map(toSelectionRect))
    : [];
  const anchor = refreshSelection
    ? chooseSelectionRect(rects.length > 0 ? rects : [current.anchor], current.isForward)
    : current.anchor;
  if (!anchor) return;
  current.anchor = anchor;
  if (rects.length) current.popupAnchor = getSelectionPopupAnchor(rects, current.isForward)!;
  const viewport = viewportSize.value;
  const firefoxTouch = import.meta.env.BROWSER === 'firefox' && touchInteraction.value;
  const viewportInset = (touchInteraction.value ? 28 : 14) * popupScale.value;
  // Gecko 的原生触摸手柄还覆盖文字端点；锚点距离独立于视口边距，不能一起放大。
  const anchorOffset = (firefoxTouch ? 72 : touchInteraction.value ? 28 : 14) * popupScale.value;
  const minEntryLeft = viewport.left + viewportInset, maxEntryLeft = viewport.right - viewportInset;
  let entryLeft = current.isForward ? anchor.right + anchorOffset : anchor.left - anchorOffset;
  if (touchInteraction.value) {
    // 原生选区菜单在文字上方或下方；触摸入口放在端点所在行的侧面，不探测或猜测系统菜单尺寸。
    // 端点靠边时优先换到该行另一侧；整行都占满时仍由可见视口保留入口的完整触摸面积。
    const oppositeLeft = current.isForward ? anchor.left - anchorOffset : anchor.right + anchorOffset;
    if (entryLeft < minEntryLeft || entryLeft > maxEntryLeft) {
      if (oppositeLeft >= minEntryLeft && oppositeLeft <= maxEntryLeft) entryLeft = oppositeLeft;
      else if (firefoxTouch) {
        // 满行时选择远离两端的行内位置；普通夹边会把较大侧距重新压回原生手柄旁。
        const safeLeft = Math.max(anchor.left + anchorOffset, minEntryLeft);
        const safeRight = Math.min(anchor.right - anchorOffset, maxEntryLeft);
        if (safeLeft <= safeRight) entryLeft = (safeLeft + safeRight) / 2;
        // 极窄视口没有安全区时保留可见性退化，不声称此时仍能保证原生手柄侧距。
      }
    }
  }
  const rawEntryBottom = anchor.bottom + anchorOffset;
  const rawEntryTop = anchor.top - anchorOffset;
  const entryTop = touchInteraction.value
    ? (anchor.top + anchor.bottom) / 2
    : (rawEntryBottom > viewport.bottom - viewportInset && rawEntryTop >= viewport.top + viewportInset ? rawEntryTop : rawEntryBottom);
  indicatorStyle.value = {
    left: px(Math.max(minEntryLeft, Math.min(maxEntryLeft, entryLeft))),
    top: px(Math.max(viewport.top + viewportInset, Math.min(viewport.bottom - viewportInset, entryTop))),
  };
  if (showTooltip.value) void nextTick(() => {
    const tooltip = tooltipRef.value;
    if (!tooltip || !showTooltip.value || snapshot.value !== current || revision !== positionRevision) return;
    if (popupPositionManuallyAdjusted || manualPopupSize) { applyManualPopupGeometry(); return; }
    const rect = tooltip.getBoundingClientRect();
    lastMeasuredPopupSize = {width: rect.width, height: rect.height};
    // 自动限高会让实测高度暂时等于旧上限；恢复到默认自然上限参与重算，避免内容变化时在“放开/再次限高”间抖动。
    const measuredHeight = rect.height;
    const naturalHeight = anchoredPopupMaxHeight.value !== null && measuredHeight >= anchoredPopupMaxHeight.value - 1
      ? Math.max(measuredHeight, 520 * popupScale.value) : measuredHeight;
    const preferredPlacement = refreshAnchor ? null : lockedPopupPlacement;
    const stickyTop = !refreshAnchor && preferredPlacement === 'top' ? manualPopupPosition?.top ?? null : null;
    const position = calculateSelectionPopupPosition(
      import.meta.env.BROWSER === 'userscript' ? current.popupAnchor ?? anchor : hypothesisSelectionAnchor(current.popupAnchor ?? anchor, document),
      { width: rect.width, height: naturalHeight },
      viewportSize.value,
      undefined,
      undefined,
      {
        preferredPlacement,
        stickyTop,
        comfortHeight: Math.min(240 * popupScale.value, Math.max(120 * popupScale.value, Math.floor((viewportSize.value.height - 24) * 0.45))),
      },
    );
    lockedPopupPlacement = position.placement;
    manualPopupPosition = {left: position.left, top: position.top};
    anchoredPopupMaxHeight.value = position.maxHeight ?? null;
    applyManualPopupGeometry(rect);
    popupPlacement.value = position.placement;
  });
}

function schedulePositionUpdate(refreshSelection = true, refreshAnchor = false): void {
  if (!showIndicator.value && !showTooltip.value) return;
  // 内容变高复用缓存；只有视口/缩放变化才合帧重测 Range，避免换行后沿用旧行坐标。
  if (!refreshSelection) pendingPositionRefreshSelection = false;
  pendingPopupAnchorRefresh ||= refreshAnchor;
  if (positionFrame !== null) return;
  const revision = ++positionRevision;
  positionFrame = window.requestAnimationFrame(() => {
    if (revision !== positionRevision) return;
    positionFrame = null;
    const shouldRefreshSelection = pendingPositionRefreshSelection || pendingPopupAnchorRefresh;
    const shouldRefreshAnchor = pendingPopupAnchorRefresh;
    pendingPositionRefreshSelection = true;
    pendingPopupAnchorRefresh = false;
    updatePosition(shouldRefreshSelection, shouldRefreshAnchor);
    if (import.meta.env.BROWSER === 'safari' && readingKeyboardFocus?.reveal) {
      const focus = readingKeyboardFocus;
      void nextTick(() => revealReadingInput(focus, revision));
    }
  });
}

function scheduleAutomaticPopupResize(entries?: readonly ResizeObserverEntry[]): void {
  // ResizeObserver只需读取当前卡片和保存的选区锚点，不重测或克隆页面选区；忽略亚像素抖动避免重复重排。
  if (popupPositionManuallyAdjusted) return;
  const box = entries?.[0]?.borderBoxSize?.[0] ?? entries?.[0]?.contentRect;
  if (box && lastMeasuredPopupSize && manualPopupPosition) {
    const nextHeight = 'blockSize' in box ? box.blockSize : box.height;
    const nextWidth = 'inlineSize' in box ? box.inlineSize : box.width;
    if (Math.abs(nextHeight - lastMeasuredPopupSize.height) < 2 && Math.abs(nextWidth - lastMeasuredPopupSize.width) < 2) return;
  }
  schedulePositionUpdate(false);
}

function cancelPositionUpdate(): void {
  positionRevision += 1;
  if (positionFrame !== null) window.cancelAnimationFrame(positionFrame);
  positionFrame = null;
  pendingPositionRefreshSelection = true;
  pendingPopupAnchorRefresh = false;
}

function applyPageZoom(value: unknown): void {
  const nextZoom = normalizeSelectionPageZoom(value);
  const previousZoom = pageZoom.value;
  if (nextZoom === previousZoom) return;
  if (import.meta.env.BROWSER === 'safari' && readingKeyboardFocus) readingKeyboardFocus.reveal = false;
  stopPopupGesture();
  // 手动位置和尺寸以视口 CSS 像素保存；缩放后换算，才能保持屏幕上的实际位置和大小。
  const ratio = previousZoom / nextZoom;
  const selected = !popupPositionManuallyAdjusted ? snapshot.value : null;
  for (const geometry of [manualPopupPosition, manualPopupSize, selected?.anchor, selected?.popupAnchor]) {
    if (geometry) for (const [key, value] of Object.entries(geometry)) (geometry as Record<string, number>)[key] = value * ratio;
  }
  if (anchoredPopupMaxHeight.value !== null) anchoredPopupMaxHeight.value *= ratio;
  pageZoom.value = nextZoom;
  viewportSize.value = readSafeViewportAndCacheInsets();
  schedulePositionUpdate(true, true);
}

let pageZoomSynced = false;
function ensurePageZoomSynced(): void {
  if (pageZoomSynced) return;
  pageZoomSynced = true;
  void requestPageZoom();
}

async function requestPageZoom(): Promise<void> {
  const generation = ++zoomRequestGeneration;
  try {
    const response = await browser.runtime.sendMessage({type: SELECTION_PAGE_ZOOM_REQUEST}) as {success?: boolean; zoom?: unknown} | undefined;
    if (generation === zoomRequestGeneration && response?.success) applyPageZoom(response.zoom);
  } catch {
    // Userscript 等无 tabs.getZoom 的环境沿用页面默认尺寸。
  }
}

function handlePageZoomChanged(message: unknown): undefined {
  if (!message || typeof message !== 'object' || (message as {type?: unknown}).type !== SELECTION_PAGE_ZOOM_CHANGED) return undefined;
  pageZoomSynced = true;
  zoomRequestGeneration += 1;
  applyPageZoom((message as {zoom?: unknown}).zoom);
  return undefined;
}

function handleViewportResize(): void {
  if (import.meta.env.BROWSER === 'safari') readingKeyboardViewport();
  // 父卡下一帧会夹边移动；先收起菜单，避免沿用移动前的展开方向。
  readingPanelRef.value?.closeTools();
  // 视口宽度会改变自动卡片的真实宽度，不能继续用按下时的旧矩形夹边。
  stopPopupGesture();
  if (!showTooltip.value && !showIndicator.value && !snapshot.value && !noticeMessage.value) {
    safeViewportInsetsMeasured = false;
    lastRawViewportKey = '';
    pageZoomSynced = false;
    return;
  }
  viewportSize.value = readSafeViewportAndCacheInsets();
  if (import.meta.env.BROWSER === 'safari' && readingKeyboardFocus) {
    const focus = readingKeyboardFocus, previous = focus.revealViewport;
    focus.revealViewport = viewportSize.value;
    if (isShortViewport() && Date.now() < focus.expiresAt
      && (['width', 'height', 'top', 'left'] as const).some(key => previous[key] !== viewportSize.value[key])) focus.reveal = true;
  }
  schedulePositionUpdate(true, true);
  if (showTooltip.value || showIndicator.value || snapshot.value) {
    pageZoomSynced = true;
    void requestPageZoom();
  } else {
    pageZoomSynced = false;
  }
}

function openTooltip(forced = false): void {
  if (selectionSettings.value.mode === 'disabled') { hideAll(); return; }
  if (!snapshot.value || (!forced && !selectionTargetOverride.value && !manuallyRequestedSelection.value && isSelectionInTargetLanguage(snapshot.value.text))) { hideAll(); return; }
  if (forced) manuallyRequestedSelection.value = true;
  cancelSelectionPresentation();
  const wasVisible = showTooltip.value;
  showIndicator.value = true;
  showTooltip.value = true;
  readingMode.value = false;
  if (!wasVisible) tooltipStyle.value = {visibility: 'hidden'};
  if (!wasVisible || error.value || !activeContentRequest.value || (!translationResult.value && !isLoading.value && !isWordCardVisible.value)) void requestSelectionContent(snapshot.value.text);
  schedulePositionUpdate();
}

function cancelIndicatorTouch(): void {
  if (import.meta.env.BROWSER !== 'firefox') return;
  indicatorTouchGesture = null;
}

function beginIndicatorTouch(event: PointerEvent): void {
  if (import.meta.env.BROWSER !== 'firefox' || !event.isTrusted) return;
  cancelIndicatorTouch();
  ignoreIndicatorTouchClick = event.pointerType === 'touch';
  if (event.pointerType !== 'touch' || !event.isPrimary || event.button !== 0 || componentDisposed
    || !showIndicator.value || showTooltip.value || !snapshot.value
    || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
  indicatorTouchGesture = {pointerId: event.pointerId, x: event.clientX, y: event.clientY,
    selection: snapshot.value, element: event.currentTarget};
}

function trackIndicatorTouch(event: PointerEvent): void {
  if (import.meta.env.BROWSER !== 'firefox') return;
  const gesture = indicatorTouchGesture;
  if (!gesture || !event.isTrusted || event.pointerType !== 'touch') return;
  if (event.pointerId !== gesture.pointerId || !event.isPrimary
    || !(Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) <= 8 * popupScale.value)) cancelIndicatorTouch();
}

function finishIndicatorTouch(event: PointerEvent): void {
  if (import.meta.env.BROWSER !== 'firefox') return;
  const gesture = indicatorTouchGesture;
  cancelIndicatorTouch();
  if (!gesture || !event.isTrusted || !event.isPrimary || event.pointerType !== 'touch' || event.button !== 0
    || event.pointerId !== gesture.pointerId || event.currentTarget !== gesture.element
    || componentDisposed || document.visibilityState === 'hidden' || snapshot.value !== gesture.selection || !showIndicator.value || showTooltip.value
    || !(Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) <= 8 * popupScale.value)) return;
  // 来源 DOM 可在 down/up 之间替换而没有 selectionchange；只完成当时仍有效的同一来源。
  restoreSelectionSource();
  if (snapshot.value !== gesture.selection || !showIndicator.value) return;
  try {
    const live = readSelectionSnapshot();
    if (!live || !isSameSelection(gesture.selection, live)) return;
  } catch { return; }
  event.stopPropagation();
  openTooltipFromIndicator();
}

function leaveIndicator(): void {
  cancelReadingHover();
  cancelIndicatorTouch();
}

/** 仅显式触摸入口开启成功后清空同一原生选区；是否同时收起系统菜单仍由浏览器决定。 */
function openTooltipFromIndicator(event?: MouseEvent): void {
  // pointer 路径已处理过本轮触摸（包括取消）；键盘 detail=0 和其他平台仍保留 click 入口。
  if (import.meta.env.BROWSER === 'firefox' && ignoreIndicatorTouchClick && event
    && (event.detail !== 0 || (event as PointerEvent).pointerType === 'touch')) return;
  if (showTooltip.value) return;
  const current = snapshot.value, wasVisible = showTooltip.value;
  openTooltip();
  if ((import.meta.env.BROWSER !== 'safari' && import.meta.env.BROWSER !== 'firefox') || !touchInteraction.value || componentDisposed
    || wasVisible || !showTooltip.value || !current || snapshot.value !== current) return;
  try {
    const selection = resolveActiveSelection(window, document, {
      shadowRoots: getCandidateShadowRoots(),
      isIgnoredSelection: isExtensionSelection,
    })?.selection ?? window.getSelection();
    const live = readSelectionSnapshot();
    if (!selection || !live || !isSameSelection(current, live)) return;
    touchOpenedSelection = current;
    cancelSelectionLoss();
    cancelTouchSelectionRead();
    touchSelectionActiveUntil = 0;
    suppressSelectionRead();
    // 已保存 cloneRange、文本、parts 与锚点；不重新 addRange，也不干预后续新的正文选区。
    selection.removeAllRanges();
  } catch {
    // 选区 API 异常不能撤销已经打开且具有独立来源快照的卡片。
  }
}

function cancelReadingHover(): void {
  if (readingHoverTimer !== null) window.clearTimeout(readingHoverTimer);
  readingHoverTimer = null;
}

function scheduleIndicatorHover(event: PointerEvent): void {
  cancelEntryDismiss();
  cancelReadingHover();
  if (!event.isTrusted || event.pointerType !== 'mouse' || selectionSettings.value.trigger !== 'hover' || !snapshot.value) return;
  const expected = snapshot.value;
  readingHoverTimer = window.setTimeout(() => {
    readingHoverTimer = null;
    if (showIndicator.value && !showTooltip.value && isSameSelection(snapshot.value, expected)) openTooltip();
  }, readingPreferences.value.hoverDelay);
}

async function openSelectionSettings(): Promise<void> {
  const selection = snapshot.value, requestId = translationRequestId;
  const isCurrent = () => !componentDisposed && showTooltip.value && snapshot.value === selection && translationRequestId === requestId;
  if (!isCurrent()) return;
  try {
    const response = await browser.runtime.sendMessage({type: 'openOptionsPage', section: 'settings-selection'});
    if (response && typeof response === 'object' && 'success' in response && response.success === false && isCurrent()) showNotice('请从扩展设置进入划词翻译');
  }
  catch { if (isCurrent()) showNotice('请从扩展设置进入划词翻译'); }
}

function isAuthenticationErrorCurrent(authentication: SelectionAuthenticationError | null): boolean {
  return Boolean(authentication && authenticationError.value === authentication
    && authentication.requestId === translationRequestId && error.value && showTooltip.value && !readingMode.value
    && isContentRequestCurrent(authentication.request)
    && (authentication.service === undefined || authentication.service === (config.selectionTranslationService || config.service)));
}

async function openAuthenticationSettings(): Promise<void> {
  const authentication = authenticationError.value;
  if (!authentication || !isAuthenticationErrorCurrent(authentication) || openingAuthenticationSettings.value) return;
  const action = {authentication};
  openingAuthenticationSettings.value = action;
  const isCurrent = () => openingAuthenticationSettings.value === action && isAuthenticationErrorCurrent(authentication);
  try {
    const response = await browser.runtime.sendMessage({type: 'openOptionsPage', section: 'settings-general'}) as {success?: unknown} | null | undefined;
    if (response?.success !== true && isCurrent()) showNotice('无法打开设置，请从扩展菜单打开设置后重试');
  } catch {
    if (isCurrent()) showNotice('无法打开设置，请从扩展菜单打开设置后重试');
  } finally {
    if (openingAuthenticationSettings.value === action) openingAuthenticationSettings.value = null;
  }
}

async function enableFreeReading(): Promise<void> {
  if (componentDisposed || freeReadingPending.value || !canEnableFreeReading.value || !snapshot.value || !showTooltip.value) return;
  const operation = {selection: snapshot.value, text: snapshot.value.text, previousPreferences: '', nextPreferences: '', cancelled: false};
  freeReadingEnable = operation;
  freeReadingPending.value = true;
  const isCurrent = () => !componentDisposed && !operation.cancelled && freeReadingEnable === operation
    && snapshot.value === operation.selection && snapshot.value.text === operation.text
    && selectedText.value === operation.text && showTooltip.value;
  try {
    // 初次水合可能带回用户已有的 AI 选择；读取完成后再确认资格，不能用默认草稿覆盖它。
    await configReady;
    if (!isCurrent() || !canEnableFreeReading.value) return;
    const preferences = normalizeHarnessPreferences({...config.harness, enabled: true, service: services.bilibili, model: ''}, config.customOpenAIProviders);
    operation.previousPreferences = JSON.stringify(readingPreferences.value);
    operation.nextPreferences = JSON.stringify(preferences);
    await requestConfigPatch({harness: preferences}, browser.runtime.sendMessage.bind(browser.runtime));
    await nextTick();
    if (!isCurrent() || JSON.stringify(readingPreferences.value) !== operation.nextPreferences) return;
    // 乐观配置期间不能触发讲解；确认成功且选区仍归本次操作所有才打开用户默认学习动作。
    cancelFreeReadingEnable();
    openReading(readingDefaultAction.value);
  } catch {
    if (isCurrent()) showNotice('启用免费 AI 讲解失败，请重试或从设置配置');
  } finally {
    if (freeReadingEnable === operation) cancelFreeReadingEnable();
  }
}

function syncReadingView(view: {action: HarnessActionId; history: boolean}): void {
  readingInitialAction.value = view.action;
  readingHistoryOnly.value = view.history;
}

function openReading(action: HarnessActionId = readingDefaultAction.value): void {
  if (!readingActions.value.some(item => item.id === action)) return;
  readingHistoryOnly.value = false;
  readingInitialAction.value = action;
  openReadingCard();
}

function openReadingHistory(): void {
  readingHistoryOnly.value = true;
  openReadingCard();
}

/** 材料定位是附加信息；宿主 DOM 或失效选区的读取失败不能中断阅读与原有收藏。 */
function captureMaterialSafely(range: Range, quote: string): ReturnType<typeof captureMaterialSelection> {
  if (isPrivateContext || snapshot.value?.control && snapshot.value.range === range) return;
  try { return props.selectionAdapter ? props.selectionAdapter.captureMaterial?.(range, quote) : captureMaterialSelection(range, quote); } catch { return; }
}

function openReadingCard(): void {
  if (!snapshot.value || !readingEnabled.value) return;
  if (shouldSkipChineseSelection(snapshot.value.text, effectiveTargetLanguage.value)) { hideAll(); return; }
  cancelSelectionPresentation();
  cancelSelectionLoss();
  if (!activeContentRequest.value || error.value || (!translationResult.value && !isLoading.value)) {
    void requestTranslation(beginSelectionContentRequest(snapshot.value.text));
  }
  stopAudio();
  if (!readingSelection.value) {
    readingSelection.value = (props.selectionAdapter?.captureReading ?? captureReadingSelection)(snapshot.value.range, snapshot.value.text,
      readingPreferences.value.contextMode === 'paragraph' ? readingPreferences.value.maxContextChars : 0);
    if (!isPrivateContext) readingSelection.value.material = captureMaterialSafely(snapshot.value.range, readingSelection.value.sentence || snapshot.value.text);
    disposeReadingEvidence();
    if (!snapshot.value.control) readingEvidenceAnchor = createReadingEvidenceAnchor(snapshot.value.range, readingSelection.value, {
      onInvalidate: () => { readingSourceRevision.value += 1; clearReadingEvidence(); },
    });
  }
  const wasVisible = showTooltip.value;
  readingMode.value = true;
  showIndicator.value = true;
  showTooltip.value = true;
  if (!wasVisible) tooltipStyle.value = {visibility: 'hidden'};
  schedulePositionUpdate();
}

function shouldUseWordCard(text: string): boolean {
  if (extensionDictionaryWorkspace && selectionSettings.value.dictionaryRecipe) return normalizeDictionaryWord(text) !== null;
  return isSingleEnglishWord(text) && effectiveTargetLanguage.value !== 'en'
    && (effectiveSourceLanguage.value === 'auto' || /^en(?:-|$)/i.test(effectiveSourceLanguage.value));
}

function beginSelectionContentRequest(text: string): SelectionContentRequest {
  resetSelectionContentState();
  const request = { text, sourceLanguage: effectiveSourceLanguage.value,
    targetLanguage: effectiveTargetLanguage.value, generation: ++contentRequestGeneration };
  activeContentRequest.value = request;
  return request;
}

function isContentRequestCurrent(request: SelectionContentRequest): boolean {
  if (props.selectionAdapter && snapshot.value && !props.selectionAdapter.acceptsRange(snapshot.value.range)) return false;
  const current = currentContentRequest.value;
  return Boolean(current && current.generation === request.generation && current.text === request.text && current.targetLanguage === request.targetLanguage);
}

function isResultSourceCurrent(request: SelectionContentRequest): boolean {
  const current = currentContentRequest.value;
  if (!current || current.generation !== request.generation || current.text !== request.text || current.targetLanguage !== request.targetLanguage) return false;
  restoreSelectionSource();
  return currentContentRequest.value === current;
}

function dictionaryDefinitions(card: WordCardData, targetLanguage: string): string {
  return resolveSelectionDictionaryFallback(targetLanguage, card.meanings.flatMap(meaning => meaning.definitions).map(definition => definition.translatedDefinition));
}

function requestSelectionContent(text: string): void {
  const request = beginSelectionContentRequest(text);
  void requestTranslation(request);
  if (shouldUseWordCard(text)) {
    void requestWordCard(request);
  }
  else {
    wordLookupRequestId += 1;
    wordCard.value = null;
    isWordCardLoading.value = false;
    wordCardError.value = '';
    dictionaryAnswer.value = null;
    isVocabularySaved.value = false;
    vocabularyBusy.value = false;
  }
  void refreshVocabularySaved(request);
}

function vocabularySourceLanguage(request: SelectionContentRequest): string {
  return request.sourceLanguage && request.sourceLanguage !== 'auto' ? request.sourceLanguage : detectlang(request.text);
}

async function refreshVocabularySaved(request: SelectionContentRequest): Promise<void> {
  if (!request.text.trim() || !config.vocabularyBookEnabled || isPrivateContext) {
    vocabularyLookupGate.invalidate();
    isVocabularySaved.value = false;
    return;
  }
  const requestToken = vocabularyLookupGate.begin();
  try {
    const response = await browser.runtime.sendMessage({type: VOCABULARY_BOOK_MESSAGE, action: 'getByTerm', term: request.text, sourceLanguage: vocabularySourceLanguage(request)}) as VocabularyBookResponse<unknown | null>;
    if (!vocabularyLookupGate.isCurrent(requestToken) || !isContentRequestCurrent(request)) return;
    isVocabularySaved.value = response?.success === true && Boolean(response.data);
  } catch {
    if (vocabularyLookupGate.isCurrent(requestToken)) isVocabularySaved.value = false;
  }
}

function selectionContextText(): string {
  if (snapshot.value?.control) return summarizeSelectionContext(snapshot.value.control.value, selectedText.value, 500, snapshot.value.control.start);
  const range = snapshot.value?.range;
  if (!range) return '';
  if (props.selectionAdapter?.context) return props.selectionAdapter.context(range, selectedText.value, 500).text;
  const boundary = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer as Element : range.startContainer.parentElement;
  const prose = boundary?.closest('p, li, blockquote, dd, dt, figcaption, article') || boundary?.parentElement;
  const original = prose ? projectMaterialOriginalText(prose, range) : undefined;
  // 超预算或失效时只保留实际选中文字，不回退到含双语译文的 textContent。
  return summarizeSelectionContext(original?.text || selectedText.value, selectedText.value, 500, original?.selection?.start);
}

function pageSourceUrl(): string {
  if (props.selectionAdapter?.context && snapshot.value) {
    return props.selectionAdapter.context(snapshot.value.range, selectedText.value, 0).sourceUrl;
  }
  try {
    const url = new URL(location.href);
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch { return ''; }
}

function selectionPageTitle(): string {
  return props.selectionAdapter?.context && snapshot.value
    ? props.selectionAdapter.context(snapshot.value.range, selectedText.value, 0).title || document.title
    : document.title;
}

async function saveVocabularyEntry(event: MouseEvent): Promise<void> {
  if (!event.isTrusted) return;
  const contentRequest = currentContentRequest.value;
  const answer = vocabularyAnswer.value;
  if (!config.vocabularyBookEnabled || !contentRequest || !answer || vocabularyBusy.value || isPrivateContext) return;
  const wasSaved = isVocabularySaved.value;
  vocabularyBusy.value = true;
  const requestToken = vocabularySaveGate.begin();
  const materialSelection = snapshot.value ? captureMaterialSafely(snapshot.value.range, contentRequest.text) : undefined;
  try {
    const adapterDocument = props.selectionAdapter?.context && snapshot.value
      ? props.selectionAdapter.context(snapshot.value.range, selectedText.value, 0).document
      : undefined;
    const context = {
      text: selectionContextText(),
      sourceUrl: pageSourceUrl(),
      pageTitle: selectionPageTitle(),
      ...(adapterDocument ? {document: adapterDocument} : {}),
      capturedAt: Date.now(),
    };
    const materialOperation = await beginMaterialCapture(materialSelection, isPrivateContext);
    if (!vocabularySaveGate.isCurrent(requestToken) || !isContentRequestCurrent(contentRequest)) return;
    const response = await browser.runtime.sendMessage({
      type: VOCABULARY_BOOK_MESSAGE,
      action: 'upsert',
      input: {
        term: contentRequest.text,
        sourceLanguage: vocabularySourceLanguage(contentRequest),
        targetLanguage: contentRequest.targetLanguage,
        translation: answer,
        phonetic: wordCard.value?.phonetics.find(item => item.text)?.text || '',
        partOfSpeech: wordCard.value?.meanings.map(meaning => meaning.partOfSpeech) || [],
        context,
      },
    }) as VocabularyBookResponse<unknown>;
    if (!vocabularySaveGate.isCurrent(requestToken) || !isContentRequestCurrent(contentRequest)) return;
    if (!response?.success || !response.data) throw new Error(response?.success ? '保存失败' : response?.error?.message || '保存失败');
    const entryId = (response.data as {id?: unknown}).id;
    if (typeof entryId === 'string') await completeMaterialCapture(materialOperation, {kind: 'vocabulary', id: entryId, excerpt: contentRequest.text}, () => vocabularySaveGate.isCurrent(requestToken) && isContentRequestCurrent(contentRequest));
    if (!vocabularySaveGate.isCurrent(requestToken) || !isContentRequestCurrent(contentRequest)) return;
    isVocabularySaved.value = true;
    showNotice(wasSaved ? '已更新当前阅读上下文' : t('reading.sourceSaved'), 'open-vocabulary', 6000);
  } catch (cause) {
    if (vocabularySaveGate.isCurrent(requestToken)) showNotice(cause instanceof Error ? `保存失败：${cause.message}` : '保存失败，未写入单词本');
  } finally {
    if (vocabularySaveGate.isCurrent(requestToken)) vocabularyBusy.value = false;
  }
}

function showNotice(message: string, action: 'open-vocabulary' | 'open-local-tts' | null = null, durationMs = 2600): void {
  refreshViewportSize();
  noticeMessage.value = message;
  noticeAction.value = action;
  if (noticeTimer !== null) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => { noticeMessage.value = ''; noticeAction.value = null; }, durationMs);
}

async function openNoticeSettings(): Promise<void> {
  const action = noticeAction.value, timer = noticeTimer;
  if (!action || !noticeMessage.value || componentDisposed) return;
  const isCurrent = () => !componentDisposed && noticeTimer === timer && noticeAction.value === action && Boolean(noticeMessage.value);
  try {
    const response = await browser.runtime.sendMessage({type: 'openOptionsPage',
      section: action === 'open-vocabulary' ? 'settings-vocabulary' : 'settings-selection'}) as {success?: unknown} | undefined;
    if (!isCurrent()) return;
    if (response?.success !== true) {
      showNotice('无法打开设置，请从扩展菜单打开设置后重试', action);
      return;
    }
    if (noticeTimer !== null) window.clearTimeout(noticeTimer);
    noticeTimer = null;
    noticeMessage.value = '';
    noticeAction.value = null;
  } catch {
    if (isCurrent()) showNotice('无法打开设置，请从扩展菜单打开设置后重试', action);
  }
}

async function requestTranslation(request: SelectionContentRequest): Promise<void> {
  const text = request.text;
  const parts = snapshot.value!.parts;
  translationAbortController?.abort();
  const controller = new AbortController();
  translationAbortController = controller;
  const requestId = ++translationRequestId;
  isLoading.value = true;
  error.value = '';
  authenticationError.value = null;
  openingAuthenticationSettings.value = null;
  let requestedService: string | undefined;
  try {
    const context = props.selectionAdapter?.context && snapshot.value
      ? props.selectionAdapter.context(snapshot.value.range, text, 4000) : undefined;
    const options = {signal: controller.signal, sourceLanguage: request.sourceLanguage, targetLanguage: request.targetLanguage, serviceOverride: selectionSettings.value.service,
      ...(selectionSettings.value.modelOverride ? {modelOverride: selectionSettings.value.modelOverride} : {}),
      ...(context ? {pageContext: context.text || text} : {})};
    requestedService = options.serviceOverride;
    const title = context?.title || document.title;
    const translated = parts.some(part => part.kind === 'code')
      ? await translateSelectionParts(parts, texts => translateTextBatch(texts, title, options))
      : [{kind: 'text' as const, text: await translateText(text, title, options)}];
    const result = translated.map(part => part.text).join('');
    if (requestId !== translationRequestId || !isResultSourceCurrent(request)) return;
    translationParts.value = translated;
    translationResult.value = result;
    translationAnswer.value = {...request, answer: result};
  } catch (cause) {
    if (requestId !== translationRequestId || !isResultSourceCurrent(request)) return;
    if (cause instanceof Error && cause.name === 'AbortError') return;
    console.error('Selection translation error:', cause);
    const {kind, code} = serializeTranslationError(cause);
    // 服务原样返回所选文本：如实展示原文并说明原因，保留重试与切换服务入口，而不是只报“翻译失败”。
    if (code === 'UNTRANSLATED_RESPONSE') {
      translationParts.value = [{kind: 'text', text}];
      translationResult.value = text;
      translationAnswer.value = {...request, answer: text};
      error.value = t('selection.untranslatedNotice');
      return;
    }
    error.value = code === BROWSER_TRANSLATION_PREPARATION_REQUIRED || code === BROWSER_TRANSLATION_UNAVAILABLE
      ? t(`diagnostics.${code}.detail`)
      : kind === 'authentication' ? '密钥或权限无效' : '翻译失败，请重试';
    authenticationError.value = kind === 'authentication' ? {request, requestId, service: requestedService} : null;
  } finally {
    if (translationAbortController === controller) translationAbortController = null;
    if (requestId === translationRequestId) isLoading.value = false;
  }
}

function retryTranslation(): void {
  if (!snapshot.value) return;
  requestSelectionContent(snapshot.value.text);
}

function chooseSelectionTarget(targetLanguage: string): void {
  const nextTarget = targetLanguage.trim();
  if (!snapshot.value || !nextTarget || nextTarget === effectiveTargetLanguage.value) return;
  suppressSelectionRead();
  selectionTargetOverride.value = nextTarget;
  void requestSelectionContent(snapshot.value.text);
}

function updateTargetMenuPosition(): void {
  if (!targetMenuOpen.value) return;
  const trigger = targetTriggerRef.value;
  if (!trigger || typeof trigger.getBoundingClientRect !== 'function') return;
  const rect = trigger.getBoundingClientRect();
  const viewport = viewportSize.value;
  const scale = popupScale.value;
  const margin = 12;
  const gap = 6 * scale;
  const width = Math.min(236, Math.max(184, (viewport.width - margin * 2) / scale));
  const scaledWidth = width * scale;
  const below = Math.max(0, viewport.bottom - rect.bottom - margin - gap);
  const above = Math.max(0, rect.top - viewport.top - margin - gap);
  const measuredHeight = targetMenuRef.value?.getBoundingClientRect().height || 0;
  const estimatedHeight = Math.min(288 * scale, measuredHeight || 288 * scale);
  const openUpward = below < estimatedHeight && above > below;
  const maxHeightPx = Math.max(112, Math.min(288, Math.floor(((openUpward ? above : below) || 240) / scale)));
  const finalScaledHeight = measuredHeight > 0 ? Math.min(measuredHeight, maxHeightPx * scale) : maxHeightPx * scale;
  const rawLeft = Math.max(viewport.left + margin, Math.min(rect.left, viewport.right - margin - scaledWidth));
  const rawTop = openUpward
    ? Math.max(viewport.top + margin, rect.top - gap - finalScaledHeight)
    : Math.min(viewport.bottom - margin - Math.min(finalScaledHeight, 120 * scale), rect.bottom + gap);
  targetMenuStyle.value = {
    left: px(rawLeft),
    top: px(rawTop),
    width: px(width),
    transform: `scale(${scale})`,
    transformOrigin: 'top left',
    '--fr-target-menu-max-height': px(maxHeightPx),
  };
}

function scrollTargetOptionIntoView(index: number): void {
  const list = targetListRef.value;
  if (!list) return;
  const option = list.querySelectorAll<HTMLElement>('[role="option"]')[index];
  option?.scrollIntoView?.({block: 'nearest'});
}

function closeTargetMenu(restoreFocus = false): void {
  if (!targetMenuOpen.value) return;
  targetMenuOpen.value = false;
  targetSearchQuery.value = '';
  if (restoreFocus) targetTriggerRef.value?.focus({preventScroll: true});
}

function dismissTargetMenu(): boolean {
  if (!targetMenuOpen.value) return false;
  closeTargetMenu(true);
  return true;
}

function openTargetMenu(): void {
  if (readingMode.value || !showTooltip.value) return;
  suppressSelectionRead();
  targetSearchQuery.value = '';
  const selectedIndex = formattedTargetOptions.value.findIndex(item => item.value === effectiveTargetLanguage.value);
  highlightedTargetIndex.value = selectedIndex >= 0 ? selectedIndex : 0;
  targetMenuOpen.value = true;
  updateTargetMenuPosition();
  void nextTick(() => {
    if (!targetMenuOpen.value) return;
    updateTargetMenuPosition();
    if (!touchInteraction.value) targetSearchRef.value?.focus({preventScroll: true});
    scrollTargetOptionIntoView(highlightedTargetIndex.value);
  });
}

function toggleTargetMenu(): void {
  if (targetMenuOpen.value) closeTargetMenu(false);
  else openTargetMenu();
}

function selectTargetOption(value: string): void {
  chooseSelectionTarget(value);
  closeTargetMenu(true);
}

function handleTargetSearchInput(event: Event): void {
  const target = event.target as {value?: unknown} | null;
  targetSearchQuery.value = typeof target?.value === 'string' ? target.value : '';
}

function handleTargetTriggerKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!targetMenuOpen.value) openTargetMenu();
  } else if (event.key === 'Escape' && targetMenuOpen.value) {
    event.preventDefault();
    event.stopPropagation();
    closeTargetMenu(true);
  }
}

function handleTargetMenuKeydown(event: KeyboardEvent): void {
  const options = filteredTargetOptions.value;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeTargetMenu(true);
    return;
  }
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    if (options.length === 0) return;
    highlightedTargetIndex.value = (highlightedTargetIndex.value + 1) % options.length;
    scrollTargetOptionIntoView(highlightedTargetIndex.value);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    if (options.length === 0) return;
    highlightedTargetIndex.value = (highlightedTargetIndex.value - 1 + options.length) % options.length;
    scrollTargetOptionIntoView(highlightedTargetIndex.value);
    return;
  }
  if (event.key === 'Enter') {
    const selected = options[highlightedTargetIndex.value];
    if (!selected) return;
    event.preventDefault();
    selectTargetOption(selected.value);
  }
}

async function sendWordCardRequest(word: string, targetLanguage: string, translateFields: boolean, signal: AbortSignal): Promise<{success?: boolean; data?: WordCardData | null}> {
  if (signal.aborted) throw new DOMException('Lookup aborted', 'AbortError');
  let onAbort!: () => void;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const interrupted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new DOMException('Lookup aborted', 'AbortError'));
    signal.addEventListener('abort', onAbort, {once: true});
    timer = setTimeout(() => reject(new Error('Dictionary lookup timed out')), 3_500);
  });
  try {
    return await Promise.race([browser.runtime.sendMessage({type: 'selectionWordLookup', word, targetLanguage, translateFields}), interrupted]) as {success?: boolean; data?: WordCardData | null};
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function retryWordCard(): void {
  const request = currentContentRequest.value;
  if (request) void requestWordCard(request);
}

async function requestWordCard(request: SelectionContentRequest): Promise<void> {
  const text = request.text;
  const word = extensionDictionaryWorkspace && selectionSettings.value.dictionaryRecipe ? normalizeDictionaryWord(text) : normalizeEnglishWord(text);
  if (!word) return;
  const requestId = ++wordLookupRequestId;
  wordLookupAbortController?.abort();
  const controller = new AbortController();
  wordLookupAbortController = controller;
  isWordCardLoading.value = true;
  isWordCardSupportLoading.value = false;
  wordCardError.value = '';
  try {
    const response = await sendWordCardRequest(word, request.targetLanguage, false, controller.signal);
    if (requestId !== wordLookupRequestId || !isResultSourceCurrent(request)) return;
    if (!response?.success) throw new Error('Dictionary response unavailable');
    if (!response.data) {
      wordCard.value = null;
      dictionaryAnswer.value = null;
      wordCardError.value = '未查到词典条目，请检查拼写；也可能是名称或新词。';
    } else {
      wordCard.value = response.data;
      dictionaryAnswer.value = {...request, answer: dictionaryDefinitions(response.data, request.targetLanguage)};
      isWordCardLoading.value = false;
      schedulePositionUpdate();
      if (response.data.dictionaryEntry) return;
      isWordCardSupportLoading.value = true;
      try {
        const enriched = await sendWordCardRequest(word, request.targetLanguage, true, controller.signal);
        if (requestId !== wordLookupRequestId || !isResultSourceCurrent(request)) return;
        if (enriched?.success && enriched.data) {
          wordCard.value = enriched.data;
          dictionaryAnswer.value = {...request, answer: dictionaryDefinitions(enriched.data, request.targetLanguage)};
        }
      } catch {
        // 辅助释义失败仍保留已经显示的词典原文，不重新进入整卡加载或未命中状态。
      }
    }
  } catch (cause) {
    if (requestId !== wordLookupRequestId || !isResultSourceCurrent(request)) return;
    console.warn('Selection word lookup unavailable:', cause);
    wordCard.value = null;
    dictionaryAnswer.value = null;
    wordCardError.value = '词典暂时未能返回结果，可稍后重查；译文会继续显示。';
  } finally {
    if (wordLookupAbortController === controller) wordLookupAbortController = null;
    if (requestId === wordLookupRequestId) {
      isWordCardLoading.value = false;
      isWordCardSupportLoading.value = false;
      schedulePositionUpdate();
    }
  }
}

function isCopied(kind: CopyKind): boolean {
  return copiedTextKind.value === kind;
}

function copyButtonTitle(kind: CopyKind): string {
  const label = kind === 'source' ? '原文' : '译文';
  return isCopied(kind) ? `已复制${label}` : `复制${label}`;
}

async function copyText(text: string, kind: CopyKind): Promise<void> {
  const value = text.trim();
  if (!value) return;
  const owner = translationRequestId;
  try {
    await navigator.clipboard.writeText(value);
    if (componentDisposed || owner !== translationRequestId) return;
    copiedTextKind.value = kind;
    copySuccess.value = true;
    if (copyTimer !== null) window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      copySuccess.value = false;
      copiedTextKind.value = null;
      copyTimer = null;
    }, 1500);
  } catch (cause) { console.error('Copy selection text failed:', cause); }
}

function sourceLanguage(text: string): string {
  const requestedSource = currentContentRequest.value?.sourceLanguage ?? config.from;
  return normalizeSpeechLanguage(requestedSource === 'auto' ? detectlang(text) : requestedSource, 'en-US');
}
function translationLanguage(): string { return normalizeSpeechLanguage(currentContentRequest.value?.targetLanguage ?? effectiveTargetLanguage.value, 'zh-CN'); }
function speechLanguage(text: string, kind: AudioKind): string { return kind === 'translation' ? translationLanguage() : sourceLanguage(text); }

watch(() => {
  selectionConfigVersion.value;
  return normalizeSelectionTtsRate(config.selectionTtsRate);
}, nextRate => { playbackRate.value = nextRate; });

function isKnownTtsSource(value: unknown): value is TtsSourceId {
  return value === 'edge' || value === 'youdao' || value === 'google' || value === 'openai' || value === 'local' || value === 'browser';
}

function inferAudioSource(source: unknown, voice: unknown): TtsSourceId | null {
  if (isKnownTtsSource(source)) return source;
  if (typeof voice !== 'string' || !voice.trim()) return null;
  if (/^(?:af|am|bf|bm|zf|zm)_/iu.test(voice)) return 'local';
  if (/google/iu.test(voice)) return 'google';
  if (/neural/iu.test(voice)) return 'edge';
  return null;
}

function resolveSourceBadgeLabel(source: TtsSourceId | 'dictionary' | null): string {
  switch (source) {
    case 'edge': return 'Edge';
    case 'youdao': return t('settings.tts.sourceYoudao');
    case 'google': return 'Google';
    case 'openai': return 'OpenAI';
    case 'local': return 'Kokoro';
    case 'browser': return t('settings.tts.sourceBrowser');
    case 'dictionary': return t('selectionTts.sourceDictionary');
    default: return '';
  }
}

const activeAudioSourceLabel = computed(() => resolveSourceBadgeLabel(currentAudioSource.value));
const activeAudioSourceTitle = computed(() => {
  const parts = [activeAudioSourceLabel.value, currentAudioVoice.value];
  if (currentAudioCached.value) parts.push(t('selectionTts.cachedBadge'));
  return parts.filter(Boolean).join(' · ');
});

function isCurrentAudio(kind: AudioKind, key = currentAudioText.value): boolean {
  return isPlaying.value && currentAudioKind.value === kind && currentAudioKey.value === key;
}
function isPreparingCurrentAudio(kind: AudioKind, key?: string): boolean {
  if (!isPreparingAudio.value || currentAudioKind.value !== kind) return false;
  return key === undefined ? true : currentAudioKey.value === key;
}
function isActiveOrPreparingAudio(kind: AudioKind, key?: string): boolean {
  return isPreparingCurrentAudio(kind, key) || isCurrentAudio(kind, key);
}
function audioLabel(kind: AudioKind): string {
  const label = kind === 'source' ? '原文' : kind === 'translation' ? '译文' : '单词';
  return isPreparingCurrentAudio(kind) ? '停止生成语音' : isCurrentAudio(kind) ? `停止播放${label}` : `播放${label}`;
}
function wordAudioKey(pronunciation: WordPronunciation): string {
  return pronunciation.audio || pronunciation.text || wordCard.value?.word || selectedText.value;
}
function wordAudioLabel(pronunciation: WordPronunciation): string {
  const label = pronunciation.label || '单词发音';
  if (isPreparingWordAudio(pronunciation)) return '停止生成语音';
  return isCurrentWordAudio(pronunciation) ? `停止播放${label}` : `播放${label}`;
}
function isCurrentWordAudio(pronunciation: WordPronunciation): boolean {
  return isCurrentAudio('word', wordAudioKey(pronunciation));
}
function isPreparingWordAudio(pronunciation: WordPronunciation): boolean {
  return isPreparingCurrentAudio('word', wordAudioKey(pronunciation));
}

function clearBrowserSpeechWatchdog(): void {
  if (browserSpeechWatchdog !== null) window.clearTimeout(browserSpeechWatchdog);
  browserSpeechWatchdog = null;
}

function computeRelativePlaybackRate(targetRate: number, bakedRate: number): number {
  const safeBaked = Number.isFinite(bakedRate) && bakedRate > 0 ? bakedRate : 1;
  return Math.round(Math.min(4, Math.max(0.25, targetRate / safeBaked)) * 100) / 100;
}

function releasePageAudio(): void {
  clearInterval(pageAudioProgressTimer);
  pageAudioProgressTimer = undefined;
  pageAudioProgressTick = null;
  if (audio) { audio.onended = audio.onerror = audio.ontimeupdate = audio.onseeked = audio.onloadedmetadata = audio.ondurationchange = null; audio.pause(); audio.removeAttribute('src'); audio = null; }
  if (audioUrl) URL.revokeObjectURL(audioUrl);
  audioUrl = '';
  audioPosition.value = null;
}

function followPageAudio(nextAudio: HTMLAudioElement, text: string, cues: readonly SpeechCue[] = []): void {
  const tokens = speechTextTokens(text);
  const tick = () => {
    if (audio !== nextAudio) return;
    audioPosition.value = parseSpeechPlaybackPosition({currentTime: nextAudio.currentTime, duration: nextAudio.duration});
    audioProgress.value = audioSpeechProgress(text, nextAudio.currentTime, nextAudio.duration, cues, tokens);
  };
  pageAudioProgressTick = tick;
  nextAudio.ontimeupdate = nextAudio.onseeked = nextAudio.onloadedmetadata = nextAudio.ondurationchange = tick;
  clearInterval(pageAudioProgressTimer);
  pageAudioProgressTimer = setInterval(tick, 100);
  tick();
}

function playbackTime(seconds: number): string {
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

async function seekAudio(offsetSeconds: -5 | 5): Promise<void> {
  if (!isPlaying.value || isPreparingAudio.value || !audioPosition.value) return;
  if (audio) {
    const time = seekSpeechTime(audio.currentTime, audio.duration, offsetSeconds);
    if (time === null) return;
    try { audio.currentTime = time; audio.ontimeupdate?.(new Event('timeupdate')); }
    catch { showNotice('语音跳转失败，请重试'); }
    return;
  }
  const clientRequestId = ttsContentController.getState().activeClientRequestId;
  if (!clientRequestId) return;
  const generation = ttsContentController.currentGeneration();
  try {
    const response = await browser.runtime.sendMessage({type: 'selectionTtsSeek', clientRequestId, offsetSeconds}) as {success?: boolean};
    if (ttsContentController.isCurrentGeneration(generation) && !response?.success) showNotice('语音跳转失败，请重试');
  } catch {
    if (ttsContentController.isCurrentGeneration(generation)) showNotice('语音跳转失败，请重试');
  }
}

function seekAudioToTrackClick(event: MouseEvent): void {
  if (!audio || !audioPosition.value || isPreparingAudio.value) return;
  const track = event.currentTarget as HTMLElement | null;
  const rect = track?.getBoundingClientRect();
  if (!rect || rect.width <= 0) return;
  const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
  const targetTime = ratio * audioPosition.value.duration;
  if (!Number.isFinite(targetTime)) return;
  try { audio.currentTime = targetTime; audio.ontimeupdate?.(new Event('timeupdate')); }
  catch { showNotice('语音跳转失败，请重试'); }
}

async function togglePauseAudio(): Promise<void> {
  if (!isPlaying.value || isPreparingAudio.value) return;
  const wantPause = !isPaused.value;
  const op = ++pauseOpSeq;
  const generation = ttsContentController.currentGeneration();
  if (audio) {
    const targetAudio = audio;
    try {
      if (wantPause) {
        clearInterval(pageAudioProgressTimer);
        pageAudioProgressTimer = undefined;
        targetAudio.pause();
        isPaused.value = true;
      } else {
        await targetAudio.play();
        if (op !== pauseOpSeq || !ttsContentController.isCurrentGeneration(generation) || !isPlaying.value || audio !== targetAudio || targetAudio.paused) return;
        isPaused.value = false;
        if (pageAudioProgressTick) {
          clearInterval(pageAudioProgressTimer);
          pageAudioProgressTimer = setInterval(pageAudioProgressTick, 100);
          pageAudioProgressTick();
        }
      }
    } catch {
      if (op === pauseOpSeq && ttsContentController.isCurrentGeneration(generation)) {
        showNotice(wantPause ? t('selectionTts.pauseFailed') : t('selectionTts.resumeFailed'));
      }
    }
    return;
  }
  if (utterance && 'speechSynthesis' in window) {
    try {
      if (wantPause) {
        window.speechSynthesis.pause?.();
        isPaused.value = true;
      } else {
        window.speechSynthesis.resume?.();
        isPaused.value = false;
      }
    } catch {
      showNotice(wantPause ? t('selectionTts.pauseFailed') : t('selectionTts.resumeFailed'));
    }
    return;
  }
  const clientRequestId = ttsContentController.getState().activeClientRequestId;
  if (!clientRequestId) return;
  try {
    const response = await browser.runtime.sendMessage({
      type: wantPause ? 'selectionTtsPause' : 'selectionTtsResume',
      clientRequestId,
    }) as {success?: boolean} | undefined;
    if (op !== pauseOpSeq || !ttsContentController.isCurrentGeneration(generation)) return;
    if (response?.success) isPaused.value = wantPause;
    else showNotice(wantPause ? t('selectionTts.pauseFailed') : t('selectionTts.resumeFailed'));
  } catch {
    if (op === pauseOpSeq && ttsContentController.isCurrentGeneration(generation)) {
      showNotice(wantPause ? t('selectionTts.pauseFailed') : t('selectionTts.resumeFailed'));
    }
  }
}

async function cyclePlaybackRate(): Promise<void> {
  const previousRate = playbackRate.value;
  const nextRate = nextSelectionTtsRatePreset(previousRate);
  playbackRate.value = nextRate;
  if (!isPlaying.value || isPreparingAudio.value) return;
  const relativeRate = computeRelativePlaybackRate(nextRate, activeAudioSynthesizedRate);
  if (audio) {
    try { audio.playbackRate = relativeRate; } catch { /* ignore */ }
    return;
  }
  const clientRequestId = ttsContentController.getState().activeClientRequestId;
  if (!clientRequestId) return;
  const generation = ttsContentController.currentGeneration();
  try {
    const response = await browser.runtime.sendMessage({
      type: 'selectionTtsSetRate',
      clientRequestId,
      rate: relativeRate,
    }) as {success?: boolean} | undefined;
    if (!ttsContentController.isCurrentGeneration(generation)) return;
    if (!response?.success) {
      if (playbackRate.value === nextRate) playbackRate.value = previousRate;
      showNotice(t('selectionTts.rateFailed'));
    }
  } catch {
    if (ttsContentController.isCurrentGeneration(generation)) {
      if (playbackRate.value === nextRate) playbackRate.value = previousRate;
      showNotice(t('selectionTts.rateFailed'));
    }
  }
}

function stopAudio(notifyRemote = true): void {
  pauseOpSeq += 1;
  ttsContentController.stop(notifyRemote);
  clearBrowserSpeechWatchdog();
  releasePageAudio();
  if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  utterance = null;
  activeAudioSynthesizedRate = 1;
  currentAudioLanguage = '';
  isPlaying.value = false;
  isPreparingAudio.value = false;
  isPaused.value = false;
  audioProgress.value = null;
  audioTextOffset.value = 0;
  currentAudioKind.value = null;
  currentAudioText.value = '';
  currentAudioKey.value = '';
  currentAudioSource.value = null;
  currentAudioVoice.value = '';
  currentAudioCached.value = false;
}

function stopAudioFromUi(): void { stopAudio(); }

function base64ToBlobUrl(audioBase64: string, contentType: string): string {
  const binary = atob(audioBase64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return URL.createObjectURL(new Blob([bytes], { type: contentType }));
}

interface EdgeSpeechResult {
  handled: boolean;
  error?: string;
  errorCode?: string;
}

async function playEdgeSpeech(text: string, language: string, kind: AudioKind, requestId: number): Promise<EdgeSpeechResult> {
  // 后台可能把播放权交给 Offscreen，也可能返回音频字节供当前页面播放；每一步都用代次校验
  // 丢弃旧请求，仅由当前代次在远端播放失败后继续降级到浏览器语音。
  const remoteRequest = ttsContentController.beginRemoteRequest();
  try {
    const response = await browser.runtime.sendMessage({
      type: 'selectionTts',
      text,
      language,
      rate: playbackRate.value,
      clientRequestId: remoteRequest.clientRequestId,
    }) as {
      success?: boolean;
      audioBase64?: string;
      contentType?: string;
      timings?: unknown;
      transport?: 'offscreen' | 'page';
      source?: unknown;
      voice?: unknown;
      cached?: unknown;
      synthesizedRate?: unknown;
      errorCode?: unknown;
      error?: string;
    };
    const remoteResult = ttsContentController.completeRemoteRequest(remoteRequest, response);
    if (remoteResult === 'stale') return {handled: true};
    if (remoteResult === 'failed') return {
      handled: false,
      error: response.error,
      errorCode: typeof response.errorCode === 'string' ? response.errorCode : undefined,
    };
    const resolvedSource = inferAudioSource(response.source, response.voice);
    const resolvedVoice = typeof response.voice === 'string' ? response.voice : '';
    const resolvedCached = response.cached === true;
    const bakedRate = typeof response.synthesizedRate === 'number' && Number.isFinite(response.synthesizedRate) && response.synthesizedRate > 0
      ? response.synthesizedRate
      : (response.source === 'youdao' || response.source === 'google' ? 1 : playbackRate.value);
    activeAudioSynthesizedRate = bakedRate;
    if (remoteResult === 'offscreen') {
      currentAudioKind.value = kind;
      currentAudioText.value = text;
      currentAudioSource.value = resolvedSource;
      currentAudioVoice.value = resolvedVoice;
      currentAudioCached.value = resolvedCached;
      isPaused.value = false;
      isPlaying.value = true;
      return {handled: true};
    }
    if (!response.audioBase64) return {
      handled: false,
      errorCode: typeof response.errorCode === 'string' ? response.errorCode : undefined,
    };
    const nextAudioUrl = base64ToBlobUrl(response.audioBase64, response.contentType || 'audio/mpeg');
    const nextAudio = new Audio(nextAudioUrl);
    nextAudio.preload = 'auto';
    nextAudio.playbackRate = computeRelativePlaybackRate(playbackRate.value, activeAudioSynthesizedRate);
    nextAudio.onended = () => { if (audio === nextAudio) { releasePageAudio(); stopAudio(); } };
    audio = nextAudio;
    followPageAudio(nextAudio, text, parseSpeechCues(response.timings));
    audioUrl = nextAudioUrl;
    currentAudioKind.value = kind;
    currentAudioText.value = text;
    if (kind !== 'word') currentAudioKey.value = text;
    currentAudioSource.value = resolvedSource;
    currentAudioVoice.value = resolvedVoice;
    currentAudioCached.value = resolvedCached;
    isPaused.value = false;
    isPlaying.value = true;
    try {
      await nextAudio.play();
      if (audio === nextAudio && ttsContentController.isCurrentGeneration(requestId)) {
        nextAudio.onerror = () => {
          if (audio !== nextAudio) return;
          stopAudio(false);
        };
      }
      return {handled: true};
    } catch (cause) {
      if (audio === nextAudio) releasePageAudio();
      if (ttsContentController.isCurrentGeneration(requestId)) {
        activeAudioSynthesizedRate = 1;
        isPlaying.value = false;
        isPaused.value = false;
        currentAudioKind.value = null;
        currentAudioText.value = '';
        currentAudioSource.value = null;
        currentAudioVoice.value = '';
        currentAudioCached.value = false;
      }
      if (ttsContentController.isCurrentGeneration(requestId)) console.warn('Page audio unavailable, trying browser speech:', cause);
      return {handled: false};
    }
  } catch (cause) {
    const isCurrent = ttsContentController.rejectRemoteRequest(remoteRequest);
    if (isCurrent) console.warn('Edge TTS unavailable, trying browser speech:', cause);
    return {handled: !isCurrent};
  }
}

function speakBrowserUtterance(
  text: string,
  language: string,
  kind: AudioKind,
  voices: readonly SpeechSynthesisVoice[],
  requestId: number,
): boolean {
  if (!ttsContentController.isCurrentGeneration(requestId)) return true;
  try {
    const nextUtterance = new SpeechSynthesisUtterance(text);
    const tokens = speechTextTokens(text);
    nextUtterance.lang = language;
    nextUtterance.rate = playbackRate.value;
    nextUtterance.voice = selectBrowserSpeechVoice(voices, language) ?? null;
    nextUtterance.onstart = () => { if (utterance === nextUtterance) clearBrowserSpeechWatchdog(); };
    nextUtterance.onboundary = event => {if (utterance === nextUtterance && (!event.name || event.name === 'word')) audioProgress.value = boundarySpeechProgress(text, event.charIndex, event.charLength, tokens);};
    nextUtterance.onend = () => { if (utterance === nextUtterance) stopAudio(); };
    nextUtterance.onerror = event => { if (utterance === nextUtterance && event.error !== 'canceled' && event.error !== 'interrupted') stopAudio(); };
    utterance = nextUtterance;
    currentAudioKind.value = kind;
    currentAudioText.value = text;
    if (kind !== 'word') currentAudioKey.value = text;
    currentAudioSource.value = 'browser';
    currentAudioVoice.value = nextUtterance.voice?.name || '';
    currentAudioCached.value = false;
    isPaused.value = false;
    isPlaying.value = true;
    window.speechSynthesis.cancel();
    window.speechSynthesis.speak(nextUtterance);
    clearBrowserSpeechWatchdog();
    browserSpeechWatchdog = window.setTimeout(() => {
      if (utterance !== nextUtterance) return;
      stopAudio(false);
      showNotice(t('selectionTts.browserSpeechTimeout'));
    }, 8000);
    return true;
  } catch (cause) { console.warn('Browser speech synthesis unavailable:', cause); return false; }
}

async function playBrowserSpeechAsync(text: string, language: string, kind: AudioKind, requestId: number): Promise<boolean> {
  if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return false;
  const synth = window.speechSynthesis;
  const initialVoices = synth.getVoices?.() ?? [];
  if (initialVoices.length > 0 || typeof synth.addEventListener !== 'function') {
    return speakBrowserUtterance(text, language, kind, initialVoices, requestId);
  }
  const voices = await loadBrowserSpeechVoices(synth);
  if (!ttsContentController.isCurrentGeneration(requestId)) return true;
  return speakBrowserUtterance(text, language, kind, voices, requestId);
}

function playBrowserSpeech(text: string, language: string, kind: AudioKind, requestId = ttsContentController.currentGeneration()): boolean {
  if (!('speechSynthesis' in window) || typeof SpeechSynthesisUtterance === 'undefined') return false;
  const synth = window.speechSynthesis;
  const initialVoices = synth.getVoices?.() ?? [];
  if (initialVoices.length > 0 || typeof synth.addEventListener !== 'function') {
    return speakBrowserUtterance(text, language, kind, initialVoices, requestId);
  }
  currentAudioKind.value = kind;
  currentAudioText.value = text;
  if (kind !== 'word') currentAudioKey.value = text;
  isPreparingAudio.value = true;
  void loadBrowserSpeechVoices(synth).then((voices) => {
    if (!ttsContentController.isCurrentGeneration(requestId)) return;
    isPreparingAudio.value = false;
    if (!speakBrowserUtterance(text, language, kind, voices, requestId)) {
      void playGoogleFallback(text, language, kind);
    }
  });
  return true;
}

async function playGoogleFallback(text: string, language: string, kind: AudioKind): Promise<void> {
  // 优先让 Offscreen 持有播放；只有仍属当前代次的请求才能退回页面音频 URL，避免停止后又响起。
  const requestId = ttsContentController.currentGeneration();
  const remoteRequest = ttsContentController.beginRemoteRequest();
  let pageAudioBlobUrl: string | null = null;
  try {
    const response = await browser.runtime.sendMessage({
      type: 'selectionTtsGoogle',
      text,
      language,
      rate: playbackRate.value,
      clientRequestId: remoteRequest.clientRequestId,
    }) as {
      success?: boolean;
      transport?: 'offscreen' | 'page';
      audioBase64?: string;
      contentType?: string;
    };
    const remoteResult = ttsContentController.completeRemoteRequest(remoteRequest, response);
    if (remoteResult === 'stale') return;
    if (remoteResult === 'offscreen') {
      activeAudioSynthesizedRate = 1;
      currentAudioKind.value = kind;
      currentAudioText.value = text;
      currentAudioSource.value = 'google';
      currentAudioVoice.value = 'Google TTS';
      currentAudioCached.value = false;
      isPaused.value = false;
      isPlaying.value = true;
      return;
    }
    if (remoteResult === 'page' && typeof response.audioBase64 === 'string' && response.audioBase64) {
      pageAudioBlobUrl = base64ToBlobUrl(response.audioBase64, response.contentType || 'audio/mpeg');
    }
  } catch (cause) {
    const isCurrent = ttsContentController.rejectRemoteRequest(remoteRequest);
    if (!isCurrent) return;
    console.warn('Offscreen Google TTS unavailable, trying page audio:', cause);
  }

  if (!ttsContentController.isCurrentGeneration(requestId)) {
    if (pageAudioBlobUrl) URL.revokeObjectURL(pageAudioBlobUrl);
    return;
  }
  const speechUrl = pageAudioBlobUrl
    ?? `https://translate.google.com/translate_tts?ie=UTF-8&tl=${encodeURIComponent(language)}&client=tw-ob&q=${encodeURIComponent(text)}`;
  const nextAudio = new Audio(speechUrl);
  nextAudio.preload = 'auto';
  activeAudioSynthesizedRate = 1;
  nextAudio.playbackRate = playbackRate.value;
  nextAudio.onended = () => { if (audio === nextAudio) { releasePageAudio(); stopAudio(); } };
  audio = nextAudio;
  if (pageAudioBlobUrl) audioUrl = pageAudioBlobUrl;
  followPageAudio(nextAudio, text);
  currentAudioKind.value = kind;
  currentAudioText.value = text;
  if (kind !== 'word') currentAudioKey.value = text;
  currentAudioSource.value = 'google';
  currentAudioVoice.value = 'Google TTS';
  currentAudioCached.value = false;
  isPaused.value = false;
  isPlaying.value = true;
  try {
    await nextAudio.play();
    if (audio === nextAudio && ttsContentController.isCurrentGeneration(requestId)) {
      nextAudio.onerror = () => {
        if (audio !== nextAudio) return;
        console.warn('Fallback speech audio failed');
        releasePageAudio();
        stopAudio(false);
      };
    }
  } catch {
    if (audio === nextAudio) releasePageAudio();
    if (ttsContentController.isCurrentGeneration(requestId)) stopAudio(false);
  }
}

async function playExternalAudio(url: string, text: string, kind: AudioKind, key: string, requestId: number): Promise<boolean> {
  if (!ttsContentController.isCurrentGeneration(requestId)) return true;
  const nextAudio = new Audio(url);
  activeAudioSynthesizedRate = 1;
  nextAudio.playbackRate = playbackRate.value;
  audio = nextAudio;
  currentAudioKind.value = kind;
  currentAudioText.value = text;
  currentAudioKey.value = key;
  currentAudioSource.value = 'dictionary';
  currentAudioVoice.value = '';
  currentAudioCached.value = false;
  isPaused.value = false;
  isPlaying.value = true;
  followPageAudio(nextAudio, text);
  nextAudio.onended = () => { if (audio === nextAudio) stopAudio(); };
  try {
    await nextAudio.play();
    if (audio === nextAudio && ttsContentController.isCurrentGeneration(requestId)) {
      nextAudio.onerror = () => {
        if (audio !== nextAudio) return;
        stopAudio(false);
      };
    }
    return true;
  } catch (cause) {
    if (audio === nextAudio) {
      releasePageAudio();
      activeAudioSynthesizedRate = 1;
      isPlaying.value = false;
      isPaused.value = false;
      currentAudioSource.value = null;
      currentAudioVoice.value = '';
      currentAudioCached.value = false;
    }
    if (ttsContentController.isCurrentGeneration(requestId)) console.warn('Dictionary pronunciation audio unavailable:', cause);
    return false;
  }
}

async function toggleAudio(text: string, kind: AudioKind): Promise<void> {
  const cleanText = text.trim();
  if (!cleanText) return;
  if ((isCurrentAudio(kind) || isPreparingCurrentAudio(kind)) && currentAudioText.value === cleanText) { stopAudio(); return; }
  stopAudio();
  const language = speechLanguage(cleanText, kind);
  const requestId = ttsContentController.currentGeneration();
  isPreparingAudio.value = true;
  audioTextOffset.value = text.length - text.trimStart().length;
  currentAudioKind.value = kind;
  currentAudioText.value = cleanText;
  currentAudioKey.value = cleanText;
  currentAudioLanguage = language;
  try {
    const edgeResult = await playEdgeSpeech(cleanText, language, kind, requestId);
    if (edgeResult.handled || !ttsContentController.isCurrentGeneration(requestId)) return;
    await fallbackSpeech(edgeResult, cleanText, language, kind, requestId);
  } finally {if (ttsContentController.isCurrentGeneration(requestId)) isPreparingAudio.value = false;}
}

async function fallbackSpeech(edgeResult: EdgeSpeechResult, text: string, language: string, kind: AudioKind, requestId: number): Promise<void> {
  if (edgeResult.errorCode === 'local-tts-model-not-downloaded') {
    showNotice(t('selectionTts.localModelNotDownloaded'), 'open-local-tts', 6000);
  } else if (edgeResult.errorCode === 'local-tts-language-unsupported') {
    showNotice(t('selectionTts.languageUnsupported'));
  }
  if (config.selectionTtsMode === 'local-only') {
    stopAudio(false);
    if (!edgeResult.errorCode) showNotice(edgeResult.error || '本地语音生成失败，请重试');
    return;
  }
  const browserStarted = await playBrowserSpeechAsync(text, language, kind, requestId);
  if (!browserStarted && ttsContentController.isCurrentGeneration(requestId)) {
    await playGoogleFallback(text, language, kind);
  }
}

function handleSelectionTtsState(message: unknown): true | undefined {
  const state = ttsContentController.matchRemoteState(message);
  if (!state) return undefined;

  const text = currentAudioText.value;
  const kind = currentAudioKind.value;
  if (state === 'progress') {
    const payload = message as {progress?:unknown; position?:unknown};
    audioProgress.value = parseSpeechProgress(payload.progress);
    audioPosition.value = parseSpeechPlaybackPosition(payload.position);
    return true;
  }
  if (state === 'ended' || state === 'stopped') {
    stopAudio(false);
    return true;
  }
  if (state === 'error') {
    const textOffset = audioTextOffset.value;
    const audioKey = currentAudioKey.value;
    const audioLang = currentAudioLanguage || (kind && text ? speechLanguage(text, kind) : '');
    stopAudio(false);
    if (config.selectionTtsMode === 'local-only') {
      const error = (message as {error?: string}).error;
      showNotice(error || '语音播放失败，请重试');
      return true;
    }
    audioTextOffset.value = textOffset;
    currentAudioKey.value = audioKey;
    currentAudioLanguage = audioLang;
    if (text && kind && !playBrowserSpeech(text, audioLang, kind)) void playGoogleFallback(text, audioLang, kind);
    return true;
  }
  return undefined;
}

async function toggleWordAudio(pronunciation: WordPronunciation): Promise<void> {
  const word = wordCard.value?.word || selectedWord.value || selectedText.value;
  const cleanText = word.trim();
  if (!cleanText) return;
  const key = wordAudioKey(pronunciation);
  if (isCurrentAudio('word', key) || isPreparingCurrentAudio('word', key)) { stopAudio(); return; }
  stopAudio();
  const requestId = ttsContentController.currentGeneration();
  const explicitWordSource = currentContentRequest.value?.sourceLanguage ?? config.from;
  const detectedWordLanguage = explicitWordSource && explicitWordSource !== 'auto'
    ? explicitWordSource
    : isSingleEnglishWord(cleanText)
      ? 'en-US'
      : sourceLanguage(cleanText);
  const language = inferWordSpeechLanguage(cleanText, pronunciation.label, detectedWordLanguage);
  isPreparingAudio.value = true;
  currentAudioKind.value = 'word';
  currentAudioText.value = cleanText;
  currentAudioKey.value = key;
  currentAudioLanguage = language;
  try {
    const externalAudio = pronunciation.audio;
    if (externalAudio && config.selectionTtsMode !== 'local-only') {
      const externalStarted = await playExternalAudio(externalAudio, cleanText, 'word', key, requestId);
      if (!ttsContentController.isCurrentGeneration(requestId)) return;
      if (externalStarted) return;
    }
    const edgeResult = await playEdgeSpeech(cleanText, language, 'word', requestId);
    if (!ttsContentController.isCurrentGeneration(requestId)) return;
    currentAudioKey.value = key;
    if (edgeResult.handled) return;
    await fallbackSpeech(edgeResult, cleanText, language, 'word', requestId);
    if (ttsContentController.isCurrentGeneration(requestId)) currentAudioKey.value = key;
  } finally {if (ttsContentController.isCurrentGeneration(requestId)) isPreparingAudio.value = false;}
}

function clearContextMenuSelection(): void {
  contextMenuSelection = null;
  pendingContextMenuSelection = null;
  contextMenuSourceRejected = false;
}

function elementFromEventTarget(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (!(target instanceof Node)) return null;
  if (target.nodeType === 11 && 'host' in target) {
    const host = (target as ShadowRoot).host;
    return host instanceof Element ? host : null;
  }
  if (target.parentElement) return target.parentElement;
  const parent = target.parentNode;
  return parent && parent.nodeType === 11 && 'host' in parent && (parent as ShadowRoot).host instanceof Element
    ? (parent as ShadowRoot).host
    : null;
}

function findContextMenuControl(target: EventTarget | null): Element | null {
  let element = elementFromEventTarget(target);
  while (element) {
    const control = element.closest('input, textarea, select, button');
    if (control) return control;
    const root = element.getRootNode?.();
    element = root && root.nodeType === 11 && 'host' in root && (root as ShadowRoot).host instanceof Element
      ? (root as ShadowRoot).host
      : null;
  }
  return null;
}

function isContextMenuInputTarget(target: EventTarget | null): boolean {
  // 原生控件必须具有可核验的值选区，避免把页面旧 Range 误当成输入内容。
  const control = findContextMenuControl(target);
  return Boolean(control && (!isSelectionTextControl(control) || !readTextControlSelection(control)));
}

function rangeBelongsToContextMenuTarget(range: Range, target: EventTarget | null, control?: TextControlSelection): boolean {
  const element = elementFromEventTarget(target);
  if (control) return element === control.element || Boolean(element && control.element.contains(element));
  const editableRoot = getEditableSelectionRoot(element);
  if (!editableRoot) return true;
  return getEditableSelectionRoot(range.startContainer) === editableRoot
    || getEditableSelectionRoot(range.endContainer) === editableRoot || range.intersectsNode?.(editableRoot) === true;
}

function revalidateCapturedContextMenuSelection(captured: ContextMenuSelection | null): SelectionSnapshot | null {
  if (!captured) return null;
  try {
    const {range} = captured.snapshot;
    // 快照跨菜单等待仍须属于当前文档、保有原文并再次通过敏感区域规则；裸 selectionText 永远不作为翻译来源。
    if (captured.snapshot.control) return isTextControlSelectionCurrent(captured.snapshot.control, document) ? captured.snapshot : null;
    if (!isSelectionRangeConnected(range) || range.toString() !== captured.rangeText
      || (props.selectionAdapter ? !props.selectionAdapter.acceptsRange(range) : shouldIgnoreSelection(range, true))) return null;
    return captured.snapshot;
  } catch {
    return null;
  }
}

function handleContextMenu(event: MouseEvent): void {
  if (!event.isTrusted) return;
  cancelPendingModifierShortcut();
  const preCaptured = pendingContextMenuSelection;
  clearContextMenuSelection();
  const target = getComposedEventTarget(event);
  rememberEventShadowRoots(event);
  // 输入控件的系统菜单可能保留正文旧 Range，触摸与鼠标都必须先核对来源。
  contextMenuSourceRejected = isInsideUi(target) || isContextMenuInputTarget(target);
  if (contextMenuSourceRejected) { cancelSelectionPresentation(); cancelTouchSelectionRead(); return; }
  // 移动端长按菜单与系统选区句柄共用同一次触摸。保留原生菜单，不冻结后续句柄调整。
  if (isTouchSelectionActive()) {
    const current = readSelectionSnapshot(undefined, event);
    if (current && !rangeBelongsToContextMenuTarget(current.range, target, current.control)) {
      contextMenuSourceRejected = true;
      cancelSelectionPresentation();
      cancelTouchSelectionRead();
      return;
    }
    isSelecting = false;
    cancelSelectionPresentation();
    scheduleTouchSelectionRead();
    return;
  }
  // 原生菜单接管这次选区交互，旧的延迟出卡和入口收起计时器不能在菜单期间清掉快照。
  cancelSelectionPresentation();
  const targetControl = findContextMenuControl(target);
  const current = readSelectionSnapshot(undefined, event, isSelectionTextControl(targetControl) ? targetControl : undefined)
    ?? revalidateCapturedContextMenuSelection(preCaptured);
  if (!current) return;
  if (!rangeBelongsToContextMenuTarget(current.range, target, current.control)) {
    contextMenuSourceRejected = true;
    return;
  }
  contextMenuSelection = {snapshot: current, rangeText: current.range.toString()};
  isSelecting = false;
  cancelSelectionLoss();
  suppressSelectionRead();
}

/** 浏览器菜单原文只用于核对本次已审核的选区，空白差异与跨块边界序列化差异不改变内容身份。 */
function matchesContextMenuText(current: SelectionSnapshot, selectionText?: string): boolean {
  if (selectionText === undefined) return true;
  const normalize = (text: string) => text.replace(/\s+/gu, ' ').trim();
  const normalizedSelection = normalize(selectionText);
  if (!normalizedSelection) return false;
  if (normalize(current.nativeText) === normalizedSelection
    || normalize(current.text) === normalizedSelection
    || normalize(current.rangeText) === normalizedSelection) return true;
  // Shadow DOM getComposedRanges 等路径在 Selection.toString() 为空时只能回退到 Range.toString()，
  // 跨块元素会缺少段落空白；仅在跨节点选区且非空白字符完全一致时视为同一选区。
  if (current.range.startContainer !== current.range.endContainer
    && current.nativeText === current.rangeText) {
    const compact = (text: string) => text.replace(/\s+/gu, '');
    return compact(current.rangeText) === compact(selectionText);
  }
  return false;
}

function recoverContextMenuSelection(selectionText?: string): SelectionSnapshot | null {
  const captured = contextMenuSelection;
  if (!captured || !matchesContextMenuText(captured.snapshot, selectionText)) return null;
  return revalidateCapturedContextMenuSelection(captured);
}

/** 右键“翻译选中文本”：使用菜单绑定的可信选区出卡片，跳过触发方式与延迟设置。 */
function translateSelectionFromContextMenu(selectionText?: string): boolean {
  if (import.meta.env.BROWSER !== 'userscript' && contextMenuSourceRejected) return false;
  // 菜单打开时已冻结正文/代码片段和锚点，核对来源后复用，避免点击时再克隆 DOM 与测量选区。
  let next = import.meta.env.BROWSER !== 'userscript' ? recoverContextMenuSelection(selectionText) : null;
  if (!next) {
    const current = readSelectionSnapshot();
    next = current && matchesContextMenuText(current, selectionText) ? current : null;
  }
  if (!next) return false;
  suppressSelectionUntil = 0;
  isSelecting = false;
  applySelection(next, true, false, true);
  return showTooltip.value;
}

function closeTooltip(): void {
  const tooltip = tooltipRef.value;
  const root = tooltip?.getRootNode();
  const active = root && 'activeElement' in root ? root.activeElement : null;
  if (showTooltip.value && tooltip && active instanceof Element
    && (active === tooltip || tooltip.contains(active))) props.onFocusedCardDismiss?.();
  hideAll();
}
function hideAll(): void {
  clickSelectionFirstReadPending = false;
  cancelPendingModifierShortcut();
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  clearTrustedGraceAfterRead = false;
  mouseSelectionTracker.cancelActive();
  clearReadingKeyboardFocus();
  cancelIndicatorTouch();
  touchOpenedSelection = null;
  invalidateFreeReadingEnable();
  if (import.meta.env.BROWSER !== 'userscript') clearContextMenuSelection();
  resetPopupGeometry();
  // 保留关闭时的选区身份，避免按钮保留原生选区时 pointerup / selectionchange 再次打开卡片。
  dismissedSelection = snapshot.value ?? readSelectionSnapshot() ?? dismissedSelection;
  selectionPointerAnchor = null;
  lastTrustedSelectionInteractionAt = 0;
  touchSelectionActiveUntil = 0;
  cancelTouchSelectionRead();
  if (selectionFrame !== null) window.cancelAnimationFrame(selectionFrame);
  selectionFrame = null;
  cancelSelectionLoss();
  cancelSelectionPresentation();
  selectionSettledAt = 0;
  resetSelectionContentState(true);
  closeTargetMenu(false);
  selectionTargetOverride.value = null;
  manuallyRequestedSelection.value = false;
  readingMode.value = false;
  readingSelection.value = null;
  showIndicator.value = false;
  showTooltip.value = false;
  snapshot.value = null;
  pendingSelectionShortcutUntil = 0;
  isVocabularySaved.value = false;
  vocabularyBusy.value = false;
}
function isInsideUi(target: EventTarget | null): boolean {
  if (target instanceof Element && target.id === 'fluent-read-share-card-container') return true;
  const node = target instanceof Node ? target : null;
  if (!node) return false;
  const host = document.getElementById('fluent-read-selection-translator-container');
  const root = node.getRootNode();
  return Boolean(node === host || host?.contains(node) || (host?.shadowRoot && root === host.shadowRoot));
}
const NON_SELECTABLE_POINTER_SELECTOR = [
  'button', 'select', 'option', 'label', 'summary',
  '[role="button"]', '[role="slider"]', '[role="scrollbar"]',
  '[draggable="true"]',
].join(',');
const SELECTABLE_TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel']);
const EDITING_TARGET_SELECTOR = 'input:not([type="button"]):not([type="checkbox"]):not([type="color"]):not([type="file"]):not([type="hidden"]):not([type="image"]):not([type="radio"]):not([type="range"]):not([type="reset"]):not([type="submit"]), textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], [role="spinbutton"]';

function isNonSelectablePointerTarget(target: EventTarget | null): boolean {
  const element = target && typeof target === 'object'
    ? ('closest' in target && typeof (target as Element).closest === 'function'
      ? target as Element
      : 'parentElement' in target ? (target as Node).parentElement : null)
    : null;
  if (!element || typeof element.closest !== 'function') return false;
  if (element.closest(NON_SELECTABLE_POINTER_SELECTOR)) return true;
  const input = element.closest('input');
  if (input) {
    const inputType = (input.getAttribute?.('type') ?? (input as HTMLInputElement).type ?? 'text').trim().toLowerCase() || 'text';
    if (!SELECTABLE_TEXT_INPUT_TYPES.has(inputType)) return true;
  }
  try {
    const style = window.getComputedStyle?.(element);
    if (style && (style.userSelect === 'none' || (style as CSSStyleDeclaration & {webkitUserSelect?: string}).webkitUserSelect === 'none')) return true;
  } catch { /* 孤立或已脱离文档的节点忽略样式读取 */ }
  return false;
}

function cancelPendingModifierOnWheel(event: WheelEvent): void {
  if (event.isTrusted) cancelPendingModifierShortcut();
}
function armPendingModifierWheel(): void {
  if (modifierWheelArmed) return;
  modifierWheelArmed = true;
  window.addEventListener('wheel', cancelPendingModifierOnWheel, {capture: true, passive: true});
}
function disarmPendingModifierWheel(): void {
  if (!modifierWheelArmed) return;
  modifierWheelArmed = false;
  window.removeEventListener('wheel', cancelPendingModifierOnWheel, true);
}
function cancelPendingModifierShortcut(): void {
  pendingModifierShortcut.cancel();
  disarmPendingModifierWheel();
}

function matchesSelectionModifierOnPointer(event: PointerEvent): boolean {
  const shortcut = selectionShortcut.value;
  if (!isPureModifierSelectionShortcut(shortcut)) return false;
  const modifierState = {
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    shiftKey: event.shiftKey,
    metaKey: event.metaKey,
    key: shortcut === 'Control' ? 'Control' : shortcut === 'Alt' ? 'Alt' : 'Shift',
  };
  return matchesModifierOnlyHotkey(modifierState, shortcut);
}
function isSelectionShortcutActive(event: PointerEvent): boolean {
  return matchesSelectionModifierOnPointer(event) || selectionShortcutHeld;
}
function rejectMouseSelectionGesture(): void {
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  clearTrustedGraceAfterRead = false;
  selectionPointerAnchor = null;
  lastTrustedSelectionInteractionAt = 0;
  pendingSelectionShortcutUntil = 0;
  const rejected = readSelectionSnapshot();
  if (rejected) dismissedSelection = rejected;
  suppressSelectionRead(UI_SELECTION_SUPPRESSION_MS);
}
function finishMouseSelectionGesture(event: PointerEvent): void {
  const priorSelection = selectionBeforeGesture;
  const changedDuringGesture = selectionChangedDuringGesture;
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  const shortcutActive = isSelectionShortcutActive(event);
  cancelPendingModifierShortcut();
  if (!mouseSelectionTracker.finish(event, {selectionShortcut: selectionShortcut.value}, Date.now())) {
    rejectMouseSelectionGesture();
    return;
  }
  selectionPointerAnchor = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
    ? {x: event.clientX, y: event.clientY} : null;
  const liveSelection = readSelectionSnapshot(undefined, event);
  if (!liveSelection || (!changedDuringGesture && priorSelection && isSameSelection(priorSelection, liveSelection))) {
    rejectMouseSelectionGesture();
    return;
  }
  suppressSelectionUntil = 0;
  lastTrustedSelectionInteractionAt = Date.now();
  clearTrustedGraceAfterRead = true;
  scheduleSelectionRead(shortcutActive);
}
function handleDragStart(event: DragEvent): void {
  if (!event.isTrusted) return;
  cancelPendingModifierShortcut();
  isSelecting = false;
  mouseSelectionTracker.cancelActive();
  rejectMouseSelectionGesture();
}
function handleMouseDown(event: MouseEvent): void {
  if (!event.isTrusted || event.button !== 0 || clickSelection.active) return;
  if (isInsideUi(getComposedEventTarget(event))) return;
  mouseSelectionTracker.noteMouseDown(event, Date.now());
}
function handlePointerDown(event: PointerEvent): void {
  if (!event.isTrusted) return;
  cancelPendingModifierShortcut();
  clickSelectionNotice.value = '';
  if (clickSelection.handlePointerDown(event)) {
    isSelecting = false;
    activePointerId = null;
    mouseSelectionTracker.cancelActive();
    uiPointerInteraction = false;
    suppressSelectionRead();
    return;
  }
  if (import.meta.env.BROWSER === 'safari') prepareReadingCardPan(event);
  else clearReadingKeyboardFocus();
  // 第二根手指可以落在入口外；document capture 先撤销尚未完成的入口触摸。
  if (event.pointerType === 'touch') cancelIndicatorTouch();
  const target = getComposedEventTarget(event);
  if (isInsideUi(target)) {
    if (import.meta.env.BROWSER === 'safari') readingFocusGestureAt = Date.now();
    touchSelectionActiveUntil = 0;
    cancelTouchSelectionRead();
    uiPointerInteraction = true;
    isSelecting = false;
    activePointerId = null;
    mouseSelectionTracker.cancelActive();
    suppressSelectionRead();
    return;
  }
  if (event.pointerType !== 'touch' && event.isPrimary === false) return;
  uiPointerInteraction = false;
  readingPanelRef.value?.closeTools();
  if (import.meta.env.BROWSER !== 'userscript') clearContextMenuSelection();
  // 右键是打开原生菜单的准备动作；保留同一选区正在进行的请求和已完成结果。
  if (import.meta.env.BROWSER !== 'userscript' && event.button === 2) {
    rememberEventShadowRoots(event);
    if (!isContextMenuInputTarget(target)) {
      const targetControl = findContextMenuControl(target);
      const preCaptured = readSelectionSnapshot(undefined, event, isSelectionTextControl(targetControl) ? targetControl : undefined);
      if (preCaptured && rangeBelongsToContextMenuTarget(preCaptured.range, target, preCaptured.control)) {
        pendingContextMenuSelection = {snapshot: preCaptured, rangeText: preCaptured.range.toString()};
      }
    }
    isSelecting = false;
    activePointerId = null;
    mouseSelectionTracker.cancelActive();
    pendingSelectionShortcutUntil = 0;
    suppressSelectionRead();
    return;
  }
  if (event.button === 0 && event.pointerType !== 'touch' && isNonSelectablePointerTarget(target)) {
    isSelecting = false;
    activePointerId = null;
    selectionBeforeGesture = null;
    selectionChangedDuringGesture = false;
    mouseSelectionTracker.cancelActive();
    pendingSelectionShortcutUntil = 0;
    hideAll();
    suppressSelectionRead(UI_SELECTION_SUPPRESSION_MS);
    return;
  }
  const priorSelection = event.button === 0 && event.pointerType !== 'touch'
    ? readSelectionSnapshot(undefined, event)
    : null;
  suppressSelectionUntil = 0;
  pendingSelectionShortcutUntil = 0;
  hideAll();
  isSelecting = event.button === 0;
  activePointerId = isSelecting && Number.isFinite(event.pointerId) ? event.pointerId : null;
  selectionBeforeGesture = isSelecting ? priorSelection : null;
  selectionChangedDuringGesture = false;
  rememberEventShadowRoots(event);
  touchInteraction.value = event.pointerType === 'touch';
  if (touchInteraction.value) {
    touchSelectionActiveUntil = Date.now() + TOUCH_SELECTION_GRACE_MS;
    lastTrustedSelectionInteractionAt = Date.now();
  } else if (isSelecting) {
    mouseSelectionTracker.begin(event, Date.now());
  }
}
function handlePointerUp(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (clickSelection.handlePointerUp(event)) return;
  if (import.meta.env.BROWSER === 'safari') finishReadingCardPan(event);
  const target = getComposedEventTarget(event);
  if (uiPointerInteraction || isInsideUi(target)) {
    if (import.meta.env.BROWSER === 'safari') readingFocusGestureAt = Date.now();
    uiPointerInteraction = false;
    isSelecting = false;
    activePointerId = null;
    mouseSelectionTracker.cancelActive();
    suppressSelectionRead();
    return;
  }
  if (isSelecting && event.pointerType !== 'touch'
    && (event.isPrimary === false || activePointerId !== null && Number.isFinite(event.pointerId) && event.pointerId !== activePointerId)) {
    return;
  }
  uiPointerInteraction = false;
  const completedSelectionGesture = isSelecting;
  isSelecting = false;
  activePointerId = null;
  if (!completedSelectionGesture || event.button !== 0) {
    selectionBeforeGesture = null;
    selectionChangedDuringGesture = false;
    mouseSelectionTracker.cancelActive();
    return;
  }
  rememberEventShadowRoots(event);
  if (event.pointerType === 'touch') {
    selectionBeforeGesture = null;
    selectionChangedDuringGesture = false;
    selectionPointerAnchor = null;
    lastTrustedSelectionInteractionAt = Date.now();
    scheduleTouchSelectionRead();
  } else {
    finishMouseSelectionGesture(event);
  }
}
function handlePointerCancel(event: PointerEvent): void {
  if (!event.isTrusted) return;
  if (import.meta.env.BROWSER === 'safari') finishReadingCardPan(event);
  cancelIndicatorTouch();
  cancelPendingModifierShortcut();
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  mouseSelectionTracker.cancelActive();
  if (uiPointerInteraction || isInsideUi(event.target)) {
    uiPointerInteraction = false;
    isSelecting = false;
    suppressSelectionRead();
    return;
  }
  isSelecting = false;
  // 浏览器接管长按选择/滚动时会派发 pointercancel。等待原生选区稳定，不阻止系统手势。
  if (event.pointerType === 'touch' && isTouchSelectionActive()) {
    scheduleTouchSelectionRead();
    return;
  }
  hideAll();
}
function cancelEntryDismiss(): void {
  if (entryDismissTimer !== null) window.clearTimeout(entryDismissTimer);
  entryDismissTimer = null;
}
function handlePointerMove(event: PointerEvent): void {
  if (clickSelection.active) return;
  if (event.isTrusted && event.pointerType !== 'touch' && isSelecting) {
    if (event.isPrimary === false
      || activePointerId !== null && Number.isFinite(event.pointerId) && event.pointerId !== activePointerId) {
      return;
    }
    mouseSelectionTracker.track(event);
    if (event.pointerType === 'mouse' && event.buttons === 0) {
      // 鼠标拖选在窗口外/滚动条/iframe 上松开时会错过 document pointerup，回到页面后恢复选区读取。
      isSelecting = false;
      activePointerId = null;
      finishMouseSelectionGesture(event);
      return;
    }
  }
  if (event.isTrusted && event.pointerType === 'touch'
    && (import.meta.env.BROWSER !== 'safari' || !moveReadingCardPan(event))) clearReadingKeyboardFocus();
  trackIndicatorTouch(event);
  if (!event.isTrusted || event.pointerType !== 'mouse' || isSelecting || showTooltip.value
    || import.meta.env.BROWSER !== 'userscript' && (contextMenuSelection || contextMenuSourceRejected)
    || !selectionSettings.value.autoDismiss || !snapshot.value
    || triggerMode.value === 'shortcut' || triggerMode.value === 'contextMenu'
    || (!showIndicator.value && !pendingSelectionPresentation)) return;
  if (isInsideUi(event.target) || isInsideUi(document.activeElement)) { cancelEntryDismiss(); return; }
  const x = Number.parseFloat(indicatorStyle.value.left);
  const y = Number.parseFloat(indicatorStyle.value.top);
  // 允许从选区移向入口，也允许短暂离开后返回；不按静止时长强制消失。
  if (Math.hypot(event.clientX - x, event.clientY - y) <= 100 * popupScale.value) {
    cancelEntryDismiss();
    return;
  }
  if (entryDismissTimer !== null) return;
  entryDismissTimer = window.setTimeout(() => {
    entryDismissTimer = null;
    if (selectionSettings.value.autoDismiss && !showTooltip.value && !isSelecting
      && (import.meta.env.BROWSER === 'userscript' || !contextMenuSelection && !contextMenuSourceRejected)
      && !isInsideUi(document.activeElement)) hideAll();
  }, 600);
}
function handlePageCopy(event: ClipboardEvent): void {
  // 不拦截复制、不清除原生选区；卡片里的复制不参与页面的自动收起。
  if (event.isTrusted && selectionSettings.value.autoDismiss && !isInsideUi(event.target)) hideAll();
}
function handleSelectionChange(event: Event): void {
  if (clickSelection.active) return;
  if (showTooltip.value && isInsideUi(document.activeElement)) return;
  if (!event.isTrusted) return;
  if (import.meta.env.BROWSER !== 'userscript' && (contextMenuSelection || contextMenuSourceRejected)) return;
  if (isSelecting) selectionChangedDuringGesture = true;
  // 新的拖选/双击可以再次选中同一段；单纯点击保留旧选区的按钮不能解除关闭状态。
  if ((isSelecting || isTouchSelectionActive()) && dismissedSelection) {
    const current = readSelectionSnapshot();
    if (!current || !isSameSelection(dismissedSelection, current)) dismissedSelection = null;
  }
  if (isTouchSelectionActive() && !isSelectionReadSuppressed()) {
    cancelSelectionPresentation();
    showIndicator.value = false;
    scheduleTouchSelectionRead();
    return;
  }
  if (Date.now() - lastTrustedSelectionInteractionAt > TRUSTED_SELECTION_INTERACTION_GRACE_MS) return;
  if (!isSelectionReadSuppressed()) scheduleSelectionRead(selectionShortcutHeld);
}
// 焦点身份本身不豁免滚动；初次缩高与明确旋转各有固定800ms，普通 resize/scroll 不续期。
function clearReadingKeyboardFocus(event?: Event): void {
  if (readingKeyboardTimer !== undefined) window.clearTimeout(readingKeyboardTimer);
  readingKeyboardTimer = undefined;
  readingFocusGestureAt = undefined;
  if (import.meta.env.BROWSER === 'safari' && readingKeyboardFocus) readingKeyboardFocus.reveal = false;
  if (import.meta.env.BROWSER === 'safari') readingCardPan = undefined;
  if (import.meta.env.BROWSER === 'safari' && event && readingKeyboardFocus && readingKeyboardInputActive()
    && (event.type === 'input' || event.type === 'keydown' && [' ', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes((event as KeyboardEvent).key))) {
    const focus = readingKeyboardFocus, root = focus.card.getRootNode(), path = event.composedPath?.() ?? [];
    // document capture 早于输入框 stopPropagation；关闭 ShadowRoot 在 document 只暴露当前 host。
    if (event.target === focus.input || path.includes(focus.input)
      || 'host' in root && event.target === root.host && document.activeElement === root.host && path.includes(root.host as EventTarget)) {
      focus.expiresAt = 0;
      return;
    }
  }
  if (readingKeyboardFocus) window.removeEventListener('wheel', cancelReadingKeyboardWheel, true);
  readingKeyboardFocus = undefined;
}
function cancelReadingKeyboardWheel(event: WheelEvent): void {
  if (event.isTrusted) clearReadingKeyboardFocus();
}
function readingViewportLandscape(): boolean | undefined {
  const type = window.screen?.orientation?.type;
  if (type === 'landscape-primary' || type === 'landscape-secondary') return true;
  if (type === 'portrait-primary' || type === 'portrait-secondary') return false;
  const angle = window.orientation;
  if ([0, 90, -90, 180].includes(angle)) return Math.abs(angle) === 90;
}
function startReadingKeyboardPan(rotating: boolean): void {
  const focus = readingKeyboardFocus;
  if (!focus) return;
  if (readingKeyboardTimer !== undefined) window.clearTimeout(readingKeyboardTimer);
  focus.rotating = rotating;
  focus.expiresAt = Date.now() + 800;
  readingKeyboardTimer = window.setTimeout(() => {
    readingKeyboardTimer = undefined;
    if (readingKeyboardFocus === focus) focus.expiresAt = 0;
  }, 800);
}
function readingKeyboardInputActive(focus = readingKeyboardFocus): boolean {
  const root = focus?.card.getRootNode();
  return !!focus && selectionSettings.value.autoDismiss && readingMode.value && showTooltip.value
    && snapshot.value === focus.selection && tooltipRef.value === focus.card && focus.input.isConnected
    && focus.card.contains(focus.input) && !!root && 'activeElement' in root && root.activeElement === focus.input
    && focus.input.matches('input:not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly])');
}
function revealReadingInput(focus: NonNullable<typeof readingKeyboardFocus>, revision: number): void {
  if (readingKeyboardFocus !== focus || revision !== positionRevision || !focus.reveal) return;
  focus.reveal = false;
  if (Date.now() >= focus.expiresAt || !readingKeyboardInputActive(focus) || !isShortViewport()) return;
  restoreSelectionSource();
  if (!readingKeyboardInputActive(focus)) return;
  const card = focus.card, scale = popupScale.value, frame = card.getBoundingClientRect();
  const top = frame.top + card.clientTop * scale, bottom = top + card.clientHeight * scale;
  if (![top, bottom, scale, card.scrollTop, card.scrollHeight].every(Number.isFinite)
    || scale <= 0 || bottom <= top || card.scrollHeight <= card.clientHeight) return;
  // Safari 的 BCR 与 raw VV.offsetTop 不同原点；现有定位已把卡片限制在安全视口，只用自己的 client port。
  const input = focus.input.getBoundingClientRect();
  if (![input.top, input.bottom, input.height].every(Number.isFinite) || input.height <= 0 || input.height > bottom - top) return;
  const gap = Math.min(4, (bottom - top - input.height) / 2);
  const delta = input.bottom > bottom - gap ? input.bottom - bottom + gap : input.top < top + gap ? input.top - top - gap : 0;
  if (delta) card.scrollTop = Math.max(0, Math.min(card.scrollHeight - card.clientHeight, card.scrollTop + delta / scale));
}
function prepareReadingCardPan(event: PointerEvent): void {
  const focus = readingKeyboardFocus;
  clearReadingKeyboardFocus();
  if (!focus || !event.isPrimary || event.pointerType !== 'touch' || event.button !== 0 || !isInsideUi(event.target)
    || !readingKeyboardInputActive(focus) || !isShortViewport() || focus.card.clientHeight <= 0
    || focus.card.scrollHeight <= focus.card.clientHeight) return;
  const root = focus.card.getRootNode(), target = event.target;
  if (!(target instanceof Node && focus.card.contains(target)) && !('host' in root && target === root.host)) return;
  const viewport = window.visualViewport;
  if (!viewport || ![event.pointerId, event.clientX, event.clientY, window.scrollY, viewport.width, viewport.scale].every(Number.isFinite)
    || viewport.width <= 0 || viewport.scale <= 0 || Math.abs(viewport.scale - focus.scale) > 0.01) return;
  restoreSelectionSource();
  if (!readingKeyboardInputActive(focus)) return;
  focus.expiresAt = 0;
  readingKeyboardFocus = focus;
  readingCardPan = {focus, pointerId: event.pointerId, x: event.clientX, y: event.clientY, local: false,
    expiresAt: 0, width: viewport.width, scale: viewport.scale, scrollY: window.scrollY, travel: 0};
  window.addEventListener('wheel', cancelReadingKeyboardWheel, {capture: true, passive: true});
}
function moveReadingCardPan(event: PointerEvent): boolean {
  const pan = readingCardPan;
  const viewport = window.visualViewport;
  if (!pan || !pan.local || pan.pointerId !== event.pointerId || !event.isPrimary || !isInsideUi(event.target)
    || !readingKeyboardInputActive(pan.focus) || !isShortViewport() || !viewport
    || ![viewport.width, viewport.scale].every(Number.isFinite) || Math.abs(viewport.width - pan.width) > 1
    || Math.abs(viewport.scale - pan.scale) > 0.01) return false;
  const rect = pan.focus.card.getBoundingClientRect();
  if (![event.clientX, event.clientY].every(Number.isFinite) || event.clientX < rect.left || event.clientX > rect.right
    || event.clientY < rect.top || event.clientY > rect.bottom) return false;
  const dy = Math.abs(event.clientY - pan.y), dx = Math.abs(event.clientX - pan.x);
  if (!pan.expiresAt && dy >= 4 && dy > dx) {
    pan.expiresAt = Date.now() + 400;
    readingKeyboardTimer = window.setTimeout(() => {
      readingKeyboardTimer = undefined;
      if (readingCardPan === pan) readingCardPan = undefined;
    }, 400);
  }
  return true;
}
function finishReadingCardPan(event: PointerEvent): void {
  const pan = readingCardPan;
  if (!pan) return;
  if (pan.local && pan.expiresAt > Date.now() && pan.pointerId === event.pointerId && isInsideUi(event.target)) pan.pointerId = undefined;
  else clearReadingKeyboardFocus();
}
function handleReadingInputFocus(event: FocusEvent): void {
  dismissReadingToolsOutside(event);
  if (import.meta.env.BROWSER !== 'safari') return;
  const gestureAt = readingFocusGestureAt;
  clearReadingKeyboardFocus();
  const input = event.target, card = tooltipRef.value, viewport = window.visualViewport;
  const root = card?.getRootNode();
  if (!event.isTrusted || gestureAt === undefined || Date.now() - gestureAt > 500
    || !selectionSettings.value.autoDismiss || !readingMode.value || !showTooltip.value
    || !snapshot.value || !card || !(input instanceof HTMLElement) || !card.contains(input)
    || !input.matches('.fr-reading-followup input:not([disabled]):not([readonly]), .fr-reading-followup textarea:not([disabled]):not([readonly])')
    || !root || !('activeElement' in root) || root.activeElement !== input || !viewport
    || ![viewport.width, viewport.height, viewport.scale, window.innerWidth, window.innerHeight].every(value => Number.isFinite(value) && value > 0)) return;
  readingKeyboardFocus = {input, card, selection: snapshot.value, expiresAt: 0,
    width: viewport.width, height: viewport.height, scale: viewport.scale,
    landscape: readingViewportLandscape() ?? (window.innerWidth > window.innerHeight), rotating: false,
    revealViewport: viewportSize.value};
  // 仅此 Safari 自有焦点存续时观察主动 wheel；失焦/手势/关闭即释放，不拦截 legacy mousewheel。
  window.addEventListener('wheel', cancelReadingKeyboardWheel, {capture: true, passive: true});
  startReadingKeyboardPan(false);
}
function readingKeyboardViewport() {
  const focus = readingKeyboardFocus;
  if (!focus) return;
  const viewport = window.visualViewport;
  if (!readingKeyboardInputActive() || !viewport
    || ![viewport.width, viewport.height, viewport.scale, window.innerWidth, window.innerHeight].every(value => Number.isFinite(value) && value > 0)
    || Math.abs(viewport.scale - focus.scale) > 0.01) {
    clearReadingKeyboardFocus();
    return;
  }
  const explicitLandscape = readingViewportLandscape();
  const landscape = explicitLandscape ?? (window.innerWidth > window.innerHeight);
  if (landscape !== focus.landscape && (explicitLandscape !== undefined || Math.abs(viewport.width - focus.width) > 1)) {
    focus.landscape = landscape;
    startReadingKeyboardPan(true);
  }
  // Safari 可先报告方向和宿主页平移，再更新 VV 宽度；追上只刷新几何，不重开窗口。
  if (focus.rotating && Date.now() < focus.expiresAt) {
    focus.width = viewport.width;
    focus.height = viewport.height;
  }
  return {focus, viewport};
}
function handleReadingKeyboardScroll(event: Event): boolean {
  if (import.meta.env.BROWSER !== 'safari') return false;
  const target = event.target;
  if (target !== document && target !== window && !(target instanceof Element
    && (target === document.scrollingElement || target === document.documentElement || target === document.body))) return false;
  const pan = readingCardPan;
  if (pan) {
    const viewport = window.visualViewport;
    const travel = pan.travel + Math.abs(window.scrollY - pan.scrollY);
    if (!pan.local || Date.now() >= pan.expiresAt || !readingKeyboardInputActive(pan.focus) || !isShortViewport()
      || pan.focus.card.scrollHeight <= pan.focus.card.clientHeight || !viewport || Math.abs(viewport.width - pan.width) > 1
      || ![viewport.width, viewport.scale, travel].every(Number.isFinite) || Math.abs(viewport.scale - pan.scale) > 0.01 || travel > 2) {
      clearReadingKeyboardFocus();
      return false;
    }
    pan.travel = travel;
    pan.scrollY = window.scrollY;
  } else {
    // scroll 可能早于合帧的 viewport callback；同步读取同一实际几何，不增加监听或重试。
    const current = readingKeyboardViewport();
    if (!current) return false;
    const {focus, viewport} = current;
    if (Date.now() >= focus.expiresAt || Math.abs(viewport.width - focus.width) > 1
      || !focus.rotating && focus.height - viewport.height < 80) {
      clearReadingKeyboardFocus();
      return false;
    }
  }
  restoreSelectionSource();
  if (showTooltip.value) {
    viewportSize.value = getSafeVisualViewportRect();
    schedulePositionUpdate();
  }
  return true;
}
// 仅在扩展 UI 内拦住滚轮冒泡；document 级 wheel 会抑制 Chromium 对同节点派发 legacy mousewheel，导致旧播放器收不到音量手势。
function dismissReadingToolsOutside(event: Event): void {
  if (import.meta.env.BROWSER === 'safari' && readingCardPan
    && !(event.target instanceof Node && readingCardPan.focus.card.contains(event.target))) clearReadingKeyboardFocus();
  if (targetMenuOpen.value) {
    const target = event.target instanceof Node ? event.target : null;
    if (!target || (!targetMenuRef.value?.contains(target) && !targetTriggerRef.value?.contains(target))) closeTargetMenu(false);
  }
  readingPanelRef.value?.dismissToolsOutside(event);
}
function dismissReadingToolsOnFocusOut(event: FocusEvent): void {
  clearReadingKeyboardFocus();
  const root = event.currentTarget as HTMLElement;
  if (!event.relatedTarget || !root.contains(event.relatedTarget as Node)) {
    closeTargetMenu(false);
    readingPanelRef.value?.closeTools();
  }
}
function handleStudyToolbarFocus(event: FocusEvent): void {
  const toolbar = event.currentTarget;
  const button = event.target;
  if (!(toolbar instanceof HTMLElement) || !(button instanceof HTMLElement)
    || button.tagName !== 'BUTTON' || !toolbar.contains(button) || toolbar.scrollWidth <= toolbar.clientWidth) return;
  // 浏览器可能只露出聚焦按钮的一部分；仅滚动自己的导航，不移动正文或宿主页。
  const frame = toolbar.getBoundingClientRect();
  const item = button.getBoundingClientRect();
  const style = getComputedStyle(toolbar);
  const scale = popupScale.value;
  // 矩形是变换后的视口坐标，client/padding/scrollLeft 仍是布局像素。
  const left = frame.left + (toolbar.clientLeft + (parseFloat(style.paddingLeft) || 0)) * scale;
  const right = frame.left + (toolbar.clientLeft + toolbar.clientWidth - (parseFloat(style.paddingRight) || 0)) * scale;
  if (item.left < left) toolbar.scrollLeft -= (left - item.left) / scale;
  else if (item.right > right) toolbar.scrollLeft += (item.right - right) / scale;
}
function handleUiWheel(event: WheelEvent): void {
  suppressSelectionRead();
  if (event.ctrlKey) return; // 保留浏览器的缩放手势。
  // 短卡片或滚动到底时也不能把滚轮交给正文。仅监听自己的 UI，不碰页面的滚轮事件。
  for (const node of event.composedPath()) {
    if (!(node instanceof HTMLElement)) continue;
    const style = getComputedStyle(node);
    // 鼠标滚轮也能浏览单行导航；只移动卡片自己的横向滚动区。
    if (node.matches('.fr-study-toolbar') && event.deltaX === 0 && event.deltaY !== 0
      && node.scrollWidth > node.clientWidth) {
      node.scrollLeft += event.deltaY;
      if (event.cancelable) event.preventDefault();
      return;
    }
    const canScrollY = event.deltaY !== 0 && /auto|scroll/.test(style.overflowY)
      && (event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1);
    const canScrollX = event.deltaX !== 0 && /auto|scroll/.test(style.overflowX)
      && (event.deltaX < 0 ? node.scrollLeft > 0 : node.scrollLeft + node.clientWidth < node.scrollWidth - 1);
    if (canScrollY || canScrollX) return;
    if (node === event.currentTarget) break;
  }
  if (event.cancelable) event.preventDefault();
}
function isUnrelatedScrollContainer(target: EventTarget | null): boolean {
  const anchorNode = snapshot.value?.range.commonAncestorContainer;
  if (!anchorNode || !(target instanceof Element)) return false;
  if (target.contains(anchorNode)) return false;
  const root = anchorNode.getRootNode();
  return !('host' in root && target.contains((root as ShadowRoot).host));
}
function handleScroll(event: Event): void {
  if (!showTooltip.value && !showIndicator.value && !snapshot.value && selectionFrame === null
    && !clickSelectionFirstReadPending
    && (import.meta.env.BROWSER === 'userscript' || (!contextMenuSelection && !contextMenuSourceRejected))
    && Date.now() - lastTrustedSelectionInteractionAt > TRUSTED_SELECTION_INTERACTION_GRACE_MS) {
    return;
  }
  if (isInsideUi(event.target)) {
    suppressSelectionRead();
    return;
  }
  if (!showTooltip.value && isUnrelatedScrollContainer(event.target)) return;
  if (import.meta.env.BROWSER !== 'userscript') clearContextMenuSelection();
  // 页面或其滚动容器移动后，未打开的入口不再跟随旧选区。
  // 选区读取可能还在下一帧或 selectionchange 队列中；连同显示计时器一起清理，
  // 避免滚动结束后才出现小点或卡片。拖选中的自动滚动仍由 pointerup 处理新选区。
  if (!showTooltip.value) {
    // 两点已完成但尚未读取原生 Selection 时，保留此前定位引发的同轮延迟滚动。
    if (clickSelectionFirstReadPending && selectionFrame !== null && !snapshot.value) return;
    if (!isSelecting && (snapshot.value || selectionFrame !== null
      || Date.now() - lastTrustedSelectionInteractionAt <= TRUSTED_SELECTION_INTERACTION_GRACE_MS)) hideAll();
    return;
  }
  if (handleReadingKeyboardScroll(event)) return;
  if (readingMode.value && readingEvidenceScrollFrame !== undefined) { schedulePositionUpdate(); return; }
  if (selectionSettings.value.autoDismiss) { hideAll(); return; }
  schedulePositionUpdate();
}
function isEditableSelectionEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if ((target as HTMLElement).isContentEditable) return true;
  return Boolean(typeof target.closest === 'function' && target.closest(EDITING_TARGET_SELECTOR));
}
function isClickSelectionEditingEvent(event: KeyboardEvent): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
  if (path.some(isEditableSelectionEventTarget)) return true;
  return isEditableSelectionEventTarget(getSelectionActiveElement(document));
}
function handleKeydown(event: KeyboardEvent): void {
  if (!event.isTrusted || (event.target instanceof Element && event.target.id === 'fluent-read-share-card-container')) return;
  if (import.meta.env.BROWSER === 'safari' && readingCardPan) clearReadingKeyboardFocus();
  if (import.meta.env.BROWSER !== 'userscript') clearContextMenuSelection();
  if (['Escape', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) clearReadingKeyboardFocus(event);
  if (isInsideUi(event.target)) {
    cancelPendingModifierShortcut();
    if (import.meta.env.BROWSER === 'safari') readingFocusGestureAt = Date.now();
    suppressSelectionRead();
    if (event.key === 'Escape' && dismissTargetMenu()) { event.preventDefault(); event.stopPropagation(); return; }
    if (event.key === 'Escape' && readingPanelRef.value?.dismissTools()) { event.preventDefault(); event.stopPropagation(); return; }
    if (event.key === 'Escape' && snapshot.value) { event.preventDefault(); event.stopPropagation(); closeTooltip(); }
    return;
  }
  const editing = isClickSelectionEditingEvent(event);
  if (!editing && !event.isComposing && !clickSelection.active && isKeyboardSelectionKeydown(event)) {
    suppressSelectionUntil = 0;
    lastTrustedSelectionInteractionAt = Date.now();
    clearTrustedGraceAfterRead = false;
  }
  if (clickSelectionFirstReadPending && (event.key === 'Escape' || editing)) { hideAll(); return; }
  if (event.key === 'Escape' && clickSelection.active) {
    event.preventDefault();
    event.stopPropagation();
    clickSelection.cancel();
    return;
  }
  if (event.key === 'Escape' && snapshot.value) { hideAll(); return; }
  const configuredShortcut = selectionShortcut.value;
  if (!clickSelection.active && isPureModifierSelectionShortcut(configuredShortcut)) {
    const modifierState = pendingModifierShortcut.noteKeyDown(event, configuredShortcut);
    if (modifierState === 'armed') {
      rememberEventShadowRoots(event);
      selectionShortcutHeld = true;
      armPendingModifierWheel();
      return;
    }
    if (modifierState === 'cancelled') {
      selectionShortcutHeld = false;
      disarmPendingModifierWheel();
    }
  }
  if (event.repeat || event.isComposing) return;
  if (editing) clickSelection.cancel();
  if (editing && !matchesConfiguredHotkey(event, selectionShortcutConfig.value, selectionSettings.value.customHotkey)) return;
  if (!props.selectionAdapter && matchesClickSelectionShortcut(event, config)) {
    // 开放 Shadow DOM 的键盘事件会把 target 重定向到 host；仅为两点入口审核原始编辑路径。
    if (editing) { clickSelection.cancel(); return; }
    event.preventDefault();
    event.stopPropagation();
    if (!clickSelection.active) hideAll();
    clickSelection.toggle();
    return;
  }
  if (clickSelection.active) {
    // 保留组合键的修饰键与普通翻页；其他主键退出本轮，让后续阅读动作独占指针。
    if (!['Control', 'Alt', 'Shift', 'Meta', 'PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(event.key)) clickSelection.cancel();
    return;
  }
  if (isPureModifierSelectionShortcut(configuredShortcut)) return;
  const matchesSelectionShortcut = matchesConfiguredHotkey(event, selectionShortcutConfig.value, selectionSettings.value.customHotkey);
  if (!matchesSelectionShortcut) return;
  rememberEventShadowRoots(event);
  selectionShortcutHeld = true;
  const currentSelection = readSelectionSnapshot(undefined, event);
  if (currentSelection) {
    if (isSelectionInTargetLanguage(currentSelection.text)) { hideAll(); return; }
    suppressSelectionUntil = 0;
    lastTrustedSelectionInteractionAt = Date.now();
    event.preventDefault();
    event.stopPropagation();
    applySelection(currentSelection, true);
    return;
  }
  if (!snapshot.value) {
    suppressSelectionUntil = 0;
    scheduleSelectionRead(true);
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  scheduleSelectionPresentation('tooltip');
}

function handleKeyup(event?: KeyboardEvent): void {
  selectionShortcutHeld = false;
  disarmPendingModifierWheel();
  if (!event || !event.isTrusted || clickSelection.active) {
    pendingModifierShortcut.cancel();
    return;
  }
  if (!pendingModifierShortcut.noteKeyUp(event, selectionShortcut.value)) return;
  rememberEventShadowRoots(event);
  const currentSelection = readSelectionSnapshot(undefined, event);
  if (currentSelection) {
    if (isSelectionInTargetLanguage(currentSelection.text)) { hideAll(); return; }
    suppressSelectionUntil = 0;
    lastTrustedSelectionInteractionAt = Date.now();
    clearTrustedGraceAfterRead = false;
    applySelection(currentSelection, true);
    return;
  }
  if (snapshot.value) scheduleSelectionPresentation('tooltip');
}

function handleWindowBlur(): void {
  clearReadingKeyboardFocus();
  cancelIndicatorTouch();
  stopPopupGesture();
  cancelReadingHover();
  cancelPendingModifierShortcut();
  mouseSelectionTracker.reset();
  isSelecting = false;
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  clearTrustedGraceAfterRead = false;
  uiPointerInteraction = false;
  selectionShortcutHeld = false;
  pendingSelectionShortcutUntil = 0;
  if (!showTooltip.value && !isTouchSelectionActive()
    && (import.meta.env.BROWSER === 'userscript'
      || !contextMenuSelection && !pendingContextMenuSelection && !contextMenuSourceRejected)) hideAll();
}

function handlePageVisibility(): void {
  if (document.visibilityState !== 'hidden') return;
  clearReadingKeyboardFocus();
  cancelIndicatorTouch();
  stopPopupGesture();
  cancelTouchSelectionRead();
  cancelPendingModifierShortcut();
  mouseSelectionTracker.reset();
  touchSelectionActiveUntil = 0;
  isSelecting = false;
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  clearTrustedGraceAfterRead = false;
  uiPointerInteraction = false;
  selectionShortcutHeld = false;
  pendingSelectionShortcutUntil = 0;
  cancelReadingHover();
  cancelSelectionPresentation();
  if (selectionFrame !== null) window.cancelAnimationFrame(selectionFrame);
  selectionFrame = null;
  if (!showTooltip.value) hideAll();
}

function restoreSelectionSource(): void {
  if (document.visibilityState === 'hidden') return;
  const current = snapshot.value;
  // bfcache/后台期间正文可能被替换；不再展示失去来源的结果或恢复旧的自动触发。
  if (!current) return;
  try {
    if (current.control) {
      if (isTextControlSelectionCurrent(current.control, document)) return;
      hideAll();
      return;
    }
    if (isSelectionRangeConnected(current.range)
      && (typeof current.rangeText !== 'string' || current.range.toString() === current.rangeText)
      && (props.selectionAdapter ? props.selectionAdapter.acceptsRange(current.range) : !shouldIgnoreSelection(current.range, true))) return;
  } catch {
    // 已销毁的来源适配器与失效 Range 同样按来源丢失处理，不能阻断页面恢复。
  }
  hideAll();
}

// 内容装配层恢复被网页移除的 host 时，先检查组件持有的原文快照。
defineExpose({revalidateSource: restoreSelectionSource, translateExplicitRange, syncCurrentSelection});

function handlePageHide(): void {
  cancelPendingModifierShortcut();
  mouseSelectionTracker.reset();
  isSelecting = false;
  activePointerId = null;
  selectionBeforeGesture = null;
  selectionChangedDuringGesture = false;
  clearTrustedGraceAfterRead = false;
  uiPointerInteraction = false;
  recentShadowRoots = [];
  hideAll();
}

function handleSelectionSettingsMessage(message: unknown): undefined {
  if (!message || typeof message !== 'object') return undefined;
  const type = (message as { type?: unknown }).type;
  // 后台已核对专用凭据对应的模型输入；content 只接收无值事件，不能获取密钥或摘要。
  if (type === 'fluentReadReadingModelInputsChanged') {
    readingModelRevision.value += 1;
    return undefined;
  }
  if (type !== 'updateSelectionTranslatorSettings' && type !== 'updateSelectionTranslatorMode') return undefined;
  selectionConfigVersion.value += 1;
  return undefined;
}

function handleVocabularyBookChanged(message: unknown): undefined {
  if (!message || typeof message !== 'object' || (message as {type?: unknown}).type !== VOCABULARY_BOOK_CHANGED_MESSAGE) return undefined;
  const request = currentContentRequest.value;
  if (request) void refreshVocabularySaved(request);
  return undefined;
}

function handleVisibilityChange(): void {
  handlePageVisibility();
  restoreSelectionSource();
}

onMounted(() => {
  updateTheme();
  systemThemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
  systemThemeMedia.addEventListener('change', updateTheme);
  runtimeMessageUnsubscribers.push(
    addRuntimeMessageListener(browser.runtime, handleSelectionSettingsMessage),
    addRuntimeMessageListener(browser.runtime, handleVocabularyBookChanged),
    addRuntimeMessageListener(browser.runtime, handlePageZoomChanged),
  );
  releaseContextMenuHandler = setSelectionContextMenuHandler(translateSelectionFromContextMenu);
  unsubscribeConfig = subscribeConfig(() => { selectionConfigVersion.value += 1; });
  unsubscribeSelectionSource = props.selectionAdapter?.subscribeInvalidation?.(hideAll) ?? null;
  document.addEventListener('pointerdown', handlePointerDown, true);
  document.addEventListener('mousedown', handleMouseDown, true);
  document.addEventListener('pointerup', handlePointerUp, true);
  document.addEventListener('pointercancel', handlePointerCancel, true);
  document.addEventListener('pointermove', handlePointerMove, {capture: true, passive: true});
  document.addEventListener('dragstart', handleDragStart, true);
  document.addEventListener('copy', handlePageCopy, true);
  if (import.meta.env.BROWSER !== 'userscript') document.addEventListener('contextmenu', handleContextMenu, true);
  document.addEventListener('selectionchange', handleSelectionChange);
  document.addEventListener('select', handleSelectionChange, true);
  document.addEventListener('input', restoreSelectionSource, true);
  document.addEventListener('keydown', handleKeydown, true);
  document.addEventListener('keyup', handleKeyup, true);
  window.addEventListener('blur', handleWindowBlur);
  runtimeMessageUnsubscribers.push(addRuntimeMessageListener(browser.runtime, handleSelectionTtsState));
  window.addEventListener('scroll', handleScroll, {capture: true, passive: true});
  unsubscribeVisualViewport = observeVisualViewport(handleViewportResize);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('pageshow', restoreSelectionSource);
  watch(tooltipRef, (tooltip) => {
    stopPopupGesture();
    tooltipResizeObserver?.disconnect();
    tooltipResizeObserver = null;
    if (!tooltip || typeof ResizeObserver === 'undefined') return;
    tooltipResizeObserver = new ResizeObserver(scheduleAutomaticPopupResize);
    tooltipResizeObserver.observe(tooltip);
  }, { flush: 'post' });
  watch(() => JSON.stringify(readingPreferences.value), (nextPreferences, previousPreferences) => {
    // 水合时使用最新且仍有资格的偏好；保存的准确回声与失败回滚保留选区，其他偏好更新关闭旧请求。
    const operation = freeReadingEnable;
    if (operation && !operation.cancelled && showTooltip.value && snapshot.value === operation.selection
      && ((!operation.nextPreferences && canEnableFreeReading.value)
        || (previousPreferences === operation.previousPreferences && nextPreferences === operation.nextPreferences)
        || (previousPreferences === operation.nextPreferences && nextPreferences === operation.previousPreferences))) return;
    hideAll();
  });
  watch(() => [
    selectionSettings.value.theme,
    selectionSettings.value.trigger,
    selectionSettings.value.customHotkey,
    selectionSettings.value.delay,
    selectionSettings.value.mode,
    selectionSettings.value.to,
    selectionSettings.value.from,
    selectionSettings.value.service,
    selectionSettings.value.model,
    config.vocabularyBookEnabled,
    selectionSettings.value.bidirectional,
    selectionSettings.value.dictionarySource,
  ] as const, (nextSettings, previousSettings) => {
    const themeChanged = !previousSettings || nextSettings[0] !== previousSettings[0];
    const triggerChanged = !previousSettings
      || nextSettings[1] !== previousSettings[1]
      || nextSettings[2] !== previousSettings[2];
    const delayChanged = !previousSettings || nextSettings[3] !== previousSettings[3];
    const languageChanged = !previousSettings
      || nextSettings[5] !== previousSettings[5]
      || nextSettings[6] !== previousSettings[6];
    const translationProviderChanged = !previousSettings
      || nextSettings[7] !== previousSettings[7]
      || nextSettings[8] !== previousSettings[8];
    const directionEntryChanged = !previousSettings || nextSettings[10] !== previousSettings[10];
    const dictionarySourceChanged = previousSettings && nextSettings[11] !== previousSettings[11];
    if (themeChanged) updateTheme();
    if (!snapshot.value) return;
    if (languageChanged) {
      selectionTargetOverride.value = null;
      manuallyRequestedSelection.value = false;
    } else if (directionEntryChanged) {
      selectionTargetOverride.value = null;
    }
    if (languageChanged && readingMode.value) { hideAll(); return; }
    if ((languageChanged || directionEntryChanged) && !manuallyRequestedSelection.value && !selectionSettings.value.dictionaryRecipe
      && (shouldSkipChineseSelection(snapshot.value.text, config.to)
      && !(selectionSettings.value.bidirectional && selectionReverseTarget(snapshot.value.text, config.to, config.from))
      || (!readingEnabled.value && isSelectionInTargetLanguage(snapshot.value.text)))) { hideAll(); return; }
    if (languageChanged || translationProviderChanged || directionEntryChanged) resetSelectionContentState();
    if (triggerChanged) {
      const nextPresentation = reconcileSelectionPresentation({
        showIndicator: showIndicator.value,
        showTooltip: showTooltip.value,
      }, triggerMode.value, true);
      cancelSelectionPresentation();
      showIndicator.value = false;
      showTooltip.value = false;
      if (nextPresentation.showTooltip) scheduleSelectionPresentation('tooltip');
      else if (nextPresentation.showIndicator) scheduleSelectionPresentation('indicator');
      return;
    }
    if (delayChanged && pendingSelectionPresentation) {
      scheduleSelectionPresentation(pendingSelectionPresentation);
      return;
    }
    if (languageChanged || translationProviderChanged || directionEntryChanged) {
      if (showTooltip.value && !readingMode.value) void requestSelectionContent(snapshot.value.text);
    }
    else if (dictionarySourceChanged && isWordSelection.value) {
      wordLookupRequestId += 1;
      wordLookupAbortController?.abort();
      wordLookupAbortController = null;
      wordCard.value = null;
      dictionaryAnswer.value = null;
      wordCardError.value = '';
      isWordCardLoading.value = false;
      isWordCardSupportLoading.value = false;
      const request = currentContentRequest.value;
      if (showTooltip.value && request) void requestWordCard(request);
    }
    if (previousSettings && nextSettings[9] !== previousSettings[9] && showTooltip.value) {
      const request = currentContentRequest.value;
      if (request) void refreshVocabularySaved(request);
    }
  });
});

onBeforeUnmount(() => {
  componentDisposed = true;
  clickSelectionFirstReadPending = false;
  clickSelection.dispose();
  clearReadingKeyboardFocus();
  cancelIndicatorTouch();
  touchOpenedSelection = null;
  invalidateFreeReadingEnable();
  disposeReadingEvidence();
  zoomRequestGeneration += 1;
  releaseContextMenuHandler?.();
  releaseContextMenuHandler = null;
  stopPopupGesture();
  cancelTouchSelectionRead();
  unsubscribeVisualViewport?.();
  unsubscribeVisualViewport = null;
  if (selectionFrame !== null) window.cancelAnimationFrame(selectionFrame);
  selectionFrame = null;
  cancelPositionUpdate();
  // 悬停延迟可能跨过卸载；卸载后不能再按旧选区打开阅读卡片。
  cancelReadingHover();
  cancelSelectionLoss();
  cancelSelectionPresentation();
  clearCopyFeedback();
  if (noticeTimer !== null) window.clearTimeout(noticeTimer);
  systemThemeMedia?.removeEventListener('change', updateTheme);
  runtimeMessageUnsubscribers.splice(0).forEach(unsubscribe => unsubscribe());
  unsubscribeConfig?.();
  unsubscribeConfig = null;
  unsubscribeSelectionSource?.();
  unsubscribeSelectionSource = null;
  tooltipResizeObserver?.disconnect();
  tooltipResizeObserver = null;
  cancelPendingModifierShortcut();
  mouseSelectionTracker.reset();
  document.removeEventListener('pointerdown', handlePointerDown, true);
  document.removeEventListener('mousedown', handleMouseDown, true);
  document.removeEventListener('pointerup', handlePointerUp, true);
  document.removeEventListener('pointercancel', handlePointerCancel, true);
  document.removeEventListener('pointermove', handlePointerMove, true);
  document.removeEventListener('dragstart', handleDragStart, true);
  document.removeEventListener('copy', handlePageCopy, true);
  if (import.meta.env.BROWSER !== 'userscript') document.removeEventListener('contextmenu', handleContextMenu, true);
  document.removeEventListener('selectionchange', handleSelectionChange);
  document.removeEventListener('select', handleSelectionChange, true);
  document.removeEventListener('input', restoreSelectionSource, true);
  document.removeEventListener('keydown', handleKeydown, true);
  document.removeEventListener('keyup', handleKeyup, true);
  window.removeEventListener('blur', handleWindowBlur);
  window.removeEventListener('scroll', handleScroll, true);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('pagehide', handlePageHide);
  window.removeEventListener('pageshow', restoreSelectionSource);
  resetSelectionContentState(true);
  recentShadowRoots = [];
  if (import.meta.env.BROWSER !== 'userscript') clearContextMenuSelection();
});
</script>

<style scoped src="./selection-translator.css"></style>
