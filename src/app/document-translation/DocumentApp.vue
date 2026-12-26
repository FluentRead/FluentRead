<!--
 @file src/app/document-translation/DocumentApp.vue
 协作入口：向已绑定标签页的弹窗公开 PDF 协作开关，回到阅读视图后复验文件身份，拒绝旧文件与卸载后的请求。
 PDF 批注：原文重排与标准 PDF 注释由阅读器呈现；本组合根把批注变更归入当前文件修订，沿用历史保存、冲突检测和隐私窗口边界，不另建存储。
 服务启用：关闭的服务不进入候选，保留独立选择并提示重新启用，翻译动作沿现有可用性检查阻止发送。
 文件职责：实现独立文档翻译页面的完整 Vue 应用与 Scheme C 工作台界面，首页以双栏工作台组织文档导入（本地多文件拖放与在线 PDF 链接统一入口、紧凑格式能力条与本地隐私说明）、顶栏轻量翻译配置摘要（可原地打开设置弹窗调整语言/服务/模型/术语且首屏零冗余弹层挂载）以及带进度条、文件大小、来源域名与即时筛选的最近翻译库和折叠范例卡；打开文档后提供按已提交段落计算的实时数字与进度条、工具栏统一的「下载 | ▾」与「翻译/继续翻译 | ▾」拆分按钮（左侧直达主动作：一键双语下载或开始/继续/暂停翻译；右侧下拉菜单提供仅译文/原文导出、PDF 排版与画质快捷切换、重新翻译全文、重试失败段落、PDF 翻译范围与当前页重识 OCR 及更多选项弹窗）、多页 PDF 页码范围翻译、可插拔阅读器描述符、下载画质预设与页码/批注导出选项、结构化 PDF 解析错误提示、BFCache 友好的 pagehide 保活、暂停及等待重试状态、微任务批量提交译文、全局键盘快捷键与亮暗主题同步；服务或模型变更时取消旧任务并保留已有译文供续译；未完成或设置待应用时突出翻译，完成后突出下载并保留次级、经确认重新请求服务的重译入口；任务提示按处理优先级在工具栏内紧凑显示，材料恢复与下载反馈保留独立位置，不覆盖正文；承载文件导入、多格式结构化阅读预览、分段翻译、人工校订双向定位、原文结构变化后旧校订的独立保留、保存原文件和双语文件导出的用户流程。
 主要内容：相同译文保留原文且不重复展示；文档打开后以紧凑工具栏承载返回首页、文件名、状态、阅读方式、页码缩放、翻译服务与目标语言、翻译与下载，窄窗口用翻译设置弹窗，移动端侧栏采用抽屉覆盖层保留正文高度；富文本（HTML/Markdown/纯文本/ePub）提供共享阅读外观栏（双栏/上下对照、五套阅读配色、字体切换）与基于 data-segment-id 的原位增量补丁、滚动目录高亮追踪，ePub 惰性加载嵌套目录、章节内嵌图片与净化样式表并提供上下章导航与内部链接跳转；CSV/TSV 提供二维电子表格网格（固定表头/行号、列翻译开关、数值对齐与按行分页）与单元格列表双视图；DOCX 渲染行内粗斜下划线/删除线/代码/超链接、H1-H6 标题层级、列表缩进、不拆表分页与暗色页面；JSON 提供命名空间侧栏目录、占位符高亮分组表格与可折叠语法树；字幕修复 LRC 单时间戳显示、支持 LRC 歌曲元信息、时长与说话人/样式徽章、安全富文本行内样式、叠排/表格双视图与长字幕时间轴目录；阅读与校订器支持双向段落跳转；批量提交译文与懒刷新本地历史减少重排与 IndexedDB 开销；导入、OCR、导出与 PDF 资源均具独立取消所有权与卸载清理。
 OCR 续译：逐页保存识别检查点，暂停或失败后只补剩余扫描页；空结果保留重试入口且不计为全文完成。混合 PDF 按原页和块身份迁移已有译文与人工确认；新增段落继续翻译，明确确认重译后才清空校订。PDF 提取文字含异常控制字符时只提示核对原文，不改写原文或译文；扫描页数字脚标未确认时提供定位原页的核对入口，切换文件后不执行迟到定位。
 原文校订：扫描段落对照原图逐行修改，只使改变的译文失效，旧原文和译文进入既有修订列表；显式重新识别当前页跳过 OCR 缓存，保留唯一同框人工校订与未改页，取消或切换任务拒绝迟到提交。
 下载面板：紧邻工具栏用小幅版式示意选择双语或仅译文，在设置之后提供单一品牌下载主按钮；PDF 排版按需展开，复用现有分段控件并独立于阅读视图，原文件保留次级入口；不重复文件名，未完成时说明原文保留规则并确认一次，失败时保留校订、展示明确重试动作，技术详情默认收起。
 材料接入：按原文件内容指纹加入本机学习工作区，恢复文档页码与章节，重解析后只按唯一原句重新匹配位置；原文件记录缺失时重新选择并核对指纹，不把同名文件误认作原件。
 ePub 范围预览：章节目录在发起翻译前显示每章已译/总片段数；翻译运行中隐藏静态计数，避免显示过期进度。
 请求依据：按本次实际发送批次惰性计算有界篇章证据及本地术语命中来源；文档可单独覆盖全局 AI 上下文偏好，但不改变全局配置，摘要只保留在当前页面。
 模块边界：ChatGPT 套餐模型选项保留全局和文档实际 slug，独立选择也直接保存，不经过自定义模型哨兵或新增发现请求；组件负责页面展示与交互，导入、OCR 与导出生命周期由 feature 控制器持有并经显式端口连接唯一任务模型；所有内部依赖仅经由 src/app/document-translation 唯一出口导入，不自行解析二进制格式、不实现片段翻译队列、配置存储协议或导出编码。
-->
<!-- 文档页面归 app 层所有；WXT 入口只负责启动。 -->
<template>
  <div class="document-app" :class="{ dark: isDark, 'is-workspace': inWorkspace, 'is-restoring': restoring && !inWorkspace, 'is-focus': inWorkspace && focusMode }">
    <!-- 专注阅读：隐藏工具栏与侧栏，只留下文档；指针移到顶部边缘或按 Esc 退出。 -->
    <button v-if="inWorkspace && focusMode" class="focus-exit" type="button" @click="setFocusMode(false)">{{ translateLegacy('退出专注阅读') }}<kbd>Esc</kbd></button>
    <header v-if="!inWorkspace && !restoring" class="document-header">
      <div class="document-brand" aria-label="流畅阅读文档翻译">
        <img src="/icon/128.png" alt="" />
        <span>
          <strong>流畅阅读</strong>
          <small>文档翻译</small>
        </span>
      </div>
      <div class="header-actions">
        <button
          v-if="hydrated"
          class="landing-preset-button"
          type="button"
          :aria-label="t('document.landing.presetAria')"
          :title="landingPresetTooltip"
          data-testid="landing-preset-button"
          @click="openLandingSettings"
        >
          <i class="landing-preset-dot" :class="`is-${landingPresetStatus}`" aria-hidden="true" />
          <span class="landing-preset-service" data-i18n-ignore>{{ landingServiceDisplay }}</span>
          <span class="landing-preset-sep" aria-hidden="true">·</span>
          <span class="landing-preset-langs" data-i18n-ignore>{{ landingLanguageDisplay }}</span>
          <span class="landing-preset-action">{{ t('document.landing.presetAction') }}</span>
        </button>
        <button class="header-settings" type="button" aria-label="打开翻译设置" @click="openSettings"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 2-1 2 3h3l1-3 3-1 2-3-2-2 1-3-3-2-2 1-2-3H9Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><circle cx="11.5" cy="11" r="3" stroke="currentColor" stroke-width="1.4"/></svg><span>设置</span></button>
      </div>
    </header>

    <input ref="fileInput" class="visually-hidden" type="file" multiple :accept="accept" aria-label="选择文件" tabindex="-1" @change="handleFileInput" />
    <main class="document-main">
      <p v-if="hydrated && !config.on" class="notice" role="status" data-testid="document-translation-paused">{{ t('popup.heroDisabled') }} · <button type="button" @click="openGeneralSettings">通用设置</button></p>
      <!-- 打开文档后，文件与目录收进左侧可折叠的侧栏；未打开文档时这里只显示导入失败的文件。 -->
      <div class="document-layout">
      <aside v-show="!inWorkspace || sidebarOpen" class="document-sidebar" :aria-label="inWorkspace ? translateLegacy('文件与目录') : undefined">
        <div v-if="inWorkspace" class="sidebar-tabs" role="tablist">
          <button type="button" role="tab" :aria-selected="activeSidebarTab === 'files'" :class="{selected: activeSidebarTab === 'files'}" @click="sidebarTab = 'files'">{{ translateLegacy('文件') }}<small v-if="documentQueue.length > 1">{{ documentQueue.length }}</small></button>
          <button v-if="hasOutline" type="button" role="tab" :aria-selected="activeSidebarTab === 'outline'" :class="{selected: activeSidebarTab === 'outline'}" @click="sidebarTab = 'outline'">{{ t('document.pdfReading.outline') }}</button>
        </div>
      <section v-if="inWorkspace || documentQueue.some(item => item.error && !item.document) || (!awaitingImportConfirmation && documentQueue.length > 1)" v-show="!inWorkspace || activeSidebarTab === 'files'" class="document-batch" :aria-label="t('document.batch.queue')" :aria-busy="openingFile">
          <div class="batch-toolbar">
          <button class="batch-toggle" type="button" :aria-expanded="queueExpanded" aria-controls="document-queue-files" @click="queueExpanded = !queueExpanded"><strong>{{ t('document.batch.queue') }} · {{ documentQueue.length }}</strong><span aria-hidden="true">{{ queueExpanded ? '−' : '+' }}</span></button>
          <span class="batch-status" :class="{idle: !batchRunning && !openingFile}" role="status">{{ batchRunning ? t('document.batch.running') : openingFile ? t('document.batch.importing') : t('document.batch.completed', {count: batchCompletedCount}) }}</span>
          <button v-if="batchRunning" type="button" @click="pauseTranslation">{{ t('document.batch.pause') }}</button>
          <button v-else-if="batchPendingCount && (!inWorkspace || documentQueue.length > 1)" class="batch-start" type="button" :disabled="!config.on || queueBusy || !hydrated || Boolean(credentialWarning)" @click="startBatch">{{ t('document.batch.start') }}</button>
          <span v-if="!queueExpanded && documentQueue.some(item => !item.document)" class="queue-error">有文件导入失败，请展开查看</span>
          <label v-if="(queueExpanded || (inWorkspace && documentQueue.length > 1)) && batchCompletedCount">{{ t('document.batch.output') }}<ElSelect class="batch-output" v-model="outputMode" :disabled="queueBusy" :aria-label="t('document.batch.output')" append-to=".document-app"><ElOption value="bilingual" :label="translateLegacy('双语')" /><ElOption value="translated" :label="translateLegacy('仅译文')" /></ElSelect></label>
          <button v-if="(queueExpanded || (inWorkspace && documentQueue.length > 1)) && batchCompletedCount" type="button" :disabled="queueBusy" @click="downloadBatch">{{ t('document.batch.zip') }}</button>
          <button v-if="preparingDownload && !downloadOpen" type="button" :disabled="cancelingDownload" @click="cancelDownload">{{ t(cancelingDownload ? 'document.export.canceling' : 'document.export.cancel') }}</button>
        </div>
        <ul v-show="queueExpanded" id="document-queue-files" class="batch-files">
            <li v-for="item in documentQueue" :key="item.id" :class="{ selected: item.id === activeDocumentId }">
              <button class="batch-file" type="button" :disabled="queueBusy || !item.document" :aria-pressed="item.id === activeDocumentId" @click="selectDocument(item)">
                <span data-i18n-ignore :title="item.name">{{ item.name }}</span><small>{{ queueStatus(item) }}</small>
              <i v-if="item.document?.segments.length" class="batch-progress" aria-hidden="true"><b :style="{width: `${queueProgress(item)}%`}" /></i>
            </button>
              <button class="batch-remove" type="button" :disabled="queueBusy" :aria-label="`${t('document.batch.remove')} ${item.name}`" :title="t('document.batch.remove')" @click="removeDocument(item)">{{ t('document.batch.remove') }}</button>
              <p v-if="item.error" class="notice error" role="alert" data-i18n-ignore>{{ item.error }}</p>
            </li>
          </ul>
          <button v-if="inWorkspace" class="ghost-button sidebar-add-file" type="button" :disabled="queueBusy" @click="openFilePicker">添加文件</button>
          <p v-if="batchNotice" class="notice" role="status">{{ batchNotice }}</p>
        </section>
        <div v-if="inWorkspace" v-show="activeSidebarTab === 'outline' && isPdfDocument" ref="outlineHost" class="sidebar-outline" @pointerdown.capture="markMaterialReadingIntent" @keydown.capture="markMaterialReadingIntent" />
        <p v-if="inWorkspace && isPdfDocument" v-show="activeSidebarTab === 'outline'" class="sidebar-outline-empty sidebar-outline-pdf-empty">{{ t('document.pdfReading.outlineEmpty') }}</p>
        <nav v-if="inWorkspace && !isPdfDocument && outlineRows.length" v-show="activeSidebarTab === 'outline'" class="sidebar-outline document-outline" @pointerdown.capture="markMaterialReadingIntent" @keydown.capture="markMaterialReadingIntent" :aria-label="t('document.pdfReading.outline')">
          <div v-if="outlineHasLanguageToggle" class="document-outline-language" role="group" :aria-label="t('document.pdfReading.outlineLanguageToggle')">
            <button type="button" :class="{selected: richOutlineLanguage === 'source'}" :aria-pressed="richOutlineLanguage === 'source'" @click="richOutlineLanguage = 'source'">{{ t('document.pdfReading.original') }}</button>
            <button type="button" :class="{selected: richOutlineLanguage === 'translated'}" :aria-pressed="richOutlineLanguage === 'translated'" @click="richOutlineLanguage = 'translated'">{{ t('document.pdfReading.translated') }}</button>
          </div>
          <button v-for="row in outlineRows" :key="row.key" type="button" class="document-outline-item" :class="{chapter: row.isChapter, current: row.current}" :aria-current="row.current ? 'location' : undefined" :aria-label="row.coverage ? `${row.label}, ${t('document.progressSegments', row.coverage)}` : undefined" :style="{paddingLeft: `${12 + (row.level - 1) * 14}px`}" :title="row.title" data-i18n-ignore @click="activateOutlineRow(row)"><span class="document-outline-label">{{ row.label }}</span><small :hidden="!row.coverage" class="document-outline-progress" aria-hidden="true">{{ row.coverage ? `${row.coverage.completed}/${row.coverage.total}` : '' }}</small></button>
        </nav>
        <p v-if="inWorkspace && !isPdfDocument && !outlineRows.length" v-show="activeSidebarTab === 'outline'" class="sidebar-outline-empty">{{ t('document.pdfReading.outlineEmpty') }}</p>
        <button v-if="inWorkspace" class="document-settings-button" type="button" aria-label="调整文档翻译设置" @click="openDocumentSettings"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m9 3-1 3-3 1-2 3 2 2-1 3 3 2 2-1 2 3h3l1-3 3-1 2-3-2-2 1-3-3-2-2 1-2-3H9Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><circle cx="11.5" cy="11" r="3" stroke="currentColor" stroke-width="1.5"/></svg><strong>{{ translateLegacy('源语言与术语库') }}</strong><span data-i18n-ignore>{{ translationSettingsSummary }}</span><small>调整设置</small></button>
      </aside>
      <div class="document-content">
      <section v-if="!inWorkspace && restoring" class="restoring-section" role="status" aria-live="polite"><i class="spinner dark-spinner" aria-hidden="true" /></section>
      <section v-else-if="!parsedDocument || awaitingImportConfirmation" class="landing-section">
        <div v-if="hydrated && config.on && credentialWarning" class="landing-credential-banner" role="alert" data-testid="landing-credential-warning">
          <span>{{ credentialWarning }}</span>
          <div class="landing-credential-actions">
            <button type="button" class="ghost-button" @click="openLandingSettings">{{ t('document.landing.presetSwitchService') }}</button>
            <button type="button" class="landing-credential-link" @click="openSettings">去配置</button>
          </div>
        </div>

        <div class="landing-workbench">
          <div class="landing-import-card">
            <div class="landing-copy">
              <h1>{{ t('document.landing.title') }}</h1>
              <p>{{ t('document.landing.subtitle') }}</p>
            </div>

            <div v-if="parsedDocument && awaitingImportConfirmation" class="landing-confirm-card" data-testid="landing-import-confirm">
              <div class="landing-confirm-file">
                <b class="landing-confirm-badge" :class="landingReadyFormatTone">{{ landingReadyFormatLabel }}</b>
                <div class="landing-confirm-meta">
                  <span class="landing-confirm-eyebrow">{{ documentQueue.length > 1 ? t('document.landing.readyMultiCount', {count: documentQueue.length}) : t('document.landing.readyTitle') }}</span>
                  <strong data-i18n-ignore :title="parsedDocument.fileName">{{ parsedDocument.fileName }}</strong>
                  <small data-i18n-ignore>{{ landingReadyMetaLine }}</small>
                  <p v-if="hasTranslation" class="landing-confirm-restored" data-testid="landing-confirm-restored">
                    <span>{{ t('document.landing.readyRestored', {completed: completedSegments, total: activeSegments.length}) }}</span>
                    <span v-if="translatedMetaLabel" class="landing-confirm-restored-time" :title="translatedMetaTooltip"> · {{ translatedMetaLabel }}</span>
                    <span v-if="settingsChanged" class="settings-changed-hint-wrap">
                      <button type="button" class="settings-changed-hint is-inline" :aria-label="settingsChangedTooltip" @click="openLandingSettings">
                        <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.5"/><path d="M10 9v4.5M10 6.5h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                      </button>
                      <span class="settings-changed-popover" role="tooltip">{{ settingsChangedTooltip }}</span>
                    </span>
                  </p>
                </div>
              </div>

              <div class="landing-confirm-settings">
                <label class="landing-confirm-field">
                  <span>翻译服务</span>
                  <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-app" v-model="config.documentService" :empty-values="[null, undefined]" :disabled="queueBusy" aria-label="翻译服务" filterable>
                    <ElOption :label="followDefaultLabel" value="" />
                    <ElOption v-if="config.documentService && documentServiceUnavailableMessage" :value="config.documentService" disabled :label="unavailableDocumentServiceLabel" />
                    <ElOption v-for="item in serviceOptions" :key="item.value" :value="item.value" :label="item.label" />
                  </ElSelect>
                </label>
                <label class="landing-confirm-field">
                  <span>目标语言</span>
                  <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-app" v-model="config.to" :disabled="queueBusy" aria-label="目标语言" filterable>
                    <ElOption v-for="item in localizedTargetOptions" :key="item.value" :value="item.value" :label="item.label" />
                  </ElSelect>
                </label>
                <label v-if="documentUsesModel" class="landing-confirm-field">
                  <span>模型</span>
                  <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-app" v-model="selectedDocumentModel" :disabled="queueBusy" aria-label="模型" filterable>
                    <ElOption v-for="model in documentModelOptions" :key="model" :value="model" data-i18n-ignore :label="model" />
                  </ElSelect>
                </label>
              </div>

              <div v-if="historyPayloadSkippedNotice || largeFileNoticeMessage || legacyOfficeExportNotice" class="landing-confirm-notices" data-testid="landing-confirm-notices">
                <p v-if="historyPayloadSkippedNotice" class="notice task-notice" role="status">{{ historyPayloadSkippedNotice }}</p>
                <p v-if="largeFileNoticeMessage" class="notice task-notice" role="status">{{ largeFileNoticeMessage }}</p>
                <p v-if="legacyOfficeExportNotice" class="notice task-notice" role="status">{{ legacyOfficeExportNotice }}</p>
              </div>

              <div class="landing-confirm-actions">
                <template v-if="hasTranslation && (translationComplete || settingsChanged)">
                  <button type="button" class="open-file-button" data-testid="landing-confirm-enter" @click="confirmEnterReader">{{ t('document.landing.enterReader') }}</button>
                  <button v-if="activeSegments.length || needsOcr" type="button" class="ghost-button" data-testid="landing-confirm-translate" :disabled="!config.on || !hydrated || queueBusy || Boolean(credentialWarning)" @click="confirmStartTranslation">{{ translationActionLabel }}</button>
                </template>
                <template v-else>
                  <button v-if="activeSegments.length || needsOcr" type="button" class="open-file-button" data-testid="landing-confirm-translate" :disabled="!config.on || !hydrated || queueBusy || Boolean(credentialWarning)" @click="confirmStartTranslation">{{ translationActionLabel }}</button>
                  <button type="button" class="ghost-button" data-testid="landing-confirm-enter" @click="confirmEnterReader">{{ hasTranslation ? t('document.landing.enterReader') : t('document.landing.enterReaderOnly') }}</button>
                </template>
                <button type="button" class="landing-confirm-link" @click="openLandingSettings">{{ t('document.landing.moreSettings') }}</button>
                <button type="button" class="landing-confirm-link" data-testid="landing-confirm-reselect" @click="cancelLandingConfirmation">{{ t('document.landing.reselectFile') }}</button>
              </div>
            </div>

            <template v-else>
            <div
              class="file-drop-zone"
              :class="{ dragging: isDragging }"
              role="button"
              tabindex="0"
              :aria-busy="openingFile"
              aria-label="文档拖放区域"
              @click="handleDropZoneClick"
              @keydown.enter.prevent="openFilePicker"
              @keydown.space.prevent="openFilePicker"
              @dragover.prevent="isDragging = true"
              @dragleave.prevent="isDragging = false"
              @drop.prevent="handleDrop"
            >
              <div class="upload-symbol" aria-hidden="true"><svg viewBox="0 0 48 48" fill="none"><path d="M28 7H13a3 3 0 0 0-3 3v28a3 3 0 0 0 3 3h22a3 3 0 0 0 3-3V17L28 7Z" stroke="currentColor" stroke-width="2"/><path d="M28 7v10h10M24 33V22m-5 5 5-5 5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></div>
              <h2>{{ openingFile || downloadingPdf ? '正在整理文档' : '把文件拖到这里' }}</h2>
              <p class="upload-description">{{ openingFile || downloadingPdf ? importProgress || '解析完成后，即可确认语言并开始翻译' : t('document.landing.dropHint') }}</p>
              <button v-show="!openingFile && !downloadingPdf" class="open-file-button" type="button" :disabled="queueBusy" @click.stop="openFilePicker">
                {{ openingFile ? '正在解析文件…' : '选择文件' }}
              </button>
              <!-- 导入中用进度条代替按钮；取消是次要操作，只留一个文字链接。 -->
              <div v-if="openingFile || downloadingPdf" class="import-progress" :class="{indeterminate: !importRatio}" role="progressbar" :aria-valuenow="Math.round(importRatio * 100)" aria-valuemin="0" aria-valuemax="100"><i :style="{width: `${Math.max(4, importRatio * 100)}%`}" /></div>
              <button v-if="openingFile || downloadingPdf" class="import-cancel" type="button" @click.stop="cancelImport">{{ t('document.pdfReading.cancelImport') }}</button>
            </div>

            <div class="online-pdf-divider" aria-hidden="true"><span>{{ t('document.landing.onlineDivider') }}</span></div>
            <form class="online-pdf-form" @submit.prevent="openOnlinePdf()">
              <label class="visually-hidden" for="online-pdf-url">{{ t('document.pdfReading.onlineLabel') }}</label>
              <div>
                <input id="online-pdf-url" v-model="onlinePdfUrl" type="url" inputmode="url" required placeholder="https://arxiv.org/pdf/1706.03762" :disabled="queueBusy" />
                <button class="ghost-button" type="submit" :disabled="queueBusy">{{ t('document.pdfReading.openOnline') }}</button>
              </div>
            </form>
            <div class="landing-archive-import">
              <button class="ghost-button" type="button" :disabled="queueBusy" :title="t('bilingualArchive.importHint')" data-testid="import-bilingual-archive-button" @click="openFilePicker">{{ t('bilingualArchive.importButton') }}</button>
              <small>{{ t('bilingualArchive.importHint') }}</small>
            </div>
            </template>

            <p v-if="importError || errorMessage" class="notice error landing-error" role="alert">{{ importError || errorMessage }}</p>

            <div class="landing-capabilities">
              <div class="format-strip" :title="landingSizeLimitText">
                <span class="format-strip-label">{{ t('document.landing.formatsLabel') }}</span>
                <div class="format-list" aria-label="支持的文件格式">
                  <span v-for="item in localizedFormatCards" :key="item.code" class="format-card" :title="item.title"><b :class="item.tone">{{ item.code }}</b></span>
                </div>
              </div>
              <div class="landing-privacy-row">
                <UiIcon name="shield" :size="14" />
                <p class="local-processing-note">{{ t('document.localProcessingNote') }}</p>
              </div>
            </div>
          </div>

          <div class="landing-library-column">
            <section class="document-history" aria-label="最近翻译" :aria-busy="historyLoading">
              <header>
                <div class="history-heading">
                  <h2>最近翻译</h2>
                  <span v-if="historyEntries.length" class="history-count">{{ historyEntries.length }}</span>
                </div>
                <button v-if="historyEntries.length" type="button" :disabled="queueBusy || historyMutationPending" @click="clearHistory">清空记录</button>
              </header>
              <div v-if="historyEntries.length > 4" class="history-search">
                <UiIcon name="search" :size="14" />
                <input
                  v-model="historyQuery"
                  type="search"
                  :placeholder="t('document.landing.historySearchPlaceholder')"
                  :aria-label="t('document.landing.historySearchPlaceholder')"
                  data-testid="landing-history-search"
                />
                <button v-if="historyQuery" type="button" class="history-search-clear" :aria-label="t('document.landing.historySearchClear')" @click="historyQuery = ''"><UiIcon name="close" :size="12" /></button>
              </div>
              <p v-if="historyLoading" class="history-state-note">{{ t('document.historyLoading') }}</p>
              <p v-if="historyError" class="notice warning" role="alert" data-testid="document-history-list-error">{{ t(historyError) }} <button type="button" :disabled="historyLoading || historyMutationPending" @click="refreshHistory">{{ t('document.historyRetry') }}</button></p>
              <div v-if="!historyLoading && !historyError && !historyEntries.length" class="history-empty">
                <div class="history-empty-icon" aria-hidden="true"><UiIcon name="history" :size="18" /></div>
                <strong>{{ t('document.landing.historyEmptyTitle') }}</strong>
                <p>{{ t('document.landing.historyEmptyHint') }}</p>
              </div>
              <div v-else-if="historyEntries.length && !visibleHistoryItems.length" class="history-filter-empty">
                <p>{{ t('document.landing.historyNoMatch') }}</p>
                <button class="ghost-button" type="button" @click="historyQuery = ''">{{ t('document.landing.historySearchClear') }}</button>
              </div>
              <ul v-else-if="visibleHistoryItems.length" class="history-list">
                <li v-for="item in visibleHistoryItems" :key="item.entry.id">
                  <button class="history-open" type="button" :disabled="queueBusy" @click="openHistory(item.entry)">
                    <b :class="item.formatTone">{{ item.formatLabel }}</b>
                    <span class="history-meta">
                      <span class="history-title-row">
                        <strong data-i18n-ignore :title="item.entry.name">{{ item.entry.name }}</strong>
                        <em v-if="item.progressBadge" class="history-progress-badge" :class="`is-${item.progress.tone}`">{{ item.progressBadge }}</em>
                      </span>
                      <i class="history-progress-track" :class="`is-${item.progress.tone}`" aria-hidden="true"><u :style="{width: `${item.progress.percent}%`}" /></i>
                      <small data-i18n-ignore>{{ item.detailLine }}</small>
                    </span>
                  </button>
                  <button class="history-remove" type="button" :disabled="queueBusy || historyMutationPending" :aria-label="t('document.landing.removeHistoryAria', {name: item.entry.name})" title="移除记录" @click="removeHistory(item.entry)">×</button>
                </li>
              </ul>
            </section>

            <details class="document-samples">
              <summary>
                <span class="samples-summary-title">没有文件？先用范例试试</span>
                <span class="samples-summary-meta">{{ t('document.landing.samplesBadge') }}<UiIcon name="chevron-down" :size="14" /></span>
              </summary>
              <div class="samples-body">
                <div class="sample-buttons"><button v-for="sample in DOCUMENT_QUICK_SAMPLES" :key="sample.name" type="button" :disabled="queueBusy" @click="loadSample(sample)"><strong>{{ sample.label }}<span aria-hidden="true"> ↗</span></strong><small>{{ sample.description }}</small></button></div>
              </div>
            </details>
          </div>
        </div>
      </section>

      <section v-else class="workspace-section">
        <section class="document-taskbar" :class="{'has-pdf-controls': readerTab === 'read' && isPdfDocument}" aria-label="当前文档与翻译任务">
          <div class="workspace-heading">
            <button class="sidebar-toggle" type="button" :class="{active: sidebarOpen}" :aria-expanded="sidebarOpen" :aria-label="translateLegacy('文件与目录')" :title="translateLegacy('文件与目录')" @click="sidebarOpen = !sidebarOpen"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2.5" stroke="currentColor" stroke-width="1.4"/><path d="M7.5 3.5v13" stroke="currentColor" stroke-width="1.4"/></svg><small v-if="documentQueue.length > 1">{{ documentQueue.length }}</small></button>
            <button class="taskbar-home-button" type="button" :aria-label="t('document.pdfReading.homeBack')" :title="t('document.pdfReading.homeBack')" :disabled="openingFile || preparingDownload || batchRunning" @click="requestReset"><img class="taskbar-logo" src="/icon/128.png" alt="" /></button>
            <div class="file-heading"><div><h1 data-i18n-ignore :title="documentHeading">{{ documentHeading }}</h1><p class="document-status" role="status">{{ statusLabel }}<span v-if="showTranslationProgress" class="document-translation-count" data-testid="document-translation-count">{{ translationProgressLabel }}</span><span v-if="translatedMetaLabel" class="document-translated-meta" data-testid="document-translated-meta" :title="translatedMetaTooltip"> · {{ translatedMetaLabel }}</span></p>
              <a v-if="articleSourceUrl" class="article-source-link" :href="articleSourceUrl" target="_blank" rel="noopener noreferrer" data-testid="web-article-source">{{ translateLegacy('查看原网页') }}</a>
            </div></div>
          </div>
          <div class="reader-toolbar">
            <div class="mode-buttons reader-tabs" role="group" aria-label="文档工作区">
              <button type="button" :class="{ selected: readerTab === 'read' }" :aria-pressed="readerTab === 'read'" @click="readerTab = 'read'">阅读</button>
              <button type="button" :class="{ selected: readerTab === 'edit' }" :aria-pressed="readerTab === 'edit'" @click="readerTab = 'edit'">校订译文</button>
            </div>
            <div class="reader-reading-controls">
            <div v-if="readerTab === 'read'" class="mode-buttons" role="group" aria-label="阅读方式">
              <button v-for="mode in readingModes" :key="mode.value" type="button" :class="{ selected: effectivePreviewMode === mode.value }" :aria-pressed="effectivePreviewMode === mode.value" :disabled="!canCompare && mode.value !== 'source'" @click="previewMode = mode.value">{{ mode.label }}</button>
            </div>
            <div v-if="readerTab === 'read' && !isPdfDocument" class="document-zoom-control" role="group" :aria-label="t('document.readerZoom.label')">
              <button type="button" :disabled="readerScale <= .5" :aria-label="t('document.pdfReading.zoomOut')" :title="t('document.pdfReading.zoomOut')" @click="stepReaderZoom(-1)">−</button>
              <button type="button" class="document-zoom-reset" data-document-zoom :aria-label="t('document.readerZoom.reset')" :title="t('document.readerZoom.hint')" @click="resetReaderZoom">{{ Math.round(readerScale * 100) }}%</button>
              <button type="button" :disabled="readerScale >= 3" :aria-label="t('document.pdfReading.zoomIn')" :title="t('document.pdfReading.zoomIn')" @click="stepReaderZoom(1)">+</button>
            </div>
            <button class="focus-toggle" type="button" :aria-label="translateLegacy('专注阅读')" :title="translateLegacy('专注阅读')" @click="setFocusMode(true)"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M7.5 3.5h-4v4M12.5 3.5h4v4M7.5 16.5h-4v-4M12.5 16.5h4v-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg></button>
            <button v-if="config.on && !materialPrivate" class="ghost-button material-save-button" type="button" :disabled="materialSaving || !activeTask?.historyId" @click="saveDocumentMaterial">{{ materialSaving ? '保存中…' : documentMaterialId ? '更新学习位置' : '加入学习材料' }}</button>
            </div>
          </div>
          <!-- 独立的 PDF 工具组接收阅读器控件，桌面与任务操作同排，窄屏再按可用空间换行。 -->
          <div v-show="readerTab === 'read' && isPdfDocument" ref="readerControls" class="reader-controls-slot" @pointerdown.capture="markMaterialReadingIntent" @keydown.capture="markMaterialReadingIntent" />
          <div class="taskbar-actions">
            <!-- 宽窗口直接在工具栏选择服务、模型与目标语言，窄窗口打开既有翻译设置弹窗；源语言和术语库在侧栏底部的“调整设置”里。 -->
            <div class="toolbar-translation-settings">
            <label class="toolbar-field"><span>翻译服务</span><ElSelect class="document-select toolbar-select toolbar-service" :wrap-label="false" :show-search-icon="false" append-to=".document-app" v-model="config.documentService" :empty-values="[null, undefined]" :disabled="queueBusy" aria-label="翻译服务" filterable>
              <ElOption :label="followDefaultLabel" value="" />
              <ElOption v-if="config.documentService && documentServiceUnavailableMessage" :value="config.documentService" disabled :label="unavailableDocumentServiceLabel" />
              <ElOption v-for="item in serviceOptions" :key="item.value" :value="item.value" :label="item.label" />
            </ElSelect></label>
            <label class="toolbar-field"><span>目标语言</span><ElSelect class="document-select toolbar-select toolbar-language" :wrap-label="false" :show-search-icon="false" append-to=".document-app" v-model="config.to" :disabled="queueBusy" aria-label="目标语言" filterable>
              <ElOption v-for="item in localizedTargetOptions" :key="item.value" :value="item.value" :label="item.label" />
            </ElSelect></label>
            <label v-if="documentUsesModel" class="toolbar-field"><span>模型</span><ElSelect class="document-select toolbar-select toolbar-model" :wrap-label="false" :show-search-icon="false" append-to=".document-app" v-model="selectedDocumentModelSelection" :empty-values="[null, undefined]" :disabled="queueBusy" aria-label="模型" filterable>
              <ElOption value="" :label="documentDefaultModelLabel" />
              <ElOption v-for="model in documentModelOptions" :key="model" :value="model" data-i18n-ignore :label="model" />
            </ElSelect></label>
            </div>
            <div class="toolbar-primary-actions" :data-primary-action="downloadIsPrimary ? 'download' : 'translate'">
            <ElSelect v-if="parsedDocument.delimitedColumns" class="document-select delimited-column-picker" data-testid="document-column-picker" :aria-label="t('document.delimited.columns')" :placeholder="t('document.delimited.columns')" :model-value="selectedDelimitedColumns" :disabled="queueBusy" :fit-input-width="false" :wrap-label="false" :show-search-icon="false" popper-class="document-column-options" append-to=".document-app" multiple filterable @update:model-value="updateDelimitedColumns">
              <template #tag><span class="delimited-column-count">{{ t('document.delimited.count', {selected: selectedDelimitedColumns.length, total: parsedDocument.delimitedColumns.length}) }}</span></template>
              <ElOption v-for="column in parsedDocument.delimitedColumns" :key="column.index" :value="column.index" :label="delimitedColumnLabel(column)" :disabled="selectedDelimitedColumns.length === 1 && selectedDelimitedColumns[0] === column.index" />
            </ElSelect>
            <button class="ghost-button toolbar-settings-toggle" type="button" :title="translationSettingsSummary" @click="openDocumentSettings">{{ translateLegacy('翻译设置') }}</button>
            <button v-if="!isRichDocument && readerTab === 'read' && parsedDocument" class="ghost-button read-along-trigger" :class="{active: readAlongOpen}" type="button" :aria-pressed="readAlongOpen" :title="t('readAlong.open')" data-testid="read-along-open-button" @click="toggleReadAlongBar"><svg class="read-along-trigger-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3.75 11.5V10a6.25 6.25 0 0 1 12.5 0v1.5" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/><rect x="2.75" y="11" width="3.5" height="5.25" rx="1.5" stroke="currentColor" stroke-width="1.55"/><rect x="13.75" y="11" width="3.5" height="5.25" rx="1.5" stroke="currentColor" stroke-width="1.55"/></svg><span>{{ t('readAlong.open') }}</span></button>
            <div
              ref="downloadSplitRef"
              class="split-action-button split-action-download"
              :class="{ 'is-open': openActionMenu === 'download', 'is-busy': preparingDownload }"
              data-testid="download-split-button"
            >
              <button
                ref="downloadButton"
                class="download-button split-action-primary"
                type="button"
                data-testid="download-split-primary"
                :disabled="!downloadSplitMenu.canDirectExport"
                @click="directDownload('bilingual')"
              ><i v-show="preparingDownload" class="spinner" :class="{ 'dark-spinner': !downloadIsPrimary }" aria-hidden="true" />{{ preparingDownload ? wsText('split.download.exporting') : downloadCopy.download }}</button>
              <span class="split-action-divider" aria-hidden="true" />
              <button
                class="download-button split-action-caret"
                type="button"
                data-testid="download-split-caret"
                aria-haspopup="menu"
                aria-controls="document-download-menu"
                :aria-expanded="openActionMenu === 'download'"
                :aria-label="wsText('split.download.moreActions')"
                :disabled="!downloadSplitMenu.canOpenMenu"
                @click.stop="toggleActionMenu('download')"
              ><UiIcon name="chevron-down" :size="13" /></button>
              <div
                v-if="openActionMenu === 'download'"
                id="document-download-menu"
                class="split-action-menu split-action-menu--download"
                role="menu"
                data-testid="download-split-menu"
                @keydown.esc.stop.prevent="closeActionMenus"
              >
                <button
                  type="button"
                  role="menuitem"
                  class="split-menu-item"
                  data-testid="download-menu-bilingual"
                  :disabled="!downloadSplitMenu.canDirectExport"
                  @click="directDownload('bilingual')"
                >
                  <span class="split-menu-item-label">{{ wsText('split.download.bilingual') }}</span>
                  <span class="split-menu-badge">{{ wsText('split.download.defaultBadge') }}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  class="split-menu-item"
                  data-testid="download-menu-translated"
                  :disabled="!downloadSplitMenu.canDirectExport"
                  @click="directDownload('translated')"
                >
                  <span class="split-menu-item-label">{{ wsText('split.download.translatedOnly') }}</span>
                </button>
                <button
                  v-if="downloadSplitMenu.showOriginalOption"
                  type="button"
                  role="menuitem"
                  class="split-menu-item"
                  data-testid="download-menu-original"
                  @click="closeActionMenus(); downloadOriginalDocument()"
                >
                  <span class="split-menu-item-label">{{ wsText('split.download.originalFile') }}</span>
                </button>
                <template v-if="downloadSplitMenu.showPdfOptions">
                  <div class="split-menu-separator" role="separator" />
                  <div class="split-menu-section">
                    <span class="split-menu-heading">{{ wsText('split.download.pdfPresentationHeading') }}</span>
                    <div class="split-menu-pills split-menu-pills--2" role="group" :aria-label="wsText('split.download.pdfPresentationHeading')">
                      <button
                        type="button"
                        class="split-menu-pill"
                        :class="{ selected: effectiveDownloadPdfPresentation === 'layout' }"
                        :aria-pressed="effectiveDownloadPdfPresentation === 'layout'"
                        :disabled="queueBusy"
                        data-testid="download-menu-presentation-layout"
                        @click="selectDownloadPdfPresentation('layout')"
                      >{{ downloadCopy.layoutOriginal }}</button>
                      <button
                        type="button"
                        class="split-menu-pill"
                        :class="{ selected: effectiveDownloadPdfPresentation === 'readable' }"
                        :aria-pressed="effectiveDownloadPdfPresentation === 'readable'"
                        :disabled="queueBusy"
                        data-testid="download-menu-presentation-readable"
                        @click="selectDownloadPdfPresentation('readable')"
                      >{{ downloadCopy.layoutReadable }}</button>
                    </div>
                  </div>
                  <div class="split-menu-section">
                    <span class="split-menu-heading">{{ wsText('split.download.pdfQualityHeading') }}</span>
                    <div class="split-menu-pills split-menu-pills--3" role="group" :aria-label="wsText('split.download.pdfQualityHeading')">
                      <button
                        v-for="preset in downloadPdfPresetOptions"
                        :key="preset.value"
                        type="button"
                        class="split-menu-pill"
                        :class="{ selected: downloadPdfQualityPreset === preset.value }"
                        :aria-pressed="downloadPdfQualityPreset === preset.value"
                        :disabled="queueBusy"
                        :data-testid="`download-menu-quality-${preset.value}`"
                        @click="downloadPdfQualityPreset = preset.value as PdfExportQualityPreset"
                      >{{ preset.label }}</button>
                    </div>
                  </div>
                </template>
                <div class="split-menu-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  class="split-menu-item split-menu-item--more"
                  data-testid="download-menu-more"
                  @click="closeActionMenus(); openDownload()"
                >
                  <span class="split-menu-item-label">{{ wsText('split.download.moreOptions') }}</span>
                </button>
              </div>
            </div>
            <div class="translation-actions">
              <span v-if="settingsChanged && !pendingGlossaryRetranslation && !translating" class="settings-changed-hint-wrap">
                <button type="button" class="settings-changed-hint" data-testid="document-settings-changed-hint" :aria-label="settingsChangedTooltip" @click="openDocumentSettings">
                  <svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><circle cx="10" cy="10" r="7.5" stroke="currentColor" stroke-width="1.5"/><path d="M10 9v4.5M10 6.5h.01" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
                </button>
                <span class="settings-changed-popover" role="tooltip">{{ settingsChangedTooltip }}</span>
              </span>
              <div
                v-if="translating || activeSegments.length || needsOcr"
                ref="translateSplitRef"
                class="split-action-button split-action-translate"
                :class="{ 'is-open': openActionMenu === 'translate', 'is-translating': translating }"
                data-testid="translate-split-button"
              >
                <button
                  v-if="translating"
                  class="ghost-button pause-button split-action-primary"
                  type="button"
                  data-testid="translate-split-primary"
                  @click="pauseTranslation"
                ><i class="spinner dark-spinner" aria-hidden="true" />暂停翻译</button>
                <button
                  v-else
                  class="translate-document-button split-action-primary"
                  type="button"
                  data-testid="translate-split-primary"
                  :disabled="!config.on || !hydrated || queueBusy || Boolean(credentialWarning)"
                  @click="requestTranslation"
                >{{ translationActionLabel }}</button>
                <span v-if="translateSplitMenu.showCaret" class="split-action-divider" aria-hidden="true" />
                <button
                  v-if="translateSplitMenu.showCaret"
                  class="translate-document-button split-action-caret"
                  type="button"
                  data-testid="translate-split-caret"
                  aria-haspopup="menu"
                  aria-controls="document-translate-menu"
                  :aria-expanded="openActionMenu === 'translate'"
                  :aria-label="wsText('split.translate.moreActions')"
                  :disabled="!config.on || !hydrated || queueBusy || Boolean(credentialWarning)"
                  @click.stop="toggleActionMenu('translate')"
                ><UiIcon name="chevron-down" :size="13" /></button>
                <div
                  v-if="openActionMenu === 'translate' && translateSplitMenu.showCaret"
                  id="document-translate-menu"
                  class="split-action-menu split-action-menu--translate"
                  role="menu"
                  data-testid="translate-split-menu"
                  @keydown.esc.stop.prevent="closeActionMenus"
                >
                  <button
                    v-if="translateSplitMenu.showResume"
                    type="button"
                    role="menuitem"
                    class="split-menu-item"
                    data-testid="translate-menu-resume"
                    @click="resumeFromTranslateMenu"
                  >
                    <span class="split-menu-item-label">{{ wsText('split.translate.resume') }}</span>
                  </button>
                  <button
                    v-if="translateSplitMenu.showRetryFailed"
                    type="button"
                    role="menuitem"
                    class="split-menu-item"
                    data-testid="translate-menu-retry-failed"
                    @click="resumeFromTranslateMenu"
                  >
                    <span class="split-menu-item-label">{{ wsText('split.translate.retryFailed') }}</span>
                  </button>
                  <button
                    v-if="translateSplitMenu.showRetranslateAll"
                    type="button"
                    role="menuitem"
                    class="split-menu-item split-menu-item--stacked"
                    data-testid="translate-menu-retranslate-all"
                    @click="retranslateEntireDocument"
                  >
                    <span class="split-menu-item-label">{{ wsText('split.translate.retranslateAll') }}</span>
                    <small class="split-menu-item-hint">{{ wsText('split.translate.retranslateAllHint') }}</small>
                  </button>
                  <template v-if="translateSplitMenu.showPdfScope">
                    <div class="split-menu-separator" role="separator" />
                    <span class="split-menu-heading">{{ wsText('split.translate.scopeHeading') }}</span>
                    <button
                      type="button"
                      role="menuitemradio"
                      class="split-menu-item"
                      :class="{ selected: pdfScopeMode === 'all' }"
                      :aria-checked="pdfScopeMode === 'all'"
                      data-testid="translate-menu-scope-all"
                      @click="selectPdfScopeFromMenu('all')"
                    >
                      <span class="split-menu-item-label">{{ wsText('pdf.scope.all') }}</span>
                      <span v-if="pdfScopeMode === 'all'" class="split-menu-check" aria-hidden="true">✓</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      class="split-menu-item"
                      :class="{ selected: pdfScopeMode === 'current' }"
                      :aria-checked="pdfScopeMode === 'current'"
                      data-testid="translate-menu-scope-current"
                      @click="selectPdfScopeFromMenu('current')"
                    >
                      <span class="split-menu-item-label">{{ wsText('pdf.scope.current', {page: pdfPage}) }}</span>
                      <span v-if="pdfScopeMode === 'current'" class="split-menu-check" aria-hidden="true">✓</span>
                    </button>
                    <button
                      type="button"
                      role="menuitemradio"
                      class="split-menu-item"
                      :class="{ selected: pdfScopeMode === 'range' }"
                      :aria-checked="pdfScopeMode === 'range'"
                      data-testid="translate-menu-scope-custom"
                      @click="openPdfScopeSettings"
                    >
                      <span class="split-menu-item-label">{{ wsText('split.translate.scopeCustom') }}</span>
                      <span v-if="pdfScopeMode === 'range'" class="split-menu-check" aria-hidden="true">✓</span>
                    </button>
                  </template>
                  <template v-if="translateSplitMenu.showRerecognizePage">
                    <div class="split-menu-separator" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      class="split-menu-item"
                      data-testid="translate-menu-rerecognize-page"
                      @click="closeActionMenus(); rerecognizePdfPage()"
                    >
                      <span class="split-menu-item-label">{{ wsText('split.translate.rerecognizePage', {page: pdfPage}) }}</span>
                    </button>
                  </template>
                </div>
              </div>
            </div>
            </div>
          </div>
          <div v-if="showTranslationProgress" class="task-progress" :class="{ complete: translationComplete, 'is-idle': progress === 0 && !translating }" role="progressbar" :aria-label="t('document.translationProgress.label')" :aria-valuetext="translationProgressLabel" :aria-valuenow="progress" :aria-valuemin="0" :aria-valuemax="100" data-testid="document-translation-progress"><i :style="{width: `${progress}%`}" /></div>
          <!-- 持续状态占据正常布局；当前翻译只显示最需要处理的一条，独立导入始终保留取消入口。 -->
          <div class="taskbar-notices" data-testid="document-task-notices">
          <p v-if="importError" class="notice error task-notice" role="alert">{{ importError }}</p>
          <p v-if="activeTask?.historyReadUnavailable || activeTask?.historyConflict" class="notice warning task-notice" role="alert" data-testid="document-history-unavailable">{{ t(activeTask.historyConflict ? 'document.historyConflict' : 'document.historyReadUnavailable') }} <button type="button" :disabled="queueBusy" @click="retryDocumentHistory">{{ t('document.historyRetry') }}</button></p>
          <p v-if="historyPayloadSkippedNotice" class="notice task-notice" role="status" data-testid="document-history-payload-skipped">{{ historyPayloadSkippedNotice }}</p>
          <p v-if="largeFileNoticeMessage" class="notice task-notice" role="status" data-testid="document-large-file-notice">{{ largeFileNoticeMessage }}</p>
          <p v-if="legacyOfficeExportNotice" class="notice task-notice" role="status" data-testid="document-legacy-office-notice">{{ legacyOfficeExportNotice }}</p>
          <p v-if="openingFile || downloadingPdf" class="document-import-progress" role="status">{{ importProgress }} <button class="ghost-button" type="button" @click="cancelImport">{{ t('document.pdfReading.cancelImport') }}</button></p>
          <p v-if="pdfSourceCharacterWarning" class="notice warning task-notice" role="status" data-testid="document-pdf-source-warning">{{ t('document.pdfReading.sourceCharacterWarning') }}</p>
          <p v-if="pdfOcrReviewPages.length" class="notice warning task-notice" role="status" data-testid="document-pdf-ocr-review">{{ t('document.pdfReading.ocrReview', {count: pdfOcrReviewPages.length}) }} <button type="button" class="ghost-button" @click="reviewPdfOcrSource">{{ t('document.pdfReading.reviewOriginal') }}</button></p>
          <p v-if="configSaveError || credentialWarning" class="notice error task-notice" role="alert">{{ configSaveError || credentialWarning }} <button type="button" @click="documentSettingsDialog?.showModal()">调整设置</button></p>
          <div v-else-if="translationFailureVisible" class="translation-recovery" role="alert" data-testid="document-translation-recovery">
            <span class="recovery-message">{{ documentFailureSummary(errorMessage) }}</span>
            <button class="recovery-service" type="button" @click="translating ? pauseAndChangeService() : openDocumentSettings()">{{ t('document.translationRecovery.switchService') }}</button>
            <details :key="errorMessage" class="recovery-details"><summary>{{ t('document.translationRecovery.details') }}</summary><p class="recovery-error-detail" data-i18n-ignore>{{ errorMessage }}</p></details>
          </div>
          <div v-else-if="retryNotice" class="translation-recovery" role="status">
            <span class="recovery-message">{{ documentFailureSummary(retryNotice) }}</span>
            <button v-if="translating && retryWaiting" class="recovery-service" type="button" @click="pauseAndChangeService">{{ t('document.translationRecovery.switchService') }}</button>
            <details :key="retryNotice" class="recovery-details"><summary>{{ t('document.translationRecovery.details') }}</summary><p class="recovery-error-detail" data-i18n-ignore>{{ retryNotice }}</p></details>
          </div>
          <p v-else-if="errorMessage" class="notice error task-notice" role="alert">{{ errorMessage }}</p>
          <button v-if="pendingGlossaryRetranslation && !queueBusy" class="ghost-button task-notice" type="button" @click="resumeGlossaryRetranslation">{{ glossaryCopy.retry }}</button>
          <p v-if="glossaryNotice" class="notice task-notice" role="status">{{ glossaryNotice }}</p>
          <details v-if="requestEvidence" class="document-request-evidence" data-testid="document-request-evidence">
            <summary><span>{{ t('document.requestEvidence.title') }}</span><small>{{ t('document.requestEvidence.summary', {segments: requestEvidence.segmentCount, context: requestEvidence.contextItems.length, glossaryHits: requestEvidence.glossaryOccurrences}) }}</small></summary>
            <div class="document-request-evidence-body">
              <p class="document-request-location">{{ t('document.requestEvidence.location', {section: requestEvidence.section || t('document.requestEvidence.currentSection'), positions: requestEvidence.positions.join(' · ') || t('document.requestEvidence.currentBatch')}) }}</p>
              <p v-if="!requestEvidence.contextEnabled" class="document-request-empty">{{ t('document.requestEvidence.contextDisabled') }}</p>
              <p v-else-if="!requestEvidence.contextItems.length" class="document-request-empty">{{ t('document.requestEvidence.contextEmpty') }}</p>
              <ul v-else class="document-request-context-list">
                <li v-for="item in requestEvidence.contextItems" :key="`${item.kind}:${item.blockId}:${item.position}`">
                  <strong>{{ requestEvidenceKindLabel(item.kind) }}</strong><small>{{ item.position || item.section }}</small>
                  <p data-i18n-ignore>{{ item.source }}</p>
                  <p v-if="item.translation" class="document-request-evidence-translation">{{ t('document.requestEvidence.translation', {text: item.translation}) }}</p>
                </li>
              </ul>
              <p v-if="requestEvidence.glossaryOccurrences" class="document-request-glossary-summary">{{ t('document.requestEvidence.glossarySummary', {occurrences: requestEvidence.glossaryOccurrences, terms: requestEvidence.glossaryTermCount, libraries: requestEvidence.glossaryLibraryCount}) }}</p>
              <p v-else class="document-request-empty">{{ t('document.requestEvidence.glossaryNone') }}</p>
              <ul v-if="requestEvidence.glossaryTerms.length" class="document-request-glossary-list">
                <li v-for="term in requestEvidence.glossaryTerms" :key="`${term.library}:${term.source}:${term.target}`"><small>{{ term.library }}</small><span>{{ term.source }} → {{ term.target }}</span><b>{{ term.occurrences }}×</b></li>
              </ul>
              <p v-if="requestEvidence.omittedGlossaryTerms" class="document-request-empty">{{ t('document.requestEvidence.moreGlossaryTerms', {count: requestEvidence.omittedGlossaryTerms}) }}</p>
            </div>
          </details>
          <p v-if="downloadNotice" class="taskbar-toast" role="status">
            <span class="taskbar-toast-body">
              <svg class="taskbar-toast-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.35"/><path d="M5.4 8.2 7.15 9.95 10.7 6.4" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
              <span class="taskbar-toast-text" :title="downloadNotice">{{ downloadNotice }}</span>
            </span>
            <button type="button" class="taskbar-toast-dismiss" :aria-label="downloadCopy.close" :title="downloadCopy.close" data-testid="taskbar-toast-dismiss" @click="clearTaskbarToast"><UiIcon name="close" :size="12" /></button>
          </p>
          <p v-if="!downloadOpen && !preparingDownload && downloadError" class="notice error task-notice" role="alert" data-testid="direct-download-error"><strong>{{ downloadCopy.failedTitle }}</strong>{{ getDocumentDownloadErrorCopy(language, downloadError) }} <button type="button" class="ghost-button" @click="openDownload(true)">{{ downloadCopy.retry }}</button></p>
          </div>
        </section>
        <article class="document-reading-pane" aria-label="文档内容">
        <DocumentSegmentEditor v-if="editorRequested" :key="activeDocumentId ?? 0" v-show="readerTab === 'edit'" :active="readerTab === 'edit'" :focus-segment-id="editorFocusSegmentId" :document="parsedDocument" :translations="translatedSegments" :scope-ids="columnScope" :retained-revisions="activeTask?.retainedRevisions" :disabled="queueBusy" :can-save-memory="canSaveDocumentMemory" :can-promote-glossary="canPromoteDocumentGlossary" :busy-memory-segment-ids="busyMemorySegmentIds" :segment-memory-feedback="segmentMemoryFeedback" @update="editSegment" @source-edit="openSourceEditor" @locate-segment="locateSegmentInReader" @focus-handled="editorFocusSegmentId = null" @save-memory="saveSegmentToReadingMemory" @promote-glossary="promoteSegmentToGlossary" />
        <div v-show="readerTab === 'read'" ref="readingContent" class="reading-content" :class="{'reading-pdf': isPdfDocument, 'reader-with-read-along': readAlongOpen && readerTab === 'read' && parsedDocument}" :data-reader-kind="readerDescriptor.kind" :data-fluentread-material-fingerprint="activeTask?.historyId || undefined" :data-fluentread-material-title="parsedDocument.fileName" :data-fluentread-material-source="activeTask?.sourceUrl || undefined" :data-fluentread-material-page="isPdfDocument ? pdfPage : readerPage" :data-fluentread-material-section="isEpubDocument ? `epub:${epubChapterIndex}` : isDocxDocument ? `docx:${docxPartIndex}` : isXlsxDocument ? `xlsx:${xlsxSheetIndex}` : undefined" :data-reader-zoom="isPdfDocument ? undefined : readerScale" :tabindex="isPdfDocument || isRichDocument ? undefined : 0" @pointerdown="materialReadingPointerDown" @wheel.passive="markMaterialReadingIntent" @keydown.capture="markMaterialReadingIntent">
        <PdfReader
          ref="materialPdfReader"
          v-if="isPdfDocument"
          :key="activeDocumentId ?? 0"
          :document="parsedDocument"
          :translations="translatedSegments"
          :annotations="activeTask?.pdfAnnotations ?? []"
          :annotation-storage-unavailable="!historyAvailable || activeTask?.historyVersion === undefined || !!(activeTask.historyReadUnavailable || activeTask.historyConflict)"
          @update:annotations="updatePdfAnnotations"
          v-model:presentation="pdfPresentation"
          :mode="effectivePreviewMode"
          :translating="translating"
          :loading-style="config.translationLoadingStyle"
          :animated="config.animations"
          :controls-target="readerControls"
          :outline-target="outlineHost"
          :translate-outline-titles="translatePdfOutlineTitles"
          :outline-translation-key="pdfOutlineTranslationKey"
          :source-url="activeTask?.sourceUrl"
          :figure-images="pdfFigureImages"
          :figure-pending-keys="pdfFigurePendingKeys"
          :figure-errors="pdfFigureErrors"
          :can-translate-figures="canTranslatePdfFigures"
          :can-save-figure-memory="canSaveDocumentMemory"
          :can-promote-figure-glossary="canPromoteDocumentGlossary"
          :figure-line-feedback="pdfFigureLineFeedback"
          @page-change="pdfPage = $event"
          @material-position-change="queueMaterialPositionCapture"
          @source-edit="openSourceEditor"
          @translate-figure="handleTranslatePdfFigure"
          @translate-all-figures="handleTranslateAllPdfFigures"
          @edit-figure-line="handleEditPdfFigureLine"
          @save-figure-memory="handleSavePdfFigureMemory"
          @promote-figure-glossary="handlePromotePdfFigureGlossary"
          :information-highlight="pdfInformationHighlight"
        />

        <section
          v-else-if="isRichDocument"
          class="rich-document-reader"
          :class="`reader-${parsedDocument.format}`"
          data-document-reader="rich"
          :data-segment-count="parsedDocument.segments.length"
          aria-label="排版文档双语阅读预览"
        >
          <div class="rich-appearance-bar" role="toolbar" :aria-label="t('document.pdfReading.readingAppearance')">
            <div v-if="effectivePreviewMode === 'bilingual'" class="appearance-group" role="group" :aria-label="t('document.pdfReading.presentationLabel')">
              <button type="button" :class="{selected: richBilingualLayout === 'split'}" :aria-pressed="richBilingualLayout === 'split'" @click="richBilingualLayout = 'split'">{{ t('document.pdfReading.bilingualSplit') }}</button>
              <button type="button" :class="{selected: richBilingualLayout === 'stacked'}" :aria-pressed="richBilingualLayout === 'stacked'" @click="richBilingualLayout = 'stacked'">{{ t('document.pdfReading.bilingualStacked') }}</button>
            </div>
            <div class="appearance-group appearance-themes" role="group" :aria-label="t('document.pdfReading.theme')">
              <button v-for="theme in richThemeChoices" :key="theme.value" type="button" :class="{selected: richReadingTheme === theme.value}" :data-theme-swatch="theme.value" :aria-pressed="richReadingTheme === theme.value" @click="richReadingTheme = theme.value">{{ theme.label }}</button>
            </div>
            <div class="appearance-group" role="group" :aria-label="t('document.pdfReading.styleFont')">
              <button type="button" :class="{selected: richFontFamily === 'sans'}" :aria-pressed="richFontFamily === 'sans'" @click="richFontFamily = 'sans'">{{ t('document.pdfReading.styleFont.sans') }}</button>
              <button type="button" :class="{selected: richFontFamily === 'serif'}" :aria-pressed="richFontFamily === 'serif'" @click="richFontFamily = 'serif'">{{ t('document.pdfReading.styleFont.serif') }}</button>
            </div>
            <button v-if="readerTab === 'read' && parsedDocument" class="read-along-trigger" :class="{active: readAlongOpen}" type="button" :aria-pressed="readAlongOpen" :title="t('readAlong.open')" data-testid="read-along-open-button" @click="toggleReadAlongBar"><svg class="read-along-trigger-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M3.75 11.5V10a6.25 6.25 0 0 1 12.5 0v1.5" stroke="currentColor" stroke-width="1.55" stroke-linecap="round"/><rect x="2.75" y="11" width="3.5" height="5.25" rx="1.5" stroke="currentColor" stroke-width="1.55"/><rect x="13.75" y="11" width="3.5" height="5.25" rx="1.5" stroke="currentColor" stroke-width="1.55"/></svg><span>{{ t('readAlong.open') }}</span></button>
          </div>
          <iframe
            ref="richFrame"
            class="rich-preview-frame"
            :srcdoc="richFrameHtml"
            sandbox="allow-same-origin"
            @load="handleRichFrameLoad"
            :title="t('document.layoutPreview', {format: parsedDocument.label})"
          />
          <nav v-if="isEpubDocument && epubChapters.length > 1" class="epub-chapter-nav" :aria-label="t('document.pdfReading.outline')">
            <button type="button" class="ghost-button" :disabled="epubChapterIndex <= 0" @click="stepEpubChapter(-1)">{{ t('document.pdfReading.prevChapter') }}</button>
            <span class="epub-chapter-counter">{{ epubChapterIndex + 1 }} / {{ epubChapters.length }}</span>
            <button type="button" class="ghost-button" :disabled="epubChapterIndex >= epubChapters.length - 1" @click="stepEpubChapter(1)">{{ t('document.pdfReading.nextChapter') }}</button>
          </nav>
        </section>

        <section
          v-else-if="isDocxDocument"
          class="docx-document-reader"
          :class="{bilingual: effectivePreviewMode === 'bilingual'}"
          data-document-reader="docx"
          :data-segment-count="parsedDocument.segments.length"
          aria-label="Word 文档页面预览"
        >
          <nav v-if="docxParts.length > 1" class="reader-native-toolbar" aria-label="Word 文档部分">
            <button
              v-for="(part, index) in docxParts"
              :key="part.path"
              type="button"
              :class="{ selected: docxPartIndex === index }"
              @click="docxPartIndex = index"
            >
              {{ docxPartLabel(part.path) }}
            </button>
          </nav>
          <div class="docx-page-stage">
            <article class="docx-page" :style="readerZoomStyle">
              <span v-if="docxParts.length > 1" class="docx-page-label">{{ docxPartLabel(currentDocxPart?.path || '') }}</span>
              <template v-for="block in currentDocxPaginated.blocks" :key="block.key">
                <div v-if="block.kind === 'table'" class="docx-table-scroll">
                  <table class="docx-table">
                    <thead v-if="block.rows.some(row => row.isHeader)">
                      <tr v-for="row in block.rows.filter(item => item.isHeader)" :key="`h-${row.rowIndex}`">
                        <th v-for="(cell, cellIndex) in row.cells" :key="cellIndex" :colspan="cell.colspan > 1 ? cell.colspan : undefined">
                          <section v-for="p in cell.paragraphs" :key="p.segmentIndex" class="docx-paragraph" :class="[`docx-role-${p.role}`, {'is-list-ordered': p.listOrdered}]" :data-segment="p.segmentIndex" :data-heading-level="p.headingLevel" :data-list-level="p.listLevel" @dblclick="editSegmentInProofread(p.segmentIndex)">
                            <p v-if="docxParagraphShowsSource(p)" class="docx-source document-source" data-i18n-ignore><DocxRunList :runs="p.sourceRuns" /></p>
                            <p v-if="docxParagraphShowsTranslation(p)" class="docx-translation document-translation" data-i18n-ignore><DocxRunList v-if="p.translationRuns.length" :runs="p.translationRuns" /><template v-else>{{ p.translationText || t('document.pdfReading.waitingTranslation') }}</template></p>
                          </section>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="row in block.rows.filter(item => !item.isHeader)" :key="`b-${row.rowIndex}`">
                        <td v-for="(cell, cellIndex) in row.cells" :key="cellIndex" :colspan="cell.colspan > 1 ? cell.colspan : undefined">
                          <section v-for="p in cell.paragraphs" :key="p.segmentIndex" class="docx-paragraph" :class="[`docx-role-${p.role}`, {'is-list-ordered': p.listOrdered}]" :data-segment="p.segmentIndex" :data-heading-level="p.headingLevel" :data-list-level="p.listLevel" @dblclick="editSegmentInProofread(p.segmentIndex)">
                            <p v-if="docxParagraphShowsSource(p)" class="docx-source document-source" data-i18n-ignore><DocxRunList :runs="p.sourceRuns" /></p>
                            <p v-if="docxParagraphShowsTranslation(p)" class="docx-translation document-translation" data-i18n-ignore><DocxRunList v-if="p.translationRuns.length" :runs="p.translationRuns" /><template v-else>{{ p.translationText || t('document.pdfReading.waitingTranslation') }}</template></p>
                          </section>
                        </td>
                      </tr>
                    </tbody>
                  </table>
                </div>
                <section v-else class="docx-paragraph" :class="[`docx-role-${block.paragraph.role}`, {'is-list-ordered': block.paragraph.listOrdered}]" :data-segment="block.paragraph.segmentIndex" :data-heading-level="block.paragraph.headingLevel" :data-list-level="block.paragraph.listLevel" @dblclick="editSegmentInProofread(block.paragraph.segmentIndex)">
                  <p v-if="docxParagraphShowsSource(block.paragraph)" class="docx-source document-source" data-i18n-ignore><DocxRunList :runs="block.paragraph.sourceRuns" /></p>
                  <p v-if="docxParagraphShowsTranslation(block.paragraph)" class="docx-translation document-translation" data-i18n-ignore><DocxRunList v-if="block.paragraph.translationRuns.length" :runs="block.paragraph.translationRuns" /><template v-else>{{ block.paragraph.translationText || t('document.pdfReading.waitingTranslation') }}</template></p>
                  <button type="button" class="reader-edit-trigger" :aria-label="t('document.pdfReading.editInProofread')" :title="t('document.pdfReading.editInProofread')" @click.stop="editSegmentInProofread(block.paragraph.segmentIndex)">{{ t('document.pdfReading.editInProofread') }}</button>
                </section>
              </template>
            </article>
          </div>
        </section>

        <section
          v-else-if="isSubtitleDocument"
          class="subtitle-document-reader"
          :class="{single: effectivePreviewMode !== 'bilingual', stacked: subtitleViewMode === 'stacked'}"
          data-document-reader="subtitle"
          :data-segment-count="parsedDocument.segments.length"
          aria-label="字幕时间轴翻译表格"
        >
          <div class="format-reader-bar subtitle-format-bar">
            <div class="appearance-group" role="group" :aria-label="t('document.pdfReading.presentationLabel')">
              <button type="button" :class="{selected: subtitleViewMode === 'table'}" :aria-pressed="subtitleViewMode === 'table'" @click="subtitleViewMode = 'table'">{{ t('document.pdfReading.subtitleTableView') }}</button>
              <button type="button" :class="{selected: subtitleViewMode === 'stacked'}" :aria-pressed="subtitleViewMode === 'stacked'" @click="subtitleViewMode = 'stacked'">{{ t('document.pdfReading.subtitleStackedView') }}</button>
            </div>
          </div>
          <header v-if="subtitleLrcMeta" class="subtitle-lrc-header" data-i18n-ignore>
            <strong v-if="subtitleLrcMeta.title">{{ subtitleLrcMeta.title }}</strong>
            <span v-if="subtitleLrcMeta.artist">{{ subtitleLrcMeta.artist }}</span>
            <small v-if="subtitleLrcMeta.album">{{ subtitleLrcMeta.album }}</small>
          </header>
          <div v-if="subtitleViewMode === 'stacked'" class="subtitle-stacked-list" :style="readerZoomStyle" data-native-zoom-content>
            <article v-for="row in subtitleDisplayRows" :key="row.index" class="subtitle-cue-card" :data-segment="row.index" @dblclick="editSegmentInProofread(row.index)">
              <div class="subtitle-cue-meta">
                <span class="subtitle-index">#{{ row.index + 1 }}</span>
                <span class="subtitle-timing"><time>{{ row.timeStart || '—' }}</time><template v-if="row.timeEnd"><span aria-hidden="true"> → </span><time>{{ row.timeEnd }}</time></template></span>
                <span v-if="row.durationLabel" class="subtitle-duration-badge">{{ row.durationLabel }}</span>
                <span v-if="row.speaker" class="subtitle-speaker-badge" data-i18n-ignore>{{ row.speaker }}</span>
                <span v-if="row.style" class="subtitle-style-badge" data-i18n-ignore>{{ row.style }}</span>
                <button type="button" class="reader-edit-trigger" :aria-label="t('document.pdfReading.editInProofread')" @click.stop="editSegmentInProofread(row.index)">{{ t('document.pdfReading.editInProofread') }}</button>
              </div>
              <p v-if="row.showSource" class="subtitle-source document-source" data-i18n-ignore><template v-for="(run, ri) in row.sourceRuns" :key="ri"><strong v-if="run.bold" :class="{italic: run.italic, underline: run.underline}">{{ run.text }}</strong><em v-else-if="run.italic" :class="{underline: run.underline}">{{ run.text }}</em><u v-else-if="run.underline">{{ run.text }}</u><template v-else>{{ run.text }}</template></template></p>
              <p v-if="row.showTranslation" class="subtitle-translation document-translation" data-i18n-ignore><template v-if="row.translationRuns.length"><template v-for="(run, ri) in row.translationRuns" :key="ri"><strong v-if="run.bold" :class="{italic: run.italic, underline: run.underline}">{{ run.text }}</strong><em v-else-if="run.italic" :class="{underline: run.underline}">{{ run.text }}</em><u v-else-if="run.underline">{{ run.text }}</u><template v-else>{{ run.text }}</template></template></template><template v-else>{{ t('document.pdfReading.waitingTranslation') }}</template></p>
            </article>
          </div>
          <div v-else class="subtitle-table-scroll">
            <table :style="readerZoomStyle" data-native-zoom-content>
              <thead><tr><th>#</th><th>时间范围</th><th v-if="effectivePreviewMode !== 'translated'">原文</th><th v-if="effectivePreviewMode !== 'source'">译文</th></tr></thead>
              <tbody>
                <tr v-for="row in subtitleDisplayRows" :key="row.index" :data-segment="row.index" @dblclick="editSegmentInProofread(row.index)">
                  <td class="subtitle-index">{{ row.index + 1 }}</td>
                  <td class="subtitle-timing">
                    <div class="subtitle-time-range"><time>{{ row.timeStart || '—' }}</time><template v-if="row.timeEnd"><span aria-hidden="true"> → </span><time>{{ row.timeEnd }}</time></template></div>
                    <div v-if="row.durationLabel || row.speaker || row.style" class="subtitle-badges">
                      <span v-if="row.durationLabel" class="subtitle-duration-badge">{{ row.durationLabel }}</span>
                      <span v-if="row.speaker" class="subtitle-speaker-badge" data-i18n-ignore>{{ row.speaker }}</span>
                      <span v-if="row.style" class="subtitle-style-badge" data-i18n-ignore>{{ row.style }}</span>
                    </div>
                  </td>
                  <td v-if="row.showSource" :colspan="effectivePreviewMode === 'bilingual' && !row.showTranslation ? 2 : 1">
                    <p class="subtitle-source document-source" data-i18n-ignore><template v-for="(run, ri) in row.sourceRuns" :key="ri"><strong v-if="run.bold" :class="{italic: run.italic, underline: run.underline}">{{ run.text }}</strong><em v-else-if="run.italic" :class="{underline: run.underline}">{{ run.text }}</em><u v-else-if="run.underline">{{ run.text }}</u><template v-else>{{ run.text }}</template></template></p>
                  </td>
                  <td v-if="row.showTranslation" class="subtitle-translation-cell">
                    <p class="subtitle-translation document-translation" data-i18n-ignore><template v-if="row.translationRuns.length"><template v-for="(run, ri) in row.translationRuns" :key="ri"><strong v-if="run.bold" :class="{italic: run.italic, underline: run.underline}">{{ run.text }}</strong><em v-else-if="run.italic" :class="{underline: run.underline}">{{ run.text }}</em><u v-else-if="run.underline">{{ run.text }}</u><template v-else>{{ run.text }}</template></template></template><template v-else>{{ t('document.pdfReading.waitingTranslation') }}</template></p>
                    <button type="button" class="reader-edit-trigger" :aria-label="t('document.pdfReading.editInProofread')" @click.stop="editSegmentInProofread(row.index)">{{ t('document.pdfReading.editInProofread') }}</button>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section
          v-else-if="isXlsxDocument"
          class="json-document-reader delimited-document-reader xlsx-document-reader"
          data-document-reader="xlsx"
          :data-segment-count="parsedDocument.segments.length"
          :aria-label="t('document.delimited.cells')"
        >
          <nav v-if="xlsxSheets.length > 1" class="reader-native-toolbar" :aria-label="t('document.xlsx.sheets')">
            <button
              v-for="(sheet, index) in xlsxSheets"
              :key="sheet.path"
              type="button"
              :class="{ selected: xlsxSheetIndex === index }"
              data-i18n-ignore
              @click="xlsxSheetIndex = index"
            >
              {{ sheet.name }}
            </button>
          </nav>
          <div :style="readerZoomStyle" data-native-zoom-content>
            <div class="json-table-header" :class="{ single: effectivePreviewMode !== 'bilingual' }"><span>{{ t('document.delimited.cell') }}</span><span v-if="effectivePreviewMode !== 'translated'">原字符串</span><span v-if="effectivePreviewMode !== 'source'">译文</span></div>
            <article v-for="row in currentXlsxRows" :key="row.index" class="json-table-row" :class="{ single: effectivePreviewMode !== 'bilingual' || (row.translation && !hasDistinctTranslation(row.source, row.translation)) }" :data-segment="row.index" @dblclick="editSegmentInProofread(row.index)">
              <code data-i18n-ignore>{{ row.cellRef }}</code>
              <p v-if="effectivePreviewMode !== 'translated' || (row.translation && !hasDistinctTranslation(row.source, row.translation))" class="json-source document-source" data-i18n-ignore>{{ row.source }}</p>
              <p v-if="effectivePreviewMode !== 'source' && (!row.translation || hasDistinctTranslation(row.source, row.translation))" class="json-translation document-translation" data-i18n-ignore>{{ row.translation || waitingTranslationLabel }}</p>
            </article>
          </div>
        </section>

        <section
          v-else-if="parsedDocument.delimitedColumns"
          class="json-document-reader delimited-document-reader"
          :class="{'delimited-grid-mode': delimitedViewMode === 'grid'}"
          data-document-reader="delimited"
          :data-segment-count="activeSegments.length"
          :aria-label="t('document.delimited.cells')"
        >
          <div class="format-reader-bar delimited-format-bar">
            <div class="appearance-group" role="group" :aria-label="t('document.pdfReading.presentationLabel')">
              <button type="button" :class="{selected: delimitedViewMode === 'grid'}" :aria-pressed="delimitedViewMode === 'grid'" @click="delimitedViewMode = 'grid'">{{ t('document.pdfReading.spreadsheetView') }}</button>
              <button type="button" :class="{selected: delimitedViewMode === 'list'}" :aria-pressed="delimitedViewMode === 'list'" @click="delimitedViewMode = 'list'">{{ t('document.pdfReading.cellListView') }}</button>
            </div>
            <span v-if="delimitedViewMode === 'grid'" class="format-bar-hint">{{ t('document.pdfReading.untranslatedColumnsHint') }}</span>
          </div>
          <div v-if="delimitedViewMode === 'grid' && delimitedGrid" class="delimited-table-scroll">
            <table class="delimited-spreadsheet" :style="readerZoomStyle" data-native-zoom-content>
              <thead>
                <tr class="delimited-col-header-row">
                  <th class="delimited-row-num" scope="col">#</th>
                  <th v-for="col in delimitedGrid.columns" :key="col.index" scope="col" class="delimited-col-header" :class="{'is-selected': col.selected, 'is-untranslated': !col.selected}">
                    <button type="button" class="delimited-col-toggle" :disabled="queueBusy || !col.translatable || (col.selected && selectedDelimitedColumns.length <= 1)" :aria-pressed="col.selected" :title="t('document.pdfReading.toggleColumnTranslate')" @click="toggleDelimitedColumn(col.index)">
                      <span class="delimited-col-letter">{{ col.letter }}</span>
                      <span class="delimited-col-name" data-i18n-ignore>{{ col.label }}</span>
                    </button>
                  </th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="row in delimitedVisibleRows" :key="row.rowIndex" class="delimited-grid-row json-table-row" :class="{'is-header-row': row.isHeader}">
                  <th class="delimited-row-num" scope="row">{{ row.rowIndex + 1 }}</th>
                  <td v-for="cell in row.cells" :key="cell.column" class="delimited-cell" :class="{'is-untranslated': !cell.selected || cell.segmentId === undefined, 'is-numeric': cell.isNumeric, 'is-formula': cell.isFormula}" :data-segment="cell.segmentId" @dblclick="cell.segmentId !== undefined && cell.selected && editSegmentInProofread(cell.segmentId)">
                    <template v-if="cell.selected && cell.segmentId !== undefined">
                      <code class="delimited-cell-coord visually-hidden">{{ delimitedCellCoord(cell) }}</code>
                      <span v-if="delimitedCellShowsSource(cell)" class="delimited-cell-source document-source" data-i18n-ignore>{{ cell.raw }}</span>
                      <span v-if="delimitedCellShowsTranslation(cell)" class="delimited-cell-translation json-translation document-translation" data-i18n-ignore>{{ cell.translation || t('document.pdfReading.waitingTranslation') }}</span>
                      <button type="button" class="reader-edit-trigger" :aria-label="t('document.pdfReading.editInProofread')" @click.stop="editSegmentInProofread(cell.segmentId)">{{ t('document.pdfReading.editInProofread') }}</button>
                    </template>
                    <span v-else class="delimited-cell-raw" data-i18n-ignore>{{ cell.raw }}</span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div v-else :style="readerZoomStyle" data-native-zoom-content>
            <div class="json-table-header" :class="{ single: effectivePreviewMode !== 'bilingual' }"><span>{{ t('document.delimited.cell') }}</span><span v-if="effectivePreviewMode !== 'translated'">原字符串</span><span v-if="effectivePreviewMode !== 'source'">译文</span></div>
            <article v-for="row in previewRows" :key="row.index" class="json-table-row" :data-segment="row.index" :class="{ single: effectivePreviewMode !== 'bilingual' || (row.translation && !hasDistinctTranslation(row.source, row.translation)) }" @dblclick="editSegmentInProofread(row.index)">
              <code>{{ row.pathLabel || '$' }}</code>
              <p v-if="effectivePreviewMode !== 'translated' || (row.translation && !hasDistinctTranslation(row.source, row.translation))" class="json-source document-source" data-i18n-ignore>{{ row.source }}</p>
              <p v-if="effectivePreviewMode !== 'source' && (!row.translation || hasDistinctTranslation(row.source, row.translation))" class="json-translation document-translation" data-i18n-ignore>{{ row.translation || t('document.pdfReading.waitingTranslation') }}</p>
            </article>
          </div>
        </section>

        <section
          v-else-if="isJsonDocument"
          class="json-document-reader"
          data-document-reader="json"
          :data-segment-count="activeSegments.length"
          :aria-label="translateLegacy('JSON 字符串路径翻译表格')"
        >
          <div class="format-reader-bar json-format-bar">
            <div class="appearance-group" role="group" :aria-label="t('document.pdfReading.presentationLabel')">
              <button type="button" :class="{selected: jsonViewMode === 'table'}" :aria-pressed="jsonViewMode === 'table'" @click="jsonViewMode = 'table'">{{ t('document.pdfReading.jsonTableView') }}</button>
              <button type="button" :class="{selected: jsonViewMode === 'tree'}" :aria-pressed="jsonViewMode === 'tree'" @click="jsonViewMode = 'tree'">{{ t('document.pdfReading.jsonTreeView') }}</button>
            </div>
          </div>
          <div v-if="jsonViewMode === 'tree'" class="json-tree" :style="readerZoomStyle" data-native-zoom-content>
            <div v-for="node in visibleJsonTreeNodes" :key="node.path" class="json-tree-row" :class="[`json-kind-${node.kind}`, {'is-muted': node.muted, 'is-translatable': node.translatable}]" :style="{paddingLeft: `${12 + node.depth * 18}px`}" :data-segment="node.segmentId" @dblclick="node.segmentId !== undefined && editSegmentInProofread(node.segmentId)">
              <button v-if="node.kind === 'object' || node.kind === 'array'" type="button" class="json-tree-toggle" :aria-expanded="node.expanded" @click="toggleJsonTreePath(node.path)">{{ node.expanded ? '▾' : '▸' }}</button>
              <span v-else class="json-tree-spacer" aria-hidden="true" />
              <code class="json-tree-key" data-i18n-ignore>{{ node.key }}</code>
              <span class="json-tree-colon" aria-hidden="true">:</span>
              <span class="json-tree-value" data-i18n-ignore>{{ node.kind === 'string' ? `"${node.valueText}"` : node.valueText }}</span>
              <span v-if="node.translatable && effectivePreviewMode !== 'source'" class="json-tree-translation json-translation" data-i18n-ignore>{{ node.translation || t('document.pdfReading.waitingTranslation') }}</span>
              <button v-if="node.segmentId !== undefined" type="button" class="reader-edit-trigger" :aria-label="t('document.pdfReading.editInProofread')" @click.stop="editSegmentInProofread(node.segmentId)">{{ t('document.pdfReading.editInProofread') }}</button>
            </div>
            <div v-if="jsonTreeNodes.length > visibleJsonTreeNodes.length" class="json-tree-more">
              <button type="button" class="ghost-button" @click="jsonTreeVisibleLimit += 200">{{ translateLegacy('显示更多') }}</button>
            </div>
          </div>
          <div v-else-if="jsonGrouped" :style="readerZoomStyle" data-native-zoom-content>
            <div class="json-table-header" :class="{ single: effectivePreviewMode !== 'bilingual' }"><span>JSONPath</span><span v-if="effectivePreviewMode !== 'translated'">原字符串</span><span v-if="effectivePreviewMode !== 'source'">译文</span></div>
            <template v-for="group in jsonGrouped.groups" :key="group.parentPath">
              <div v-if="group.parentPath !== '$'" class="json-group-header" data-i18n-ignore><code>{{ group.parentPath }}</code></div>
              <article v-for="row in group.rows" :key="row.segmentId" class="json-table-row" :data-segment="row.segmentId" :class="{ single: effectivePreviewMode !== 'bilingual' || (row.translation && !row.hasDistinctTranslation) }" @dblclick="editSegmentInProofread(row.segmentId)">
                <code :title="row.pathLabel">{{ row.pathLabel || '$' }}</code>
                <p v-if="effectivePreviewMode !== 'translated' || (row.translation && !row.hasDistinctTranslation)" class="json-source document-source" data-i18n-ignore><template v-for="(token, ti) in row.sourceTokens" :key="ti"><mark v-if="token.kind === 'placeholder'" class="json-placeholder-token">{{ token.text }}</mark><template v-else>{{ token.text }}</template></template></p>
                <div v-if="effectivePreviewMode !== 'source' && (!row.translation || row.hasDistinctTranslation)" class="json-translation-cell">
                  <p class="json-translation document-translation" data-i18n-ignore><template v-if="row.translationTokens.length"><template v-for="(token, ti) in row.translationTokens" :key="ti"><mark v-if="token.kind === 'placeholder'" class="json-placeholder-token">{{ token.text }}</mark><template v-else>{{ token.text }}</template></template></template><template v-else>{{ t('document.pdfReading.waitingTranslation') }}</template></p>
                  <button type="button" class="reader-edit-trigger" :aria-label="t('document.pdfReading.editInProofread')" @click.stop="editSegmentInProofread(row.segmentId)">{{ t('document.pdfReading.editInProofread') }}</button>
                </div>
              </article>
            </template>
          </div>
        </section>

        <div v-else class="document-reader" :data-document-reader="isPptxDocument ? 'pptx' : 'generic'" :data-segment-count="parsedDocument.segments.length" :class="`reader-${parsedDocument.format}`" :style="readerZoomStyle" data-native-zoom-content aria-label="文档双语阅读预览">
          <article v-for="row in previewRows" :key="row.index" class="reader-block">
            <span v-if="row.contextLabel" class="reader-context">{{ row.contextLabel }}</span>
            <div v-if="effectivePreviewMode !== 'translated' || (row.translation && !hasDistinctTranslation(row.source, row.translation))" class="reader-source document-source" data-i18n-ignore>
              {{ readerText(row.source) }}
            </div>
            <p v-if="effectivePreviewMode !== 'source' && (!row.translation || hasDistinctTranslation(row.source, row.translation))" class="reader-translation document-translation" data-i18n-ignore>{{ row.translation ? readerText(row.translation) : waitingTranslationLabel }}</p>
          </article>
        </div>
        <p v-if="!hasTranslation && !isPdfDocument" class="reader-empty">
          {{ emptyReaderHint }}
        </p>
        <nav v-if="readerPageCount > 1" class="reader-pagination" aria-label="文档阅读分页"><button type="button" :disabled="readerPage === 1" @click="readerPage--">上一页</button><span>第 {{ readerPage }} / {{ readerPageCount }} 页</span><button type="button" :disabled="readerPage === readerPageCount" @click="readerPage++">下一页</button></nav>
        </div>
        <div v-if="readAlongOpen && readerTab === 'read' && parsedDocument" class="read-along-dock">
          <ReadAlongBar
            :state="readAlongState"
            :has-translation="hasTranslation"
            :user-scroll-paused="readAlongScrollPaused"
            @play="startReadAlong"
            @pause="pauseReadAlong"
            @resume="resumeReadAlong"
            @stop="stopReadAlong"
            @prev="stepReadAlong(-1)"
            @next="stepReadAlong(1)"
            @update:track="changeReadAlongTrack"
            @update:rate="changeReadAlongRate"
            @toggle-follow="toggleReadAlongFollow"
            @return-to-active="returnToReadAlongActive"
            @close="closeReadAlongBar"
          />
        </div>
        </article>
      </section>
      </div>
      </div>
    </main>

    <dialog ref="documentSettingsDialog" class="document-dialog document-settings-dialog" aria-labelledby="document-settings-heading" @close="handleSettingsDialogClose">
      <h2 id="document-settings-heading" ref="documentSettingsHeading" tabindex="-1">{{ glossaryReviewOpen ? glossaryCopy.title : translateLegacy('翻译设置') }}</h2>
        <!-- 弹窗外壳先挂载；打开文档或主动展开首页设置后再创建下拉控件，兼顾首屏性能与 Teleport 目标存在性。 -->
        <section v-if="(parsedDocument || landingSettingsOpen) && !glossaryReviewOpen" class="translation-setup" aria-label="翻译设置">
        <div class="control-panel">
          <label class="language-control">
            <span>源语言</span>
            <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-settings-dialog" v-model="config.from" :disabled="queueBusy" aria-label="文档源语言" filterable>
              <ElOption v-for="item in localizedDialogSourceOptions" :key="item.value" :value="item.value" data-i18n-ignore :label="item.label" />
            </ElSelect>
          </label>
          <span class="language-arrow" aria-hidden="true">→</span>
          <label class="language-control">
            <span>目标语言</span>
            <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-settings-dialog" v-model="config.to" :disabled="queueBusy" aria-label="文档目标语言" filterable>
              <ElOption v-for="item in localizedDialogTargetOptions" :key="item.value" :value="item.value" data-i18n-ignore :label="item.label" />
            </ElSelect>
          </label>
          <label class="service-control">
            <span>翻译服务</span>
            <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-settings-dialog" v-model="config.documentService" :empty-values="[null, undefined]" :disabled="queueBusy" aria-label="文档翻译服务" filterable>
              <ElOption :label="followDefaultLabel" value="" />
              <ElOption v-if="config.documentService && documentServiceUnavailableMessage" :value="config.documentService" disabled :label="unavailableDocumentServiceLabel" />
              <ElOption v-for="item in serviceOptions" :key="item.value" :value="item.value" :label="item.label" />
            </ElSelect>
          </label>
          <label v-if="documentUsesModel" class="model-control">
            <span class="model-control-heading">模型<button v-if="!documentIsCustomOpenAIProvider" type="button" @click.prevent="openSettings">管理模型 ↗</button></span>
            <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-settings-dialog" v-model="selectedDocumentModelSelection" :empty-values="[null, undefined]" :disabled="queueBusy" aria-label="文档翻译模型" filterable>
              <ElOption value="" :label="documentDefaultModelLabel" />
              <ElOption v-for="model in documentModelOptions" :key="model" :value="model" data-i18n-ignore :label="model" />
            </ElSelect>
          </label>
        </div>
        <label v-if="parsedDocument" class="document-batch-translation"><input v-model="documentBatchTranslation" type="checkbox" :disabled="queueBusy" /><span><strong>{{ t('document.batchTranslation.label') }}</strong><small>{{ t('document.batchTranslation.hint') }}</small></span></label>
        <label v-if="!parsedDocument || isPdfDocument" class="document-batch-translation document-figure-translation" data-testid="document-translate-images-toggle"><input v-model="config.documentTranslateImages" type="checkbox" :disabled="queueBusy" /><span><strong>{{ t('document.pdfFigures.settingLabel') }}</strong><small>{{ t('document.pdfFigures.settingHint') }}</small></span></label>
        <div v-if="parsedDocument" class="document-context-choice">
          <label class="document-ai-context-toggle" data-testid="document-ai-context-toggle"><input v-model="documentAIContextPreference" type="checkbox" :disabled="queueBusy || !documentAIContextSupported" /><span><strong>{{ t('document.requestEvidence.contextToggle') }}</strong><small>{{ documentAIContextSupported ? t('document.requestEvidence.contextHint') : t('document.requestEvidence.contextUnavailable') }}</small></span></label>
          <button v-if="documentAIContextOverride !== null" class="document-context-inherit" type="button" :disabled="queueBusy" @click="documentAIContextOverride = null; requestEvidence = null">{{ t('document.requestEvidence.inheritGlobal') }}</button>
        </div>
        <GlossaryLibrarySelect
          v-if="config.glossaryLibraries.length || config.glossaryEnabled"
          v-model="config.documentGlossaryIds"
          :libraries="config.glossaryLibraries"
          :enabled="config.glossaryEnabled"
          :unsupported="!documentSupportsGlossary"
          :disabled="queueBusy"
        >
          <template #mode-control="{mode, changeMode}">
            <ElSelect class="document-select" :wrap-label="false" :show-search-icon="false" append-to=".document-settings-dialog" :model-value="mode" :disabled="queueBusy" :aria-label="t('glossary.mode')" @change="changeMode">
              <ElOption value="inherit" :label="t('glossary.inherit')" />
              <ElOption value="none" :label="t('glossary.none')" />
              <ElOption value="selected" :disabled="!config.glossaryLibraries.length" :label="t('glossary.choose')" />
            </ElSelect>
          </template>
        </GlossaryLibrarySelect>
        <button v-if="canExtractGlossary" ref="glossaryReviewButton" type="button" class="ghost-button document-glossary-extract" :disabled="queueBusy" @click="extractGlossaryCandidates">{{ glossaryCopy.extract }}</button>
        <div v-if="inWorkspace && isPdfDocument" class="pdf-source-actions">
          <div v-if="pdfPageCount > 1" class="pdf-scope-control" data-testid="pdf-translation-scope">
            <span class="pdf-scope-label">{{ wsText('pdf.scope.label') }}</span>
            <SegmentedControl :label="wsText('pdf.scope.label')" :model-value="pdfScopeMode" :options="pdfScopeOptions" :disabled="queueBusy" compact @update:model-value="pdfScopeMode = $event as PdfTranslationScopeMode" />
            <input
              v-if="pdfScopeMode === 'range'"
              v-model="pdfScopeRangeInput"
              type="text"
              class="pdf-scope-range-input"
              data-testid="pdf-scope-range-input"
              :placeholder="wsText('pdf.scope.rangePlaceholder')"
              :aria-label="wsText('pdf.scope.range')"
              :disabled="queueBusy"
            />
            <p v-if="pdfScopeMode === 'range' && !pdfTranslationScope.valid" class="notice warning" role="alert">{{ wsText('pdf.scope.rangeInvalid', {max: pdfPageCount}) }}</p>
            <p v-else-if="pdfTranslationScope.restricted" class="setup-privacy">{{ wsText('pdf.scope.summary', {pages: pdfTranslationScope.pageNumbers.length, segments: pdfTranslationScope.segmentIds?.size ?? 0}) }}</p>
          </div>
          <button v-if="canEditPdfSource" type="button" class="ghost-button" :disabled="queueBusy" @click="openSourceEditor()">{{ t('document.sourceEdit.open') }}</button>
          <button type="button" class="ghost-button" :disabled="queueBusy || !hydrated || !config.on" @click="rerecognizePdfPage">{{ t('document.sourceEdit.rerecognize', {page: pdfPage}) }}</button>
          <p class="setup-privacy">{{ t('document.sourceEdit.rerecognizeHint') }}</p>
        </div>
        <p v-if="credentialWarning" class="notice warning" role="alert">{{ credentialWarning }} <button type="button" @click="openSettings">去配置</button></p>
        <p v-if="parsedDocument && settingsChanged" class="notice warning">设置已更改。现有译文和下载内容仍使用之前的结果，按新设置翻译会从头开始。</p>
        </section>
      <template v-if="glossaryReviewOpen">
          <div class="document-glossary-review">
            <p v-if="glossarySuggesting" class="notice" role="status">{{ glossaryCopy.suggesting }}</p>
            <p v-if="glossaryReviewError" class="notice warning" role="status">{{ glossaryReviewError }}</p>
            <p v-if="!glossaryChoices.length" class="notice" role="status">{{ glossaryCopy.empty }}</p>
            <template v-else>
              <label class="document-glossary-destination">
                <span>{{ glossaryCopy.destination }}</span>
                <ElSelect v-model="glossaryDestinationId" class="document-select" :wrap-label="false" :show-search-icon="false"
                  append-to=".document-settings-dialog" :empty-values="[null, undefined]" :aria-label="glossaryCopy.destination" :disabled="queueBusy">
                  <ElOption v-for="library in glossaryDestinations" :key="library.id" :value="library.id" :label="library.name" data-i18n-ignore />
                  <ElOption value="" :label="glossaryCopy.newLibrary" />
                </ElSelect>
                <small data-i18n-ignore>{{ glossaryScope }}</small>
              </label>
              <ul class="document-glossary-list">
                <li v-for="choice in glossaryChoices" :key="choice.source">
                  <label class="document-glossary-term">
                    <input v-model="choice.selected" type="checkbox" :disabled="queueBusy" />
                    <strong data-i18n-ignore>{{ choice.source }}</strong>
                  </label>
                  <input v-model="choice.target" type="text" class="document-glossary-translation" maxlength="200" :disabled="queueBusy || glossarySuggesting"
                    :aria-label="`${glossaryCopy.target} · ${choice.source}`" :placeholder="glossaryCopy.target" data-i18n-ignore />
                  <p class="document-glossary-evidence" data-i18n-ignore>{{ choice.evidence }}</p>
                </li>
              </ul>
              <p class="setup-privacy">{{ glossaryCopy.effects }}</p>
            </template>
          </div>
        <div class="dialog-actions document-glossary-actions">
          <button class="ghost-button" type="button" :disabled="glossarySaving" @click="returnFromGlossaryReview">{{ glossaryCopy.back }}</button>
          <button v-if="glossaryChoices.length" class="translate-document-button" type="button" :disabled="!canApplyGlossary" @click="applyGlossaryChoices">
            {{ config.glossaryEnabled ? glossaryCopy.apply : glossaryCopy.enableAndApply }}
          </button>
        </div>
      </template>
      <template v-else>
        <p v-if="configSaveError" class="notice error" role="alert">{{ configSaveError }}</p>
        <div class="document-settings-footer"><button v-if="parsedDocument" class="sidebar-change-file" type="button" :aria-label="documentQueue.length > 1 ? t('document.batch.clear') : translateLegacy('打开新文件')" :disabled="queueBusy" @click="changeDocument">{{ documentQueue.length > 1 ? t('document.batch.clear') : translateLegacy('更换文件') }}</button><button class="settings-link" type="button" @click="openSettings">服务连接设置 ↗</button></div>
        <div v-if="parsedDocument" class="dialog-actions"><button class="ghost-button" type="button" autofocus @click="documentSettingsDialog?.close()">返回文档</button><button class="translate-document-button" type="button" :disabled="!config.on || !hydrated || queueBusy || Boolean(credentialWarning) || !parsedDocument" @click="translateFromSettings">{{ translationActionLabel }}</button></div>
        <div v-else class="dialog-actions"><button class="translate-document-button" type="button" autofocus @click="documentSettingsDialog?.close()">{{ t('document.landing.settingsDone') }}</button></div>
      </template>
    </dialog>
    <dialog ref="confirmDialog" class="document-dialog" aria-labelledby="confirm-document-heading" @close="clearConfirmation">
      <h2 id="confirm-document-heading">{{ pendingAction === 'remove' ? t('document.batch.removeTitle') : pendingAction === 'reset' ? (documentQueue.length > 1 ? t('document.batch.clearTitle') : '打开另一份文档？') : '重新翻译这份文档？' }}</h2>
      <p>{{ pendingAction === 'remove' ? t('document.batch.removeWarning') : pendingAction === 'reset' ? (documentQueue.length > 1 ? t('document.batch.clearWarning') : t(historyAvailable ? 'document.changeDocument.historyHint' : 'document.changeDocument.downloadHint')) : '重新翻译会替换现有译文和人工校订。你也可以返回并先下载当前结果。' }}</p>
      <div class="dialog-actions"><button class="ghost-button" type="button" autofocus @click="confirmDialog?.close()">返回文档</button><button class="translate-document-button" type="button" @click="confirmAction">{{ pendingAction === 'remove' ? t('document.batch.remove') : pendingAction === 'reset' ? (documentQueue.length > 1 ? t('document.batch.clear') : '打开新文件') : '重新翻译' }}</button></div>
    </dialog>
    <dialog id="document-download-panel" ref="downloadDialog" class="document-dialog download-dialog" aria-labelledby="download-document-heading" :aria-busy="preparingDownload" @click="closeDownloadOnBackdrop" @close="downloadOpen = false" @cancel="preparingDownload && $event.preventDefault()">
      <header class="download-heading"><h2 id="download-document-heading">{{ downloadCopy.title }}</h2><button type="button" :aria-label="downloadCopy.close" :disabled="preparingDownload" @click="downloadDialog?.close()"><UiIcon name="close" :size="16" /></button></header>
      <div v-if="preparingDownload" class="export-progress"><p role="status" aria-live="polite">{{ downloadProgress || downloadCopy.preparing }}</p><progress v-if="downloadPdfProgress" :value="downloadPdfProgress.phase === 'rendering' ? downloadPdfProgress.completedPages : undefined" :max="downloadPdfProgress.totalPages || 1" :aria-label="downloadProgress || downloadCopy.preparing" /><button class="download-cancel" type="button" :disabled="cancelingDownload" @click="cancelDownload">{{ t(cancelingDownload ? 'document.export.canceling' : 'document.export.cancel') }}</button></div>
      <section v-else-if="pendingDownloadMode" class="download-confirmation">
        <h3>{{ downloadCopy.partialTitle }}</h3>
        <p class="notice">{{ t("document.untranslatedWarning", {count: activeSegments.length - completedSegments}) }}</p>
        <div class="dialog-actions"><button class="ghost-button" type="button" @click="backToDownloadChoices">{{ downloadCopy.back }}</button><button class="translate-document-button" type="button" :disabled="queueBusy" @click="confirmPartialDownload">{{ downloadCopy.confirm }}</button></div>
      </section>
      <template v-else>
        <fieldset class="download-versions" :disabled="queueBusy">
          <legend class="visually-hidden">{{ downloadCopy.versionLabel }}</legend>
          <label v-for="mode in (['bilingual', 'translated'] as const)" :key="mode" class="download-version" :data-mode="mode" :data-selected="downloadMode === mode">
            <input v-model="downloadMode" type="radio" name="document-download-version" :value="mode" :aria-label="mode === 'bilingual' ? downloadCopy.bilingual : downloadCopy.translated" :autofocus="downloadMode === mode" />
            <span v-if="isPdfDocument" class="download-miniature" :data-presentation="downloadPdfPresentation" aria-hidden="true"><span class="download-miniature-page"><span v-if="mode === 'bilingual'" class="download-miniature-source" /><span class="download-miniature-translation" /></span></span>
            <span class="download-version-title">{{ mode === 'bilingual' ? downloadCopy.bilingual : downloadCopy.translated }}</span>
            <span class="download-version-hint">{{ mode === 'bilingual' ? downloadCopy.bilingualHint : downloadCopy.translatedHint }}</span>
          </label>
        </fieldset>
        <p v-if="!hasTranslation" class="download-help">{{ downloadCopy.translationRequired }}</p>
        <details v-if="hasTranslation && isPdfDocument" class="download-layout" @toggle="positionDownloadPanel">
          <summary><span>{{ downloadCopy.layoutLabel }}</span><span class="download-layout-value">{{ downloadPdfPresentation === 'layout' ? downloadCopy.layoutOriginal : downloadCopy.layoutReadable }}<UiIcon name="chevron-down" :size="14" /></span></summary>
          <SegmentedControl class="download-layout-control" :label="downloadCopy.layoutLabel" :model-value="downloadPdfPresentation" :options="[{value: 'layout', label: downloadCopy.layoutOriginal}, {value: 'readable', label: downloadCopy.layoutReadable}]" :disabled="queueBusy" compact @update:model-value="downloadPdfPresentation = $event as PdfReadingPresentation" />
          <p class="download-layout-hint">{{ downloadPdfPresentation === 'layout' ? downloadCopy.layoutOriginalHint : downloadCopy.layoutReadableHint }}</p>
          <div class="download-pdf-extra" data-testid="download-pdf-extra">
            <span class="download-pdf-extra-label">{{ wsText('pdf.export.presetLabel') }}</span>
            <SegmentedControl class="download-layout-control" :label="wsText('pdf.export.presetLabel')" :model-value="downloadPdfQualityPreset" :options="downloadPdfPresetOptions" :disabled="queueBusy" compact @update:model-value="downloadPdfQualityPreset = $event as PdfExportQualityPreset" />
            <p class="download-layout-hint">{{ downloadPdfPresetHint }}</p>
            <label v-if="pdfPageCount > 1" class="download-pdf-range-field">
              <span>{{ wsText('pdf.export.pageRangeLabel') }}</span>
              <input v-model="downloadPdfPageRange" type="text" data-testid="download-pdf-page-range" :placeholder="wsText('pdf.scope.rangePlaceholder')" :disabled="queueBusy" />
            </label>
            <p v-if="downloadPdfPageRange.trim() && !downloadPdfExportOptions.valid" class="notice warning" role="alert">{{ wsText('pdf.scope.rangeInvalid', {max: pdfPageCount}) }}</p>
            <label v-if="activeTask?.pdfAnnotations?.length" class="download-pdf-annotations-field">
              <input v-model="downloadPdfIncludeAnnotations" type="checkbox" data-testid="download-pdf-annotations" :disabled="queueBusy" />
              <span>{{ wsText('pdf.export.includeAnnotations', {count: activeTask.pdfAnnotations.length}) }}</span>
            </label>
          </div>
        </details>
        <p v-if="isPdfDocument && translatedPdfFigureCount > 0" class="download-figure-badge" data-testid="download-figure-badge">{{ t('document.pdfFigures.downloadIncluded', {count: translatedPdfFigureCount}) }}</p>
      </template>
      <p v-if="hasTranslation && settingsChanged" class="notice warning">设置已更改，本次下载仍是当前保留的译文。</p>
      <p v-if="!preparingDownload && downloadProgress" class="notice" role="status">{{ downloadProgress }}</p>
      <div v-for="(failure, index) in [originalDownloadError, downloadError].filter(Boolean)" :key="index" class="download-failure"><p class="notice" role="alert"><strong>{{ downloadCopy.failedTitle }}</strong>{{ getDocumentDownloadErrorCopy(language, failure) }}</p><details @toggle="positionDownloadPanel"><summary>{{ downloadCopy.details }}</summary><pre data-i18n-ignore>{{ failure }}</pre></details></div>
      <button v-if="!preparingDownload && !pendingDownloadMode" class="download-submit" type="button" :disabled="!hasTranslation || queueBusy || (isPdfDocument && !downloadPdfExportOptions.valid)" @click="requestDownload(downloadMode)">{{ downloadError ? downloadCopy.retry : downloadMode === 'bilingual' ? downloadCopy.bilingualAction : downloadCopy.translatedAction }}</button>
      <div v-if="!preparingDownload && !pendingDownloadMode && parsedDocument" class="download-archive-row">
        <button class="ghost-button download-archive-button" type="button" :disabled="queueBusy" data-testid="export-bilingual-archive-button" @click="exportBilingualArchiveSnapshot"><svg class="download-archive-icon" viewBox="0 0 20 20" fill="none" aria-hidden="true"><path d="M12.25 3.25H6.5A1.75 1.75 0 0 0 4.75 5v10A1.75 1.75 0 0 0 6.5 16.75h7a1.75 1.75 0 0 0 1.75-1.75V7.75l-3-4.5Z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/><path d="M12 3.5v4h3.25M8 11.5h4M8 14h2.75" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg><span>{{ t('bilingualArchive.exportButton') }}</span></button>
        <p class="download-archive-hint">{{ t('bilingualArchive.exportHint') }}</p>
      </div>
      <footer class="download-original-row"><button class="download-original" type="button" :disabled="!originalDownloadSource" :title="downloadCopy.originalHint" @click="downloadOriginalDocument">{{ downloadCopy.original }}</button></footer>
    </dialog>
    <PdfSourceEditor v-if="sourceEditTarget && parsedDocument === sourceEditTarget.document" :document="sourceEditTarget.document" :page-number="sourceEditTarget.pageNumber" :block-index="sourceEditTarget.blockIndex" :disabled="queueBusy" @apply="applySourceEdit" @restore="restoreSourceEdit" @close="sourceEditTarget = null" />
    <footer v-if="!parsedDocument && !restoring" class="document-footer">
      <span>让语言更近，让世界更大。</span>
      <a href="https://github.com/Bistutu/FluentRead" target="_blank" rel="noreferrer">开源项目 ↗</a>
    </footer>
  </div>
</template>

<script lang="ts" setup>
import {ElOption} from 'element-plus';
import 'element-plus/es/components/select/style/css';
import {markRaw, computed, defineAsyncComponent, defineComponent, h, nextTick, onMounted, onUnmounted, reactive, ref, shallowRef, toRaw, watch, type PropType} from 'vue';
import DocumentSegmentEditor from './DocumentSegmentEditor.vue';
const PdfSourceEditor = defineAsyncComponent(() => import('./PdfSourceEditor.vue'));
import browser from 'webextension-polyfill';
import {
  MATERIAL_RESUME_PARAMETER,
  isReadingMemoryEnabled,
} from './index';
import {
  Config,
  useConfigEditor,
  PdfReader,
  scrollRichOutline,
  formatJsonPath,
  buildDelimitedGrid,
  paginateDelimitedRows,
  type DelimitedGridCell,
  buildDocxRichBlocks,
  loadDocxPartMetadata,
  paginateDocxBlocks,
  findDocxBlockPage,
  buildDocxOutline,
  type DocxInlineRun,
  type DocxPartMetadata,
  type DocxRichParagraph,
  buildJsonOutline,
  buildJsonGroupedRows,
  buildJsonTreeNodes,
  extractSubtitleMetadata,
  buildSubtitleTimelineOutline,
  createReaderArticleFile,
  normalizeReaderArticlePayload,
  normalizeWebArticleUrl,
  READER_ARTICLE_PARAMETER,
  WEB_ARTICLE_PARAMETER,
  hasPdfPagesNeedingOcr,
  recognizePdfDocument,
  pdfSourceEditTarget,
  correctPdfSourceLines,
  restorePdfSourceLines,
  reconcilePdfRecognition,
  type PdfSourceEditResult,
  type RichOutlineItem,
  type PdfExportProgress,
  hasDistinctTranslation,
  buildGlossaryRevision,
  DOCUMENT_MAX_BYTES,
  RICH_DOCUMENT_MAX_BYTES,
  PPTX_MAX_BYTES,
  PDF_MAX_BYTES,
  LARGE_DOCUMENT_WARNING_BYTES,
  LARGE_TEXT_WARNING_BYTES,
  LARGE_DOCUMENT_WARNING_SEGMENTS,
  DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES,
  DOCUMENT_QUICK_SAMPLES,
  extractDocumentSourceHost,
  formatDocumentFileSize,
  formatDocumentTranslatedTime,
  getDocumentFormatTone,
  readTranslatedServiceFromFingerprint,
  createDocumentDownload,
  collectPdfFigureImageTargets,
  createPdfPageRecognizer,
  documentRetryBackoff,
  recognizeHybridPdfRegions,
  generateDocumentArchive,
  createDocumentImportWorkflow,
  createDocumentRecognitionWorkflow,
  createDocumentExportWorkflow,
  buildPdfExportExtraOptions,
  classifyPdfImportError,
  deriveDownloadSplitMenuState,
  deriveTranslateSplitMenuState,
  isPdfPageOcrEligible,
  PDF_EXPORT_PRESETS,
  resolveDocumentReaderDescriptor,
  resolvePdfTranslationScope,
  getPdfWorkspaceMessage,
  type PdfExportQualityPreset,
  type PdfTranslationScopeMode,
  type PdfWorkspaceMessageKey,
  createDocumentHistory,
  createDocumentHistoryCommitter,
  fetchOnlinePdf,
  readPdfSourceFragment,
  releasePdfDocument,
  filterAvailableTranslationServices,
  filterEnabledTranslationServices,
  formatDocumentReaderText,
  getDocumentAcceptAttribute,
  getDocumentEmptyReaderHint,
  getDocumentMimeType,
  getDocxPartLabel as docxPartLabel,
  getMultilingualTargetLanguageLabel,
  isRichDocumentFormat,
  isSubtitleDocumentFormat,
  configReady,
  options,
  restoreSubtitleTags,
  parseDocumentFile,
  requestConfigPatch,
  runtimeConfig,
  subscribeConfig,
  translateDocumentSegments,
  withCustomOpenAIServiceOptions,
  featureServiceDefinitions,
  withCompositeTranslationServiceOptions,
  getCompositeTranslationConfigFingerprint,
  GlossaryLibrarySelect,
  documentGlossaryDestinations,
  useUiI18n,
  useDocumentTasks,
  countCompletedTranslations,
  createDocumentTaskState,
  type DocumentRenderMode,
  type DocumentBilingualLayout,
  type DocumentReadingTheme,
  type DocumentReadingFontFamily,
  type DocumentQueueItem,
  type PdfReadingPresentation,
  type ParsedDocument,
  documentSegmentsInColumns,
  normalizeDelimitedColumns,
  type DelimitedColumn,
  ElSelect,
  UiIcon,
  ReadAlongBar,
  BILINGUAL_ARCHIVE_MANIFEST_MIME,
  restoreDocumentFromBilingualArchive,
  SegmentedControl,
} from '@/src/app/document-translation';
import {getDocumentDownloadCopy, getDocumentDownloadErrorCopy} from './downloadCopy';
import {getDocumentGlossaryCopy} from './glossaryCopy';
import {buildDocumentConfigPatch} from './model/documentModelOverrides';
import {readSavedAppearance, writeSavedAppearance} from './model/documentAppearance';
import {
  compatibleTranslationSettings,
  computeDocumentRequestEvidence,
  documentFailureSummary as formatDocumentFailureSummary,
  requestEvidenceKindLabel as formatRequestEvidenceKindLabel,
  type DocumentRequestEvidenceKind,
  type DocumentRequestEvidenceState,
  type RawRequestEvidence,
} from './model/documentRequestEvidence';
import {useDocumentFocusAndMenus} from './composables/useDocumentFocusAndMenus';
import {useDocumentMaterialSync} from './composables/useDocumentMaterialSync';
import {useDocumentHistory, DOCUMENT_PARSED_VERSION as PARSED_VERSION} from './composables/useDocumentHistory';
import {useDocumentReadAlong} from './composables/useDocumentReadAlong';
import {useDocumentPdfFigures} from './composables/useDocumentPdfFigures';
import {useDocumentReadingMemory} from './composables/useDocumentReadingMemory';
import {useDocumentReaderZoom} from './composables/useDocumentReaderZoom';
import {useDocumentGlossaryReview, type GlossaryRetranslation} from './composables/useDocumentGlossaryReview';
import {useDocumentExportFlow, type OriginalDocumentDownloadSource} from './composables/useDocumentExportFlow';
import {buildDocumentOutlineRows, type DocumentOutlineRow} from './model/documentOutlineBuilder';
import {useDocumentRichPreview, RICH_PREVIEW_PAGE_SIZE} from './composables/useDocumentRichPreview';
import {useDocumentReadingPriority} from './composables/useDocumentReadingPriority';
import {useDocumentLocateSegment} from './composables/useDocumentLocateSegment';
import {useDocumentTranslationBatch} from './composables/useDocumentTranslationBatch';
import {buildInitialJsonExpandedPaths, buildSubtitleDisplayRows, delimitedCellCoord, docxRunClasses} from './model/documentStructuredView';
import {useDocumentSettingsModel} from './composables/useDocumentSettingsModel';
import {executeDocumentTranslation} from './composables/useDocumentTranslationRunner';
import {useDocumentEpubAssets} from './composables/useDocumentEpubAssets';
import {useDocumentBatchQueue} from './composables/useDocumentBatchQueue';

const READER_PAGE_SIZE = 80;

const documentFeatureDefinition = featureServiceDefinitions.find((item) => item.id === 'document')!;

const config = reactive(new Config());
const {language, t, translateLegacy} = useUiI18n();
const downloadCopy = computed(() => getDocumentDownloadCopy(language.value));
const fileInput = ref<HTMLInputElement | null>(null);
const documentTasks = useDocumentTasks();
const {documentQueue, activeDocumentId, activeTask, parsedDocument, translatedSegments, pdfFigureImages,
  completedCount: taskCompletedCount, hasTranslation: taskHasTranslation, setDocumentTranslationBatch,
  confirmedTranslationIds, taskFingerprint, runState, editRevision, downloadedRevision,
  errorMessage, documentBatchTranslation, bypassCache} = documentTasks;
const awaitingImportConfirmation = ref(false);
let pendingLandingConfirmation = false;
const inWorkspace = computed(() => Boolean(parsedDocument.value) && !awaitingImportConfirmation.value);
const taskSegments = (item: DocumentQueueItem) => item.document ? documentSegmentsInColumns(item.document, item.delimitedColumns) : [];
const activeSegments = computed(() => activeTask.value ? taskSegments(activeTask.value) : []);
const columnScope = computed(() => activeTask.value?.delimitedColumns ? new Set(activeSegments.value.map(segment => segment.id)) : undefined);
const selectedDelimitedColumns = computed(() => activeTask.value?.delimitedColumns ?? parsedDocument.value?.delimitedColumns?.map(column => column.index) ?? []);
function delimitedColumnLabel(column: DelimitedColumn): string {
  const number = t('document.delimited.column', {column: column.index + 1});
  return column.label ? `${number} · ${column.label}` : number;
}
function updateDelimitedColumns(values: unknown): void {
  const item = activeTask.value;
  if (queueBusy.value || !item?.document?.delimitedColumns || !Array.isArray(values) || !values.length) return;
  const columns = normalizeDelimitedColumns(item.document, values);
  if (JSON.stringify(columns) === JSON.stringify(item.delimitedColumns)) return;
  item.delimitedColumns = columns;
  item.state = 'ready';
  item.error = '';
  item.revision += 1;
  readerPage.value = 1;
  requestEvidence.value = null;
  clearTaskbarToast();
  scheduleHistorySave();
}
const outputMode = ref<DocumentRenderMode>('bilingual');
const previewMode = ref<'source' | DocumentRenderMode>('bilingual');
const pdfPresentation = ref<PdfReadingPresentation>('layout');
const pdfScopeMode = ref<PdfTranslationScopeMode>('all');
const pdfScopeRangeInput = ref('');
const downloadPdfQualityPreset = ref<PdfExportQualityPreset>('balanced');
const downloadPdfPageRange = ref('');
const downloadPdfIncludeAnnotations = ref(true);
const downloadPdfPresentationOverride = ref<PdfReadingPresentation | null>(null);
const translateSplitRef = ref<HTMLElement | null>(null);
const downloadSplitRef = ref<HTMLElement | null>(null);
function selectDownloadPdfPresentation(value: PdfReadingPresentation): void {
  downloadPdfPresentation.value = value;
  downloadPdfPresentationOverride.value = value;
}
const readerControls = ref<HTMLElement | null>(null);
const outlineHost = ref<HTMLElement | null>(null);
const pdfOutlineRevision = ref(0);
// 窄屏初次打开时先留出正文空间；只读取一次宽度，之后保留用户选择。多文件或导入失败仍自动展开文件页。
const sidebarOpen = ref(!window.matchMedia('(max-width: 760px)').matches);
const {
  openActionMenu,
  focusMode,
  closeActionMenus,
  toggleActionMenu,
  handleActionMenuOutsidePointer,
  setFocusMode,
  leaveFocusOnEscape,
  leaveFocusWithFullscreen,
  clearTaskbarToast,
  showTaskbarToast,
} = useDocumentFocusAndMenus({
  translateSplitRef,
  downloadSplitRef,
  hasParsedDocument: () => Boolean(parsedDocument.value),
  hasOpenModalDialog: () => Boolean(documentSettingsDialog.value?.open || downloadDialog.value?.open || confirmDialog.value?.open),
  sidebarOpen,
  previewMode,
  canCompare: () => canCompare.value,
  downloadNotice: computed({get: () => downloadNotice.value, set: value => {downloadNotice.value = value;}}),
  isDisposed: () => disposed,
});
const sidebarTab = ref<'files' | 'outline'>('outline');
/** 文档级上下文覆盖只作用于当前打开文档，不写入全局设置或翻译历史。 */
const documentAIContextOverride = ref<boolean | null>(null);
const rawRequestEvidence = shallowRef<RawRequestEvidence | null>(null);
const requestEvidence = computed<DocumentRequestEvidenceState | null>({
  get: () => computeDocumentRequestEvidence(rawRequestEvidence.value),
  set: value => {if (!value) rawRequestEvidence.value = null;},
});
const recognitionProgress = ref('');
const retryWaiting = ref(0);
const richOutline = ref<RichOutlineItem[]>([]);
const richOutlineLanguage = ref<'source' | 'translated'>('translated');
const pdfPage = ref(1);
const sourceEditTarget = shallowRef<{document: ParsedDocument; taskId: number; pageNumber: number; blockIndex: number} | null>(null);
watch([parsedDocument, activeDocumentId], () => {sourceEditTarget.value = null;}, {flush: 'sync'});
const canEditPdfSource = computed(() => {
  const document = parsedDocument.value;
  return document?.binary?.kind === 'pdf' && document.binary.pages.find(page => page.pageNumber === pdfPage.value)?.blocks.some((_, index) => pdfSourceEditTarget(document, pdfPage.value, index));
});
const readerTab = ref<'read' | 'edit'>('read');
const editorFocusSegmentId = ref<number | null>(null);
// 阅读时不构建隐藏校订器和全文占位符映射；首次打开后保留当前文档的搜索、页码和输入状态。
const editorRequested = ref(false);
watch([activeDocumentId, readerTab], ([documentId, tab], [previousDocumentId]) => {
  if (documentId !== previousDocumentId) {
    editorRequested.value = false;
    editorFocusSegmentId.value = null;
  }
  if (tab === 'edit') editorRequested.value = true;
  else editorFocusSegmentId.value = null;
});
const savedAppearance = readSavedAppearance();
const richBilingualLayout = ref<DocumentBilingualLayout>(savedAppearance.bilingualLayout);
const richReadingTheme = ref<DocumentReadingTheme>(savedAppearance.readingTheme);
const richFontFamily = ref<DocumentReadingFontFamily>(savedAppearance.fontFamily);
watch([richBilingualLayout, richReadingTheme, richFontFamily], ([bilingualLayout, readingTheme, fontFamily]) => {
  writeSavedAppearance({bilingualLayout, readingTheme, fontFamily});
});
const lightThemeLabel = computed(() => translateLegacy(options.theme.find(item => item.value === 'light')?.label || 'Light'));
const richThemeChoices = computed<Array<{value: DocumentReadingTheme; label: string}>>(() => [
  {value: 'auto', label: t('document.pdfReading.theme.auto')},
  {value: 'light', label: lightThemeLabel.value},
  {value: 'sepia', label: t('document.pdfReading.theme.sepia')},
  {value: 'green', label: t('document.pdfReading.theme.mint')},
  {value: 'dark', label: t('document.pdfReading.theme.dark')},
]);
const DELIMITED_PAGE_SIZE = 50;
const delimitedViewMode = ref<'grid' | 'list'>('grid');
const jsonViewMode = ref<'table' | 'tree'>('table');
const jsonExpandedPaths = ref<Set<string>>(new Set(['$']));
const jsonTreeVisibleLimit = ref(200);
const subtitleViewMode = ref<'table' | 'stacked'>('table');
const pdfInformationHighlight = computed(() => ({
  preferences: config.informationHighlight,
  available: config.on && hydrated.value && readerTab.value === 'read',
}));
const readingContent = ref<HTMLElement | null>(null);
const readerScale = ref(1);
const readerZoomStyle = computed(() => ({zoom: String(readerScale.value)}));
const readerPage = ref(1);
const EMPTY_TRANSLATIONS: readonly string[] = Object.freeze([]);
const settledTranslations = shallowRef<string[]>([]);
const confirmDialog = ref<HTMLDialogElement | null>(null);
const downloadDialog = ref<HTMLDialogElement | null>(null);
const downloadButton = ref<HTMLButtonElement | null>(null);
const downloadOpen = ref(false);
const downloadMode = ref<DocumentRenderMode>('bilingual');
const downloadPdfPresentation = ref<PdfReadingPresentation>('layout');
const pendingDownloadMode = ref<DocumentRenderMode | null>(null);
const queueExpanded = ref(false);
const documentSettingsDialog = ref<HTMLDialogElement | null>(null);
const documentSettingsHeading = ref<HTMLElement | null>(null);
const glossaryReviewButton = ref<HTMLButtonElement | null>(null);
const configSaveError = ref('');
const pendingAction = ref<'reset' | 'restart' | 'remove' | null>(null);
let pendingRemoval: DocumentQueueItem | null = null;
const partialExportAcknowledged = ref(false);
const downloadError = ref('');
const downloadNotice = ref('');
const originalDownloadError = ref('');
const readingModes = [{value: 'source', label: '原文'}, {value: 'bilingual', label: '双语'}, {value: 'translated', label: '译文'}] as const;
const isDragging = ref(false);
const translating = ref(false);
const liveCompletedSegments = ref(0);

const retryNotice = ref('');
// 导入操作不属于当前文档的翻译任务，下载或解析新文件不能改写旧任务的失败原因。
const importError = ref('');
const openingFile = ref(false);
const preparingDownload = ref(false);
const cancelingDownload = ref(false);
const downloadProgress = ref('');
const downloadPdfProgress = ref<PdfExportProgress | null>(null);
const onlinePdfUrl = ref('');
const downloadingPdf = ref(false);
const importProgress = ref('');
/** 导入进度 0–1：下载按字节、解析按页；未知时为 0，进度条显示为往复动画。 */
const importRatio = ref(0);
const epubChapterIndex = ref(0);
const docxPartIndex = ref(0);
const xlsxSheetIndex = ref(0);
const hydrated = ref(false);
let activeGlossaryRetranslation: GlossaryRetranslation | null = null;
const colorSchemeMedia = window.matchMedia('(prefers-color-scheme: dark)');
const systemDark = ref(colorSchemeMedia.matches);
const isDark = computed({
  get: () => config.theme === 'dark' ? true : config.theme === 'light' ? false : systemDark.value,
  set: (value: boolean) => { systemDark.value = value; },
});
watch(isDark, dark => {
  window.document?.documentElement?.classList?.toggle('dark', dark);
}, {immediate: true});
let abortController: AbortController | null = null;
let translationRequestId = 0;
let disposed = false;

const batchRunning = ref(false);
const batchNotice = ref('');
let nextDocumentId = 0;
let batchGeneration = 0;
const queueBusy = computed(() => translating.value || batchRunning.value || openingFile.value || downloadingPdf.value || preparingDownload.value || glossarySaving.value);
const completeItem = (item: DocumentQueueItem) => {
  const segments = taskSegments(item);
  return Boolean(segments.length
    && !hasPdfPagesNeedingOcr(item.document)
    && !(item.id === activeDocumentId.value && translating.value)
    && countCompletedTranslations(item.translations, segments) === segments.length);
};
const batchCompletedCount = computed(() => documentQueue.value.filter(completeItem).length);
const batchPendingCount = computed(() => documentQueue.value.filter(item => item.document && !completeItem(item)).length);

function selectDocument(item: DocumentQueueItem): void {
  if (!item.document || item.id === activeDocumentId.value) return;
  importWorkflow.cancel();
  recognitionWorkflow.cancel();
  pdfFigureWorkflow.cancel();
  clearPdfFigureUiState();
  exportWorkflow.reset();
  if (translating.value) pauseTranslation();
  activateDocument(item);
}

/** 导入控制器只交接当前代次的完整任务，不撤销同一次多文件读取。 */
function activateDocument(item: DocumentQueueItem, holdOnLanding = false): void {
  if (!item.document || item.id === activeDocumentId.value) return;
  pdfFigureWorkflow.cancel();
  clearPdfFigureUiState();
  discardPendingTranslationBatch();
  releaseDocumentPreview(parsedDocument.value);
  recognitionProgress.value = '';
  activeDocumentId.value = item.id;
  documentAIContextOverride.value = null;
  requestEvidence.value = null;
  if (!holdOnLanding) rememberOpenDocument(item.historyReadUnavailable || item.historyConflict || item.historyPayloadSkipped ? null : item.historyId);
  settledTranslations.value = [...toRaw(item.translations)];
  clearTaskbarToast();
  originalDownloadError.value = '';
  readerPage.value = 1;
  readerTab.value = 'read';
  pdfScopeMode.value = 'all';
  pdfScopeRangeInput.value = '';
  downloadPdfPageRange.value = '';
  downloadPdfPresentationOverride.value = null;
  closeActionMenus();
  epubChapterIndex.value = 0;
  docxPartIndex.value = 0;
  xlsxSheetIndex.value = 0;
}

function queueProgress(item: DocumentQueueItem): number {
  if (item.id === activeDocumentId.value) return progress.value;
  const segments = taskSegments(item);
  return segments.length ? Math.min(hasPdfPagesNeedingOcr(item.document) ? 99 : 100, Math.floor(countCompletedTranslations(item.translations, segments) / segments.length * 100)) : 0;
}

// 最近翻译：只在浏览器提供 IndexedDB 时启用；记录留在本机，重新打开同一份文件会接着上次的译文继续。
const historyAvailable = typeof indexedDB !== 'undefined';
const history = createDocumentHistory();
const historyCommitter = createDocumentHistoryCommitter<DocumentQueueItem>(async (record, owner) => {
  if (owner.historyVersion === undefined || owner.historyConflict) return false;
  const result = await history.saveChecked(record, owner.historyVersion);
  if (result.status === 'conflict') {
    owner.historyConflict = true;
    if (activeDocumentId.value === owner.id) rememberOpenDocument(null);
    return false;
  }
  if (result.status !== 'saved') {
    owner.historyReadUnavailable = true;
    if (activeDocumentId.value === owner.id) rememberOpenDocument(null);
    return false;
  }
  owner.historyVersion = result.version;
  owner.historyPayloadSkipped = result.payloadSkipped === true;
  if (result.payloadSkipped && activeDocumentId.value === owner.id) rememberOpenDocument(null);
  return true;
});
const landingSettingsOpen = ref(false);
const materialPrivate = browser.extension?.inIncognitoContext === true;
const {
  historyEntries,
  historyQuery,
  historyLoading,
  historyError,
  historyMutationPending,
  restoring,
  rememberOpenDocument,
  refreshHistory,
  persistHistory,
  updatePdfAnnotations,
  scheduleHistorySave,
  restoreOpenDocument,
  openHistory,
  removeHistory,
  clearHistory,
  historyStatus,
  visibleHistoryItems,
  dispose: disposeHistory,
} = useDocumentHistory({
  historyAvailable,
  history,
  historyCommitter,
  documentQueue,
  activeTask,
  parsedDocument,
  language,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  taskSegments,
  openHistoryById: (id) => importWorkflow.openHistory(id),
  onBeforeOpenHistory: () => {
    pendingLandingConfirmation = false;
    awaitingImportConfirmation.value = false;
  },
  t,
  translateLegacy,
});
const {
  materialSaving,
  documentMaterialId,
  materialPdfReader,
  markMaterialReadingIntent,
  materialReadingPointerDown,
  captureDocumentMaterialSelection,
  documentMaterialSelection,
  markDocumentSelection,
  saveDocumentMaterial,
  applyMaterialResume,
  restoreMaterialDocument,
  queueMaterialPositionCapture,
  dispose: disposeMaterialSync,
} = useDocumentMaterialSync({
  readerPageSize: READER_PAGE_SIZE,
  materialPrivate,
  isDisposed: () => disposed,
  isExtensionEnabled: () => Boolean(config.on),
  activeDocumentId,
  activeTask,
  parsedDocument,
  isPdfDocument: computed(() => parsedDocument.value?.binary?.kind === 'pdf'),
  isDocxDocument: computed(() => parsedDocument.value?.binary?.kind === 'docx' || parsedDocument.value?.binary?.kind === 'doc'),
  isXlsxDocument: computed(() => parsedDocument.value?.binary?.kind === 'xlsx' || parsedDocument.value?.binary?.kind === 'xls'),
  isEpubDocument: computed(() => parsedDocument.value?.binary?.kind === 'epub'),
  pdfPage,
  readerPage,
  readerPageCount: computed(() => readerPageCount.value),
  epubChapterIndex,
  epubChaptersLength: () => epubChapters.value.length,
  docxPartIndex,
  docxPartsLength: () => docxParts.value.length,
  xlsxSheetIndex,
  xlsxSheetsLength: () => xlsxSheets.value.length,
  getCurrentSegmentIndex: () => isDocxDocument.value
    ? currentDocxPart.value?.paragraphSegments[(readerPage.value - 1) * READER_PAGE_SIZE]?.segmentIndex
    : isXlsxDocument.value
      ? currentXlsxSheet.value?.cellSegments[(readerPage.value - 1) * READER_PAGE_SIZE]?.segmentIndex
      : isEpubDocument.value
        ? currentEpubChapter.value?.segmentOffset
        : (readerPage.value - 1) * READER_PAGE_SIZE,
  downloadNotice,
  importError,
  restoring,
  historyLoadChecked: (fingerprint) => history.loadChecked(fingerprint) as Promise<{status: string; record?: {id: string}}>,
  openHistory: (entry) => openHistory(entry as Parameters<typeof openHistory>[0]),
  focusNativeReader: (event) => focusNativeReader(event),
  historyOpenUnavailableText: () => t('document.historyOpenUnavailable'),
});

function wsText(key: PdfWorkspaceMessageKey, values?: Record<string, string | number>): string {
  return getPdfWorkspaceMessage(language.value, key, values);
}
function formatPdfImportError(error: unknown): string {
  const key = classifyPdfImportError(error);
  if (key) return wsText(key);
  return error instanceof Error ? error.message : String(error);
}
const importWorkflow = createDocumentImportWorkflow({
  parseFile: (file, options) => parseDocumentFile(file, options), fetchPdf: (url, options) => fetchOnlinePdf(url, options),
  history: historyAvailable ? history : null, parsedVersion: PARSED_VERSION,
  formatError: formatPdfImportError,
  createTask: (file, sourceUrl) => ({...createDocumentTaskState(), id: ++nextDocumentId, name: file.name, sourceUrl}),
  appendTask: (item, select) => {
    if (item.document) item.document = markRaw(item.document);
    if (item.originalFile) item.originalFile = markRaw(item.originalFile);
    documentQueue.value.push(item);
    if (item.error) queueExpanded.value = true;
    if (item.error || documentQueue.value.length > 1) {sidebarOpen.value = true;sidebarTab.value = 'files';}
    if (select) {
      const holdOnLanding = pendingLandingConfirmation;
      activateDocument(documentQueue.value[documentQueue.value.length - 1], holdOnLanding);
      if (holdOnLanding) {
        awaitingImportConfirmation.value = true;
        pendingLandingConfirmation = false;
      }
    }
  },
  releaseDocument: releaseDocumentPreview,
  onStart: () => {batchNotice.value = '';importError.value = '';importProgress.value = '';importRatio.value = 0;},
  onPhase: phase => {
    openingFile.value = phase === 'reading';downloadingPdf.value = phase === 'downloading';
    importProgress.value = phase === 'downloading' ? t('document.pdfReading.downloading') : '';
  },
  onReadProgress: ({completed, total}) => {
    importProgress.value = t('document.pdfReading.importPages', {completed, total});importRatio.value = total ? completed / total : 0;
  },
  onDownloadProgress: ({received, total}) => {
    const size = (received / 1024 / 1024).toFixed(1);
    importRatio.value = total ? received / total : 0;
    importProgress.value = total ? t('document.pdfReading.downloadProgress', {size, percent: Math.round(received / total * 100)})
      : t('document.pdfReading.downloadBytes', {size});
  },
  onOnlineError: error => {pendingLandingConfirmation = false; importError.value = formatPdfImportError(error);},
  onHistoryUnavailable: () => {pendingLandingConfirmation = false; importError.value = t('document.historyOpenUnavailable');},
  onFinished: () => {pendingLandingConfirmation = false; persistHistory();},
  onHistoryMissing: refreshHistory,
});
async function retryDocumentHistory(): Promise<void> {
  const item = activeTask.value;
  if (queueBusy.value || !(item?.historyReadUnavailable || item?.historyConflict)) return;
  const file = item.originalFile ?? (item.bytes ? new File([item.bytes.slice().buffer as ArrayBuffer], item.name, {type: item.mimeType || ''}) : undefined);
  if (!file) return;
  // 保留当前任务和用户修改，重新读取的历史作为另一任务加入队列。
  await importWorkflow.loadFiles([file], item.sourceUrl);
}
let activeRecognitionStreamHooks: {
  priorityPage?: () => number | undefined;
  onPageRecognized?: (event: {
    pageNumber: number;
    document: ParsedDocument;
    newSegmentIds: number[];
    completedPages: number;
    totalPages: number;
    failedPageError?: string;
  }) => void;
} | null = null;
const recognitionWorkflow = createDocumentRecognitionWorkflow({
  recognize: (document, recognize, options) => recognizePdfDocument(document, recognize, {
    ...options,
    ...(activeRecognitionStreamHooks?.priorityPage ? {priorityPage: activeRecognitionStreamHooks.priorityPage} : {}),
    ...(activeRecognitionStreamHooks?.onPageRecognized ? {onPageRecognized: activeRecognitionStreamHooks.onPageRecognized} : {}),
  }),
  createRecognizer: language => createPdfPageRecognizer(language),
  onProgress: progress => {recognitionProgress.value = progress ? t('document.pdfReading.recognizing', progress) : '';},
});
const {
  pdfFigureWorkflow,
  pdfFigurePendingKeys,
  pdfFigureErrors,
  pdfFigureLineFeedback,
  pdfFigureProgress,
  clearPdfFigureUiState,
  setPdfFigurePending,
  setPdfFigureError,
  createPdfFigureTextTranslator,
  commitPdfFigureResult,
  handleTranslatePdfFigure,
  handleEditPdfFigureLine,
  handleSavePdfFigureMemory,
  handlePromotePdfFigureGlossary,
  handleTranslateAllPdfFigures,
} = useDocumentPdfFigures({
  config,
  isDisposed: () => disposed,
  isHydrated: () => hydrated.value,
  hasCredentialWarning: () => Boolean(credentialWarning.value),
  isQueueBusy: () => queueBusy.value,
  canTranslatePdfFigures: computed(() => canTranslatePdfFigures.value),
  canSaveDocumentMemory: computed(() => canSaveDocumentMemory.value),
  canPromoteDocumentGlossary: computed(() => canPromoteDocumentGlossary.value),
  translatedPdfFigureCount: computed(() => translatedPdfFigureCount.value),
  parsedDocument,
  activeTask,
  pdfFigureImages,
  taskFingerprint,
  currentFingerprint: computed(() => currentFingerprint.value),
  editRevision,
  effectiveDocumentService: computed(() => effectiveDocumentService.value),
  documentUsesModel: computed(() => documentUsesModel.value),
  documentModelValue: computed(() => documentModelValue.value),
  documentBatchTranslation,
  bypassCache,
  pdfPage,
  showTaskbarToast,
  t,
});
const exportWorkflow = createDocumentExportWorkflow({
  createDownload: (document, translations, mode, options) => createDocumentDownload(document, translations, mode, options),
  createArchive: async () => {const {default: JSZip} = await import('jszip');return new JSZip();},
  generateArchive: (archive, options, progress) => generateDocumentArchive(archive, options, progress),
  isActiveTask: task => activeTask.value === task,
  containsTask: task => documentQueue.value.includes(task),
  createUrl: blob => URL.createObjectURL(blob), revokeUrl: url => URL.revokeObjectURL(url),
  triggerDownload: (url, fileName) => {const anchor = window.document.createElement('a');anchor.href = url;anchor.download = fileName;anchor.click();},
  onState: ({busy, canceling}) => {preparingDownload.value = busy;cancelingDownload.value = canceling;},
  onStart: kind => {
    if (kind === 'batch') batchNotice.value = '';
    else {downloadProgress.value = '';downloadPdfProgress.value = null;downloadError.value = '';}
  },
  onProgress: progress => {
    const label = 'pdf' in progress ? pdfExportProgress(progress.pdf) : 'percent' in progress ? archiveExportProgress(progress.percent) : t('document.export.saving');
    if (progress.kind === 'batch') batchNotice.value = progress.name ? `${progress.name} · ${label}` : label;
    else {downloadProgress.value = label;if ('pdf' in progress) downloadPdfProgress.value = progress.pdf;}
  },
  onComplete: (kind, count) => {
    if (kind === 'batch') batchNotice.value = t('document.batch.downloaded', {count});
    else {
      downloadNotice.value = '已生成下载文件，请在浏览器下载列表中查看。';
      downloadProgress.value = '';downloadPdfProgress.value = null;downloadDialog.value?.close();
    }
  },
  onError: (kind, error, canceled) => {
    if (kind === 'batch') batchNotice.value = canceled ? t('document.export.canceled')
      : t('document.batch.downloadFailed', {error: error instanceof Error ? error.message : String(error)});
    else {
      downloadPdfProgress.value = null;downloadProgress.value = canceled ? t('document.export.canceled') : '';
      if (!canceled) downloadError.value = error instanceof Error ? error.message : String(error);
    }
  },
  onNoticeExpired: () => {clearTaskbarToast();},
});

const {queueStatus, startBatch, removeDocument, downloadBatch} = useDocumentBatchQueue({
  config,
  isDisposed: () => disposed,
  isHydrated: () => hydrated.value,
  isQueueBusy: () => queueBusy.value,
  hasCredentialWarning: () => Boolean(credentialWarning.value),
  settingsChanged: () => settingsChanged.value,
  documentQueue,
  activeDocumentId,
  batchRunning,
  batchNotice,
  outputMode,
  downloadPdfQualityPreset,
  pendingAction,
  confirmDialog,
  settledTranslations,
  statusLabel: () => statusLabel.value,
  progress: () => progress.value,
  currentFingerprint: () => currentFingerprint.value,
  completeItem,
  taskSegments,
  compatibleTranslationSettings,
  getBatchGeneration: () => batchGeneration,
  nextBatchGeneration: () => ++batchGeneration,
  setPendingRemoval: (item) => {pendingRemoval = item;},
  selectDocument,
  startTranslation,
  releaseDocumentPreview,
  rememberOpenDocument,
  clearSelection: () => documentTasks.clearSelection(),
  exportBatch: (completed, mode, pdfPres, extra) => exportWorkflow.batch(completed, mode, pdfPres, extra as Parameters<typeof exportWorkflow.batch>[3]),
  t,
  translateLegacy,
});

const accept = getDocumentAcceptAttribute();
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
const landingSizeLimitText = computed(() => t('document.landing.sizeLimitTiered', {
  pdf: megabytes(PDF_MAX_BYTES),
  presentation: megabytes(PPTX_MAX_BYTES),
  rich: megabytes(RICH_DOCUMENT_MAX_BYTES),
  text: megabytes(DOCUMENT_MAX_BYTES),
}));
const activeFileSizeBytes = computed(() => activeTask.value?.bytes?.byteLength ?? activeTask.value?.originalFile?.size ?? 0);
const historyPayloadSkippedNotice = computed(() => {
  const item = activeTask.value;
  if (!item?.document) return '';
  if (!item.historyPayloadSkipped && activeFileSizeBytes.value <= DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES) return '';
  return t('document.landing.largeFileHistorySkip', {limit: megabytes(DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES)});
});
const largeFileNoticeMessage = computed(() => {
  const doc = parsedDocument.value;
  if (!doc) return '';
  const sizeBytes = activeFileSizeBytes.value;
  const isBinary = Boolean(doc.binary);
  const exceedsSize = isBinary ? sizeBytes >= LARGE_DOCUMENT_WARNING_BYTES : sizeBytes >= LARGE_TEXT_WARNING_BYTES;
  const exceedsSegments = activeSegments.value.length > LARGE_DOCUMENT_WARNING_SEGMENTS;
  if (!exceedsSize && !exceedsSegments) return '';
  return t('document.landing.largeFileNotice', {
    size: formatDocumentFileSize(sizeBytes),
    segments: activeSegments.value.length,
  });
});
const legacyOfficeExportNotice = computed(() => {
  const format = parsedDocument.value?.format;
  if (format !== 'doc' && format !== 'ppt' && format !== 'xls') return '';
  const target = format === 'doc' ? 'docx' : format === 'ppt' ? 'pptx' : 'xlsx';
  return t('document.landing.legacyOfficeExportNote', {target});
});
const sourceLanguageOptions = options.from;
const waitingTranslationLabel = computed(() => {
  void language.value;
  return translateLegacy('等待翻译…');
});
const localizedTargetOptions = computed(() => {
  void language.value;
  return options.to.map(item => ({value: item.value, label: translateLegacy(item.label)}));
});
function mapMultilingualLanguageOptions(
  items: readonly {value: string; label: string}[],
  language: Parameters<typeof getMultilingualTargetLanguageLabel>[2],
  keepAutoLegacy = false,
) {
  return items.map(item => ({
    value: item.value,
    label: keepAutoLegacy && item.value === 'auto'
      ? translateLegacy(item.label)
      : getMultilingualTargetLanguageLabel(item.value, item.label, language),
  }));
}
const localizedDialogSourceOptions = computed(() => mapMultilingualLanguageOptions(sourceLanguageOptions, language.value, true));
const localizedDialogTargetOptions = computed(() => mapMultilingualLanguageOptions(options.to, language.value));
const translationSettingsSummary = computed(() => {
  const label = (items: typeof options.from, value: string) => items.find(item => item.value === value)?.label || value;
  const service = serviceOptions.value.find(item => item.value === effectiveDocumentService.value)?.label || effectiveDocumentService.value;
  return `${translateLegacy(label(options.from, config.from))} → ${translateLegacy(label(options.to, config.to))} · ${service}`;
});
const landingPresetStatus = computed<'ready' | 'warning' | 'paused'>(() =>
  !config.on ? 'paused' : credentialWarning.value ? 'warning' : 'ready',
);
const landingServiceDisplay = computed(() => {
  const service = serviceOptions.value.find(item => item.value === effectiveDocumentService.value)?.label
    || unavailableDocumentServiceLabel.value
    || effectiveDocumentService.value;
  return documentUsesModel.value && selectedDocumentModel.value ? `${service} · ${selectedDocumentModel.value}` : service;
});
const landingLanguageDisplay = computed(() => {
  const fromOpt = options.from.find(item => item.value === config.from);
  const toOpt = options.to.find(item => item.value === config.to);
  const fromLabel = fromOpt ? translateLegacy(fromOpt.label) : config.from;
  const toLabel = toOpt ? translateLegacy(toOpt.label) : config.to;
  return `${fromLabel} → ${toLabel}`;
});
const landingPresetTooltip = computed(() => {
  const statusKey = landingPresetStatus.value === 'paused'
    ? 'document.landing.presetPaused'
    : landingPresetStatus.value === 'warning'
      ? 'document.landing.presetNeedsSetup'
      : 'document.landing.presetReady';
  return `${t(statusKey)} · ${landingServiceDisplay.value} · ${landingLanguageDisplay.value}`;
});
const originalDownloadSource = computed<OriginalDocumentDownloadSource | null>(() => {
  const item = activeTask.value;
  if (!item?.document) return null;
  if (item.originalFile) return {fileName: item.name, blob: item.originalFile};
  // 最近翻译恢复的是已保存原始字节；不从解析文本或 PDF 预览重新生成文件。
  return item.bytes ? {fileName: item.name, bytes: item.bytes, mimeType: item.mimeType || getDocumentMimeType(item.document.format)} : null;
});
const formatCards = [
  {code: 'PDF', label: '论文 / 资料', tone: 'coral', maxBytes: PDF_MAX_BYTES},
  {code: 'EPUB', label: '电子书', tone: 'teal', maxBytes: RICH_DOCUMENT_MAX_BYTES},
  {code: 'DOC/DOCX', label: 'Word 文档', tone: 'slate', maxBytes: RICH_DOCUMENT_MAX_BYTES},
  {code: 'PPT/PPTX', label: 'PowerPoint', tone: 'coral', maxBytes: PPTX_MAX_BYTES},
  {code: 'XLS/XLSX', label: 'Excel', tone: 'teal', maxBytes: RICH_DOCUMENT_MAX_BYTES},
  {code: 'HTML', label: '网页', tone: 'coral', maxBytes: DOCUMENT_MAX_BYTES},
  {code: 'JSON', label: '语言文件', tone: 'teal', maxBytes: DOCUMENT_MAX_BYTES},
  {code: 'CSV', label: 'CSV / TSV', tone: 'teal', maxBytes: DOCUMENT_MAX_BYTES},
  {code: 'TXT', label: '纯文本', tone: 'slate', maxBytes: DOCUMENT_MAX_BYTES},
  {code: 'MD', label: 'Markdown', tone: 'sand', maxBytes: DOCUMENT_MAX_BYTES},
  {code: 'TEX', label: 'LaTeX', tone: 'sand', maxBytes: DOCUMENT_MAX_BYTES},
  {code: 'SUB', label: '字幕 / 歌词', tone: 'violet', maxBytes: DOCUMENT_MAX_BYTES},
];
const localizedFormatCards = computed(() => {
  void language.value;
  return formatCards.map(item => ({
    code: item.code,
    tone: item.tone,
    title: `${item.code} · ${translateLegacy(item.label)} · ≤ ${megabytes(item.maxBytes)}`,
  }));
});

const serviceOptions = computed(() => filterEnabledTranslationServices(filterAvailableTranslationServices(withCompositeTranslationServiceOptions(withCustomOpenAIServiceOptions(
  options.services,
  config.customOpenAIProviders,
  config.customScriptProviders,
), config.compositeTranslationProviders)).filter((item: any) => !item.disabled).map((item: any) => ({
  ...item,
  label: translateLegacy(item.label),
  description: item.description ? translateLegacy(item.description) : item.description,
})), config.disabledTranslationServices));
const {
  effectiveDocumentService,
  unavailableDocumentServiceLabel,
  followDefaultLabel,
  documentServiceUnavailableMessage,
  documentIsCustomOpenAIProvider,
  documentUsesModel,
  documentModelOptions,
  documentDefaultModelLabel,
  selectedDocumentModelSelection,
  selectedDocumentModel,
  documentModelValue,
  documentAIContextPreference,
  documentAIContextSupported,
  documentAIContextEnabled,
  documentSupportsGlossary,
  credentialWarning,
} = useDocumentSettingsModel({
  config,
  documentFeatureDefinition,
  serviceOptions: computed(() => serviceOptions.value),
  documentAIContextOverride,
  clearRequestEvidence: () => {requestEvidence.value = null;},
  t,
  translateLegacy,
});
// 字幕的样式标签被翻译服务改写时（实体或括号写法）先还原，阅读视图才能像原文一样把它们当作样式而不是文字。
const rowForSegment = (segment: ParsedDocument['segments'][number]) => ({
  ...segment, index: segment.id, translation: isSubtitleDocument.value ? restoreSubtitleTags(segment.source, translatedSegments.value[segment.id] || '') : translatedSegments.value[segment.id] || '',
});
const pageRows = <T,>(rows: readonly T[]) => rows.slice((readerPage.value - 1) * READER_PAGE_SIZE, readerPage.value * READER_PAGE_SIZE);
const previewRows = computed(() => pageRows(activeSegments.value).map(rowForSegment));
const pdfFigureTargets = computed(() => collectPdfFigureImageTargets(parsedDocument.value));
const translatedPdfFigureCount = computed(() => Object.values(pdfFigureImages.value).filter(figure => !figure.unchanged).length);
const canTranslatePdfFigures = computed(() => Boolean(isPdfDocument.value && hydrated.value && config.on && !credentialWarning.value && !queueBusy.value && pdfFigureTargets.value.length > 0));
const hasTranslation = computed(() => (activeTask.value?.delimitedColumns
  ? countCompletedTranslations(translatedSegments.value, activeSegments.value) > 0
  : taskHasTranslation.value) || translatedPdfFigureCount.value > 0);
const completedSegments = computed(() => translating.value ? liveCompletedSegments.value
  : activeTask.value?.delimitedColumns
    ? countCompletedTranslations(translatedSegments.value, activeSegments.value)
    : taskCompletedCount.value);
const translationComplete = computed(() => Boolean(!translating.value && !needsOcr.value && activeSegments.value.length && completedSegments.value === activeSegments.value.length));
// 只有已提交译文计入分子；请求和重试不增加进度，最后一段提交后仍等任务收敛才显示 100%。
const progress = computed(() => activeSegments.value.length
  ? Math.min(translating.value || needsOcr.value ? 99 : 100, Math.floor(completedSegments.value / activeSegments.value.length * 100)) : 0);
const showTranslationProgress = computed(() => Boolean(activeSegments.value.length && !recognitionProgress.value));
const translationProgressLabel = computed(() => t('document.translationProgress.count', {
  completed: completedSegments.value, total: activeSegments.value.length, percent: progress.value,
}));
/** 默认只显示现有错误分类的短提示；完整供应商原因按需展开，重试复用工具栏唯一主按钮。 */
const translationFailureVisible = computed(() => Boolean(runState.value === 'failed' && errorMessage.value && !credentialWarning.value && !configSaveError.value));
const documentFailureSummary = (message: string): string => formatDocumentFailureSummary(message, t);
const requestEvidenceKindLabel = (kind: DocumentRequestEvidenceKind): string => formatRequestEvidenceKindLabel(kind, t);
// PDF 打开即左右对照，其他格式从翻译开始进入所选方式：译文页先显示原页，各段译文到达后逐段替换。
const canCompare = computed(() => translating.value || hasTranslation.value || (isPdfDocument.value && Boolean(parsedDocument.value?.segments.length)));
const effectivePreviewMode = computed(() => canCompare.value ? previewMode.value : 'source');
const currentFingerprint = computed(() => JSON.stringify({
  from: config.from, to: config.to, service: effectiveDocumentService.value, model: selectedDocumentModel.value,
  compositeConnection: getCompositeTranslationConfigFingerprint(config, effectiveDocumentService.value),
  glossaryIds: config.documentGlossaryIds, glossaryRevision: buildGlossaryRevision(config.glossaryLibraries, config.glossaryEnabled),
  documentAIContext: documentAIContextEnabled.value,
}));
const settingsChanged = computed(() => Boolean(taskFingerprint.value && !compatibleTranslationSettings(taskFingerprint.value, currentFingerprint.value)));
const pdfOutlineTranslationKey = computed(() => `${activeDocumentId.value ?? ''}|${taskFingerprint.value || currentFingerprint.value}|${pdfOutlineRevision.value}`);
async function translatePdfOutlineTitles(titles: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
  const document = parsedDocument.value;
  if (!config.on || !document || !titles.length || credentialWarning.value || settingsChanged.value) return [];
  return translateDocumentSegments(titles.map((source, id) => ({id, source})), {
    fileName: document.fileName,
    signal,
    ...(bypassCache.value ? {useCache: false} : {}),
    sourceLanguage: config.from,
    targetLanguage: config.to,
    serviceOverride: effectiveDocumentService.value,
    modelOverride: documentUsesModel.value ? documentModelValue.value : undefined,
    batchTranslation: documentBatchTranslation.value,
  });
}
const glossaryCopy = computed(() => getDocumentGlossaryCopy(language.value));
const glossaryDestinations = computed(() => documentGlossaryDestinations(config));
const glossaryScope = computed(() => {
  const library = glossaryDestinations.value.find(item => item.id === glossaryDestinationId.value);
  const source = library ? library.sourceLanguage : config.from === 'auto' ? 'en' : config.from;
  const target = library ? library.targetLanguage : config.to;
  const label = (code: string) => code ? getMultilingualTargetLanguageLabel(code, code, language.value) : glossaryCopy.value.anyLanguage;
  return `${label(source)} → ${label(target)}`;
});
const canExtractGlossary = computed(() => hydrated.value && config.on && documentSupportsGlossary.value
  && activeSegments.value.length > 0 && !isSubtitleDocumentFormat(parsedDocument.value?.format ?? 'txt')
  && (config.from === 'auto' || /^en(?:-|$)/iu.test(config.from)));
const canApplyGlossary = computed(() => canExtractGlossary.value && !queueBusy.value && !glossarySuggesting.value && !credentialWarning.value
  && glossaryChoices.value.some(choice => choice.selected) && glossaryChoices.value.every(choice => !choice.selected || Boolean(choice.target.trim())));
const pendingGlossaryRetranslation = computed(() => {
  const task = glossaryRetranslation.value;
  if (!task || task.document !== parsedDocument.value || task.fingerprint !== currentFingerprint.value) return null;
  const scope = columnScope.value;
  return [...task.pending].some(id => !scope || scope.has(id)) ? task : null;
});
watch(currentFingerprint, fingerprint => {
  requestEvidence.value = null;
  if (!glossarySaving.value) clearGlossaryReview();
  if (activeGlossaryRetranslation && activeGlossaryRetranslation.fingerprint !== fingerprint) pauseTranslation();
});
watch(parsedDocument, () => {
  clearGlossaryReview();
  glossaryNotice.value = '';
});
// 只调整操作层级：完成后的下载承接当前结果；任何待应用的设置（含可续译的服务/模型）都重新突出翻译。
const downloadIsPrimary = computed(() => translationComplete.value && (!taskFingerprint.value || taskFingerprint.value === currentFingerprint.value));
// 其它文档页或设置页也可切换服务。显示新服务时必须撤销旧任务，避免仍等待旧线路却让读者以为新线路卡住。
watch([effectiveDocumentService, selectedDocumentModel], () => {
  if (translating.value || batchRunning.value) pauseTranslation();
}, {flush: 'sync'});
const translationActionLabel = computed(() => settingsChanged.value ? '按新设置翻译' : translationComplete.value ? '重新翻译' : runState.value === 'failed' ? t('document.translationRecovery.retry') : hasTranslation.value || runState.value === 'paused' ? '继续翻译' : '开始翻译');
const previousTranslatedServiceLabel = computed(() => {
  const serviceId = readTranslatedServiceFromFingerprint(taskFingerprint.value);
  if (!serviceId) return '';
  const option = serviceOptions.value.find(item => item.value === serviceId);
  return option ? translateLegacy(option.label) : serviceId;
});
const translatedMetaTime = computed(() => hasTranslation.value && !translating.value
  ? formatDocumentTranslatedTime(activeTask.value?.translatedAt, language.value) : '');
const translatedMetaLabel = computed(() => translatedMetaTime.value
  ? t('document.landing.translatedAt', {time: translatedMetaTime.value}) : '');
const translatedMetaTooltip = computed(() => {
  const timestamp = activeTask.value?.translatedAt;
  if (!translatedMetaTime.value || !timestamp) return '';
  const exactTime = new Date(timestamp).toLocaleString(language.value, {year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false});
  return previousTranslatedServiceLabel.value
    ? t('document.landing.translatedWithServiceAt', {service: previousTranslatedServiceLabel.value, time: exactTime})
    : t('document.landing.translatedAt', {time: exactTime});
});
const settingsChangedTooltip = computed(() => previousTranslatedServiceLabel.value
  ? t('document.landing.settingsChangedWithServiceHint', {service: previousTranslatedServiceLabel.value})
  : t('document.landing.settingsChangedHint'));
const landingReadyFormatLabel = computed(() => {
  const format = parsedDocument.value?.format;
  return !format ? '' : format === 'markdown' ? 'MD' : format.toUpperCase();
});
const landingReadyFormatTone = computed(() => getDocumentFormatTone(parsedDocument.value?.format ?? 'txt'));
const landingReadyMetaLine = computed(() => {
  const doc = parsedDocument.value;
  if (!doc) return '';
  const size = formatDocumentFileSize(activeTask.value?.bytes?.byteLength ?? activeTask.value?.originalFile?.size ?? 0);
  const host = extractDocumentSourceHost(activeTask.value?.sourceUrl);
  const structure = needsOcr.value
    ? t('document.pdfReading.scanned')
    : doc.binary?.kind === 'pdf'
      ? t('document.landing.readyPagesSegments', {pages: doc.binary.pages.length, segments: activeSegments.value.length})
      : t('document.landing.readySegments', {segments: activeSegments.value.length});
  return [structure, size, host].filter(Boolean).join(' · ');
});
/**
 * 整篇译完、译文却几乎都和原文一样：多半是文档本来就是目标语言。状态里直接说明，读者不必对着没有变化的页面猜原因。
 * 片段太少时不下这个判断（专名、数字本来就会原样返回）。
 */
const sameAsSource = computed(() => {
  const segments = activeSegments.value;
  if (translating.value || segments.length < 5 || !translationComplete.value) return false;
  const unchanged = segments.filter(segment => !hasDistinctTranslation(segment.source, translatedSegments.value[segment.id])).length;
  return unchanged >= segments.length * 0.9;
});
const statusLabel = computed(() => translating.value ? recognitionProgress.value || (pdfFigureProgress.value ? t('document.pdfFigures.progress', pdfFigureProgress.value) : runState.value === 'failed' ? t('document.translationProgress.collectingAfterFailure') : retryWaiting.value ? t('document.translationProgress.waitingRetry') : completedSegments.value === activeSegments.value.length ? t('document.translationProgress.finishing') : '正在翻译') : pdfFigureProgress.value ? t('document.pdfFigures.progress', pdfFigureProgress.value) : runState.value === 'paused' ? '已暂停' : runState.value === 'failed' ? '翻译中断' : needsOcr.value ? t('document.pdfReading.scanned') : isPdfDocument.value && !activeSegments.value.length ? t('document.pdfReading.selectableSource') : translationComplete.value ? (sameAsSource.value ? '译文与原文相同，可换目标语言' : '翻译完成') : hasTranslation.value ? '部分完成' : '准备就绪');
const hasUnsavedWork = computed(() => translating.value || batchRunning.value || openingFile.value || editRevision.value > downloadedRevision.value
  || documentQueue.value.some(item => item.id !== activeDocumentId.value && item.revision > item.downloaded));
const isPdfDocument = computed(() => parsedDocument.value?.binary?.kind === 'pdf');
const readerDescriptor = computed(() => resolveDocumentReaderDescriptor(parsedDocument.value));
const pdfPageCount = computed(() => parsedDocument.value?.binary?.kind === 'pdf' ? parsedDocument.value.binary.pages.length : 0);
const pdfScopeOptions = computed(() => [
  {value: 'all', label: wsText('pdf.scope.all')},
  {value: 'current', label: wsText('pdf.scope.current', {page: pdfPage.value})},
  {value: 'range', label: wsText('pdf.scope.range')},
]);
// 仅在对应范围模式启用时读取页码或输入，避免默认“全部页面”下滚动翻页触发无用重算与大数组分配。
const pdfTranslationScope = computed(() => resolvePdfTranslationScope(
  parsedDocument.value,
  pdfScopeMode.value,
  pdfScopeMode.value === 'current' ? pdfPage.value : 1,
  pdfScopeMode.value === 'range' ? pdfScopeRangeInput.value : '',
));
const downloadPdfPresetOptions = computed(() => PDF_EXPORT_PRESETS.map(preset => ({
  value: preset.id,
  label: wsText(preset.labelKey),
})));
const downloadPdfPresetHint = computed(() => {
  const descriptor = PDF_EXPORT_PRESETS.find(item => item.id === downloadPdfQualityPreset.value) ?? PDF_EXPORT_PRESETS[1];
  return wsText(descriptor.hintKey);
});
const downloadPdfExportOptions = computed(() => buildPdfExportExtraOptions({
  preset: downloadPdfQualityPreset.value,
  pageRangeInput: downloadPdfPageRange.value,
  totalPages: pdfPageCount.value,
  includeAnnotations: downloadPdfIncludeAnnotations.value,
  annotationCount: activeTask.value?.pdfAnnotations?.length ?? 0,
}));
const effectiveDownloadPdfPresentation = computed<PdfReadingPresentation>(() =>
  downloadOpen.value ? downloadPdfPresentation.value : (downloadPdfPresentationOverride.value ?? pdfPresentation.value),
);
const currentPdfPageOcrEligible = computed(() => {
  if (parsedDocument.value?.binary?.kind !== 'pdf') return false;
  return isPdfPageOcrEligible(parsedDocument.value.binary.pages[pdfPage.value - 1]);
});
const translateSplitMenu = computed(() => deriveTranslateSplitMenuState({
  translating: translating.value,
  hasTranslatableContent: activeSegments.value.length > 0 || needsOcr.value,
  hasTranslation: hasTranslation.value,
  translationComplete: translationComplete.value,
  runState: runState.value,
  isPdf: isPdfDocument.value,
  pdfPageCount: pdfPageCount.value,
  needsOcr: needsOcr.value,
  currentPageOcrEligible: currentPdfPageOcrEligible.value,
}));
const downloadSplitMenu = computed(() => deriveDownloadSplitMenuState({
  hasTranslation: hasTranslation.value,
  hasOriginalSource: Boolean(originalDownloadSource.value),
  queueBusy: queueBusy.value,
  preparingDownload: preparingDownload.value,
  isPdf: isPdfDocument.value,
  exportOptionsValid: downloadPdfExportOptions.value.valid,
}));
watch(translating, active => {if (active) closeActionMenus();});
const isEpubDocument = computed(() => parsedDocument.value?.binary?.kind === 'epub');
const isDocxDocument = computed(() => parsedDocument.value?.binary?.kind === 'docx' || parsedDocument.value?.binary?.kind === 'doc');
const isXlsxDocument = computed(() => parsedDocument.value?.binary?.kind === 'xlsx' || parsedDocument.value?.binary?.kind === 'xls');
const isPptxDocument = computed(() => parsedDocument.value?.binary?.kind === 'pptx' || parsedDocument.value?.binary?.kind === 'ppt');
const isSubtitleDocument = computed(() => isSubtitleDocumentFormat(parsedDocument.value?.format));
const isJsonDocument = computed(() => parsedDocument.value?.format === 'json');
const isRichDocument = computed(() => isRichDocumentFormat(parsedDocument.value?.format));
const articleSourceUrl = computed(() => parsedDocument.value?.format === 'html'
  ? normalizeWebArticleUrl(activeTask.value?.sourceUrl) : null);
const documentHeading = computed(() => {
  const name = parsedDocument.value?.fileName || '';
  return articleSourceUrl.value ? name.replace(/\.html$/u, '') : name;
});
const {
  epubChapters,
  currentEpubChapter,
  epubNestedToc,
  epubResolvedHtml,
  isEpubAssetPending,
  getPendingEpubFragment,
  setPendingEpubFragment,
  clearPendingEpubFragment,
  getPendingRichLocateSegmentId,
  setPendingRichLocateSegmentId,
  clearPendingRichLocateSegmentId,
  revokeEpubAssets,
  stepEpubChapter,
} = useDocumentEpubAssets({
  parsedDocument,
  epubChapterIndex,
  isDisposed: () => disposed,
  onChapterChangedStopReadAlong: () => {stopReadAlong();},
  scrollRichFragment: (fragment) => scrollRichFragment(fragment),
  scrollRichSegment: (segmentId) => scrollRichSegment(segmentId),
});

const {
  richFrame,
  richFrameHtml,
  activeRichHeadingIndex,
  richPreviewDocument,
  richPaginated,
  pendingRichSegmentIds,
  getLoadedRichDocument,
  scrollRichFragment,
  scrollRichSegment,
  buildRichPreview,
  scheduleRichPreview,
  handleRichFrameLoad,
  resetRichFrameState,
  dispose: disposeRichPreview,
} = useDocumentRichPreview({
  parsedDocument,
  activeTask,
  translatedSegments,
  settledTranslations,
  translating,
  isRichDocument: computed(() => isRichDocument.value),
  isEpubDocument: computed(() => isEpubDocument.value),
  currentEpubChapter: computed(() => currentEpubChapter.value),
  epubChapters: computed(() => epubChapters.value),
  epubChapterIndex,
  epubResolvedHtml,
  isEpubAssetPending,
  getPendingEpubFragment,
  clearPendingEpubFragment,
  setPendingEpubFragment,
  getPendingRichLocateSegmentId,
  clearPendingRichLocateSegmentId,
  readerPage,
  effectivePreviewMode: computed(() => effectivePreviewMode.value),
  richBilingualLayout,
  richReadingTheme,
  richFontFamily,
  isDark: computed(() => isDark.value),
  articleSourceUrl: computed(() => articleSourceUrl.value),
  richOutline,
  downloadNotice,
  history,
  applyRichReaderZoom: () => applyRichReaderZoom(),
  bindReaderZoomGestures: () => bindReaderZoomGestures(),
  syncRichReadAlongSafePadding: (frameDoc) => syncRichReadAlongSafePadding(frameDoc),
  onFrameAttachReadAlong: (frameDoc) => {if (readAlongOpen.value) syncRichReadAlongSafePadding(frameDoc);},
  translateLegacy,
});
const {
  applyRichReaderZoom,
  clearReaderZoomGestures,
  resetReaderZoom,
  stepReaderZoom,
  bindReaderZoomGestures,
  focusNativeReader,
} = useDocumentReaderZoom({
  parsedDocument,
  isPdfDocument: computed(() => isPdfDocument.value),
  isRichDocument: computed(() => isRichDocument.value),
  readerTab,
  readerScale,
  readingContent,
  richFrame,
  getLoadedRichDocument,
});
watch([parsedDocument, readerTab], ([document], [previousDocument]) => {
  clearReaderZoomGestures();
  if (document !== previousDocument) {
    readerScale.value = 1;
    resetRichFrameState();
  }
  void nextTick().then(() => bindReaderZoomGestures());
}, {flush: 'sync'});
// 只有带目录的文档才有“目录”页；其余文档始终显示文件页，避免停在不存在的页签上。
/** Word 文档的多级目录取自标题样式与大纲层级；翻译停下后显示它们的译文。 */
const docxOutline = computed<RichOutlineItem[]>(() => {
  const document = parsedDocument.value;
  if (document?.binary?.kind !== 'docx' && document?.binary?.kind !== 'doc') return [];
  return buildDocxOutline(document.binary.parts, document.segments, settledTranslations.value).map(item => ({
    index: item.segmentIndex,
    level: item.level,
    source: item.source,
    translation: item.translation,
  }));
});
const documentOutline = computed(() => isDocxDocument.value ? docxOutline.value : richOutline.value);
/** 跳到目录项：富文本预览滚动到对应标题；Word 先切到标题所在的部分和分页，再滚动到该段落。 */
async function jumpOutline(item: RichOutlineItem): Promise<void> {
  if (!isDocxDocument.value) {scrollRichOutline(richFrame.value, item.index); return;}
  const partIndex = docxParts.value.findIndex(part => part.paragraphSegments.some(paragraph => paragraph.segmentIndex === item.index));
  if (partIndex < 0) return;
  docxPartIndex.value = partIndex;
  await nextTick();
  readerPage.value = findDocxBlockPage(currentDocxAllBlocks.value, item.index, READER_PAGE_SIZE);
  await nextTick();
  window.document.querySelector?.(`.docx-paragraph[data-segment="${item.index}"]`)?.scrollIntoView({block: 'start', behavior: 'smooth'});
}
/** PDF 里还有没识别的扫描页（整份扫描件，或文字 PDF 里夹着的扫描页）：开始翻译时先识别文字。空白页不触发识别。 */
const needsOcr = computed(() => hasPdfPagesNeedingOcr(parsedDocument.value));
// 原文模型只在导入、恢复或识别后更换；译文和阅读控件更新不重新扫描，也不推断缺失字符的含义。
const pdfSourceCharacterWarning = computed(() => {
  const document = parsedDocument.value;
  if (document?.binary?.kind !== 'pdf') return false;
  const anomalous = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
  return document.binary.pages.some(page => page.blocks.some(block => anomalous.test(block.source ?? '')))
    || document.segments.some(segment => anomalous.test(segment.source));
});
const pdfOcrReviewPages = computed(() => parsedDocument.value?.binary?.kind === 'pdf'
  ? parsedDocument.value.binary.pages.filter(page => page.ocrReviewRegions?.length).map(page => page.pageNumber) : []);
async function reviewPdfOcrSource() {
  const document = parsedDocument.value, page = pdfOcrReviewPages.value[0];
  if (!page) return;
  readerTab.value = 'read'; previewMode.value = 'source';
  await nextTick();
  if (parsedDocument.value !== document) return;
  await materialPdfReader.value?.resumePage?.(page);
}
const jsonOutlineEntries = computed(() => isJsonDocument.value && parsedDocument.value && typeof buildJsonOutline === 'function'
  ? buildJsonOutline(parsedDocument.value, settledTranslations.value, READER_PAGE_SIZE) : []);
const subtitleTimelineBuckets = computed(() => isSubtitleDocument.value && parsedDocument.value && typeof buildSubtitleTimelineOutline === 'function'
  ? buildSubtitleTimelineOutline(activeSegments.value, settledTranslations.value, {pageSize: READER_PAGE_SIZE}) : []);
const outlineHasLanguageToggle = computed(() => isRichDocument.value || isDocxDocument.value);

const outlineRows = computed<DocumentOutlineRow[]>(() => buildDocumentOutlineRows({
  isJsonDocument: isJsonDocument.value,
  isSubtitleDocument: isSubtitleDocument.value,
  isEpubDocument: isEpubDocument.value,
  isDocxDocument: isDocxDocument.value,
  translating: translating.value,
  readerPage: readerPage.value,
  epubChapterIndex: epubChapterIndex.value,
  activeRichHeadingIndex: activeRichHeadingIndex.value,
  richOutlineLanguage: richOutlineLanguage.value,
  documentOutline: documentOutline.value,
  jsonOutlineEntries: jsonOutlineEntries.value,
  subtitleTimelineBuckets: subtitleTimelineBuckets.value,
  epubChapters: epubChapters.value,
  epubNestedToc: epubNestedToc.value,
  parsedDocument: parsedDocument.value,
  settledTranslations: settledTranslations.value,
}));

function expandJsonAncestorsForSegment(segmentId: number): void {
  const entries = parsedDocument.value?.jsonEntries;
  const entry = entries?.find(item => item.segmentIndex === segmentId) ?? entries?.[segmentId];
  if (!entry?.path) return;
  const next = new Set(jsonExpandedPaths.value);
  next.add('$');
  for (let depth = 1; depth < entry.path.length; depth += 1) {
    next.add(formatJsonPath(entry.path.slice(0, depth)));
  }
  jsonExpandedPaths.value = next;
  const targetIndex = jsonTreeNodes.value.findIndex(node => node.segmentId === segmentId);
  if (targetIndex >= jsonTreeVisibleLimit.value) jsonTreeVisibleLimit.value = targetIndex + 50;
}

async function activateOutlineRow(row: DocumentOutlineRow): Promise<void> {
  if (window.matchMedia('(max-width: 760px)').matches) sidebarOpen.value = false;
  if (row.item) {
    await jumpOutline(row.item);
    return;
  }
  if (row.chapter !== undefined) {
    if (row.chapter === epubChapterIndex.value) {
      if (row.fragment) scrollRichFragment(row.fragment);
    } else {
      setPendingEpubFragment(row.fragment || '');
      epubChapterIndex.value = row.chapter;
    }
    return;
  }
  if (row.page !== undefined) {
    if (isJsonDocument.value && jsonViewMode.value === 'tree' && row.segmentId !== undefined) {
      expandJsonAncestorsForSegment(row.segmentId);
    } else {
      readerPage.value = row.page;
    }
    await nextTick();
    if (row.segmentId !== undefined) {
      window.document.querySelector?.(`[data-segment="${row.segmentId}"]`)?.scrollIntoView?.({block: 'start', behavior: 'smooth'});
    }
  }
}

const hasOutline = computed(() => isPdfDocument.value || outlineRows.value.length > 0);
const activeSidebarTab = computed(() => hasOutline.value ? sidebarTab.value : 'files');

const docxParts = computed(() => parsedDocument.value?.binary?.kind === 'docx' || parsedDocument.value?.binary?.kind === 'doc'
  ? parsedDocument.value.binary.parts
  : []);
const currentDocxPart = computed(() => docxParts.value[docxPartIndex.value]);
const currentDocxPartMeta = shallowRef<DocxPartMetadata | null>(null);
let docxMetaGeneration = 0;
watch([parsedDocument, currentDocxPart], ([doc, part]) => {
  const generation = ++docxMetaGeneration;
  currentDocxPartMeta.value = null;
  if (!doc || doc.binary?.kind !== 'docx' || !part || typeof loadDocxPartMetadata !== 'function') return;
  void loadDocxPartMetadata(doc.binary.bytes, part.path).then(meta => {
    if (generation !== docxMetaGeneration || disposed || parsedDocument.value !== doc || currentDocxPart.value !== part) return;
    currentDocxPartMeta.value = meta;
  }).catch(() => {});
}, {immediate: true});
// 仅按结构与元数据构建一次全量 DOCX 块；流式译文更新只在 paginateDocxBlocks 对当前可见页增量叠加译文 runs。
const currentDocxAllBlocks = computed(() => isDocxDocument.value && readerTab.value === 'read' && parsedDocument.value && currentDocxPart.value && typeof buildDocxRichBlocks === 'function'
  ? buildDocxRichBlocks(currentDocxPart.value, parsedDocument.value.segments, EMPTY_TRANSLATIONS, currentDocxPartMeta.value ?? undefined) : []);
const currentDocxPaginated = computed(() => typeof paginateDocxBlocks === 'function'
  ? paginateDocxBlocks(currentDocxAllBlocks.value, readerPage.value, READER_PAGE_SIZE, translatedSegments.value)
  : {page: 1, pageSize: READER_PAGE_SIZE, totalPages: 1, totalBlocks: 0, blocks: [], pageRanges: []});
const docxParagraphShowsSource = (paragraph: DocxRichParagraph) => effectivePreviewMode.value !== 'translated' || Boolean(paragraph.translationText && !paragraph.hasDistinctTranslation);
const docxParagraphShowsTranslation = (paragraph: DocxRichParagraph) => effectivePreviewMode.value !== 'source' && (!paragraph.translationText || paragraph.hasDistinctTranslation);
const DocxRunList = defineComponent({
  name: 'DocxRunList',
  props: {
    runs: {type: Array as PropType<readonly DocxInlineRun[]>, required: true},
  },
  setup(props) {
    return () => props.runs.map((run, index) => {
      if (run.href) {
        const external = !run.href.startsWith('#');
        return h('a', {
          key: index,
          class: ['docx-inline-link', docxRunClasses(run)],
          href: run.href,
          target: external ? '_blank' : undefined,
          rel: external ? 'noopener noreferrer' : undefined,
        }, run.text);
      }
      if (run.code) return h('code', {key: index, class: ['docx-inline-code', docxRunClasses(run)]}, run.text);
      if (run.bold) return h('strong', {key: index, class: docxRunClasses(run)}, run.text);
      if (run.italic) return h('em', {key: index, class: docxRunClasses(run)}, run.text);
      if (run.underline) return h('u', {key: index, class: docxRunClasses(run)}, run.text);
      if (run.strike) return h('s', {key: index, class: docxRunClasses(run)}, run.text);
      return run.text;
    });
  },
});

// 仅按文档与选列构建静态表格结构；流式译文只在当前可见页（50 行）上叠加，避免大 CSV 每批翻译重建整表。
const delimitedGrid = computed(() => parsedDocument.value?.delimitedColumns && delimitedViewMode.value === 'grid' && readerTab.value === 'read' && typeof buildDelimitedGrid === 'function'
  ? buildDelimitedGrid(parsedDocument.value, EMPTY_TRANSLATIONS, {selectedColumns: selectedDelimitedColumns.value}) : null);
const delimitedPaginated = computed(() => delimitedGrid.value && typeof paginateDelimitedRows === 'function'
  ? paginateDelimitedRows(delimitedGrid.value, readerPage.value, DELIMITED_PAGE_SIZE, translatedSegments.value) : null);
const delimitedVisibleRows = computed(() => {
  const grid = delimitedGrid.value, paged = delimitedPaginated.value;
  if (!grid || !paged) return [];
  const header = paged.headerRow ?? grid.headerRow;
  return paged.page === 1 && header ? [header, ...paged.rows] : paged.rows;
});
function delimitedCellShowsSource(cell: DelimitedGridCell): boolean {
  return effectivePreviewMode.value !== 'translated' || Boolean(cell.translation && !hasDistinctTranslation(cell.raw, cell.translation));
}
function delimitedCellShowsTranslation(cell: DelimitedGridCell): boolean {
  return effectivePreviewMode.value !== 'source' && (!cell.translation || hasDistinctTranslation(cell.raw, cell.translation));
}
function toggleDelimitedColumn(columnIndex: number): void {
  const current = selectedDelimitedColumns.value;
  if (current.includes(columnIndex)) {
    if (current.length <= 1) return;
    updateDelimitedColumns(current.filter(index => index !== columnIndex));
  } else {
    updateDelimitedColumns([...current, columnIndex]);
  }
}

const jsonGrouped = computed(() => isJsonDocument.value && jsonViewMode.value === 'table' && readerTab.value === 'read' && parsedDocument.value
  ? buildJsonGroupedRows(parsedDocument.value, translatedSegments.value, readerPage.value, READER_PAGE_SIZE) : null);
const jsonTreeNodes = computed(() => isJsonDocument.value && jsonViewMode.value === 'tree' && readerTab.value === 'read' && parsedDocument.value
  ? buildJsonTreeNodes(parsedDocument.value, translatedSegments.value, jsonExpandedPaths.value, {maxNodes: jsonTreeVisibleLimit.value + 1}) : []);
const visibleJsonTreeNodes = computed(() => jsonTreeNodes.value.slice(0, jsonTreeVisibleLimit.value));
function toggleJsonTreePath(path: string): void {
  const next = new Set(jsonExpandedPaths.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  jsonExpandedPaths.value = next;
}
watch(parsedDocument, document => {
  jsonTreeVisibleLimit.value = 200;
  jsonExpandedPaths.value = buildInitialJsonExpandedPaths(document);
}, {immediate: true});

const subtitleMetadata = computed(() => isSubtitleDocument.value && parsedDocument.value
  ? extractSubtitleMetadata(parsedDocument.value) : null);
const subtitleLrcMeta = computed(() => {
  const lrc = subtitleMetadata.value?.lrc;
  return lrc && (lrc.title || lrc.artist || lrc.album) ? lrc : null;
});
const subtitleRows = computed(() => previewRows.value);
const subtitleDisplayRows = computed(() => buildSubtitleDisplayRows(
  subtitleRows.value,
  parsedDocument.value?.format,
  subtitleMetadata.value?.cues,
  effectivePreviewMode.value,
  readerText,
));

function editSegmentInProofread(segmentId: number): void {
  editorFocusSegmentId.value = segmentId;
  readerTab.value = 'edit';
}

const locateSegmentInReader = useDocumentLocateSegment({
  readerPageSize: READER_PAGE_SIZE,
  richPreviewPageSize: RICH_PREVIEW_PAGE_SIZE,
  delimitedPageSize: DELIMITED_PAGE_SIZE,
  parsedDocument,
  readerTab,
  readerPage,
  isPdfDocument: computed(() => isPdfDocument.value),
  isEpubDocument: computed(() => isEpubDocument.value),
  isRichDocument: computed(() => isRichDocument.value),
  isDocxDocument: computed(() => isDocxDocument.value),
  isXlsxDocument: computed(() => isXlsxDocument.value),
  isJsonDocument: computed(() => isJsonDocument.value),
  richPaginated,
  epubChapters: computed(() => epubChapters.value),
  epubChapterIndex,
  docxParts: computed(() => docxParts.value),
  docxPartIndex,
  xlsxSheets: computed(() => xlsxSheets.value),
  xlsxSheetIndex,
  delimitedViewMode,
  jsonViewMode,
  getDelimitedGridRows: () => delimitedGrid.value?.rows,
  getCurrentDocxAllBlocks: () => currentDocxAllBlocks.value,
  getActiveSegments: () => activeSegments.value,
  resumePdfLocation: async (segmentId) => typeof materialPdfReader.value?.resumeLocation === 'function' ? materialPdfReader.value.resumeLocation(segmentId) : false,
  resumePdfPage: async (pageNumber) => {await materialPdfReader.value?.resumePage?.(pageNumber);},
  scrollRichSegment,
  setPendingRichLocateSegmentId,
  expandJsonAncestorsForSegment,
  clearEditorFocus: () => {editorFocusSegmentId.value = null;},
});

const xlsxSheets = computed(() => parsedDocument.value?.binary?.kind === 'xlsx' || parsedDocument.value?.binary?.kind === 'xls'
  ? parsedDocument.value.binary.sheets
  : []);
const currentXlsxSheet = computed(() => xlsxSheets.value[xlsxSheetIndex.value]);
const currentXlsxRows = computed(() => {
  const document = parsedDocument.value;
  const sheet = currentXlsxSheet.value;
  if (!document || !sheet) return [];
  return pageRows(sheet.cellSegments).map(({cellRef, segmentIndex}) => {
    const segment = document.segments[segmentIndex];
    return {
      index: segmentIndex,
      cellRef,
      source: segment?.source || '',
      translation: translatedSegments.value[segmentIndex] || '',
    };
  });
});

const emptyReaderHint = computed(() => isPdfDocument.value ? t(parsedDocument.value?.segments.length ? 'document.pdfReading.startHint' : 'document.pdfReading.selectableSource') : getDocumentEmptyReaderHint(parsedDocument.value));
const readerPageCount = computed(() => {
  if (isPdfDocument.value) return 1;
  if (isRichDocument.value) {
    return richPaginated.value ? Math.max(1, Math.ceil((parsedDocument.value?.segments.length ?? 0) / RICH_PREVIEW_PAGE_SIZE)) : 1;
  }
  if (isDocxDocument.value) return currentDocxPaginated.value.totalPages;
  if (isXlsxDocument.value) return Math.max(1, Math.ceil((currentXlsxSheet.value?.cellSegments.length || 0) / READER_PAGE_SIZE));
  if (parsedDocument.value?.delimitedColumns && delimitedViewMode.value === 'grid') return delimitedPaginated.value?.totalPages ?? 1;
  if (isJsonDocument.value && jsonViewMode.value === 'tree') return 1;
  return Math.max(1, Math.ceil(activeSegments.value.length / READER_PAGE_SIZE));
});
watch(readerPageCount, count => {
  if (readerPage.value > count) readerPage.value = count;
});

const {readingPriorityKey, prioritizeReadingPosition} = useDocumentReadingPriority({
  readerPageSize: READER_PAGE_SIZE,
  parsedDocument,
  pdfPage,
  readerPage,
  isRichDocument: computed(() => isRichDocument.value),
  richFrame,
  getCurrentEpubChapter: () => currentEpubChapter.value,
  getCurrentDocxPart: () => currentDocxPart.value,
  getCurrentXlsxSheet: () => currentXlsxSheet.value,
  getActiveSegments: () => activeSegments.value,
});

function releaseDocumentPreview(document: ParsedDocument | null): void {
  if (document?.binary?.kind === 'pdf') releasePdfDocument(document.binary.bytes);
}

function saveDownloadBlob(blob: Blob, fileName: string): void {
  exportWorkflow.saveBlob(blob, fileName);
}

function readerText(value: string): string {
  return formatDocumentReaderText(parsedDocument.value?.format, value);
}

function applyTheme(): void {
  systemDark.value = colorSchemeMedia.matches;
}

function handleDropZoneClick(event: MouseEvent): void {
  if (queueBusy.value) return;
  const target = event.target as HTMLElement | null;
  if (target?.closest?.('button, a, input, label')) return;
  openFilePicker();
}

const configEditor = useConfigEditor({
  copySnapshot: value => JSON.parse(JSON.stringify(value)) as Config,
  readDraft: () => config,
  writeDraft: snapshot => {
    Object.assign(config, snapshot);
    if (!config.on && (translating.value || batchRunning.value)) pauseTranslation();
  },
  // 同一轮模型选择保留 documentModel/documentCustomModel 的原子 patch，
  // 独立模型映射继续基于最新运行时配置合并，不能覆盖其他服务的修改。
  saveDraft: (value, previous) => {
    const patch = buildDocumentConfigPatch(value, previous, runtimeConfig);
    return Object.keys(patch).length === 0 ? Promise.resolve()
      : requestConfigPatch(patch, browser.runtime.sendMessage.bind(browser.runtime));
  },
  subscribe: subscribeConfig,
  ready: configReady,
  readAuthority: () => runtimeConfig,
  flush: 'post',
  onEdited: () => {},
  onSaved: () => {configSaveError.value = '';},
  onSaveError: () => {configSaveError.value = '设置未能保存，请重新调整后再试。';},
  onReady: () => {hydrated.value = true;},
  onReadyError: () => {configSaveError.value = t('document.config.loadFailed');},
});

// 翻译期间不订阅整份数组，仅在非翻译态且译文引用或修订号变化时同步，避免每次无效响应式评估都浅拷贝整表。
watch([translating, translatedSegments, editRevision], ([isTranslating]) => {
  if (isTranslating) return;
  settledTranslations.value = [...translatedSegments.value];
});
watch([docxPartIndex, xlsxSheetIndex], () => { readerPage.value = 1; });

function openFilePicker(): void {
  fileInput.value?.click();
}

async function loadSample(sample: typeof DOCUMENT_QUICK_SAMPLES[number]): Promise<void> {
  await loadFiles([new File([sample.content], sample.name, {type: 'text/plain;charset=utf-8'})], undefined, !inWorkspace.value);
}

function showError(message: string): void {
  errorMessage.value = message;

}

async function loadFiles(files: File[], sourceUrl?: string, confirmOnLanding = false): Promise<void> {
  if (disposed || queueBusy.value || !files.length) return;
  pendingLandingConfirmation = confirmOnLanding;
  const remaining: File[] = [];
  for (const file of files) {
    if (/\.(?:html|htm)$/iu.test(file.name)) {
      try {
        const text = await file.text();
        if (disposed) return;
        if (text.includes(BILINGUAL_ARCHIVE_MANIFEST_MIME)) {
          const restored = restoreDocumentFromBilingualArchive(text, file.name);
          if (restored) {
            const task = {
              ...createDocumentTaskState(),
              id: ++nextDocumentId,
              name: restored.document.fileName,
              sourceUrl: restored.manifest.sourceUrl ?? sourceUrl,
              document: markRaw(restored.document),
              originalFile: markRaw(file),
              translations: [...restored.translations],
            };
            documentQueue.value.push(task);
            activateDocument(documentQueue.value[documentQueue.value.length - 1]);
            const translatedCount = restored.translations.filter(Boolean).length;
            downloadNotice.value = restored.highlights.length > 0
              ? t('bilingualArchive.importRestoredWithNotes', {
                segments: restored.document.segments.length,
                translated: translatedCount,
                notes: restored.highlights.length,
              })
              : t('bilingualArchive.importRestored', {
                segments: restored.document.segments.length,
                translated: translatedCount,
              });
            continue;
          }
        }
      } catch {
        // 非双语归档或读取失败时交由常规导入管线处理。
      }
    }
    remaining.push(file);
  }
  if (remaining.length) await importWorkflow.loadFiles(remaining, sourceUrl);
}

function cancelImport(): void {pendingLandingConfirmation = false; importWorkflow.cancel();}

async function openOnlinePdf(confirmOnLanding = !inWorkspace.value): Promise<void> {
  if (disposed || queueBusy.value) return;
  pendingLandingConfirmation = confirmOnLanding;
  await importWorkflow.openOnlinePdf(onlinePdfUrl.value);
}

function handleFileInput(event: Event): void {
  const input = event.target as HTMLInputElement;
  void loadFiles(Array.from(input.files || []), undefined, !inWorkspace.value);
  input.value = '';
}

function handleDrop(event: DragEvent): void {
  isDragging.value = false;
  void loadFiles(Array.from(event.dataTransfer?.files || []), undefined, !inWorkspace.value);
}

function confirmEnterReader(): void {
  awaitingImportConfirmation.value = false;
  const item = activeTask.value;
  if (item) rememberOpenDocument(item.historyReadUnavailable || item.historyConflict || item.historyPayloadSkipped ? null : item.historyId);
}

async function confirmStartTranslation(): Promise<void> {
  confirmEnterReader();
  await nextTick();
  requestTranslation();
}

function cancelLandingConfirmation(): void {
  pendingLandingConfirmation = false;
  awaitingImportConfirmation.value = false;
  rememberOpenDocument(null);
  resetDocument();
}

function resetDocument(): void {
  pendingLandingConfirmation = false;
  awaitingImportConfirmation.value = false;
  pdfScopeMode.value = 'all';
  pdfScopeRangeInput.value = '';
  downloadPdfPageRange.value = '';
  downloadPdfPresentationOverride.value = null;
  closeActionMenus();
  const hadDocument = Boolean(parsedDocument.value);
  closeReadAlongBar();
  clearPendingEpubFragment();
  clearPendingRichLocateSegmentId();
  discardPendingTranslationBatch();
  resetRichFrameState();
  revokeEpubAssets();
  persistHistory();
  documentAIContextOverride.value = null;
  requestEvidence.value = null;
  recognitionProgress.value = '';
  cancelImport();
  releaseDocumentPreview(parsedDocument.value);
  documentQueue.value.forEach(item => releaseDocumentPreview(item.document));
  exportWorkflow.reset();
  recognitionWorkflow.cancel();
  pdfFigureWorkflow.cancel();
  clearPdfFigureUiState();
  clearConfirmation();
  configEditor.invalidateFeedback();
  cancelingDownload.value = false;
  downloadProgress.value = '';
  downloadPdfProgress.value = null;
  downloadDialog.value?.close();
  documentSettingsDialog.value?.close();
  downloadOpen.value = false;
  batchGeneration += 1;
  batchRunning.value = false;
  documentTasks.clear();
  batchNotice.value = '';
  translationRequestId += 1;
  abortController?.abort();
  abortController = null;
  translating.value = false;
  settledTranslations.value = [];
  clearTaskbarToast();
  originalDownloadError.value = '';
  openingFile.value = false;
  preparingDownload.value = false;
  epubChapterIndex.value = 0;
  docxPartIndex.value = 0;
  xlsxSheetIndex.value = 0;
  if (hadDocument && historyAvailable && !disposed) void refreshHistory();
}

function changeDocument(): void {
  documentSettingsDialog.value?.close();
  requestReset();
}

function openDocumentSettings(): void {
  closeActionMenus();
  if (parsedDocument.value) documentSettingsDialog.value?.showModal();
}

function selectPdfScopeFromMenu(mode: 'all' | 'current'): void {
  pdfScopeMode.value = mode;
  if (mode === 'all') pdfScopeRangeInput.value = '';
  closeActionMenus();
}

function openPdfScopeSettings(): void {
  closeActionMenus();
  pdfScopeMode.value = 'range';
  openDocumentSettings();
  void nextTick(() => {
    documentSettingsDialog.value?.querySelector?.<HTMLInputElement>('[data-testid="pdf-scope-range-input"]')?.focus();
  });
}

function resumeFromTranslateMenu(): void {
  closeActionMenus();
  if (!config.on || !hydrated.value || queueBusy.value || Boolean(credentialWarning.value) || !(activeSegments.value.length || needsOcr.value)) return;
  void startTranslation(false);
}

function retranslateEntireDocument(): void {
  closeActionMenus();
  if (!config.on || !hydrated.value || queueBusy.value || Boolean(credentialWarning.value) || !(activeSegments.value.length || needsOcr.value)) return;
  if (isPdfDocument.value) {
    pdfScopeMode.value = 'all';
    pdfScopeRangeInput.value = '';
  }
  void startTranslation(true);
}

function openLandingSettings(): void {
  landingSettingsOpen.value = true;
  documentSettingsDialog.value?.showModal();
}

function handleSettingsDialogClose(): void {
  landingSettingsOpen.value = false;
  clearGlossaryReview();
}

function translateFromSettings(): void {
  documentSettingsDialog.value?.close();
  requestTranslation();
}

const {
  glossaryRetranslation,
  glossaryReviewOpen,
  glossarySaving,
  glossarySuggesting,
  glossaryReviewError,
  glossaryNotice,
  glossaryDestinationId,
  glossaryChoices,
  clearGlossaryReview,
  returnFromGlossaryReview,
  extractGlossaryCandidates,
  applyGlossaryChoices,
  resumeGlossaryRetranslation,
} = useDocumentGlossaryReview({
  config,
  runtimeConfig,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  hasCredentialWarning: () => Boolean(credentialWarning.value),
  settingsChanged: computed(() => settingsChanged.value),
  parsedDocument,
  activeSegments,
  translatedSegments,
  columnScope,
  currentFingerprint: computed(() => currentFingerprint.value),
  taskFingerprint,
  editRevision,
  effectiveDocumentService: computed(() => effectiveDocumentService.value),
  documentUsesModel: computed(() => documentUsesModel.value),
  documentModelValue: computed(() => documentModelValue.value),
  canExtractGlossary: computed(() => canExtractGlossary.value),
  canApplyGlossary: computed(() => canApplyGlossary.value),
  glossaryDestinations: computed(() => glossaryDestinations.value),
  glossaryCopy: computed(() => glossaryCopy.value as unknown as Record<string, string> & {
    suggestionUnavailable: string; settingsChanged: string; libraryName: string; changedAfterSave: string; saved: string; saveFailed: string;
  }),
  documentSettingsDialog,
  documentSettingsHeading,
  glossaryReviewButton,
  saveConfigEditor: () => configEditor.save(),
  scheduleHistorySave,
  startTranslation: (restart, task) => startTranslation(restart, task),
  hasPendingGlossaryRetranslation: () => pendingGlossaryRetranslation.value,
});

function requestReset(): void {
  if (openingFile.value || preparingDownload.value || batchRunning.value) return;
  if (hasUnsavedWork.value) {
    pendingAction.value = 'reset';
    confirmDialog.value?.showModal();
  } else {rememberOpenDocument(null); resetDocument();}
}

function requestTranslation(): void {
  if (!config.on || queueBusy.value || !(activeSegments.value.length || needsOcr.value)) return;
  if (translationComplete.value || (settingsChanged.value && translatedSegments.value.some(text => text?.trim()))) {
    pendingAction.value = 'restart';
    confirmDialog.value?.showModal();
  } else void startTranslation(settingsChanged.value);
}

function confirmAction(): void {
  const action = pendingAction.value;
  const removal = pendingRemoval;
  clearConfirmation();
  confirmDialog.value?.close();
  if (action === 'remove' && removal) {
    removeDocument(removal, true);
  } else if (action === 'reset') {rememberOpenDocument(null); resetDocument();}
  else if (action === 'restart') void startTranslation(true);
}

function clearConfirmation(): void {
  pendingAction.value = null;
  pendingRemoval = null;
}

const {
  discardPendingTranslationBatch,
  flushTranslationBatch,
  enqueueTranslationSegment,
} = useDocumentTranslationBatch({
  isDisposed: () => disposed,
  activeDocumentId,
  getCurrentRequestId: () => translationRequestId,
  translatedSegments,
  liveCompletedSegments,
  editRevision,
  hasRichPreview: () => Boolean(richPreviewDocument.value),
  addPendingRichSegmentId: (id) => pendingRichSegmentIds.add(id),
  clearPendingRichSegmentIds: () => pendingRichSegmentIds.clear(),
  setDocumentTranslationBatch,
  markActiveTaskTranslated: () => {if (activeTask.value) activeTask.value.translatedAt = Date.now();},
  scheduleHistorySave,
  scheduleRichPreview,
});

function pauseTranslation(): void {
  flushTranslationBatch();
  retryNotice.value = '';
  retryWaiting.value = 0;
  recognitionProgress.value = '';
  batchGeneration += 1;
  batchRunning.value = false;
  translationRequestId += 1;
  abortController?.abort();
  abortController = null;
  activeGlossaryRetranslation = null;
  recognitionWorkflow.cancel();
  pdfFigureWorkflow.cancel();
  clearPdfFigureUiState();
  translating.value = false;
  runState.value = 'paused';
}

function pauseAndChangeService(): void {
  pauseTranslation();
  openDocumentSettings();
}

async function startTranslation(restart = false, glossaryTask?: GlossaryRetranslation): Promise<void> {
  return executeDocumentTranslation({
    config,
    isDisposed: () => disposed,
    isHydrated: () => hydrated.value,
    isPreparingDownload: () => preparingDownload.value,
    hasCredentialWarning: () => Boolean(credentialWarning.value),
    isPdfDocument: () => isPdfDocument.value,
    needsOcr: () => needsOcr.value,
    settingsChanged: () => settingsChanged.value,
    pdfPageCount: () => pdfPageCount.value,
    pdfTranslationScope: () => pdfTranslationScope.value,
    pdfScopeMode,
    pdfScopeRangeInput,
    pdfPage,
    parsedDocument,
    activeDocumentId,
    activeTask,
    activeSegments: () => activeSegments.value,
    columnScope: () => columnScope.value,
    translatedSegments,
    settledTranslations,
    confirmedTranslationIds,
    pdfFigureImages,
    pdfFigureProgress,
    taskFingerprint,
    currentFingerprint: () => currentFingerprint.value,
    bypassCache,
    pdfOutlineRevision,
    editRevision,
    glossaryRetranslation,
    rawRequestEvidence,
    documentSupportsGlossary: () => documentSupportsGlossary.value,
    effectiveDocumentService: () => effectiveDocumentService.value,
    documentUsesModel: () => documentUsesModel.value,
    documentModelValue: () => documentModelValue.value,
    documentBatchTranslation: () => documentBatchTranslation.value,
    documentAIContextEnabled: () => documentAIContextEnabled.value,
    completedSegments: () => completedSegments.value,
    liveCompletedSegments,
    translating,
    runState,
    errorMessage,
    retryWaiting,
    retryNotice,
    recognitionProgress,
    documentRetryBackoff,
    glossarySavedMessage: () => glossaryCopy.value.saved,
    getTranslationRequestId: () => translationRequestId,
    nextTranslationRequestId: () => ++translationRequestId,
    setAbortController: (controller) => {abortController = controller;},
    getAbortController: () => abortController,
    setActiveGlossaryRetranslation: (task) => {activeGlossaryRetranslation = task;},
    setActiveRecognitionStreamHooks: (hooks) => {activeRecognitionStreamHooks = hooks;},
    recognizePdf: (doc, opts) => recognitionWorkflow.recognize(doc, opts as Parameters<typeof recognitionWorkflow.recognize>[1]),
    pdfFigureTranslateAll: (doc, opts) => pdfFigureWorkflow.translateAll(doc, opts as unknown as Parameters<typeof pdfFigureWorkflow.translateAll>[1]),
    createPdfFigureTextTranslator,
    commitPdfFigureResult,
    setPdfFigurePending,
    setPdfFigureError,
    clearPdfFigureUiState,
    setGlossaryNotice: (message) => {glossaryNotice.value = message;},
    flushTranslationBatch,
    enqueueTranslationSegment,
    scheduleHistorySave,
    persistHistory,
    clearTaskbarToast,
    pauseTranslation,
    showError,
    prioritizeReadingPosition,
    readingPriorityKey,
    wsText: (key, values) => wsText(key as PdfWorkspaceMessageKey, values),
    t,
    translateLegacy,
  }, restart, glossaryTask);
}

function openSourceEditor(segmentIndex?: number): void {
  const document = parsedDocument.value, task = activeTask.value;
  if (queueBusy.value || !task || document?.binary?.kind !== 'pdf') return;
  const page = document.binary.pages.find(page => segmentIndex === undefined ? page.pageNumber === pdfPage.value : page.segmentIndexes.includes(segmentIndex));
  if (!page) return;
  const eligible = page.blocks.flatMap((block, index) => pdfSourceEditTarget(document, page.pageNumber, index) ? [{block, index}] : []);
  const candidate = segmentIndex === undefined
    ? eligible.find(({block}) => page.ocrReviewRegions?.some(region => region.x >= block.x && region.y >= block.y && region.x < block.x + block.width && region.y < block.y + block.height)) ?? eligible[0]
    : eligible.find(({block}) => block.segmentIndex === segmentIndex);
  if (!candidate) return;
  documentSettingsDialog.value?.close();
  sourceEditTarget.value = {document, taskId: task.id, pageNumber: page.pageNumber, blockIndex: candidate.index};
}

function commitPdfSourceResult(result: PdfSourceEditResult): void {
  const task = activeTask.value!;
  if (result.document === parsedDocument.value) return;
  if (!taskFingerprint.value) taskFingerprint.value = currentFingerprint.value;
  parsedDocument.value = markRaw(result.document);
  translatedSegments.value = result.translations;
  settledTranslations.value = [...result.translations];
  confirmedTranslationIds.value = result.confirmedTranslationIds;
  task.retainedRevisions = result.retainedRevisions;
  liveCompletedSegments.value = countCompletedTranslations(result.translations);
  editRevision.value += 1;
  errorMessage.value = '';
  scheduleHistorySave();
}

function changePdfSource(blockIndex: number, lines?: string[]): void {
  const target = sourceEditTarget.value, task = activeTask.value;
  if (queueBusy.value || !target || !task || target.taskId !== task.id || target.document !== parsedDocument.value) return;
  const state = {translations: translatedSegments.value, confirmedTranslationIds: confirmedTranslationIds.value, retainedRevisions: task.retainedRevisions};
  const result = lines === undefined ? restorePdfSourceLines(target.document, target.pageNumber, blockIndex, state)
    : correctPdfSourceLines(target.document, target.pageNumber, blockIndex, lines, state);
  if (!result) return;
  commitPdfSourceResult(result);
  sourceEditTarget.value = null;
  showTaskbarToast(t(lines === undefined ? 'document.sourceEdit.restored' : 'document.sourceEdit.saved'));
}
function applySourceEdit(blockIndex: number, lines: string[]): void {changePdfSource(blockIndex, lines);}
function restoreSourceEdit(blockIndex: number): void {changePdfSource(blockIndex);}

async function rerecognizePdfPage(): Promise<void> {
  const document = parsedDocument.value, task = activeTask.value;
  if (queueBusy.value || !config.on || !hydrated.value || !task || document?.binary?.kind !== 'pdf') return;
  const index = document.binary.pages.findIndex(page => page.pageNumber === pdfPage.value);
  if (index < 0) return;
  const targetPage = document.binary.pages[index];
  const pageNumber = targetPage.pageNumber;
  // 尚未做过局部补识的混合页仅对内嵌图区域跑 OCR，保留原生矢量文字与已有译文并显著降低耗时。
  const useHybridRegionOcr = !targetPage.scanned
    && !targetPage.ocrRecognized
    && targetPage.classification === 'hybrid'
    && Boolean(targetPage.ocrRegions?.length);
  documentSettingsDialog.value?.close();
  sourceEditTarget.value = null;
  translating.value = true; runState.value = 'ready'; errorMessage.value = ''; clearTaskbarToast();
  const controller = new AbortController(), requestId = ++translationRequestId;
  abortController = controller;
  const current = () => !disposed && requestId === translationRequestId && activeTask.value === task && parsedDocument.value === document;
  try {
    const recognized = useHybridRegionOcr
      ? await recognizeHybridPdfRegions(document, config.from, {
        startPage: index,
        pageIndexes: [index],
        signal: controller.signal,
        onProgress: progress => {
          if (current() && !controller.signal.aborted) {
            recognitionProgress.value = t('document.pdfReading.recognizing', progress);
          }
        },
      })
      : await recognitionWorkflow.recognize(document, {sourceLanguage: config.from, startPage: index, pageIndexes: [index], signal: controller.signal, isCurrent: current});
    if (!recognized || !current()) return;
    if (recognized === document) {showError(t('document.pdfReading.ocrEmpty')); return;}
    const result = reconcilePdfRecognition(document, recognized, pageNumber, {translations: translatedSegments.value, confirmedTranslationIds: confirmedTranslationIds.value, retainedRevisions: task.retainedRevisions});
    if (!result) {showError(t('document.sourceEdit.applyFailed')); return;}
    commitPdfSourceResult(result);
    showTaskbarToast(t('document.sourceEdit.recognized'));
  } catch (error) {
    if (current() && !controller.signal.aborted) {runState.value = 'failed'; showError(error instanceof Error ? error.message : String(error));}
  } finally {
    if (requestId === translationRequestId) {
      translating.value = false; recognitionProgress.value = '';
      if (abortController === controller) abortController = null;
      persistHistory();
    }
  }
}

function editSegment(index: number, value: string): void {
  if (queueBusy.value || !activeSegments.value.some(segment => segment.id === index)) return;
  if (!taskFingerprint.value) taskFingerprint.value = currentFingerprint.value;
  setDocumentTranslationBatch([{id: index, translation: value}]);
  if (activeTask.value && value.trim()) activeTask.value.translatedAt = Date.now();
  if (richPreviewDocument.value) pendingRichSegmentIds.add(index);
  confirmedTranslationIds.value = confirmedTranslationIds.value.filter(id => id !== index);
  if (value.trim()) confirmedTranslationIds.value.push(index);
  editRevision.value += 1;
  if (segmentMemoryFeedback.value[index]) {
    const {[index]: _cleared, ...rest} = segmentMemoryFeedback.value;
    segmentMemoryFeedback.value = rest;
  }
  clearTaskbarToast();
  scheduleHistorySave();
}

const canSaveDocumentMemory = computed(() => !materialPrivate && Boolean(activeTask.value?.historyId) && isReadingMemoryEnabled(config));
const canPromoteDocumentGlossary = computed(() => !materialPrivate && config.on === true);
const {
  busyMemorySegmentIds,
  segmentMemoryFeedback,
  saveSegmentToReadingMemory,
  promoteSegmentToGlossary,
  subscribe: subscribeReadingMemory,
  dispose: disposeReadingMemory,
} = useDocumentReadingMemory({
  config,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  isTranslating: () => translating.value,
  canSaveDocumentMemory,
  canPromoteDocumentGlossary,
  parsedDocument,
  activeTask,
  translatedSegments,
  confirmedTranslationIds,
  editRevision,
  readingContent,
  isPdfDocument: computed(() => isPdfDocument.value),
  isEpubDocument: computed(() => isEpubDocument.value),
  isDocxDocument: computed(() => isDocxDocument.value),
  isXlsxDocument: computed(() => isXlsxDocument.value),
  pdfPage,
  readerPage,
  epubChapterIndex,
  docxPartIndex,
  xlsxSheetIndex,
  hasRichPreview: () => Boolean(richPreviewDocument.value),
  addPendingRichSegmentIds: (ids) => ids.forEach(id => pendingRichSegmentIds.add(id)),
  setDocumentTranslationBatch,
  scheduleHistorySave,
  showTaskbarToast,
  t,
});

const {
  positionDownloadPanel,
  closeDownloadOnBackdrop,
  openDownload,
  directDownload,
  requestDownload,
  backToDownloadChoices,
  confirmPartialDownload,
  downloadOriginalDocument,
  exportBilingualArchiveSnapshot,
} = useDocumentExportFlow({
  config,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  parsedDocument,
  activeTask,
  translatedSegments,
  isPdfDocument: computed(() => isPdfDocument.value),
  hasTranslation: computed(() => hasTranslation.value),
  translationComplete: computed(() => translationComplete.value),
  effectivePreviewMode: computed(() => effectivePreviewMode.value),
  outputMode,
  pdfPresentation,
  downloadDialog,
  downloadButton,
  downloadOpen,
  downloadMode,
  downloadPdfPresentation,
  downloadPdfPresentationOverride,
  pendingDownloadMode,
  partialExportAcknowledged,
  preparingDownload,
  downloadError,
  downloadNotice,
  downloadProgress,
  downloadPdfProgress,
  originalDownloadError,
  originalDownloadSource,
  downloadPdfExportOptions: computed(() => downloadPdfExportOptions.value),
  effectiveDownloadPdfPresentation: computed(() => effectiveDownloadPdfPresentation.value),
  closeActionMenus,
  saveDownloadBlob,
  executeSingleExport: () => downloadDocument(),
  t,
});

// 仅打开时订阅面板尺寸依赖，关闭后不为定位而逐段读取流式更新的译文。
watch(() => downloadOpen.value ? [downloadMode.value, downloadPdfPresentation.value, pendingDownloadMode.value, preparingDownload.value, downloadProgress.value, downloadError.value, originalDownloadError.value, hasTranslation.value, translatedPdfFigureCount.value, settingsChanged.value, language.value] : null, () => {void nextTick(positionDownloadPanel);});
watch(preparingDownload, busy => {void nextTick(() => {
  if (downloadOpen.value) downloadDialog.value?.querySelector?.<HTMLButtonElement>(busy ? '.download-cancel' : pendingDownloadMode.value ? '.download-confirmation .ghost-button' : '.download-submit')?.focus();
});});

const {
  readAlongOpen,
  readAlongScrollPaused,
  readAlongState,
  syncRichReadAlongSafePadding,
  toggleReadAlongBar,
  closeReadAlongBar,
  startReadAlong,
  pauseReadAlong,
  resumeReadAlong,
  stopReadAlong,
  stepReadAlong,
  changeReadAlongTrack,
  changeReadAlongRate,
  toggleReadAlongFollow,
  returnToReadAlongActive,
  dispose: disposeReadAlong,
} = useDocumentReadAlong({
  parsedDocument,
  translatedSegments,
  isRichDocument: computed(() => isRichDocument.value),
  isEpubDocument: computed(() => isEpubDocument.value),
  epubChapterIndex,
  readerTab,
  richFrame,
  getSourceLanguage: () => config.from || 'auto',
  getTargetLanguage: () => config.to || 'zh-CN',
  t,
});

function pdfExportProgress(progress: PdfExportProgress): string {
  return progress.phase === 'saving' ? t('document.export.saving')
    : t('document.export.pages', {completed: progress.completedPages, total: progress.totalPages});
}

function archiveExportProgress(percent: number): string {
  return t('document.export.packaging', {percent: Math.floor(percent)});
}

function cancelDownload(): void {exportWorkflow.cancel();}

async function downloadDocument(): Promise<void> {
  const task = activeTask.value;
  if (disposed || !task?.document || !hasTranslation.value || queueBusy.value || (!translationComplete.value && !partialExportAcknowledged.value)) return;
  if (task.document.binary?.kind === 'pdf' && !downloadPdfExportOptions.value.valid) return;
  const extra = task.document.binary?.kind === 'pdf' ? downloadPdfExportOptions.value.options : undefined;
  await exportWorkflow.single(task, outputMode.value, effectiveDownloadPdfPresentation.value, extra);
}

/** BFCache 挂起时保留已打开文档与译文，仅暂停在途任务并落盘历史；真正卸载时完整释放资源。 */
function handlePageHide(event: Event): void {
  if ((event as PageTransitionEvent).persisted) {
    if (translating.value || batchRunning.value) pauseTranslation();
    persistHistory();
    return;
  }
  resetDocument();
}

function guardBeforeUnload(event: BeforeUnloadEvent): void {
  if (!hasUnsavedWork.value && !preparingDownload.value) return;
  event.preventDefault();
  event.returnValue = '';
}

async function openGeneralSettings(): Promise<void> {
  await browser.tabs.create({url: `${browser.runtime.getURL('options.html')}#settings-general`});
}

async function openSettings(): Promise<void> {
  await browser.tabs.create({url: `${browser.runtime.getURL('options.html')}#settings-services`});
}

onMounted(() => {
  window.addEventListener('resize', positionDownloadPanel);
  colorSchemeMedia.addEventListener?.('change', applyTheme);
  window.addEventListener('pagehide', handlePageHide);
  window.addEventListener('beforeunload', guardBeforeUnload);
  window.addEventListener('keydown', leaveFocusOnEscape);
  window.addEventListener('pointerdown', handleActionMenuOutsidePointer, true);
  window.document.addEventListener?.('fullscreenchange', leaveFocusWithFullscreen);
  subscribeReadingMemory();
  void refreshHistory();
  let materialUrl: URL | undefined;
  try {materialUrl = new URL(window.location.href);} catch { /* 只在完整浏览器页面解析继续阅读参数。 */ }
  const materialId = materialUrl?.searchParams.get(MATERIAL_RESUME_PARAMETER);
  if (materialUrl && materialId && !materialPrivate) {materialUrl.searchParams.delete(MATERIAL_RESUME_PARAMETER); window.history.replaceState(window.history.state, '', materialUrl.href); void restoreMaterialDocument(materialId); return;}
  const articleId = materialUrl?.searchParams.get(WEB_ARTICLE_PARAMETER);
  if (articleId && /^[a-f0-9]{32}$/u.test(articleId)) {
    void importWorkflow.openHistory(articleId).then(() => {
      if (!disposed && !activeTask.value && !importError.value) importError.value = t('document.historyOpenUnavailable');
    });
    return;
  }
  // 阅读器模式：凭启动参数向后台取回当前页正文并导入，取回后从地址栏移除参数。
  const readerId = materialUrl?.searchParams.get(READER_ARTICLE_PARAMETER);
  if (materialUrl && readerId) {
    materialUrl.searchParams.delete(READER_ARTICLE_PARAMETER); window.history.replaceState(window.history.state, '', materialUrl.href);
    void openStashedReaderArticle(readerId);
    return;
  }
  const source = readPdfSourceFragment(window.location.hash || '');
  if (source) {onlinePdfUrl.value = source; void openOnlinePdf(false);}
  else void restoreOpenDocument();
});

/** 阅读器模式：向后台换取暂存的当前页正文，按网页文章身份导入；取不到时给出明确提示，而不是静默打开空工作台。 */
async function openStashedReaderArticle(id: string): Promise<void> {
  const response = await browser.runtime.sendMessage({type: 'takeReaderArticle', id}).catch(() => undefined) as {payload?: unknown} | undefined;
  const payload = normalizeReaderArticlePayload(response?.payload);
  if (!payload) {
    if (!disposed) importError.value = t('readerMode.openUnavailable');
    return;
  }
  await importWorkflow.loadFiles([createReaderArticleFile(payload)], payload.url);
}

onUnmounted(() => {
  clearReaderZoomGestures();
  disposeRichPreview();
  revokeEpubAssets();
  window.removeEventListener('resize', positionDownloadPanel);
  disposed = true;
  disposeReadingMemory();
  clearGlossaryReview();
  clearTaskbarToast();
  disposeMaterialSync();
  disposeHistory();
  configEditor.dispose();
  importWorkflow.dispose();
  recognitionWorkflow.dispose();
  pdfFigureWorkflow.dispose();
  exportWorkflow.dispose();
  disposeReadAlong();
  resetDocument();
  window.document?.documentElement?.classList?.remove('dark');
  colorSchemeMedia.removeEventListener?.('change', applyTheme);
  window.removeEventListener('pagehide', handlePageHide);
  window.removeEventListener('beforeunload', guardBeforeUnload);
  window.removeEventListener('keydown', leaveFocusOnEscape);
  window.removeEventListener('pointerdown', handleActionMenuOutsidePointer, true);
  window.document.removeEventListener?.('fullscreenchange', leaveFocusWithFullscreen);
});

defineExpose({captureDocumentMaterialSelection, documentMaterialSelection, markDocumentSelection, applyMaterialResume, historyStatus, buildRichPreview});
</script>
