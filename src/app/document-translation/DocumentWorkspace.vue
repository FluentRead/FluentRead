<!--
 @file src/app/document-translation/DocumentWorkspace.vue
 文件职责：承载文档打开后的完整异步工作台（52px 单行三区 WorkspaceTopbar、单槽位 DocumentActivityPill、统一 Aa 外观弹层、可复用 DocumentConfigPopover、动态主操作拆分按钮、随读即译 JIT 调度、可折叠文件/目录侧栏、全格式阅读器与校订/导出弹窗），将冷启动首页与重型阅读/翻译运行时彻底解耦。
 主要内容：使用扁平 CSS Grid/Flex 取代旧版多层 display: contents + grid-row 布局；通过 translationBatchVersion 与 lastBatchSegmentIds 向 PdfReader 传递脏页批次信号并接收 visible-page-range 驱动 ±2 页随读即译；仅在活动弹层展开证据抽屉时惰性计算 requestEvidence；零 Element Plus 依赖，多列选择器与配置弹层全面使用 UiSelectLite。
 模块边界：与 DocumentApp 共享唯一的 documentTasks 任务实例和 history/historyCommitter 持久化实例；卸载与切换文档时完整释放阅读器、富文本监听、JIT 定时器、在途请求与导出/OCR 控制器。
-->
<template>
  <div class="fr-doc-workspace" :class="{ 'is-focus': focusMode, 'is-sidebar-open': sidebarOpen }">
    <button v-if="focusMode" type="button" class="fr-doc-focus-exit" @click="setFocusMode(false)">
      <span>{{ wsText('workspace.status.exitFocus') }}</span>
      <kbd>Esc</kbd>
    </button>

    <WorkspaceTopbar
      v-if="!focusMode"
      :title="documentHeading"
      :status-text="compactStatusText"
      :progress="progress"
      :show-progress="showTranslationProgress"
      :progress-label="translationProgressLabel"
      :compact-progress-text="compactProgressText"
      :status-tooltip="statusMetaTooltip"
      :translated-meta-label="translatedMetaLabel"
      :translated-meta-tooltip="translatedMetaTooltip"
      :article-source-url="articleSourceUrl"
      :sidebar-open="sidebarOpen"
      :queue-count="documentQueue.length"
      :back-disabled="openingFile || preparingDownload || batchRunning"
      :reader-tab="readerTab"
      :preview-mode="effectivePreviewMode"
      :can-compare="canCompare"
      :config-open="configPopoverOpen"
      :preset-status="presetStatus"
      :preset-service="presetServiceCompact"
      :preset-languages="presetLanguageCompact"
      :preset-tooltip="presetTooltip"
      :cta-state="ctaState"
      :run-state="runState"
      :has-translation="hasTranslation"
      :jit-active="jitModeActive"
      :show-primary-cta="Boolean(translating || jitModeActive || activeSegments.length || needsOcr)"
      :translate-label="translationActionLabel"
      :translate-disabled="!config.on || !hydrated || queueBusy || Boolean(credentialWarning)"
      :preparing-download="preparingDownload"
      :can-direct-export="downloadSplitMenu.canDirectExport"
      :can-open-export-menu="downloadSplitMenu.canOpenMenu"
      :show-original-option="downloadSplitMenu.showOriginalOption"
      :is-pdf="isPdfDocument"
      :queue-busy="queueBusy"
      :download-pdf-presentation="effectiveDownloadPdfPresentation"
      :download-pdf-quality-preset="downloadPdfQualityPreset"
      :download-pdf-quality-presets="downloadPdfPresetOptions"
      :show-resume="translateSplitMenu.showResume"
      :show-retry-failed="translateSplitMenu.showRetryFailed"
      :show-retranslate-all="translateSplitMenu.showRetranslateAll"
      :show-pdf-scope="translateSplitMenu.showPdfScope"
      :pdf-scope-mode="pdfScopeMode"
      :show-rerecognize-page="translateSplitMenu.showRerecognizePage"
      :show-read-along="Boolean(parsedDocument)"
      :read-along-open="readAlongOpen"
      :show-save-material="Boolean(config.on && !materialPrivate)"
      :save-material-disabled="materialSaving || !activeTask?.historyId"
      :save-material-label="materialSaving ? wsText('workspace.status.savingMaterial') : documentMaterialId ? wsText('workspace.status.updateMaterial') : wsText('workspace.status.saveMaterial')"
      :labels="topbarLabels"
      :export-menu-labels="exportMenuLabels"
      @back="requestReset"
      @toggle-sidebar="sidebarOpen = !sidebarOpen"
      @update:preview-mode="previewMode = $event"
      @update:reader-tab="readerTab = $event"
      @toggle-config="toggleConfigPopover"
      @start-translation="requestTranslation"
      @start-jit-translation="startJitTranslation"
      @switch-to-full="switchJitToFull"
      @pause-translation="pauseTranslation"
      @resume-translation="resumeFromTranslateMenu"
      @retranslate-all="retranslateEntireDocument"
      @select-pdf-scope="selectPdfScopeFromMenu"
      @open-pdf-scope-settings="openPdfScopeSettings"
      @rerecognize-page="rerecognizePdfPage"
      @direct-download="directDownload"
      @download-original="downloadOriginalDocument"
      @export-archive="exportBilingualArchiveSnapshot"
      @update:download-pdf-presentation="selectDownloadPdfPresentation"
      @update:download-pdf-quality-preset="downloadPdfQualityPreset = $event as PdfExportQualityPreset"
      @open-download="openDownload()"
      @search="triggerWorkspaceSearch"
      @enter-focus="setFocusMode(true)"
      @toggle-read-along="toggleReadAlongBar"
      @save-material="saveDocumentMaterial"
      @change-document="changeDocument"
      @open-global-settings="emit('open-global-settings')"
    >
      <template #activity>
        <DocumentActivityPill
          :items="activityItems"
          :has-raw-evidence="Boolean(rawRequestEvidence)"
          :evidence="lazyRequestEvidence"
          :evidence-summary="evidenceSummaryText"
          :evidence-kind-label="requestEvidenceKindLabel"
          :labels="activityLabels"
          @action="handleActivityAction"
          @dismiss="handleActivityDismiss"
          @evidence-open-change="evidenceOpen = $event"
        />
      </template>

      <template #appearance>
        <DocumentAppearancePopover
          :is-pdf="isPdfDocument"
          :is-rich="isRichDocument"
          :preview-mode="effectivePreviewMode"
          :rich-bilingual-layout="richBilingualLayout"
          :rich-reading-theme="richReadingTheme"
          :rich-font-family="richFontFamily"
          :reader-scale="readerScale"
          :pdf-presentation="pdfPresentation"
          :labels="appearanceLabels"
          @update:rich-bilingual-layout="richBilingualLayout = $event"
          @update:rich-reading-theme="richReadingTheme = $event"
          @update:rich-font-family="richFontFamily = $event"
          @step-reader-zoom="stepReaderZoom($event < 0 ? -1 : 1)"
          @reset-reader-zoom="resetReaderZoom"
          @update:pdf-presentation="pdfPresentation = $event"
        />
      </template>
    </WorkspaceTopbar>

    <div
      v-if="!focusMode && readerTab === 'read' && isPdfDocument"
      ref="readerControls"
      class="fr-doc-pdf-subbar reader-controls-slot"
      @pointerdown.capture="markMaterialReadingIntent"
      @keydown.capture="markMaterialReadingIntent"
    />

    <div class="fr-doc-workspace-body">
      <aside v-show="!focusMode && sidebarOpen" class="fr-doc-sidebar document-sidebar" :aria-label="translateLegacy('文件与目录')">
        <div class="fr-doc-sidebar-tabs sidebar-tabs" :class="{ 'is-single-tab': !hasOutline }" role="tablist">
          <button
            type="button"
            role="tab"
            :aria-selected="activeSidebarTab === 'files'"
            :class="{ selected: activeSidebarTab === 'files' }"
            @click="sidebarTab = 'files'"
          >
            {{ wsText('workspace.sidebar.files') }}
            <small v-if="documentQueue.length > 1">{{ documentQueue.length }}</small>
          </button>
          <button
            v-if="hasOutline"
            type="button"
            role="tab"
            :aria-selected="activeSidebarTab === 'outline'"
            :class="{ selected: activeSidebarTab === 'outline' }"
            @click="sidebarTab = 'outline'"
          >
            {{ t('document.pdfReading.outline') }}
          </button>
        </div>

        <section v-show="activeSidebarTab === 'files'" class="fr-doc-batch document-batch" :aria-label="t('document.batch.queue')" :aria-busy="openingFile">
          <div class="batch-toolbar">
            <button class="batch-toggle" type="button" :aria-expanded="queueExpanded" aria-controls="document-queue-files" @click="queueExpanded = !queueExpanded">
              <strong>{{ t('document.batch.queue') }} · {{ documentQueue.length }}</strong>
              <span aria-hidden="true">{{ queueExpanded ? '−' : '+' }}</span>
            </button>
            <span class="batch-status" :class="{ idle: !batchRunning && !openingFile }" role="status">
              {{ batchRunning ? t('document.batch.running') : openingFile ? t('document.batch.importing') : t('document.batch.completed', {count: batchCompletedCount}) }}
            </span>
            <button v-if="batchRunning" type="button" @click="pauseTranslation">{{ t('document.batch.pause') }}</button>
            <button
              v-else-if="batchPendingCount && documentQueue.length > 1"
              class="batch-start"
              type="button"
              :disabled="!config.on || queueBusy || !hydrated || Boolean(credentialWarning)"
              @click="startBatch"
            >
              {{ t('document.batch.start') }}
            </button>
            <UiSelectLite
              v-if="documentQueue.length > 1 && batchCompletedCount"
              class="batch-output"
              :model-value="outputMode"
              :options="outputModeOptions"
              :disabled="queueBusy"
              :wrap-label="false"
              :aria-label="t('document.batch.output')"
              @update:model-value="outputMode = $event as DocumentRenderMode"
            />
            <button v-if="documentQueue.length > 1 && batchCompletedCount" type="button" :disabled="queueBusy" @click="downloadBatch">
              {{ t('document.batch.zip') }}
            </button>
            <button v-if="preparingDownload && !downloadOpen" type="button" :disabled="cancelingDownload" @click="cancelDownload">
              {{ t(cancelingDownload ? 'document.export.canceling' : 'document.export.cancel') }}
            </button>
          </div>
          <ul v-show="queueExpanded || documentQueue.length > 0" id="document-queue-files" class="batch-files">
            <li v-for="item in documentQueue" :key="item.id" :class="{ selected: item.id === activeDocumentId }">
              <button
                class="batch-file"
                type="button"
                :disabled="queueBusy || !item.document"
                :aria-pressed="item.id === activeDocumentId"
                @click="selectDocument(item)"
              >
                <span data-i18n-ignore :title="item.name">{{ item.name }}</span>
                <small>{{ queueStatus(item) }}</small>
                <i v-if="item.document?.segments.length" class="batch-progress" aria-hidden="true">
                  <b :style="{ transform: `scaleX(${queueProgress(item) / 100})` }" />
                </i>
              </button>
              <button
                class="batch-remove"
                type="button"
                :disabled="queueBusy"
                :aria-label="`${t('document.batch.remove')} ${item.name}`"
                :title="t('document.batch.remove')"
                @click="removeDocument(item)"
              >
                {{ t('document.batch.remove') }}
              </button>
              <p v-if="item.error" class="notice error" role="alert" data-i18n-ignore>{{ item.error }}</p>
            </li>
          </ul>
          <button class="fr-doc-sidebar-action ghost-button" type="button" :disabled="queueBusy" @click="emit('request-file-picker')">
            {{ wsText('workspace.sidebar.addFile') }}
          </button>
          <p v-if="batchNotice" class="notice" role="status">{{ batchNotice }}</p>
        </section>

        <div
          v-show="activeSidebarTab === 'outline' && isPdfDocument"
          ref="outlineHost"
          class="sidebar-outline"
          @pointerdown.capture="markMaterialReadingIntent"
          @keydown.capture="markMaterialReadingIntent"
        />
        <p v-if="isPdfDocument" v-show="activeSidebarTab === 'outline'" class="sidebar-outline-empty sidebar-outline-pdf-empty">
          {{ t('document.pdfReading.outlineEmpty') }}
        </p>

        <nav
          v-if="!isPdfDocument && outlineRows.length"
          v-show="activeSidebarTab === 'outline'"
          class="sidebar-outline document-outline"
          :aria-label="t('document.pdfReading.outline')"
          @pointerdown.capture="markMaterialReadingIntent"
          @keydown.capture="markMaterialReadingIntent"
        >
          <div v-if="outlineHasLanguageToggle" class="document-outline-language" role="group" :aria-label="t('document.pdfReading.outlineLanguageToggle')">
            <button type="button" :class="{ selected: richOutlineLanguage === 'source' }" :aria-pressed="richOutlineLanguage === 'source'" @click="richOutlineLanguage = 'source'">
              {{ t('document.pdfReading.original') }}
            </button>
            <button type="button" :class="{ selected: richOutlineLanguage === 'translated' }" :aria-pressed="richOutlineLanguage === 'translated'" @click="richOutlineLanguage = 'translated'">
              {{ t('document.pdfReading.translated') }}
            </button>
          </div>
          <button
            v-for="row in outlineRows"
            :key="row.key"
            type="button"
            class="document-outline-item"
            :class="{ chapter: row.isChapter, current: row.current }"
            :aria-current="row.current ? 'location' : undefined"
            :aria-label="row.coverage ? `${row.label}, ${t('document.progressSegments', row.coverage)}` : undefined"
            :style="{ paddingLeft: `${12 + (row.level - 1) * 14}px` }"
            :title="row.title"
            data-i18n-ignore
            @click="activateOutlineRow(row)"
          >
            <span class="document-outline-label">{{ row.label }}</span>
            <small :hidden="!row.coverage" class="document-outline-progress" aria-hidden="true">{{ row.coverage ? `${row.coverage.completed}/${row.coverage.total}` : '' }}</small>
          </button>
        </nav>
        <p v-if="!isPdfDocument && !outlineRows.length" v-show="activeSidebarTab === 'outline'" class="sidebar-outline-empty">
          {{ t('document.pdfReading.outlineEmpty') }}
        </p>

        <div v-if="parsedDocument?.delimitedColumns" class="fr-doc-sidebar-columns">
          <UiSelectLite
            class="delimited-column-picker"
            data-testid="document-column-picker"
            :model-value="selectedDelimitedColumns"
            :options="delimitedColumnOptions"
            :multiple="true"
            :filterable="true"
            :show-search-icon="false"
            :wrap-label="false"
            :disabled="queueBusy"
            :placeholder="t('document.delimited.columns')"
            :aria-label="t('document.delimited.columns')"
            @update:model-value="updateDelimitedColumns"
          >
            <template #tag="{ count }">
              <span class="delimited-column-count">{{ t('document.delimited.count', {selected: count, total: parsedDocument.delimitedColumns.length}) }}</span>
            </template>
          </UiSelectLite>
        </div>
      </aside>

      <article v-if="parsedDocument" class="fr-doc-reading-pane document-reading-pane" aria-label="文档内容">
        <DocumentSegmentEditor
          v-if="editorRequested"
          v-show="readerTab === 'edit'"
          :key="activeDocumentId!"
          :active="readerTab === 'edit'"
          :focus-segment-id="editorFocusSegmentId"
          :document="parsedDocument"
          :translations="translatedSegments"
          :scope-ids="columnScope"
          :retained-revisions="activeTask?.retainedRevisions"
          :disabled="queueBusy"
          :can-save-memory="canSaveDocumentMemory"
          :can-promote-glossary="canPromoteDocumentGlossary"
          :busy-memory-segment-ids="busyMemorySegmentIds"
          :segment-memory-feedback="segmentMemoryFeedback"
          @update="editSegment"
          @source-edit="openSourceEditor"
          @locate-segment="locateSegmentInReader"
          @focus-handled="editorFocusSegmentId = null"
          @save-memory="saveSegmentToReadingMemory"
          @promote-glossary="promoteSegmentToGlossary"
        />

        <div
          v-show="readerTab === 'read'"
          ref="readingContent"
          class="reading-content"
          :class="{ 'reading-pdf': isPdfDocument, 'reader-with-read-along': readAlongOpen && readerTab === 'read' && parsedDocument }"
          :data-reader-kind="readerDescriptor.kind"
          :data-fluentread-material-fingerprint="activeTask?.historyId || undefined"
          :data-fluentread-material-title="parsedDocument.fileName"
          :data-fluentread-material-source="activeTask?.sourceUrl || undefined"
          :data-fluentread-material-page="isPdfDocument ? pdfPage : readerPage"
          :data-fluentread-material-section="isEpubDocument ? `epub:${epubChapterIndex}` : isDocxDocument ? `docx:${docxPartIndex}` : isXlsxDocument ? `xlsx:${xlsxSheetIndex}` : undefined"
          :data-reader-zoom="isPdfDocument ? undefined : readerScale"
          :tabindex="isPdfDocument || isRichDocument ? undefined : 0"
          @pointerdown="materialReadingPointerDown"
          @wheel.passive="markMaterialReadingIntent"
          @keydown.capture="markMaterialReadingIntent"
        >
          <PdfReader
            v-if="isPdfDocument"
            ref="materialPdfReader"
            :key="activeDocumentId!"
            v-model:presentation="pdfPresentation"
            :document="parsedDocument"
            :translations="translatedSegments"
            :translation-batch-version="translationBatchVersion"
            :last-batch-segment-ids="lastBatchSegmentIds"
            :annotations="activeTask?.pdfAnnotations ?? []"
            :annotation-storage-unavailable="!historyAvailable || activeTask?.historyVersion === undefined || !!(activeTask.historyReadUnavailable || activeTask.historyConflict)"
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
            :information-highlight="pdfInformationHighlight"
            @update:annotations="emit('update-pdf-annotations', $event)"
            @page-change="pdfPage = $event"
            @visible-page-range="handleVisiblePageRange"
            @material-position-change="queueMaterialPositionCapture"
            @source-edit="openSourceEditor"
            @translate-figure="handleTranslatePdfFigure"
            @translate-all-figures="handleTranslateAllPdfFigures"
            @edit-figure-line="handleEditPdfFigureLine"
            @save-figure-memory="handleSavePdfFigureMemory"
            @promote-figure-glossary="handlePromotePdfFigureGlossary"
          />

          <section
            v-else-if="isRichDocument"
            class="rich-document-reader"
            :class="`reader-${parsedDocument.format}`"
            data-document-reader="rich"
            :data-segment-count="parsedDocument.segments.length"
            aria-label="排版文档双语阅读预览"
          >
            <iframe
              ref="richFrame"
              class="rich-preview-frame"
              :srcdoc="richFrameHtml"
              sandbox="allow-same-origin"
              :title="t('document.layoutPreview', {format: parsedDocument.label})"
              @load="handleRichFrameLoad"
            />
            <nav v-if="isEpubDocument && epubChapters.length > 1" class="epub-chapter-nav" :aria-label="t('document.pdfReading.outline')">
              <button type="button" class="ghost-button" :disabled="epubChapterIndex <= 0" @click="stepEpubChapter(-1)">
                {{ t('document.pdfReading.prevChapter') }}
              </button>
              <span class="epub-chapter-counter">{{ epubChapterIndex + 1 }} / {{ epubChapters.length }}</span>
              <button type="button" class="ghost-button" :disabled="epubChapterIndex >= epubChapters.length - 1" @click="stepEpubChapter(1)">
                {{ t('document.pdfReading.nextChapter') }}
              </button>
            </nav>
          </section>

          <section
            v-else-if="isDocxDocument"
            class="docx-document-reader"
            :class="{ bilingual: effectivePreviewMode === 'bilingual' }"
            data-document-reader="docx"
            :data-segment-count="parsedDocument.segments.length"
            aria-label="Word 文档页面预览"
          >
            <nav v-if="docxParts.length > 1" class="reader-native-toolbar" aria-label="Word 文档部分">
              <button v-for="(part, index) in docxParts" :key="part.path" type="button" :class="{ selected: docxPartIndex === index }" @click="docxPartIndex = index">
                {{ docxPartLabel(part.path) }}
              </button>
            </nav>
            <div class="docx-page-stage">
              <article class="docx-page" :style="readerZoomStyle">
                <span v-if="docxParts.length > 1" class="docx-page-label">{{ docxPartLabel(currentDocxPart!.path) }}</span>
                <template v-for="block in currentDocxPaginated.blocks" :key="block.key">
                  <div v-if="block.kind === 'table'" class="docx-table-scroll">
                    <table class="docx-table">
                      <thead v-if="block.rows.some(row => row.isHeader)">
                        <tr v-for="row in block.rows.filter(item => item.isHeader)" :key="`h-${row.rowIndex}`">
                          <th v-for="(cell, cellIndex) in row.cells" :key="cellIndex" :colspan="cell.colspan > 1 ? cell.colspan : undefined">
                            <section v-for="p in cell.paragraphs" :key="p.segmentIndex" class="docx-paragraph" :class="[`docx-role-${p.role}`, { 'is-list-ordered': p.listOrdered }]" :data-segment="p.segmentIndex" :data-heading-level="p.headingLevel" :data-list-level="p.listLevel" @dblclick="editSegmentInProofread(p.segmentIndex)">
                              <p v-if="docxParagraphShowsSource(p)" class="docx-source document-source" data-i18n-ignore><DocxRunList :runs="p.sourceRuns" /></p>
                              <p v-if="docxParagraphShowsTranslation(p)" class="docx-translation document-translation" data-i18n-ignore><DocxRunList v-if="p.translationRuns.length" :runs="p.translationRuns" /><template v-else>{{ p.translationText || t('document.pdfReading.waitingTranslation') }}</template></p>
                            </section>
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="row in block.rows.filter(item => !item.isHeader)" :key="`b-${row.rowIndex}`">
                          <td v-for="(cell, cellIndex) in row.cells" :key="cellIndex" :colspan="cell.colspan > 1 ? cell.colspan : undefined">
                            <section v-for="p in cell.paragraphs" :key="p.segmentIndex" class="docx-paragraph" :class="[`docx-role-${p.role}`, { 'is-list-ordered': p.listOrdered }]" :data-segment="p.segmentIndex" :data-heading-level="p.headingLevel" :data-list-level="p.listLevel" @dblclick="editSegmentInProofread(p.segmentIndex)">
                              <p v-if="docxParagraphShowsSource(p)" class="docx-source document-source" data-i18n-ignore><DocxRunList :runs="p.sourceRuns" /></p>
                              <p v-if="docxParagraphShowsTranslation(p)" class="docx-translation document-translation" data-i18n-ignore><DocxRunList v-if="p.translationRuns.length" :runs="p.translationRuns" /><template v-else>{{ p.translationText || t('document.pdfReading.waitingTranslation') }}</template></p>
                            </section>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <section v-else class="docx-paragraph" :class="[`docx-role-${block.paragraph.role}`, { 'is-list-ordered': block.paragraph.listOrdered }]" :data-segment="block.paragraph.segmentIndex" :data-heading-level="block.paragraph.headingLevel" :data-list-level="block.paragraph.listLevel" @dblclick="editSegmentInProofread(block.paragraph.segmentIndex)">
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
            :class="{ single: effectivePreviewMode !== 'bilingual', stacked: subtitleViewMode === 'stacked' }"
            data-document-reader="subtitle"
            :data-segment-count="parsedDocument.segments.length"
            aria-label="字幕时间轴翻译表格"
          >
            <div class="format-reader-bar subtitle-format-bar">
              <div class="appearance-group" role="group" :aria-label="t('document.pdfReading.presentationLabel')">
                <button type="button" :class="{ selected: subtitleViewMode === 'table' }" :aria-pressed="subtitleViewMode === 'table'" @click="subtitleViewMode = 'table'">{{ t('document.pdfReading.subtitleTableView') }}</button>
                <button type="button" :class="{ selected: subtitleViewMode === 'stacked' }" :aria-pressed="subtitleViewMode === 'stacked'" @click="subtitleViewMode = 'stacked'">{{ t('document.pdfReading.subtitleStackedView') }}</button>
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
                <p v-if="row.showSource" class="subtitle-source document-source" data-i18n-ignore>{{ row.sourceRuns.map(run => run.text).join('') }}</p>
                <p v-if="row.showTranslation" class="subtitle-translation document-translation" data-i18n-ignore>{{ row.translationRuns.length ? row.translationRuns.map(run => run.text).join('') : t('document.pdfReading.waitingTranslation') }}</p>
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
                    </td>
                    <td v-if="row.showSource" :colspan="effectivePreviewMode === 'bilingual' && !row.showTranslation ? 2 : 1">
                      <p class="subtitle-source document-source" data-i18n-ignore>{{ row.sourceRuns.map(run => run.text).join('') }}</p>
                    </td>
                    <td v-if="row.showTranslation" class="subtitle-translation-cell">
                      <p class="subtitle-translation document-translation" data-i18n-ignore>{{ row.translationRuns.length ? row.translationRuns.map(run => run.text).join('') : t('document.pdfReading.waitingTranslation') }}</p>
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
              <button v-for="(sheet, index) in xlsxSheets" :key="sheet.path" type="button" :class="{ selected: xlsxSheetIndex === index }" data-i18n-ignore @click="xlsxSheetIndex = index">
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
            :class="{ 'delimited-grid-mode': delimitedViewMode === 'grid' }"
            data-document-reader="delimited"
            :data-segment-count="activeSegments.length"
            :aria-label="t('document.delimited.cells')"
          >
            <div class="format-reader-bar delimited-format-bar">
              <div class="appearance-group" role="group" :aria-label="t('document.pdfReading.presentationLabel')">
                <button type="button" :class="{ selected: delimitedViewMode === 'grid' }" :aria-pressed="delimitedViewMode === 'grid'" @click="delimitedViewMode = 'grid'">{{ t('document.pdfReading.spreadsheetView') }}</button>
                <button type="button" :class="{ selected: delimitedViewMode === 'list' }" :aria-pressed="delimitedViewMode === 'list'" @click="delimitedViewMode = 'list'">{{ t('document.pdfReading.cellListView') }}</button>
              </div>
              <span v-if="delimitedViewMode === 'grid'" class="format-bar-hint">{{ t('document.pdfReading.untranslatedColumnsHint') }}</span>
            </div>
            <div v-if="delimitedViewMode === 'grid' && delimitedGrid" class="delimited-table-scroll">
              <table class="delimited-spreadsheet" :style="readerZoomStyle" data-native-zoom-content>
                <thead>
                  <tr class="delimited-col-header-row">
                    <th class="delimited-row-num" scope="col">#</th>
                    <th v-for="col in delimitedGrid.columns" :key="col.index" scope="col" class="delimited-col-header" :class="{ 'is-selected': col.selected, 'is-untranslated': !col.selected }">
                      <button type="button" class="delimited-col-toggle" :disabled="queueBusy || !col.translatable || (col.selected && selectedDelimitedColumns.length <= 1)" :aria-pressed="col.selected" :title="t('document.pdfReading.toggleColumnTranslate')" @click="toggleDelimitedColumn(col.index)">
                        <span class="delimited-col-letter">{{ col.letter }}</span>
                        <span class="delimited-col-name" data-i18n-ignore>{{ col.label }}</span>
                      </button>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="row in delimitedVisibleRows" :key="row.rowIndex" class="delimited-grid-row json-table-row" :class="{ 'is-header-row': row.isHeader }">
                    <th class="delimited-row-num" scope="row">{{ row.rowIndex + 1 }}</th>
                    <td v-for="cell in row.cells" :key="cell.column" class="delimited-cell" :class="{ 'is-untranslated': !cell.selected || cell.segmentId === undefined, 'is-numeric': cell.isNumeric, 'is-formula': cell.isFormula }" :data-segment="cell.segmentId" @dblclick="cell.segmentId !== undefined && cell.selected && editSegmentInProofread(cell.segmentId)">
                      <template v-if="cell.selected && cell.segmentId !== undefined">
                        <code class="delimited-cell-coord visually-hidden">{{ delimitedCellCoord(cell) }}</code>
                        <span v-if="delimitedCellShowsSource(cell)" class="delimited-cell-source document-source" data-i18n-ignore>{{ cell.raw }}</span>
                        <span v-if="delimitedCellShowsTranslation(cell)" class="delimited-cell-translation json-translation document-translation" data-i18n-ignore>{{ cell.translation || t('document.pdfReading.waitingTranslation') }}</span>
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
                <button type="button" :class="{ selected: jsonViewMode === 'table' }" :aria-pressed="jsonViewMode === 'table'" @click="jsonViewMode = 'table'">{{ t('document.pdfReading.jsonTableView') }}</button>
                <button type="button" :class="{ selected: jsonViewMode === 'tree' }" :aria-pressed="jsonViewMode === 'tree'" @click="jsonViewMode = 'tree'">{{ t('document.pdfReading.jsonTreeView') }}</button>
              </div>
            </div>
            <div v-if="jsonViewMode === 'tree'" class="json-tree" :style="readerZoomStyle" data-native-zoom-content>
              <div v-for="node in visibleJsonTreeNodes" :key="node.path" class="json-tree-row" :class="[`json-kind-${node.kind}`, { 'is-muted': node.muted, 'is-translatable': node.translatable }]" :style="{ paddingLeft: `${12 + node.depth * 18}px` }" :data-segment="node.segmentId" @dblclick="node.segmentId !== undefined && editSegmentInProofread(node.segmentId)">
                <button v-if="node.kind === 'object' || node.kind === 'array'" type="button" class="json-tree-toggle" :aria-expanded="node.expanded" @click="toggleJsonTreePath(node.path)">{{ node.expanded ? '▾' : '▸' }}</button>
                <span v-else class="json-tree-spacer" aria-hidden="true" />
                <code class="json-tree-key" data-i18n-ignore>{{ node.key }}</code>
                <span class="json-tree-colon" aria-hidden="true">:</span>
                <span class="json-tree-value" data-i18n-ignore>{{ node.kind === 'string' ? `"${node.valueText}"` : node.valueText }}</span>
                <span v-if="node.translatable && effectivePreviewMode !== 'source'" class="json-tree-translation json-translation" data-i18n-ignore>{{ node.translation || t('document.pdfReading.waitingTranslation') }}</span>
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
                  </div>
                </article>
              </template>
            </div>
          </section>

          <div v-else class="document-reader" :data-document-reader="isPptxDocument ? 'pptx' : 'generic'" :data-segment-count="parsedDocument.segments.length" :class="`reader-${parsedDocument.format}`" :style="readerZoomStyle" data-native-zoom-content aria-label="文档双语阅读预览">
            <article v-for="row in previewRows" :key="row.index" class="reader-block">
              <span v-if="row.contextLabel" class="reader-context">{{ row.contextLabel }}</span>
              <div v-if="effectivePreviewMode !== 'translated' || (row.translation && !hasDistinctTranslation(row.source, row.translation))" class="reader-source document-source" data-i18n-ignore>{{ readerText(row.source) }}</div>
              <p v-if="effectivePreviewMode !== 'source' && (!row.translation || hasDistinctTranslation(row.source, row.translation))" class="reader-translation document-translation" data-i18n-ignore>{{ row.translation ? readerText(row.translation) : waitingTranslationLabel }}</p>
            </article>
          </div>

          <p v-if="!hasTranslation && !isPdfDocument" class="reader-empty">{{ emptyReaderHint }}</p>
          <nav v-if="readerPageCount > 1" class="reader-pagination" aria-label="文档阅读分页">
            <button type="button" :disabled="readerPage === 1" @click="readerPage--">上一页</button>
            <span>第 {{ readerPage }} / {{ readerPageCount }} 页</span>
            <button type="button" :disabled="readerPage === readerPageCount" @click="readerPage++">下一页</button>
          </nav>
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
    </div>

    <DocumentConfigPopover
      :open="configPopoverOpen"
      :anchor-el="configAnchorEl"
      :config="config"
      :service-options="serviceOptions"
      :source-options="localizedDialogSourceOptions"
      :target-options="localizedDialogTargetOptions"
      :follow-default-label="followDefaultLabel"
      :unavailable-service-label="unavailableDocumentServiceLabel"
      :document-uses-model="documentUsesModel"
      :model-selection="selectedDocumentModelSelection"
      :model-options="documentModelOptions"
      :default-model-label="documentDefaultModelLabel"
      :is-custom-open-a-i-provider="documentIsCustomOpenAIProvider"
      :supports-glossary="documentSupportsGlossary"
      :disabled="queueBusy"
      :in-workspace="true"
      :is-pdf="isPdfDocument"
      :pdf-page-count="pdfPageCount"
      :pdf-page="pdfPage"
      :pdf-scope-mode="pdfScopeMode"
      :pdf-scope-range-input="pdfScopeRangeInput"
      :pdf-scope-valid="pdfTranslationScope.valid"
      :pdf-scope-summary="pdfTranslationScope.restricted ? wsText('pdf.scope.summary', {pages: pdfTranslationScope.pageNumbers.length, segments: pdfTranslationScope.segmentIds?.size ?? 0}) : ''"
      :document-batch-translation="documentBatchTranslation"
      :document-a-i-context-preference="documentAIContextPreference"
      :document-a-i-context-supported="documentAIContextSupported"
      :document-a-i-context-override="documentAIContextOverride"
      :can-edit-pdf-source="Boolean(canEditPdfSource)"
      :can-extract-glossary="canExtractGlossary"
      :glossary-extract-label="glossaryCopy.extract"
      :credential-warning="credentialWarning || undefined"
      :settings-changed="settingsChanged"
      :config-save-error="configSaveError"
      :hydrated="hydrated"
      :on="config.on"
      :labels="configPopoverLabels"
      @close="configPopoverOpen = false"
      @update:from="config.from = $event"
      @update:to="config.to = $event"
      @update:service="config.documentService = $event"
      @update:model-selection="selectedDocumentModelSelection = $event"
      @update:translate-images="config.documentTranslateImages = $event"
      @update:pdf-scope-mode="pdfScopeMode = $event"
      @update:pdf-scope-range-input="pdfScopeRangeInput = $event"
      @update:document-batch-translation="documentBatchTranslation = $event"
      @update:document-a-i-context-preference="documentAIContextPreference = $event"
      @inherit-ai-context="documentAIContextOverride = null; rawRequestEvidence = null"
      @open-global-settings="configPopoverOpen = false; emit('open-global-settings')"
      @extract-glossary="openGlossaryReview"
      @open-source-editor="configPopoverOpen = false; openSourceEditor()"
      @rerecognize-page="configPopoverOpen = false; rerecognizePdfPage()"
    >
      <template v-if="config.glossaryLibraries.length || config.glossaryEnabled" #glossary>
        <div class="fr-doc-glossary-compact">
          <span class="fr-doc-field-label">
            <UiIcon name="glossary" :size="14" />
            <span>{{ t('glossary.title') }}</span>
            <span
              class="fr-doc-help-tip"
              :title="!config.glossaryEnabled ? t('glossary.disabledHint') : !documentSupportsGlossary ? t('glossary.unsupportedHint') : t('glossary.scopeHint')"
            >
              <UiIcon name="help-circle" :size="13" />
            </span>
          </span>
          <GlossaryLibrarySelect
            v-model="config.documentGlossaryIds"
            :libraries="config.glossaryLibraries"
            :enabled="config.glossaryEnabled"
            :unsupported="!documentSupportsGlossary"
            :disabled="queueBusy"
            :show-copy="false"
          >
            <template #mode-control="{ mode, changeMode }">
              <UiSelectLite
                class="document-select"
                :model-value="mode"
                :options="glossaryModeOptions"
                :disabled="queueBusy"
                :wrap-label="false"
                :aria-label="t('glossary.mode')"
                @update:model-value="changeMode($event as 'inherit' | 'none' | 'selected')"
              />
            </template>
          </GlossaryLibrarySelect>
        </div>
      </template>
    </DocumentConfigPopover>

    <dialog ref="documentSettingsDialog" class="document-dialog document-settings-dialog" aria-labelledby="document-settings-heading" @close="clearGlossaryReview">
      <h2 id="document-settings-heading" ref="documentSettingsHeading" tabindex="-1">{{ glossaryCopy.title }}</h2>
      <div class="document-glossary-review">
        <p v-if="glossarySuggesting" class="notice" role="status">{{ glossaryCopy.suggesting }}</p>
        <p v-if="glossaryReviewError" class="notice warning" role="status">{{ glossaryReviewError }}</p>
        <p v-if="!glossaryChoices.length" class="notice" role="status">{{ glossaryCopy.empty }}</p>
        <template v-else>
          <label class="document-glossary-destination">
            <span>{{ glossaryCopy.destination }}</span>
            <UiSelectLite
              v-model="glossaryDestinationId"
              class="document-select"
              :options="glossaryDestinationOptions"
              :wrap-label="false"
              :aria-label="glossaryCopy.destination"
              :disabled="queueBusy"
            />
            <small data-i18n-ignore>{{ glossaryScope }}</small>
          </label>
          <ul class="document-glossary-list">
            <li v-for="choice in glossaryChoices" :key="choice.source">
              <label class="document-glossary-term">
                <input v-model="choice.selected" type="checkbox" :disabled="queueBusy">
                <strong data-i18n-ignore>{{ choice.source }}</strong>
              </label>
              <input v-model="choice.target" type="text" class="document-glossary-translation" maxlength="200" :disabled="queueBusy || glossarySuggesting" :aria-label="`${glossaryCopy.target} · ${choice.source}`" :placeholder="glossaryCopy.target" data-i18n-ignore>
              <p class="document-glossary-evidence" data-i18n-ignore>{{ choice.evidence }}</p>
            </li>
          </ul>
          <p class="setup-privacy">{{ glossaryCopy.effects }}</p>
        </template>
      </div>
      <div class="dialog-actions document-glossary-actions">
        <button class="ghost-button" type="button" :disabled="glossarySaving" @click="documentSettingsDialog?.close()">{{ glossaryCopy.back }}</button>
        <button v-if="glossaryChoices.length" class="translate-document-button" type="button" :disabled="!canApplyGlossary" @click="applyGlossaryChoices">
          {{ config.glossaryEnabled ? glossaryCopy.apply : glossaryCopy.enableAndApply }}
        </button>
      </div>
    </dialog>

    <dialog ref="confirmDialog" class="document-dialog" aria-labelledby="confirm-document-heading" @close="clearConfirmation">
      <h2 id="confirm-document-heading">
        {{ pendingAction === 'remove' ? t('document.batch.removeTitle') : pendingAction === 'reset' ? (documentQueue.length > 1 ? t('document.batch.clearTitle') : '打开另一份文档？') : '重新翻译这份文档？' }}
      </h2>
      <p>
        {{ pendingAction === 'remove' ? t('document.batch.removeWarning') : pendingAction === 'reset' ? (documentQueue.length > 1 ? t('document.batch.clearWarning') : t(historyAvailable ? 'document.changeDocument.historyHint' : 'document.changeDocument.downloadHint')) : '重新翻译会替换现有译文和人工校订。你也可以返回并先下载当前结果。' }}
      </p>
      <div class="dialog-actions">
        <button class="ghost-button" type="button" autofocus @click="confirmDialog?.close()">返回文档</button>
        <button class="translate-document-button" type="button" @click="confirmAction">
          {{ pendingAction === 'remove' ? t('document.batch.remove') : pendingAction === 'reset' ? (documentQueue.length > 1 ? t('document.batch.clear') : '打开新文件') : '重新翻译' }}
        </button>
      </div>
    </dialog>

    <dialog id="document-download-panel" ref="downloadDialog" class="document-dialog download-dialog" aria-labelledby="download-document-heading" :aria-busy="preparingDownload" @click="closeDownloadOnBackdrop" @close="downloadOpen = false" @cancel="preparingDownload && $event.preventDefault()">
      <header class="download-heading">
        <h2 id="download-document-heading">{{ downloadCopy.title }}</h2>
        <button type="button" :aria-label="downloadCopy.close" :disabled="preparingDownload" @click="downloadDialog?.close()"><UiIcon name="close" :size="16" /></button>
      </header>
      <div v-if="preparingDownload" class="export-progress">
        <p role="status" aria-live="polite">{{ downloadProgress || downloadCopy.preparing }}</p>
        <progress v-if="downloadPdfProgress" :value="downloadPdfProgress.phase === 'rendering' ? downloadPdfProgress.completedPages : undefined" :max="downloadPdfProgress.totalPages || 1" :aria-label="downloadProgress" />
        <button class="download-cancel" type="button" :disabled="cancelingDownload" @click="cancelDownload">{{ t(cancelingDownload ? 'document.export.canceling' : 'document.export.cancel') }}</button>
      </div>
      <section v-else-if="pendingDownloadMode" class="download-confirmation">
        <h3>{{ downloadCopy.partialTitle }}</h3>
        <p class="notice">{{ t('document.untranslatedWarning', {count: activeSegments.length - completedSegments}) }}</p>
        <div class="dialog-actions">
          <button class="ghost-button" type="button" @click="backToDownloadChoices">{{ downloadCopy.back }}</button>
          <button class="translate-document-button" type="button" :disabled="queueBusy" @click="confirmPartialDownload">{{ downloadCopy.confirm }}</button>
        </div>
      </section>
      <template v-else>
        <fieldset class="download-versions" :disabled="queueBusy">
          <legend class="visually-hidden">{{ downloadCopy.versionLabel }}</legend>
          <label v-for="mode in (['bilingual', 'translated'] as const)" :key="mode" class="download-version" :data-mode="mode" :data-selected="downloadMode === mode">
            <input v-model="downloadMode" type="radio" name="document-download-version" :value="mode" :aria-label="mode === 'bilingual' ? downloadCopy.bilingual : downloadCopy.translated" :autofocus="downloadMode === mode">
            <span class="download-version-title">{{ mode === 'bilingual' ? downloadCopy.bilingual : downloadCopy.translated }}</span>
            <span class="download-version-hint">{{ mode === 'bilingual' ? downloadCopy.bilingualHint : downloadCopy.translatedHint }}</span>
          </label>
        </fieldset>
        <p v-if="!hasTranslation" class="download-help">{{ downloadCopy.translationRequired }}</p>
        <details v-if="hasTranslation && isPdfDocument" class="download-layout" @toggle="positionDownloadPanel">
          <summary>
            <span>{{ downloadCopy.layoutLabel }}</span>
            <span class="download-layout-value">{{ downloadPdfPresentation === 'layout' ? downloadCopy.layoutOriginal : downloadCopy.layoutReadable }}<UiIcon name="chevron-down" :size="14" /></span>
          </summary>
          <SegmentedControl class="download-layout-control" :label="downloadCopy.layoutLabel" :model-value="downloadPdfPresentation" :options="[{value: 'layout', label: downloadCopy.layoutOriginal}, {value: 'readable', label: downloadCopy.layoutReadable}]" :disabled="queueBusy" compact @update:model-value="downloadPdfPresentation = $event as PdfReadingPresentation" />
          <p class="download-layout-hint">{{ downloadPdfPresentation === 'layout' ? downloadCopy.layoutOriginalHint : downloadCopy.layoutReadableHint }}</p>
          <div class="download-pdf-extra" data-testid="download-pdf-extra">
            <span class="download-pdf-extra-label">{{ wsText('pdf.export.presetLabel') }}</span>
            <SegmentedControl class="download-layout-control" :label="wsText('pdf.export.presetLabel')" :model-value="downloadPdfQualityPreset" :options="downloadPdfPresetOptions" :disabled="queueBusy" compact @update:model-value="downloadPdfQualityPreset = $event as PdfExportQualityPreset" />
            <p class="download-layout-hint">{{ downloadPdfPresetHint }}</p>
            <label v-if="pdfPageCount > 1" class="download-pdf-range-field">
              <span>{{ wsText('pdf.export.pageRangeLabel') }}</span>
              <input v-model="downloadPdfPageRange" type="text" data-testid="download-pdf-page-range" :placeholder="wsText('pdf.scope.rangePlaceholder')" :disabled="queueBusy">
            </label>
            <p v-if="downloadPdfPageRange.trim() && !downloadPdfExportOptions.valid" class="notice warning" role="alert">{{ wsText('pdf.scope.rangeInvalid', {max: pdfPageCount}) }}</p>
            <label v-if="activeTask?.pdfAnnotations?.length" class="download-pdf-annotations-field">
              <input v-model="downloadPdfIncludeAnnotations" type="checkbox" data-testid="download-pdf-annotations" :disabled="queueBusy">
              <span>{{ wsText('pdf.export.includeAnnotations', {count: activeTask.pdfAnnotations.length}) }}</span>
            </label>
          </div>
        </details>
        <p v-if="isPdfDocument && translatedPdfFigureCount > 0" class="download-figure-badge" data-testid="download-figure-badge">{{ t('document.pdfFigures.downloadIncluded', {count: translatedPdfFigureCount}) }}</p>
      </template>
      <p v-if="!preparingDownload && downloadProgress" class="notice" role="status">{{ downloadProgress }}</p>
      <p v-if="hasTranslation && settingsChanged" class="notice warning">{{ wsText('workspace.config.settingsChanged') }}</p>
      <div v-for="(failure, index) in [originalDownloadError, downloadError].filter(Boolean)" :key="index" class="download-failure">
        <p class="notice" role="alert"><strong>{{ downloadCopy.failedTitle }}</strong>{{ getDocumentDownloadErrorCopy(language, failure) }}</p>
        <details @toggle="positionDownloadPanel"><summary>{{ downloadCopy.details }}</summary><pre data-i18n-ignore>{{ failure }}</pre></details>
      </div>
      <button v-if="!preparingDownload && !pendingDownloadMode" class="download-submit" type="button" :disabled="!hasTranslation || queueBusy || (isPdfDocument && !downloadPdfExportOptions.valid)" @click="requestDownload(downloadMode)">
        {{ downloadError ? downloadCopy.retry : downloadMode === 'bilingual' ? downloadCopy.bilingualAction : downloadCopy.translatedAction }}
      </button>
      <div v-if="!preparingDownload && !pendingDownloadMode && parsedDocument" class="download-archive-row">
        <button class="ghost-button download-archive-button" type="button" :disabled="queueBusy" data-testid="export-bilingual-archive-button" @click="exportBilingualArchiveSnapshot">{{ t('bilingualArchive.exportButton') }}</button>
        <p class="download-archive-hint">{{ t('bilingualArchive.exportHint') }}</p>
      </div>
      <footer class="download-original-row">
        <button class="download-original" type="button" :disabled="!originalDownloadSource" :title="downloadCopy.originalHint" @click="downloadOriginalDocument">{{ downloadCopy.original }}</button>
      </footer>
    </dialog>

    <PdfSourceEditor
      v-if="sourceEditTarget && parsedDocument === sourceEditTarget.document"
      :document="sourceEditTarget.document"
      :page-number="sourceEditTarget.pageNumber"
      :block-index="sourceEditTarget.blockIndex"
      :disabled="queueBusy"
      @apply="applySourceEdit"
      @restore="restoreSourceEdit"
      @close="sourceEditTarget = null"
    />
  </div>
</template>

<script setup lang="ts">
import {computed, defineAsyncComponent, defineComponent, h, markRaw, nextTick, onMounted, onUnmounted, ref, shallowRef, toRaw, watch, type PropType} from 'vue';
import {getReadableTargetLanguageLabel} from '@/src/core/config/catalog/targetLanguageLabels';
import {normalizeLanguageCode} from '@/src/core/language/codes';
import {
  buildDelimitedGrid,
  buildDocxOutline,
  buildDocxRichBlocks,
  buildGlossaryRevision,
  buildJsonGroupedRows,
  buildJsonOutline,
  buildJsonTreeNodes,
  buildPdfExportExtraOptions,
  buildSubtitleTimelineOutline,
  collectPdfFigureImageTargets,
  correctPdfSourceLines,
  countCompletedTranslations,
  createDocumentDownload,
  createDocumentMaterialId,
  createDocumentExportWorkflow,
  createDocumentRecognitionWorkflow,
  createPdfPageRecognizer,
  deriveDownloadSplitMenuState,
  deriveTranslateSplitMenuState,
  diagnoseFailure,
  documentGlossaryDestinations,
  documentSegmentsInColumns,
  documentRetryBackoff,
  DOCUMENT_HISTORY_MAX_SINGLE_FILE_BYTES,
  extractSubtitleMetadata,
  featureServiceDefinitions,
  filterAvailableTranslationServices,
  filterEnabledTranslationServices,
  findDocxBlockPage,
  formatDocumentFileSize,
  formatDocumentReaderText,
  formatDocumentTranslatedTime,
  formatJsonPath,
  generateDocumentArchive,
  getCompositeTranslationConfigFingerprint,
  getDocumentEmptyReaderHint,
  getDocumentMimeType,
  getDocxPartLabel as docxPartLabel,
  getMultilingualTargetLanguageLabel,
  getPdfWorkspaceMessage,
  GlossaryLibrarySelect,
  hasDistinctTranslation,
  hasPdfPagesNeedingOcr,
  isPdfPageOcrEligible,
  isReadingMemoryEnabled,
  isRichDocumentFormat,
  isSubtitleDocumentFormat,
  LARGE_DOCUMENT_WARNING_BYTES,
  LARGE_DOCUMENT_WARNING_SEGMENTS,
  LARGE_TEXT_WARNING_BYTES,
  loadDocxPartMetadata,
  normalizeDelimitedColumns,
  normalizeWebArticleUrl,
  options,
  paginateDelimitedRows,
  paginateDocxBlocks,
  PDF_EXPORT_PRESETS,
  PdfReader,
  pdfSourceEditTarget,
  readTranslatedServiceFromFingerprint,
  ReadAlongBar,
  recognizeHybridPdfRegions,
  recognizePdfDocument,
  reconcilePdfRecognition,
  releasePdfDocument,
  resolveDocumentReaderDescriptor,
  resolvePdfTranslationScope,
  restorePdfSourceLines,
  restoreSubtitleTags,
  scrollRichOutline,
  SegmentedControl,
  translateDocumentSegments,
  UiIcon,
  UiSelectLite,
  useUiI18n,
  withCompositeTranslationServiceOptions,
  withCustomOpenAIServiceOptions,
  type Config,
  type DelimitedGridCell,
  type DocumentBilingualLayout,
  type DocumentHistory,
  type DocumentQueueItem,
  type DocumentReadingFontFamily,
  type DocumentReadingTheme,
  type DocumentRenderMode,
  type DocxInlineRun,
  type DocxPartMetadata,
  type DocxRichParagraph,
  type ParsedDocument,
  type PdfAnnotation,
  type PdfExportProgress,
  type PdfExportQualityPreset,
  type PdfReadingPresentation,
  type PdfSourceEditResult,
  type PdfTranslationScopeMode,
  type PdfWorkspaceMessageKey,
  type RichOutlineItem,
  type UiSelectLiteOption,
  type useDocumentTasks,
} from './workspaceApi';
import WorkspaceTopbar, {type WorkspaceTopbarLabels} from './components/WorkspaceTopbar.vue';
import DocumentConfigPopover, {type DocumentConfigPopoverLabels} from './components/DocumentConfigPopover.vue';
import DocumentAppearancePopover, {type DocumentAppearanceLabels} from './components/DocumentAppearancePopover.vue';
import type {DocumentExportMenuLabels} from './components/DocumentExportMenu.vue';
import DocumentActivityPill, {type ActivityItem, type DocumentActivityLabels} from './components/DocumentActivityPill.vue';
import {getDocumentDownloadCopy, getDocumentDownloadErrorCopy} from './downloadCopy';
import {getDocumentGlossaryCopy} from './glossaryCopy';
import {readSavedAppearance, writeSavedAppearance} from './model/documentAppearance';
import {
  compatibleTranslationSettings,
  computeDocumentRequestEvidence,
  documentFailureSummary as formatDocumentFailureSummary,
  requestEvidenceKindLabel as formatRequestEvidenceKindLabel,
  type DocumentRequestEvidenceKind,
  type RawRequestEvidence,
} from './model/documentRequestEvidence';
import {buildDocumentOutlineRows, type DocumentOutlineRow} from './model/documentOutlineBuilder';
import {buildInitialJsonExpandedPaths, buildSubtitleDisplayRows, delimitedCellCoord, docxRunClasses} from './model/documentStructuredView';
import {useDocumentFocusAndMenus} from './composables/useDocumentFocusAndMenus';
import {useDocumentMaterialSync} from './composables/useDocumentMaterialSync';
import {useDocumentReadAlong} from './composables/useDocumentReadAlong';
import {useDocumentPdfFigures} from './composables/useDocumentPdfFigures';
import {useDocumentReadingMemory} from './composables/useDocumentReadingMemory';
import {useDocumentReaderZoom} from './composables/useDocumentReaderZoom';
import {useDocumentGlossaryReview, type GlossaryRetranslation} from './composables/useDocumentGlossaryReview';
import {useDocumentExportFlow, type OriginalDocumentDownloadSource} from './composables/useDocumentExportFlow';
import {useDocumentRichPreview, RICH_PREVIEW_PAGE_SIZE} from './composables/useDocumentRichPreview';
import {useDocumentReadingPriority} from './composables/useDocumentReadingPriority';
import {useDocumentLocateSegment} from './composables/useDocumentLocateSegment';
import {
  computeViewportWindowSegmentIds,
  createViewportJitScheduler,
  useDocumentTranslationBatch,
  type VisiblePageRange,
} from './composables/useDocumentTranslationBatch';
import {useDocumentSettingsModel} from './composables/useDocumentSettingsModel';
import {executeDocumentTranslation} from './composables/useDocumentTranslationRunner';
import {useDocumentEpubAssets} from './composables/useDocumentEpubAssets';
import {useDocumentBatchQueue} from './composables/useDocumentBatchQueue';

const DocumentSegmentEditor = defineAsyncComponent(() => import('./DocumentSegmentEditor.vue'));
const PdfSourceEditor = defineAsyncComponent(() => import('./PdfSourceEditor.vue'));

const READER_PAGE_SIZE = 80;
const DELIMITED_PAGE_SIZE = 50;
const EMPTY_TRANSLATIONS: readonly string[] = Object.freeze([]);
const documentFeatureDefinition = featureServiceDefinitions.find((item) => item.id === 'document')!;

const props = withDefaults(defineProps<{
  config: Config;
  hydrated: boolean;
  configSaveError: string;
  isDark: boolean;
  materialPrivate: boolean;
  historyAvailable: boolean;
  historyMutationPending: boolean;
  documentTasks: ReturnType<typeof useDocumentTasks>;
  history: DocumentHistory;
  historyCommitter: unknown;
  openingFile: boolean;
  downloadingPdf: boolean;
  importProgress: string;
  importRatio: number;
  importError: string;
  pendingMaterialResumeId?: string;
  saveConfigEditor: () => Promise<void>;
  openHistoryEntry?: (entry: {id: string}) => Promise<void>;
}>(), {
  pendingMaterialResumeId: '',
});

const emit = defineEmits<{
  (event: 'request-file-picker'): void;
  (event: 'retry-history'): void;
  (event: 'cancel-import'): void;
  (event: 'remember-open-document', id: string | null | undefined): void;
  (event: 'persist-history'): void;
  (event: 'schedule-history-save'): void;
  (event: 'refresh-history'): void;
  (event: 'update-pdf-annotations', annotations: PdfAnnotation[]): void;
  (event: 'back-to-landing'): void;
  (event: 'open-global-settings'): void;
  (event: 'load-files', files: File[], sourceUrl?: string): void;
  (event: 'select-document', item: DocumentQueueItem): void;
  (event: 'clear-import-error'): void;
}>();

const {language, t, translateLegacy} = useUiI18n();
const wsText = (key: string, values?: Record<string, string | number>): string =>
  getPdfWorkspaceMessage(language.value, key as PdfWorkspaceMessageKey, values);
const downloadCopy = computed(() => getDocumentDownloadCopy(language.value));
const glossaryCopy = computed(() => getDocumentGlossaryCopy(language.value));

const {
  documentQueue,
  activeDocumentId,
  activeTask,
  parsedDocument,
  translatedSegments,
  pdfFigureImages,
  completedCount: taskCompletedCount,
  hasTranslation: taskHasTranslation,
  setDocumentTranslationBatch,
  translationBatchVersion,
  lastBatchSegmentIds,
  confirmedTranslationIds,
  taskFingerprint,
  runState,
  editRevision,
  downloadedRevision,
  errorMessage,
  documentBatchTranslation,
  bypassCache,
} = props.documentTasks;

const taskSegments = (item: DocumentQueueItem) => (item.document ? documentSegmentsInColumns(item.document, item.delimitedColumns) : []);
const activeSegments = computed(() => (activeTask.value ? taskSegments(activeTask.value) : []));
const columnScope = computed(() => (activeTask.value?.delimitedColumns ? new Set(activeSegments.value.map(segment => segment.id)) : undefined));
const selectedDelimitedColumns = computed(() => activeTask.value?.delimitedColumns ?? parsedDocument.value!.delimitedColumns!.map(column => column.index));
const delimitedColumnOptions = computed<UiSelectLiteOption[]>(() => parsedDocument.value!.delimitedColumns!.map(column => ({
  value: column.index,
  label: column.label ? `${t('document.delimited.column', {column: column.index + 1})} · ${column.label}` : t('document.delimited.column', {column: column.index + 1}),
  disabled: selectedDelimitedColumns.value.length === 1 && selectedDelimitedColumns.value[0] === column.index,
})));

const outputMode = ref<DocumentRenderMode>('bilingual');
const outputModeOptions = computed<UiSelectLiteOption[]>(() => [
  {value: 'bilingual', label: wsText('workspace.mode.bilingual')},
  {value: 'translated', label: wsText('workspace.mode.translated')},
]);
const previewMode = ref<'source' | DocumentRenderMode>('bilingual');
const pdfPresentation = ref<PdfReadingPresentation>('layout');
const pdfScopeMode = ref<PdfTranslationScopeMode>('all');
const pdfScopeRangeInput = ref('');
const downloadPdfQualityPreset = ref<PdfExportQualityPreset>('balanced');
const downloadPdfPageRange = ref('');
const downloadPdfIncludeAnnotations = ref(true);
const downloadPdfPresentationOverride = ref<PdfReadingPresentation | null>(null);
const downloadPdfPresentation = ref<PdfReadingPresentation>('layout');

const readerControls = ref<HTMLElement | null>(null);
const outlineHost = ref<HTMLElement | null>(null);
const pdfOutlineRevision = ref(0);
const sidebarOpen = ref(typeof window !== 'undefined' && !window.matchMedia?.('(max-width: 760px)').matches);
const sidebarTab = ref<'files' | 'outline'>('outline');
const queueExpanded = ref(false);
const configPopoverOpen = ref(false);
const configAnchorEl = ref<HTMLElement | null>(null);
const readerTab = ref<'read' | 'edit'>('read');
const editorFocusSegmentId = ref<number | null>(null);
const editorRequested = ref(false);
const pdfPage = ref(1);
const readerPage = ref(1);
const visibleRange = ref<VisiblePageRange>({firstPage: 1, lastPage: 1, currentPage: 1});
const jitModeActive = ref(false);
const epubChapterIndex = ref(0);
const docxPartIndex = ref(0);
const xlsxSheetIndex = ref(0);
const delimitedViewMode = ref<'grid' | 'list'>('grid');
const jsonViewMode = ref<'table' | 'tree'>('table');
const jsonExpandedPaths = ref<Set<string>>(new Set(['$']));
const jsonTreeVisibleLimit = ref(200);
const subtitleViewMode = ref<'table' | 'stacked'>('table');
const readerScale = ref(1);
const readerZoomStyle = computed(() => ({zoom: String(readerScale.value)}));
const readingContent = ref<HTMLElement | null>(null);
const confirmDialog = ref<HTMLDialogElement | null>(null);
const downloadDialog = ref<HTMLDialogElement | null>(null);
const documentSettingsDialog = ref<HTMLDialogElement | null>(null);
const documentSettingsHeading = ref<HTMLElement | null>(null);
const glossaryReviewButton = ref<HTMLButtonElement | null>(null);
const downloadButton = ref<HTMLButtonElement | null>(null);
const downloadOpen = ref(false);
const downloadMode = ref<DocumentRenderMode>('bilingual');
const pendingDownloadMode = ref<DocumentRenderMode | null>(null);
const pendingAction = ref<'reset' | 'restart' | 'remove' | null>(null);
let pendingRemoval: DocumentQueueItem | null = null;
const partialExportAcknowledged = ref(false);
const preparingDownload = ref(false);
const cancelingDownload = ref(false);
const downloadProgress = ref('');
const downloadPdfProgress = ref<PdfExportProgress | null>(null);
const downloadError = ref('');
const downloadNotice = ref('');
const workspaceImportError = ref('');
const originalDownloadError = ref('');
const translating = ref(false);
const batchRunning = ref(false);
const batchNotice = ref('');
const liveCompletedSegments = ref(0);
const retryNotice = ref('');
const retryWaiting = ref(0);
const recognitionProgress = ref('');
const richOutline = ref<RichOutlineItem[]>([]);
const richOutlineLanguage = ref<'source' | 'translated'>('translated');
const documentAIContextOverride = ref<boolean | null>(null);
const rawRequestEvidence = shallowRef<RawRequestEvidence | null>(null);
const evidenceOpen = ref(false);
const lazyRequestEvidence = computed(() => (evidenceOpen.value ? computeDocumentRequestEvidence(rawRequestEvidence.value) : null));
const settledTranslations = shallowRef<string[]>([]);
const sourceEditTarget = shallowRef<{document: ParsedDocument; taskId: number; pageNumber: number; blockIndex: number} | null>(null);
const dismissedNotices = ref(new Set<string>());

const savedAppearance = readSavedAppearance();
const richBilingualLayout = ref<DocumentBilingualLayout>(savedAppearance.bilingualLayout);
const richReadingTheme = ref<DocumentReadingTheme>(savedAppearance.readingTheme);
const richFontFamily = ref<DocumentReadingFontFamily>(savedAppearance.fontFamily);
watch([richBilingualLayout, richReadingTheme, richFontFamily], ([bilingualLayout, readingTheme, fontFamily]) => {
  writeSavedAppearance({bilingualLayout, readingTheme, fontFamily});
});

let abortController: AbortController | null = null;
let translationRequestId = 0;
let batchGeneration = 0;
let disposed = false;
let activeGlossaryRetranslation: GlossaryRetranslation | null = null;

const translateSplitRef = ref<HTMLElement | null>(null);
const downloadSplitRef = ref<HTMLElement | null>(null);
const {
  focusMode,
  closeActionMenus,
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

const queueBusy = computed(() => translating.value || batchRunning.value || props.openingFile || props.downloadingPdf || preparingDownload.value || glossarySaving.value);
const isPdfDocument = computed(() => parsedDocument.value?.binary?.kind === 'pdf');
const isEpubDocument = computed(() => parsedDocument.value?.binary?.kind === 'epub');
const isDocxDocument = computed(() => parsedDocument.value?.binary?.kind === 'docx' || parsedDocument.value?.binary?.kind === 'doc');
const isXlsxDocument = computed(() => parsedDocument.value?.binary?.kind === 'xlsx' || parsedDocument.value?.binary?.kind === 'xls');
const isPptxDocument = computed(() => parsedDocument.value?.binary?.kind === 'pptx' || parsedDocument.value?.binary?.kind === 'ppt');
const isSubtitleDocument = computed(() => isSubtitleDocumentFormat(parsedDocument.value?.format));
const isJsonDocument = computed(() => parsedDocument.value?.format === 'json');
const isRichDocument = computed(() => isRichDocumentFormat(parsedDocument.value?.format));
const readerDescriptor = computed(() => resolveDocumentReaderDescriptor(parsedDocument.value));
const pdfPageCount = computed(() => (parsedDocument.value?.binary?.kind === 'pdf' ? parsedDocument.value.binary.pages.length : 0));
const needsOcr = computed(() => hasPdfPagesNeedingOcr(parsedDocument.value));
const articleSourceUrl = computed(() => (parsedDocument.value?.format === 'html' ? normalizeWebArticleUrl(activeTask.value?.sourceUrl) : null));
const documentHeading = computed(() => {
  const name = parsedDocument.value?.fileName || '';
  return articleSourceUrl.value ? name.replace(/\.html$/u, '') : name;
});

function toggleConfigPopover(anchor: HTMLElement | null): void {
  configAnchorEl.value = anchor;
  configPopoverOpen.value = !configPopoverOpen.value;
}

const serviceOptions = computed<UiSelectLiteOption[]>(() =>
  filterEnabledTranslationServices(
    filterAvailableTranslationServices(
      withCompositeTranslationServiceOptions(
        withCustomOpenAIServiceOptions(
          options.services,
          props.config.customOpenAIProviders,
          props.config.customScriptProviders,
        ),
        props.config.compositeTranslationProviders,
      ),
    )
      .filter((item: {disabled?: boolean}) => !item.disabled)
      .map((item: {value: string; label: string}) => ({value: item.value, label: translateLegacy(item.label)})),
    props.config.disabledTranslationServices,
  ),
);

const {
  effectiveDocumentService,
  unavailableDocumentServiceLabel,
  followDefaultLabel,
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
  config: props.config,
  documentFeatureDefinition,
  serviceOptions: computed(() => serviceOptions.value as never),
  documentAIContextOverride,
  clearRequestEvidence: () => {rawRequestEvidence.value = null;},
  t,
  translateLegacy,
});

function mapLanguageOptions(items: readonly {value: string; label: string}[], keepAutoLegacy = false): UiSelectLiteOption[] {
  return items.map(item => ({
    value: item.value,
    label: keepAutoLegacy && item.value === 'auto'
      ? translateLegacy(item.label)
      : getReadableTargetLanguageLabel(item.value, language.value),
  }));
}
const localizedDialogSourceOptions = computed(() => mapLanguageOptions(options.from, true));
const localizedDialogTargetOptions = computed(() => mapLanguageOptions(options.to));

const presetStatus = computed<'ready' | 'warning' | 'paused'>(() =>
  !props.config.on ? 'paused' : credentialWarning.value ? 'warning' : 'ready',
);
const COMPACT_LANG_ZH_CN: Record<string, string> = {
  'zh-hans': '简中',
  'zh-cn': '简中',
  zh: '简中',
  'zh-hant': '繁中',
  'zh-tw': '繁中',
  'zh-hk': '繁中',
  en: '英',
  ja: '日',
  ko: '韩',
  fr: '法',
  de: '德',
  es: '西',
  ru: '俄',
};
const COMPACT_LANG_ZH_TW: Record<string, string> = {
  ...COMPACT_LANG_ZH_CN,
  'zh-hans': '簡中',
  'zh-cn': '簡中',
  zh: '簡中',
  ko: '韓',
};
function formatCompactLanguageTag(raw: string, uiLang: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return '';
  const normalized = normalizeLanguageCode(trimmed) || trimmed;
  const lower = normalized.toLowerCase();
  const base = lower.split('-')[0] || lower;
  if (uiLang.toLowerCase().startsWith('zh')) {
    const table = /^zh-(?:tw|hk|hant)/iu.test(uiLang) ? COMPACT_LANG_ZH_TW : COMPACT_LANG_ZH_CN;
    return table[lower] || table[base] || base.toUpperCase();
  }
  if (lower === 'zh-hans' || lower === 'zh-cn' || lower === 'zh') return 'ZH';
  if (lower === 'zh-hant' || lower === 'zh-tw' || lower === 'zh-hk') return 'ZH-TW';
  return base.toUpperCase();
}
const presetServiceCompact = computed(() =>
  serviceOptions.value.find(item => item.value === effectiveDocumentService.value)?.label
  || unavailableDocumentServiceLabel.value
  || effectiveDocumentService.value,
);
const presetServiceDisplay = computed(() =>
  documentUsesModel.value && selectedDocumentModel.value ? `${presetServiceCompact.value} · ${selectedDocumentModel.value}` : presetServiceCompact.value,
);
const presetLanguageDisplay = computed(() => {
  const fromOpt = options.from.find(item => item.value === props.config.from);
  const toOpt = options.to.find(item => item.value === props.config.to);
  return `${fromOpt ? translateLegacy(fromOpt.label) : props.config.from} → ${toOpt ? translateLegacy(toOpt.label) : props.config.to}`;
});
const presetLanguageCompact = computed(() => {
  const isZh = language.value.toLowerCase().startsWith('zh');
  const target = formatCompactLanguageTag(props.config.to, language.value) || (isZh ? '自动' : 'AUTO');
  const source = formatCompactLanguageTag(props.config.from, language.value);
  return source ? `${source} → ${target}` : `→ ${target}`;
});
const presetTooltip = computed(() => `${presetServiceDisplay.value} · ${presetLanguageDisplay.value}`);

const currentFingerprint = computed(() => JSON.stringify({
  from: props.config.from,
  to: props.config.to,
  service: effectiveDocumentService.value,
  model: selectedDocumentModel.value,
  compositeConnection: getCompositeTranslationConfigFingerprint(props.config, effectiveDocumentService.value),
  glossaryIds: props.config.documentGlossaryIds,
  glossaryRevision: buildGlossaryRevision(props.config.glossaryLibraries, props.config.glossaryEnabled),
  documentAIContext: documentAIContextEnabled.value,
}));
const settingsChanged = computed(() => Boolean(taskFingerprint.value && !compatibleTranslationSettings(taskFingerprint.value, currentFingerprint.value)));

const pdfFigureTargets = computed(() => collectPdfFigureImageTargets(parsedDocument.value));
const translatedPdfFigureCount = computed(() => Object.values(pdfFigureImages.value).filter(figure => !figure.unchanged).length);
const canTranslatePdfFigures = computed(() => Boolean(isPdfDocument.value && props.hydrated && props.config.on && !credentialWarning.value && !queueBusy.value && pdfFigureTargets.value.length > 0));
const hasTranslation = computed(() => (activeTask.value?.delimitedColumns
  ? countCompletedTranslations(translatedSegments.value, activeSegments.value) > 0
  : taskHasTranslation.value) || translatedPdfFigureCount.value > 0);
const completedSegments = computed(() => translating.value ? liveCompletedSegments.value
  : activeTask.value?.delimitedColumns
    ? countCompletedTranslations(translatedSegments.value, activeSegments.value)
    : taskCompletedCount.value);
const translationComplete = computed(() => Boolean(!translating.value && !needsOcr.value && activeSegments.value.length && completedSegments.value === activeSegments.value.length));
const progress = computed(() => (activeSegments.value.length
  ? Math.min(translating.value || needsOcr.value ? 99 : 100, Math.floor(completedSegments.value / activeSegments.value.length * 100))
  : 0));
const showTranslationProgress = computed(() => Boolean(activeSegments.value.length && !recognitionProgress.value));
const translationProgressLabel = computed(() => t('document.translationProgress.count', {completed: completedSegments.value, total: activeSegments.value.length, percent: progress.value}));
const canCompare = computed(() => translating.value || hasTranslation.value || (isPdfDocument.value && Boolean(parsedDocument.value?.segments.length)));
const effectivePreviewMode = computed(() => (canCompare.value ? previewMode.value : 'source'));

const ctaState = computed<'idle' | 'running' | 'complete'>(() => {
  if (translating.value || jitModeActive.value) return 'running';
  if (translationComplete.value && (!taskFingerprint.value || taskFingerprint.value === currentFingerprint.value)) return 'complete';
  return 'idle';
});

const sameAsSource = computed(() => {
  const segments = activeSegments.value;
  if (translating.value || segments.length < 5 || !translationComplete.value) return false;
  return segments.filter(segment => !hasDistinctTranslation(segment.source, translatedSegments.value[segment.id])).length >= segments.length * 0.9;
});
const statusLabel = computed(() => translating.value
  ? recognitionProgress.value || (pdfFigureProgress.value ? t('document.pdfFigures.progress', pdfFigureProgress.value) : runState.value === 'failed' ? t('document.translationProgress.collectingAfterFailure') : retryWaiting.value ? t('document.translationProgress.waitingRetry') : completedSegments.value === activeSegments.value.length ? t('document.translationProgress.finishing') : wsText('workspace.status.translating'))
  : jitModeActive.value
    ? wsText('workspace.jit.running', {percent: progress.value})
    : pdfFigureProgress.value
      ? t('document.pdfFigures.progress', pdfFigureProgress.value)
      : runState.value === 'paused'
        ? wsText('workspace.status.paused')
        : runState.value === 'failed'
          ? wsText('workspace.status.failed')
          : needsOcr.value
            ? t('document.pdfReading.scanned')
            : isPdfDocument.value && !activeSegments.value.length
              ? t('document.pdfReading.selectableSource')
              : translationComplete.value
                ? (sameAsSource.value ? wsText('workspace.status.sameAsSource') : wsText('workspace.status.complete'))
                : hasTranslation.value
                  ? wsText('workspace.status.partial')
                  : wsText('workspace.status.ready'));

const compactStatusText = computed(() => {
  if (!translating.value && !jitModeActive.value && !pdfFigureProgress.value && runState.value === 'ready' && !needsOcr.value && !hasTranslation.value && activeSegments.value.length > 0) {
    return '';
  }
  return statusLabel.value;
});
const compactProgressText = computed(() => {
  const total = activeSegments.value.length;
  if (!showTranslationProgress.value || !total) return '';
  if (translating.value || jitModeActive.value) return `${completedSegments.value}/${total} (${progress.value}%)`;
  if (translationComplete.value) return wsText('workspace.status.segments', {total});
  if (hasTranslation.value || runState.value === 'paused' || runState.value === 'failed') return `${completedSegments.value}/${total}`;
  return wsText('workspace.status.segments', {total});
});
const translationActionLabel = computed(() => settingsChanged.value ? wsText('workspace.cta.retranslateWithSettings') : translationComplete.value ? wsText('workspace.cta.retranslate') : runState.value === 'failed' ? t('document.translationRecovery.retry') : hasTranslation.value || runState.value === 'paused' ? wsText('split.translate.resume') : wsText('workspace.cta.start'));
const previousTranslatedServiceLabel = computed(() => {
  const serviceId = readTranslatedServiceFromFingerprint(taskFingerprint.value);
  if (!serviceId) return '';
  return serviceOptions.value.find(item => item.value === serviceId)?.label || serviceId;
});
const translatedMetaTime = computed(() => (hasTranslation.value && !translating.value ? formatDocumentTranslatedTime(activeTask.value?.translatedAt, language.value) : ''));
const translatedMetaLabel = computed(() => translatedMetaTime.value);
const translatedMetaTooltip = computed(() => {
  const timestamp = activeTask.value?.translatedAt;
  if (!translatedMetaTime.value || !timestamp) return '';
  const exactTime = new Date(timestamp).toLocaleString(language.value, {year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false});
  return previousTranslatedServiceLabel.value
    ? t('document.landing.translatedWithServiceAt', {service: previousTranslatedServiceLabel.value, time: exactTime})
    : t('document.landing.translatedAt', {time: exactTime});
});
const statusMetaTooltip = computed(() => [showTranslationProgress.value ? translationProgressLabel.value : '', translatedMetaTooltip.value].filter(Boolean).join(' · '));

const originalDownloadSource = computed<OriginalDocumentDownloadSource | null>(() => {
  const item = activeTask.value;
  if (!item?.document) return null;
  if (item.originalFile) return {fileName: item.name, blob: item.originalFile};
  return item.bytes ? {fileName: item.name, bytes: item.bytes, mimeType: item.mimeType || getDocumentMimeType(item.document.format)} : null;
});

const pdfTranslationScope = computed(() => resolvePdfTranslationScope(
  parsedDocument.value,
  pdfScopeMode.value,
  pdfScopeMode.value === 'current' ? pdfPage.value : 1,
  pdfScopeMode.value === 'range' ? pdfScopeRangeInput.value : '',
));
const downloadPdfPresetOptions = computed(() => PDF_EXPORT_PRESETS.map(preset => ({value: preset.id, label: wsText(preset.labelKey)})));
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
const currentPdfPageOcrEligible = computed(() => (parsedDocument.value?.binary?.kind === 'pdf' ? isPdfPageOcrEligible(parsedDocument.value.binary.pages[pdfPage.value - 1]) : false));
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

const activeFileSizeBytes = computed(() => activeTask.value?.bytes?.byteLength ?? activeTask.value?.originalFile?.size ?? 0);
const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;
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
  const exceedsSize = doc.binary ? sizeBytes >= LARGE_DOCUMENT_WARNING_BYTES : sizeBytes >= LARGE_TEXT_WARNING_BYTES;
  if (!exceedsSize && activeSegments.value.length <= LARGE_DOCUMENT_WARNING_SEGMENTS) return '';
  return t('document.landing.largeFileNotice', {size: formatDocumentFileSize(sizeBytes), segments: activeSegments.value.length});
});
const legacyOfficeExportNotice = computed(() => {
  const format = parsedDocument.value?.format;
  if (format !== 'doc' && format !== 'ppt' && format !== 'xls') return '';
  const target = format === 'doc' ? 'docx' : format === 'ppt' ? 'pptx' : 'xlsx';
  return t('document.landing.legacyOfficeExportNote', {target});
});
const pdfSourceCharacterWarning = computed(() => {
  const doc = parsedDocument.value;
  if (doc?.binary?.kind !== 'pdf') return false;
  const anomalous = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
  return doc.binary.pages.some(page => page.blocks.some(block => anomalous.test(block.source ?? ''))) || doc.segments.some(segment => anomalous.test(segment.source));
});
const pdfOcrReviewPages = computed(() => (parsedDocument.value?.binary?.kind === 'pdf'
  ? parsedDocument.value.binary.pages.filter(page => page.ocrReviewRegions?.length).map(page => page.pageNumber)
  : []));
const translationFailureVisible = computed(() => Boolean(runState.value === 'failed' && errorMessage.value && !credentialWarning.value && !props.configSaveError));
const documentFailureSummary = (message: string): string => formatDocumentFailureSummary(message, t);
const requestEvidenceKindLabel = (kind: DocumentRequestEvidenceKind): string => formatRequestEvidenceKindLabel(kind, t);
const evidenceSummaryText = computed(() => lazyRequestEvidence.value
  ? t('document.requestEvidence.summary', {segments: lazyRequestEvidence.value.segmentCount, context: lazyRequestEvidence.value.contextItems.length, glossaryHits: lazyRequestEvidence.value.glossaryOccurrences})
  : '');

// 将所有零散提示收敛为单槽位有序列表（仅最高优先级一条显示在胶囊中）。
const activityItems = computed<ActivityItem[]>(() => {
  const list: ActivityItem[] = [];
  const activeImportError = workspaceImportError.value || props.importError;
  if (activeImportError) list.push({id: 'import-error', tone: 'error', text: activeImportError, pillText: wsText('workspace.activity.pill.importError'), dismissible: Boolean(workspaceImportError.value)});
  if (activeTask.value?.historyReadUnavailable || activeTask.value?.historyConflict) {
    list.push({
      id: 'history-unavailable',
      tone: 'warning',
      text: t(activeTask.value.historyConflict ? 'document.historyConflict' : 'document.historyReadUnavailable'),
      pillText: wsText('workspace.activity.pill.historyNotice'),
      actionLabel: t('document.historyRetry'),
      actionDisabled: queueBusy.value,
      testId: 'document-history-unavailable',
    });
  }
  if (props.configSaveError || credentialWarning.value) {
    list.push({id: 'config-error', tone: 'error', text: props.configSaveError || credentialWarning.value!, pillText: wsText('workspace.activity.pill.configError'), actionLabel: wsText('workspace.config.configure')});
  } else if (translationFailureVisible.value) {
    list.push({
      id: 'translation-failure',
      tone: 'error',
      text: documentFailureSummary(errorMessage.value),
      pillText: wsText('workspace.activity.pill.translationFailed'),
      detail: errorMessage.value,
      actionLabel: t('document.translationRecovery.switchService'),
      testId: 'document-translation-recovery',
    });
  } else if (retryNotice.value) {
    list.push({
      id: 'retry-notice',
      tone: 'warning',
      text: documentFailureSummary(retryNotice.value),
      pillText: wsText('workspace.activity.pill.retrying'),
      detail: retryNotice.value,
      actionLabel: translating.value && retryWaiting.value ? t('document.translationRecovery.switchService') : undefined,
    });
  } else if (errorMessage.value) {
    list.push({id: 'error', tone: 'error', text: errorMessage.value});
  }
  if (props.openingFile || props.downloadingPdf) {
    list.push({id: 'import-progress', tone: 'info', text: props.importProgress || t('document.pdfReading.downloading'), actionLabel: t('document.pdfReading.cancelImport')});
  }
  if (!downloadOpen.value && !preparingDownload.value && downloadError.value) {
    list.push({id: 'download-error', tone: 'error', text: `${downloadCopy.value.failedTitle}${getDocumentDownloadErrorCopy(language.value, downloadError.value)}`, pillText: wsText('workspace.activity.pill.exportFailed'), actionLabel: downloadCopy.value.retry, testId: 'direct-download-error'});
  }
  if (pdfOcrReviewPages.value.length) {
    list.push({id: 'ocr-review', tone: 'warning', text: t('document.pdfReading.ocrReview', {count: pdfOcrReviewPages.value.length}), pillText: wsText('workspace.activity.pill.ocrReview'), actionLabel: t('document.pdfReading.reviewOriginal'), testId: 'document-pdf-ocr-review'});
  }
  if (pdfSourceCharacterWarning.value && !dismissedNotices.value.has('pdf-source-warning')) {
    list.push({id: 'pdf-source-warning', tone: 'warning', text: t('document.pdfReading.sourceCharacterWarning'), pillText: wsText('workspace.activity.pill.sourceWarning'), dismissible: true, testId: 'document-pdf-source-warning'});
  }
  if (historyPayloadSkippedNotice.value && !dismissedNotices.value.has('history-skip')) {
    list.push({id: 'history-skip', tone: 'info', text: historyPayloadSkippedNotice.value, pillText: wsText('workspace.activity.pill.historyNotice'), dismissible: true, testId: 'document-history-payload-skipped'});
  }
  if (largeFileNoticeMessage.value && !dismissedNotices.value.has('large-file')) {
    list.push({id: 'large-file', tone: 'info', text: largeFileNoticeMessage.value, pillText: wsText('workspace.activity.pill.largeFile'), dismissible: true, testId: 'document-large-file-notice'});
  }
  if (legacyOfficeExportNotice.value && !dismissedNotices.value.has('legacy-office')) {
    list.push({id: 'legacy-office', tone: 'info', text: legacyOfficeExportNotice.value, pillText: wsText('workspace.activity.pill.legacyOffice'), dismissible: true, testId: 'document-legacy-office-notice'});
  }
  if (pendingGlossaryRetranslation.value && !queueBusy.value) {
    list.push({id: 'glossary-retry', tone: 'info', text: glossaryCopy.value.retry, actionLabel: glossaryCopy.value.retry});
  }
  if (glossaryNotice.value && !dismissedNotices.value.has('glossary-notice')) {
    list.push({id: 'glossary-notice', tone: 'info', text: glossaryNotice.value, dismissible: true});
  }
  if (downloadNotice.value) {
    list.push({id: 'toast', tone: 'success', text: downloadNotice.value, dismissible: true});
  }
  return list;
});

function handleActivityAction(id: string): void {
  if (id === 'history-unavailable') emit('retry-history');
  else if (id === 'config-error') {configPopoverOpen.value = true;}
  else if (id === 'translation-failure' || id === 'retry-notice') pauseAndChangeService();
  else if (id === 'import-progress') emit('cancel-import');
  else if (id === 'download-error') openDownload(true);
  else if (id === 'ocr-review') void reviewPdfOcrSource();
  else if (id === 'glossary-retry') void resumeGlossaryRetranslation();
}

function handleActivityDismiss(id: string): void {
  if (id === 'toast') {clearTaskbarToast(); return;}
  if (id === 'glossary-notice') {glossaryNotice.value = ''; return;}
  const next = new Set(dismissedNotices.value);
  next.add(id);
  dismissedNotices.value = next;
}

const topbarLabels = computed<WorkspaceTopbarLabels>(() => ({
  topbarAria: '当前文档与翻译任务',
  backHome: t('document.pdfReading.homeBack'),
  toggleSidebar: translateLegacy('文件与目录'),
  viewSourceUrl: wsText('workspace.topbar.viewSourceUrl'),
  readingModeAria: '阅读方式',
  workspaceTabAria: '文档工作区',
  modeSource: wsText('workspace.mode.source'),
  modeBilingual: wsText('workspace.mode.bilingual'),
  modeTranslated: wsText('workspace.mode.translated'),
  tabRead: wsText('workspace.tab.read'),
  tabEdit: wsText('workspace.tab.edit'),
  jitLabel: wsText('workspace.jit.label'),
  jitHint: wsText('workspace.jit.hint'),
  jitRunning: wsText('workspace.jit.running', {percent: progress.value}),
  stopJit: wsText('workspace.cta.stopJit'),
  switchFull: wsText('workspace.cta.switchFull'),
  pause: t('document.batch.pause'),
  pausePercent: wsText('workspace.cta.pause', {percent: progress.value}),
  exportBilingual: wsText('workspace.cta.exportBilingual'),
  exportShort: wsText('workspace.cta.exportShort'),
  exporting: wsText('split.download.exporting'),
  moreTranslateActions: wsText('split.translate.moreActions'),
  moreExportActions: wsText('split.download.moreActions'),
  resume: wsText('split.translate.resume'),
  retryFailed: wsText('split.translate.retryFailed'),
  retranslateAll: wsText('split.translate.retranslateAll'),
  retranslateAllHint: wsText('split.translate.retranslateAllHint'),
  pdfScopeHeading: wsText('split.translate.scopeHeading'),
  pdfScopeAll: wsText('pdf.scope.all'),
  pdfScopeCurrent: wsText('pdf.scope.current', {page: pdfPage.value}),
  pdfScopeCustom: wsText('split.translate.scopeCustom'),
  rerecognizePage: wsText('split.translate.rerecognizePage', {page: pdfPage.value}),
  search: wsText('workspace.topbar.search'),
  more: wsText('workspace.topbar.more'),
  focusMode: wsText('workspace.status.focusMode'),
  readAlong: t('readAlong.open'),
  changeDocument: wsText('workspace.sidebar.changeFile'),
  globalSettings: wsText('workspace.topbar.globalSettings'),
  progressAria: t('document.translationProgress.label'),
}));

const exportMenuLabels = computed<DocumentExportMenuLabels>(() => ({
  bilingual: wsText('split.download.bilingual'),
  defaultBadge: wsText('split.download.defaultBadge'),
  translatedOnly: wsText('split.download.translatedOnly'),
  originalFile: wsText('split.download.originalFile'),
  archiveSnapshot: t('bilingualArchive.exportButton'),
  pdfPresentationHeading: wsText('split.download.pdfPresentationHeading'),
  pdfQualityHeading: wsText('split.download.pdfQualityHeading'),
  layoutOriginal: downloadCopy.value.layoutOriginal,
  layoutReadable: downloadCopy.value.layoutReadable,
  moreOptions: wsText('split.download.moreOptions'),
}));

const appearanceLabels = computed<Partial<DocumentAppearanceLabels>>(() => ({
  appearance: wsText('workspace.topbar.appearance'),
  presentation: t('document.pdfReading.presentationLabel'),
  pdfLayout: wsText('workspace.appearance.pdfLayout'),
  pdfReflow: wsText('workspace.appearance.pdfReflow'),
  bilingualSplit: t('document.pdfReading.bilingualSplit'),
  bilingualStacked: t('document.pdfReading.bilingualStacked'),
  theme: t('document.pdfReading.theme'),
  themeAuto: t('document.pdfReading.theme.auto'),
  themeSepia: t('document.pdfReading.theme.sepia'),
  themeGreen: t('document.pdfReading.theme.mint'),
  themeDark: t('document.pdfReading.theme.dark'),
  font: t('document.pdfReading.styleFont'),
  fontSans: t('document.pdfReading.styleFont.sans'),
  fontSerif: t('document.pdfReading.styleFont.serif'),
  textSize: wsText('workspace.appearance.textSize'),
  zoomOut: t('document.pdfReading.zoomOut'),
  zoomIn: t('document.pdfReading.zoomIn'),
  resetZoom: t('document.readerZoom.reset'),
  lineSpacing: wsText('workspace.appearance.lineSpacing'),
  paragraphSpacing: wsText('workspace.appearance.paragraphSpacing'),
  hoverHighlight: wsText('workspace.appearance.hoverHighlight'),
}));

const activityLabels = computed<DocumentActivityLabels>(() => ({
  activityLabel: wsText('workspace.activity.label'),
  empty: wsText('workspace.activity.empty'),
  close: downloadCopy.value.close,
  dismiss: wsText('workspace.activity.dismiss'),
  details: t('document.translationRecovery.details'),
  evidenceTitle: t('document.requestEvidence.title'),
  evidenceContextDisabled: t('document.requestEvidence.contextDisabled'),
  evidenceContextEmpty: t('document.requestEvidence.contextEmpty'),
}));

const configPopoverLabels = computed<Partial<DocumentConfigPopoverLabels>>(() => ({
  title: wsText('workspace.config.title'),
  close: downloadCopy.value.close,
  done: t('document.landing.settingsDone'),
  sourceLanguage: wsText('workspace.config.sourceLanguage'),
  targetLanguage: wsText('workspace.config.targetLanguage'),
  service: wsText('workspace.config.service'),
  model: wsText('workspace.config.model'),
  manageModels: wsText('workspace.config.manageModels'),
  configure: wsText('workspace.config.configure'),
  settingsChanged: wsText('workspace.config.settingsChanged'),
  batchLabel: t('document.batchTranslation.label'),
  batchHint: t('document.batchTranslation.hint'),
  imagesLabel: t('document.pdfFigures.settingLabel'),
  imagesHint: t('document.pdfFigures.settingHint'),
  contextLabel: t('document.requestEvidence.contextToggle'),
  contextHint: t('document.requestEvidence.contextHint'),
  contextUnavailable: t('document.requestEvidence.contextUnavailable'),
  inheritGlobal: t('document.requestEvidence.inheritGlobal'),
  extractGlossary: glossaryCopy.value.extract,
  pdfScopeLabel: wsText('pdf.scope.label'),
  pdfScopeAll: wsText('workspace.config.scopeAll'),
  pdfScopeCurrent: wsText('workspace.config.scopeCurrent', {page: pdfPage.value}),
  pdfScopeRange: wsText('workspace.config.scopeRange'),
  pdfRangePlaceholder: wsText('pdf.scope.rangePlaceholder'),
  pdfRangeInvalid: wsText('pdf.scope.rangeInvalid', {max: pdfPageCount.value}),
  editSource: t('document.sourceEdit.open'),
  rerecognizePage: t('document.sourceEdit.rerecognize', {page: pdfPage.value}),
  globalSettings: wsText('workspace.topbar.globalSettings'),
  moreTools: wsText('workspace.config.moreTools'),
}));

const glossaryModeOptions = computed<UiSelectLiteOption[]>(() => [
  {value: 'inherit', label: t('glossary.inherit')},
  {value: 'none', label: t('glossary.none')},
  {value: 'selected', label: t('glossary.choose'), disabled: !props.config.glossaryLibraries.length},
]);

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
  materialPrivate: props.materialPrivate,
  isDisposed: () => disposed,
  isExtensionEnabled: () => Boolean(props.config.on),
  activeDocumentId,
  activeTask,
  parsedDocument,
  isPdfDocument,
  isDocxDocument,
  isXlsxDocument,
  isEpubDocument,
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
  importError: workspaceImportError,
  restoring: ref(false),
  historyLoadChecked: (fingerprint) => props.history.loadChecked(fingerprint),
  openHistory: async (entry) => {if (props.openHistoryEntry) await props.openHistoryEntry(entry);},
  focusNativeReader: (event) => focusNativeReader(event),
  historyOpenUnavailableText: () => t('document.historyOpenUnavailable'),
});

let activeRecognitionStreamHooks: {priorityPage?: () => number | undefined; onPageRecognized?: (event: {pageNumber: number; document: ParsedDocument; newSegmentIds: number[]; completedPages: number; totalPages: number; failedPageError?: string}) => void} | null = null;
const recognitionWorkflow = createDocumentRecognitionWorkflow({
  recognize: (document, recognize, opts) => recognizePdfDocument(document, recognize, {
    ...opts,
    ...(activeRecognitionStreamHooks?.priorityPage ? {priorityPage: activeRecognitionStreamHooks.priorityPage} : {}),
    ...(activeRecognitionStreamHooks?.onPageRecognized ? {onPageRecognized: activeRecognitionStreamHooks.onPageRecognized} : {}),
  }),
  createRecognizer: lang => createPdfPageRecognizer(lang),
  onProgress: prog => {recognitionProgress.value = prog ? t('document.pdfReading.recognizing', prog) : '';},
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
  config: props.config,
  isDisposed: () => disposed,
  isHydrated: () => props.hydrated,
  hasCredentialWarning: () => Boolean(credentialWarning.value),
  isQueueBusy: () => queueBusy.value,
  canTranslatePdfFigures,
  canSaveDocumentMemory: computed(() => canSaveDocumentMemory.value),
  canPromoteDocumentGlossary: computed(() => canPromoteDocumentGlossary.value),
  translatedPdfFigureCount,
  parsedDocument,
  activeTask,
  pdfFigureImages,
  taskFingerprint,
  currentFingerprint,
  editRevision,
  effectiveDocumentService,
  documentUsesModel,
  documentModelValue,
  documentBatchTranslation,
  bypassCache,
  pdfPage,
  showTaskbarToast,
  t,
});

const exportWorkflow = createDocumentExportWorkflow({
  createDownload: (document, translations, mode, opts) => createDocumentDownload(document, translations, mode, opts),
  createArchive: async () => {const {default: JSZip} = await import('jszip'); return new JSZip();},
  generateArchive: (archive, opts, prog) => generateDocumentArchive(archive, opts, prog),
  isActiveTask: task => activeTask.value === task,
  containsTask: task => documentQueue.value.includes(task),
  createUrl: blob => URL.createObjectURL(blob),
  revokeUrl: url => URL.revokeObjectURL(url),
  triggerDownload: (url, fileName) => {const a = window.document.createElement('a'); a.href = url; a.download = fileName; a.click();},
  onState: ({busy, canceling}) => {preparingDownload.value = busy; cancelingDownload.value = canceling;},
  onStart: kind => {
    if (kind === 'batch') batchNotice.value = '';
    else {downloadProgress.value = ''; downloadPdfProgress.value = null; downloadError.value = '';}
  },
  onProgress: prog => {
    const label = 'pdf' in prog ? (prog.pdf.phase === 'saving' ? t('document.export.saving') : t('document.export.pages', {completed: prog.pdf.completedPages, total: prog.pdf.totalPages})) : 'percent' in prog ? t('document.export.packaging', {percent: Math.floor(prog.percent)}) : t('document.export.saving');
    if (prog.kind === 'batch') batchNotice.value = prog.name ? `${prog.name} · ${label}` : label;
    else {downloadProgress.value = label; if ('pdf' in prog) downloadPdfProgress.value = prog.pdf;}
  },
  onComplete: (kind, count) => {
    if (kind === 'batch') batchNotice.value = t('document.batch.downloaded', {count});
    else {downloadNotice.value = '已生成下载文件，请在浏览器下载列表中查看。'; downloadProgress.value = ''; downloadPdfProgress.value = null; downloadDialog.value?.close();}
  },
  onError: (kind, error, canceled) => {
    if (kind === 'batch') batchNotice.value = canceled ? t('document.export.canceled') : t('document.batch.downloadFailed', {error: error instanceof Error ? error.message : String(error)});
    else {downloadPdfProgress.value = null; downloadProgress.value = canceled ? t('document.export.canceled') : ''; if (!canceled) downloadError.value = error instanceof Error ? error.message : String(error);}
  },
  onNoticeExpired: () => {clearTaskbarToast();},
});

const completeItem = (item: DocumentQueueItem) => {
  void translationBatchVersion.value;
  const segments = taskSegments(item);
  return Boolean(segments.length && !hasPdfPagesNeedingOcr(item.document) && !(item.id === activeDocumentId.value && translating.value) && countCompletedTranslations(item.translations, segments) === segments.length);
};
const batchCompletedCount = computed(() => {
  void translationBatchVersion.value;
  return documentQueue.value.filter(completeItem).length;
});
const batchPendingCount = computed(() => {
  void translationBatchVersion.value;
  return documentQueue.value.filter(item => item.document && !completeItem(item)).length;
});

function releaseDocumentPreview(document: ParsedDocument | null): void {
  if (document?.binary?.kind === 'pdf') releasePdfDocument(document.binary.bytes);
}

const {queueStatus, startBatch, removeDocument, downloadBatch} = useDocumentBatchQueue({
  config: props.config,
  isDisposed: () => disposed,
  isHydrated: () => props.hydrated,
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
  selectDocument: (item) => selectDocument(item),
  startTranslation,
  isFatalFailure: () => {
    if (runState.value !== 'failed' || !errorMessage.value) return false;
    const code = diagnoseFailure(errorMessage.value).code;
    return code === 'authentication' || code === 'model-configuration' || code === 'configuration'
      || code === 'context-invalid' || code === 'rate-limit';
  },
  releaseDocumentPreview,
  rememberOpenDocument: (id) => emit('remember-open-document', id),
  clearSelection: () => props.documentTasks.clearSelection(),
  exportBatch: (completed, mode, pdfPres, extra) => exportWorkflow.batch(completed, mode, pdfPres, extra as Parameters<typeof exportWorkflow.batch>[3]),
  t,
  translateLegacy,
});

function queueProgress(item: DocumentQueueItem): number {
  void translationBatchVersion.value;
  if (item.id === activeDocumentId.value) return progress.value;
  const segments = taskSegments(item);
  return segments.length ? Math.min(hasPdfPagesNeedingOcr(item.document) ? 99 : 100, Math.floor(countCompletedTranslations(item.translations, segments) / segments.length * 100)) : 0;
}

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
  isRichDocument,
  isEpubDocument,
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
  effectivePreviewMode,
  richBilingualLayout,
  richReadingTheme,
  richFontFamily,
  isDark: computed(() => props.isDark),
  articleSourceUrl,
  richOutline,
  downloadNotice,
  history: props.history as never,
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
  isPdfDocument,
  isRichDocument,
  readerTab,
  readerScale,
  readingContent,
  richFrame,
  getLoadedRichDocument,
});

const docxParts = computed(() => (parsedDocument.value?.binary?.kind === 'docx' || parsedDocument.value?.binary?.kind === 'doc' ? parsedDocument.value.binary.parts : []));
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
const currentDocxAllBlocks = computed(() => (isDocxDocument.value && readerTab.value === 'read' && parsedDocument.value && currentDocxPart.value && typeof buildDocxRichBlocks === 'function'
  ? buildDocxRichBlocks(currentDocxPart.value, parsedDocument.value.segments, EMPTY_TRANSLATIONS, currentDocxPartMeta.value ?? undefined)
  : []));
const currentDocxPaginated = computed(() => paginateDocxBlocks(currentDocxAllBlocks.value, readerPage.value, READER_PAGE_SIZE, translatedSegments.value));
const docxParagraphShowsSource = (p: DocxRichParagraph) => effectivePreviewMode.value !== 'translated' || Boolean(p.translationText && !p.hasDistinctTranslation);
const docxParagraphShowsTranslation = (p: DocxRichParagraph) => effectivePreviewMode.value !== 'source' && (!p.translationText || p.hasDistinctTranslation);
const DocxRunList = defineComponent({
  name: 'DocxRunList',
  props: {runs: {type: Array as PropType<readonly DocxInlineRun[]>, required: true}},
  setup(runProps) {
    return () => runProps.runs.map((run, index) => {
      if (run.href) {
        const external = !run.href.startsWith('#');
        return h('a', {key: index, class: ['docx-inline-link', docxRunClasses(run)], href: run.href, target: external ? '_blank' : undefined, rel: external ? 'noopener noreferrer' : undefined}, run.text);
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

const xlsxSheets = computed(() => (parsedDocument.value?.binary?.kind === 'xlsx' || parsedDocument.value?.binary?.kind === 'xls' ? parsedDocument.value.binary.sheets : []));
const currentXlsxSheet = computed(() => xlsxSheets.value[xlsxSheetIndex.value]);
const rowForSegment = (segment: ParsedDocument['segments'][number]) => ({
  ...segment,
  index: segment.id,
  translation: isSubtitleDocument.value ? restoreSubtitleTags(segment.source, translatedSegments.value[segment.id] || '') : translatedSegments.value[segment.id] || '',
});
const pageRows = <T,>(rows: readonly T[]) => rows.slice((readerPage.value - 1) * READER_PAGE_SIZE, readerPage.value * READER_PAGE_SIZE);
const previewRows = computed(() => pageRows(activeSegments.value).map(rowForSegment));
const currentXlsxRows = computed(() => {
  const doc = parsedDocument.value;
  const sheet = currentXlsxSheet.value;
  if (!doc || !sheet) return [];
  return pageRows(sheet.cellSegments).map(({cellRef, segmentIndex}) => ({
    index: segmentIndex,
    cellRef,
    source: doc.segments[segmentIndex]?.source || '',
    translation: translatedSegments.value[segmentIndex] || '',
  }));
});
const delimitedGrid = computed(() => (parsedDocument.value?.delimitedColumns && delimitedViewMode.value === 'grid' && readerTab.value === 'read' && typeof buildDelimitedGrid === 'function'
  ? buildDelimitedGrid(parsedDocument.value, EMPTY_TRANSLATIONS, {selectedColumns: selectedDelimitedColumns.value})
  : null));
const delimitedPaginated = computed(() => (delimitedGrid.value && typeof paginateDelimitedRows === 'function'
  ? paginateDelimitedRows(delimitedGrid.value, readerPage.value, DELIMITED_PAGE_SIZE, translatedSegments.value)
  : null));
const delimitedVisibleRows = computed(() => {
  const grid = delimitedGrid.value;
  const paged = delimitedPaginated.value;
  if (!grid || !paged) return [];
  const header = paged.headerRow ?? grid.headerRow;
  return paged.page === 1 && header ? [header, ...paged.rows] : paged.rows;
});
const delimitedCellShowsSource = (cell: DelimitedGridCell) => effectivePreviewMode.value !== 'translated' || Boolean(cell.translation && !hasDistinctTranslation(cell.raw, cell.translation));
const delimitedCellShowsTranslation = (cell: DelimitedGridCell) => effectivePreviewMode.value !== 'source' && (!cell.translation || hasDistinctTranslation(cell.raw, cell.translation));
const jsonGrouped = computed(() => (isJsonDocument.value && jsonViewMode.value === 'table' && readerTab.value === 'read' && parsedDocument.value
  ? buildJsonGroupedRows(parsedDocument.value, translatedSegments.value, readerPage.value, READER_PAGE_SIZE)
  : null));
const jsonTreeNodes = computed(() => (isJsonDocument.value && jsonViewMode.value === 'tree' && readerTab.value === 'read' && parsedDocument.value
  ? buildJsonTreeNodes(parsedDocument.value, translatedSegments.value, jsonExpandedPaths.value, {maxNodes: jsonTreeVisibleLimit.value + 1})
  : []));
const visibleJsonTreeNodes = computed(() => jsonTreeNodes.value.slice(0, jsonTreeVisibleLimit.value));
const toggleJsonTreePath = (path: string) => {
  const next = new Set(jsonExpandedPaths.value);
  if (next.has(path)) next.delete(path); else next.add(path);
  jsonExpandedPaths.value = next;
};
const subtitleMetadata = computed(() => extractSubtitleMetadata(parsedDocument.value!));
const subtitleLrcMeta = computed(() => {
  const lrc = subtitleMetadata.value?.lrc;
  return lrc && (lrc.title || lrc.artist || lrc.album) ? lrc : null;
});
const subtitleDisplayRows = computed(() => buildSubtitleDisplayRows(previewRows.value, parsedDocument.value?.format, subtitleMetadata.value?.cues, effectivePreviewMode.value, readerText));
const readerText = (value: string) => formatDocumentReaderText(parsedDocument.value?.format, value);
const waitingTranslationLabel = computed(() => {void language.value; return translateLegacy('等待翻译…');});
const emptyReaderHint = computed(() => getDocumentEmptyReaderHint(parsedDocument.value));

const readerPageCount = computed(() => {
  if (isPdfDocument.value) return 1;
  if (isRichDocument.value) return richPaginated.value ? Math.max(1, Math.ceil(parsedDocument.value!.segments.length / RICH_PREVIEW_PAGE_SIZE)) : 1;
  if (isDocxDocument.value) return currentDocxPaginated.value.totalPages;
  if (isXlsxDocument.value) return Math.max(1, Math.ceil((currentXlsxSheet.value?.cellSegments.length || 0) / READER_PAGE_SIZE));
  if (parsedDocument.value?.delimitedColumns && delimitedViewMode.value === 'grid') return delimitedPaginated.value?.totalPages ?? 1;
  if (isJsonDocument.value && jsonViewMode.value === 'tree') return 1;
  return Math.max(1, Math.ceil(activeSegments.value.length / READER_PAGE_SIZE));
});

const documentOutline = computed<RichOutlineItem[]>(() => {
  const doc = parsedDocument.value;
  if (doc?.binary?.kind === 'docx' || doc?.binary?.kind === 'doc') {
    return buildDocxOutline(doc.binary.parts, doc.segments, settledTranslations.value).map(item => ({index: item.segmentIndex, level: item.level, source: item.source, translation: item.translation}));
  }
  return richOutline.value;
});
const jsonOutlineEntries = computed(() => (isJsonDocument.value && parsedDocument.value && typeof buildJsonOutline === 'function' ? buildJsonOutline(parsedDocument.value, settledTranslations.value, READER_PAGE_SIZE) : []));
const subtitleTimelineBuckets = computed(() => (isSubtitleDocument.value && parsedDocument.value && typeof buildSubtitleTimelineOutline === 'function' ? buildSubtitleTimelineOutline(activeSegments.value, settledTranslations.value, {pageSize: READER_PAGE_SIZE}) : []));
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
const hasOutline = computed(() => isPdfDocument.value || outlineRows.value.length > 0);
const activeSidebarTab = computed(() => (hasOutline.value ? sidebarTab.value : 'files'));

const canEditPdfSource = computed(() => {
  const doc = parsedDocument.value;
  return doc?.binary?.kind === 'pdf' && doc.binary.pages.find(page => page.pageNumber === pdfPage.value)?.blocks.some((_, index) => pdfSourceEditTarget(doc, pdfPage.value, index));
});

const glossaryDestinations = computed(() => documentGlossaryDestinations(props.config));
const glossaryDestinationOptions = computed<UiSelectLiteOption[]>(() => [
  ...glossaryDestinations.value.map(library => ({value: library.id, label: library.name})),
  {value: '', label: glossaryCopy.value.newLibrary},
]);
const glossaryScope = computed(() => {
  const library = glossaryDestinations.value.find(item => item.id === glossaryDestinationId.value);
  const source = library ? library.sourceLanguage : props.config.from === 'auto' ? 'en' : props.config.from;
  const target = library ? library.targetLanguage : props.config.to;
  const label = (code: string) => (code ? getMultilingualTargetLanguageLabel(code, code, language.value) : glossaryCopy.value.anyLanguage);
  return `${label(source)} → ${label(target)}`;
});
const canExtractGlossary = computed(() => props.hydrated && props.config.on && documentSupportsGlossary.value && activeSegments.value.length > 0 && !isSubtitleDocumentFormat(parsedDocument.value!.format) && (props.config.from === 'auto' || /^en(?:-|$)/iu.test(props.config.from)));
const canApplyGlossary = computed(() => canExtractGlossary.value && !queueBusy.value && !glossarySuggesting.value && !credentialWarning.value && glossaryChoices.value.some(choice => choice.selected) && glossaryChoices.value.every(choice => !choice.selected || Boolean(choice.target.trim())));
const pendingGlossaryRetranslation = computed(() => {
  const task = glossaryRetranslation.value;
  if (!task || task.document !== parsedDocument.value || task.fingerprint !== currentFingerprint.value) return null;
  const scope = columnScope.value;
  return [...task.pending].some(id => !scope || scope.has(id)) ? task : null;
});

const {
  glossaryRetranslation,
  glossarySaving,
  glossarySuggesting,
  glossaryReviewError,
  glossaryNotice,
  glossaryDestinationId,
  glossaryChoices,
  clearGlossaryReview,
  extractGlossaryCandidates,
  applyGlossaryChoices,
  resumeGlossaryRetranslation,
} = useDocumentGlossaryReview({
  config: props.config,
  runtimeConfig: props.config,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  hasCredentialWarning: () => Boolean(credentialWarning.value),
  settingsChanged,
  parsedDocument,
  activeSegments,
  translatedSegments,
  columnScope,
  currentFingerprint,
  taskFingerprint,
  editRevision,
  effectiveDocumentService,
  documentUsesModel,
  documentModelValue,
  canExtractGlossary,
  canApplyGlossary,
  glossaryDestinations,
  glossaryCopy: computed(() => glossaryCopy.value as never),
  documentSettingsDialog,
  documentSettingsHeading,
  glossaryReviewButton,
  saveConfigEditor: props.saveConfigEditor,
  scheduleHistorySave: () => emit('schedule-history-save'),
  startTranslation: (restart, task) => startTranslation(restart, task),
  hasPendingGlossaryRetranslation: () => pendingGlossaryRetranslation.value,
});

function openGlossaryReview(): void {
  configPopoverOpen.value = false;
  documentSettingsDialog.value?.showModal();
  void extractGlossaryCandidates();
}

const locateSegmentInReader = useDocumentLocateSegment({
  readerPageSize: READER_PAGE_SIZE,
  richPreviewPageSize: RICH_PREVIEW_PAGE_SIZE,
  delimitedPageSize: DELIMITED_PAGE_SIZE,
  parsedDocument,
  readerTab,
  readerPage,
  isPdfDocument,
  isEpubDocument,
  isRichDocument,
  isDocxDocument,
  isXlsxDocument,
  isJsonDocument,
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
  resumePdfLocation: async (segmentId) => (typeof materialPdfReader.value?.resumeLocation === 'function' ? materialPdfReader.value.resumeLocation(segmentId) : false),
  resumePdfPage: async (pageNumber) => {await materialPdfReader.value?.resumePage?.(pageNumber);},
  scrollRichSegment,
  setPendingRichLocateSegmentId,
  expandJsonAncestorsForSegment,
  clearEditorFocus: () => {editorFocusSegmentId.value = null;},
});

const {readingPriorityKey, prioritizeReadingPosition} = useDocumentReadingPriority({
  readerPageSize: READER_PAGE_SIZE,
  parsedDocument,
  pdfPage,
  readerPage,
  isRichDocument,
  richFrame,
  getCurrentEpubChapter: () => currentEpubChapter.value,
  getCurrentDocxPart: () => currentDocxPart.value,
  getCurrentXlsxSheet: () => currentXlsxSheet.value,
  getActiveSegments: () => activeSegments.value,
});

const {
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
  scheduleHistorySave: () => emit('schedule-history-save'),
  scheduleRichPreview,
});

const viewportJitScheduler = createViewportJitScheduler({
  debounceMs: 120,
  radius: 2,
  runWindow: async (range, signal) => {
    const doc = parsedDocument.value;
    if (disposed || !doc || !props.config.on || credentialWarning.value || signal.aborted) return;
    const windowIds = computeViewportWindowSegmentIds(doc, range, toRaw(translatedSegments.value), 2, {
      pageSize: READER_PAGE_SIZE,
      scopeIds: columnScope.value,
    });
    if (!windowIds.length) return;
    const requestId = ++translationRequestId;
    const localController = new AbortController();
    abortController = localController;
    const onAbort = () => localController.abort();
    signal.addEventListener('abort', onAbort, {once: true});
    const glossaryIds = props.config.documentGlossaryIds === null ? null : [...props.config.documentGlossaryIds];
    const glossaryRevision = buildGlossaryRevision(props.config.glossaryLibraries, props.config.glossaryEnabled);
    const materialId = activeTask.value?.historyId || `document:${activeDocumentId.value}`;
    const personalCorrectionMaterialId = activeTask.value?.historyId ? createDocumentMaterialId(activeTask.value.historyId) : undefined;
    liveCompletedSegments.value = completedSegments.value;
    if (!taskFingerprint.value) taskFingerprint.value = currentFingerprint.value;
    translating.value = true;
    runState.value = 'ready';
    try {
      await translateDocumentSegments(doc.segments, {
        fileName: doc.fileName,
        sourceLanguage: props.config.from,
        targetLanguage: props.config.to,
        serviceOverride: effectiveDocumentService.value,
        modelOverride: documentUsesModel.value ? documentModelValue.value : undefined,
        batchTranslation: documentBatchTranslation.value,
        enableAIContext: documentAIContextEnabled.value,
        glossaryIds,
        glossaryRevision,
        materialId,
        personalCorrectionMaterialId,
        segmentIds: new Set(windowIds),
        initialTranslations: toRaw(translatedSegments.value),
        confirmedTranslationIds: [...confirmedTranslationIds.value],
        signal: localController.signal,
        retryBackoff: documentRetryBackoff,
        onSegment: ({id, translation}) => {
          if (requestId !== translationRequestId || signal.aborted || parsedDocument.value !== doc) return;
          enqueueTranslationSegment(id, translation, requestId);
        },
        onFailure: ({reason}) => {
          if (requestId !== translationRequestId || signal.aborted) return;
          runState.value = 'failed';
          errorMessage.value = reason;
        },
      });
      flushTranslationBatch();
    } catch (error) {
      flushTranslationBatch();
      if (!signal.aborted && requestId === translationRequestId) {
        runState.value = 'failed';
        errorMessage.value = error instanceof Error ? error.message : String(error);
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (requestId === translationRequestId) {
        translating.value = false;
        if (abortController === localController) abortController = null;
        emit('persist-history');
      }
    }
  },
});

function handleVisiblePageRange(range: VisiblePageRange): void {
  visibleRange.value = range;
  if (jitModeActive.value) viewportJitScheduler.updateRange(range);
}

function startJitTranslation(): void {
  if (!props.config.on || !props.hydrated || credentialWarning.value || !parsedDocument.value) return;
  if (needsOcr.value && !activeSegments.value.length) {
    void startTranslation(false);
    return;
  }
  if (translating.value) pauseTranslation();
  jitModeActive.value = true;
  const range = isPdfDocument.value
    ? visibleRange.value
    : {firstPage: readerPage.value, lastPage: readerPage.value, currentPage: readerPage.value};
  viewportJitScheduler.start(range);
}

function switchJitToFull(): void {
  jitModeActive.value = false;
  viewportJitScheduler.stop();
  void startTranslation(false);
}

function setJitMode(enabled: boolean): void {
  if (enabled) startJitTranslation();
  else {
    jitModeActive.value = false;
    viewportJitScheduler.stop();
  }
}

const canSaveDocumentMemory = computed(() => !props.materialPrivate && Boolean(activeTask.value?.historyId) && isReadingMemoryEnabled(props.config));
const canPromoteDocumentGlossary = computed(() => !props.materialPrivate && props.config.on === true);
const {
  busyMemorySegmentIds,
  segmentMemoryFeedback,
  saveSegmentToReadingMemory,
  promoteSegmentToGlossary,
  subscribe: subscribeReadingMemory,
  dispose: disposeReadingMemory,
} = useDocumentReadingMemory({
  config: props.config,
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
  isPdfDocument,
  isEpubDocument,
  isDocxDocument,
  isXlsxDocument,
  pdfPage,
  readerPage,
  epubChapterIndex,
  docxPartIndex,
  xlsxSheetIndex,
  hasRichPreview: () => Boolean(richPreviewDocument.value),
  addPendingRichSegmentIds: (ids) => ids.forEach(id => pendingRichSegmentIds.add(id)),
  setDocumentTranslationBatch,
  scheduleHistorySave: () => emit('schedule-history-save'),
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
  config: props.config,
  isDisposed: () => disposed,
  isQueueBusy: () => queueBusy.value,
  parsedDocument,
  activeTask,
  translatedSegments,
  isPdfDocument,
  hasTranslation,
  translationComplete,
  effectivePreviewMode,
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
  downloadPdfExportOptions,
  effectiveDownloadPdfPresentation,
  closeActionMenus,
  saveDownloadBlob: (blob, fileName) => exportWorkflow.saveBlob(blob, fileName),
  executeSingleExport: () => downloadDocument(),
  t,
});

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
  isRichDocument,
  isEpubDocument,
  epubChapterIndex,
  readerTab,
  richFrame,
  getSourceLanguage: () => props.config.from || 'auto',
  getTargetLanguage: () => props.config.to || 'zh-CN',
  t,
});

const pdfInformationHighlight = computed(() => ({
  preferences: props.config.informationHighlight,
  available: props.config.on && props.hydrated && readerTab.value === 'read',
}));
const pdfOutlineTranslationKey = computed(() => `${activeDocumentId.value!}|${taskFingerprint.value || currentFingerprint.value}|${pdfOutlineRevision.value}`);
async function translatePdfOutlineTitles(titles: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
  const doc = parsedDocument.value;
  if (!props.config.on || !doc || !titles.length || credentialWarning.value || settingsChanged.value) return [];
  return translateDocumentSegments(titles.map((source, id) => ({id, source})), {
    fileName: doc.fileName,
    signal,
    ...(bypassCache.value ? {useCache: false} : {}),
    sourceLanguage: props.config.from,
    targetLanguage: props.config.to,
    serviceOverride: effectiveDocumentService.value,
    modelOverride: documentUsesModel.value ? documentModelValue.value : undefined,
    batchTranslation: documentBatchTranslation.value,
  });
}

function expandJsonAncestorsForSegment(segmentId: number): void {
  const entries = parsedDocument.value?.jsonEntries;
  const entry = entries?.find(item => item.segmentIndex === segmentId) ?? entries?.[segmentId];
  if (!entry?.path) return;
  const next = new Set(jsonExpandedPaths.value);
  next.add('$');
  for (let depth = 1; depth < entry.path.length; depth += 1) next.add(formatJsonPath(entry.path.slice(0, depth)));
  jsonExpandedPaths.value = next;
  const targetIndex = jsonTreeNodes.value.findIndex(node => node.segmentId === segmentId);
  if (targetIndex >= jsonTreeVisibleLimit.value) jsonTreeVisibleLimit.value = targetIndex + 50;
}

async function activateOutlineRow(row: DocumentOutlineRow): Promise<void> {
  if (window.matchMedia?.('(max-width: 760px)').matches) sidebarOpen.value = false;
  if (row.item) {
    if (!isDocxDocument.value) {scrollRichOutline(richFrame.value, row.item.index); return;}
    const partIndex = docxParts.value.findIndex(part => part.paragraphSegments.some(paragraph => paragraph.segmentIndex === row.item!.index));
    if (partIndex < 0) return;
    docxPartIndex.value = partIndex;
    await nextTick();
    readerPage.value = findDocxBlockPage(currentDocxAllBlocks.value, row.item.index, READER_PAGE_SIZE);
    await nextTick();
    window.document.querySelector?.(`.docx-paragraph[data-segment="${row.item.index}"]`)?.scrollIntoView({block: 'start', behavior: 'smooth'});
    return;
  }
  if (row.chapter !== undefined) {
    if (row.chapter === epubChapterIndex.value) {if (row.fragment) scrollRichFragment(row.fragment);}
    else {setPendingEpubFragment(row.fragment || ''); epubChapterIndex.value = row.chapter;}
    return;
  }
  if (isJsonDocument.value && jsonViewMode.value === 'tree' && row.segmentId !== undefined) expandJsonAncestorsForSegment(row.segmentId);
  else readerPage.value = row.page!;
  await nextTick();
  if (row.segmentId !== undefined) window.document.querySelector?.(`[data-segment="${row.segmentId}"]`)?.scrollIntoView?.({block: 'start', behavior: 'smooth'});
}

function selectDocument(item: DocumentQueueItem): void {
  if (!item.document || item.id === activeDocumentId.value) return;
  jitModeActive.value = false;
  viewportJitScheduler.stop();
  emit('cancel-import');
  recognitionWorkflow.cancel();
  pdfFigureWorkflow.cancel();
  clearPdfFigureUiState();
  exportWorkflow.reset();
  if (translating.value) pauseTranslation();
  emit('select-document', item);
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
  rawRequestEvidence.value = null;
  clearTaskbarToast();
  emit('schedule-history-save');
}

function toggleDelimitedColumn(columnIndex: number): void {
  const current = selectedDelimitedColumns.value;
  if (current.includes(columnIndex)) {
    if (current.length <= 1) return;
    updateDelimitedColumns(current.filter(index => index !== columnIndex));
  } else updateDelimitedColumns([...current, columnIndex]);
}

function selectDownloadPdfPresentation(value: PdfReadingPresentation): void {
  downloadPdfPresentation.value = value;
  downloadPdfPresentationOverride.value = value;
}

function selectPdfScopeFromMenu(mode: 'all' | 'current'): void {
  pdfScopeMode.value = mode;
  if (mode === 'all') pdfScopeRangeInput.value = '';
}

function openPdfScopeSettings(): void {
  pdfScopeMode.value = 'range';
  configPopoverOpen.value = true;
}

function triggerWorkspaceSearch(): void {
  if (isPdfDocument.value && readerTab.value === 'read') {
    const btn = readerControls.value?.querySelector<HTMLButtonElement>('.pdf-search .pdf-tool-button');
    if (btn) {btn.click(); return;}
  }
  readerTab.value = 'edit';
}

function editSegmentInProofread(segmentId: number): void {
  editorFocusSegmentId.value = segmentId;
  readerTab.value = 'edit';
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
  emit('schedule-history-save');
}

function pauseTranslation(): void {
  jitModeActive.value = false;
  viewportJitScheduler.stop();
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
  configPopoverOpen.value = true;
}

function onConfigDisabled(): void {
  if (translating.value || batchRunning.value || jitModeActive.value) pauseTranslation();
}

async function startTranslation(restart = false, glossaryTask?: GlossaryRetranslation): Promise<void> {
  jitModeActive.value = false;
  viewportJitScheduler.stop();
  return executeDocumentTranslation({
    config: props.config,
    isDisposed: () => disposed,
    isHydrated: () => props.hydrated,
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
    scheduleHistorySave: () => emit('schedule-history-save'),
    persistHistory: () => emit('persist-history'),
    clearTaskbarToast,
    pauseTranslation,
    showError: (message) => {errorMessage.value = message;},
    prioritizeReadingPosition,
    readingPriorityKey,
    wsText,
    t,
    translateLegacy,
  }, restart, glossaryTask);
}

function resumeFromTranslateMenu(): void {
  if (!props.config.on || !props.hydrated || queueBusy.value || Boolean(credentialWarning.value) || !(activeSegments.value.length || needsOcr.value)) return;
  void startTranslation(false);
}

function retranslateEntireDocument(): void {
  if (!props.config.on || !props.hydrated || queueBusy.value || Boolean(credentialWarning.value) || !(activeSegments.value.length || needsOcr.value)) return;
  if (isPdfDocument.value) {pdfScopeMode.value = 'all'; pdfScopeRangeInput.value = '';}
  void startTranslation(true);
}

function requestTranslation(): void {
  if (!props.config.on || queueBusy.value || !(activeSegments.value.length || needsOcr.value)) return;
  if (translationComplete.value || (settingsChanged.value && translatedSegments.value.some(text => text?.trim()))) {
    pendingAction.value = 'restart';
    confirmDialog.value?.showModal();
  } else void startTranslation(settingsChanged.value);
}

const hasUnsavedWork = computed(() => translating.value || batchRunning.value || props.openingFile || editRevision.value > downloadedRevision.value || documentQueue.value.some(item => item.id !== activeDocumentId.value && item.revision > item.downloaded));

function requestReset(): void {
  if (props.openingFile || preparingDownload.value || batchRunning.value) return;
  if (hasUnsavedWork.value) {
    pendingAction.value = 'reset';
    confirmDialog.value?.showModal();
  } else {
    emit('remember-open-document', null);
    emit('back-to-landing');
  }
}

function changeDocument(): void {
  configPopoverOpen.value = false;
  requestReset();
}

function confirmAction(): void {
  const action = pendingAction.value;
  const removal = pendingRemoval;
  clearConfirmation();
  confirmDialog.value?.close();
  if (action === 'remove' && removal) removeDocument(removal, true);
  else if (action === 'reset') {emit('remember-open-document', null); emit('back-to-landing');}
  else if (action === 'restart') void startTranslation(true);
}

function clearConfirmation(): void {
  pendingAction.value = null;
  pendingRemoval = null;
}

function cancelDownload(): void {exportWorkflow.cancel();}

async function downloadDocument(): Promise<void> {
  const task = activeTask.value;
  if (disposed || !task?.document || !hasTranslation.value || queueBusy.value || (!translationComplete.value && !partialExportAcknowledged.value)) return;
  if (task.document.binary?.kind === 'pdf' && !downloadPdfExportOptions.value.valid) return;
  const extra = task.document.binary?.kind === 'pdf' ? downloadPdfExportOptions.value.options : undefined;
  await exportWorkflow.single(task, outputMode.value, effectiveDownloadPdfPresentation.value, extra);
}

function openSourceEditor(segmentIndex?: number): void {
  const doc = parsedDocument.value;
  const task = activeTask.value;
  if (queueBusy.value || !task || doc?.binary?.kind !== 'pdf') return;
  const page = doc.binary.pages.find(p => (segmentIndex === undefined ? p.pageNumber === pdfPage.value : p.segmentIndexes.includes(segmentIndex)));
  if (!page) return;
  const eligible = page.blocks.flatMap((block, index) => (pdfSourceEditTarget(doc, page.pageNumber, index) ? [{block, index}] : []));
  const candidate = segmentIndex === undefined
    ? eligible.find(({block}) => page.ocrReviewRegions?.some(region => region.x >= block.x && region.y >= block.y && region.x < block.x + block.width && region.y < block.y + block.height)) ?? eligible[0]
    : eligible.find(({block}) => block.segmentIndex === segmentIndex);
  if (!candidate) return;
  sourceEditTarget.value = {document: doc, taskId: task.id, pageNumber: page.pageNumber, blockIndex: candidate.index};
}

function commitPdfSourceResult(result: PdfSourceEditResult): void {
  const task = activeTask.value!;
  if (result.document === parsedDocument.value) return;
  if (!taskFingerprint.value) taskFingerprint.value = currentFingerprint.value;
  parsedDocument.value = markRaw(result.document);
  translatedSegments.value = markRaw(result.translations);
  settledTranslations.value = [...result.translations];
  confirmedTranslationIds.value = result.confirmedTranslationIds;
  task.retainedRevisions = result.retainedRevisions;
  liveCompletedSegments.value = countCompletedTranslations(result.translations);
  editRevision.value += 1;
  errorMessage.value = '';
  emit('schedule-history-save');
}

function changePdfSource(blockIndex: number, lines?: string[]): void {
  const target = sourceEditTarget.value;
  const task = activeTask.value;
  if (queueBusy.value || !target || !task || target.taskId !== task.id || target.document !== parsedDocument.value) return;
  const state = {translations: translatedSegments.value, confirmedTranslationIds: confirmedTranslationIds.value, retainedRevisions: task.retainedRevisions};
  const result = lines === undefined
    ? restorePdfSourceLines(target.document, target.pageNumber, blockIndex, state)
    : correctPdfSourceLines(target.document, target.pageNumber, blockIndex, lines, state);
  if (!result) return;
  commitPdfSourceResult(result);
  sourceEditTarget.value = null;
  showTaskbarToast(t(lines === undefined ? 'document.sourceEdit.restored' : 'document.sourceEdit.saved'));
}

const applySourceEdit = (blockIndex: number, lines: string[]) => changePdfSource(blockIndex, lines);
const restoreSourceEdit = (blockIndex: number) => changePdfSource(blockIndex);

async function reviewPdfOcrSource(): Promise<void> {
  const doc = parsedDocument.value;
  const page = pdfOcrReviewPages.value[0];
  if (!page) return;
  readerTab.value = 'read';
  previewMode.value = 'source';
  await nextTick();
  if (parsedDocument.value !== doc) return;
  await materialPdfReader.value?.resumePage?.(page);
}

async function rerecognizePdfPage(): Promise<void> {
  const doc = parsedDocument.value;
  const task = activeTask.value;
  if (queueBusy.value || !props.config.on || !props.hydrated || !task || doc?.binary?.kind !== 'pdf') return;
  const index = doc.binary.pages.findIndex(p => p.pageNumber === pdfPage.value);
  if (index < 0) return;
  const targetPage = doc.binary.pages[index];
  const useHybrid = !targetPage.scanned && !targetPage.ocrRecognized && targetPage.classification === 'hybrid' && Boolean(targetPage.ocrRegions?.length);
  sourceEditTarget.value = null;
  translating.value = true;
  runState.value = 'ready';
  errorMessage.value = '';
  clearTaskbarToast();
  const controller = new AbortController();
  const requestId = ++translationRequestId;
  abortController = controller;
  const current = () => !disposed && requestId === translationRequestId && activeTask.value === task && parsedDocument.value === doc;
  try {
    const recognized = useHybrid
      ? await recognizeHybridPdfRegions(doc, props.config.from, {startPage: index, pageIndexes: [index], signal: controller.signal, onProgress: prog => {if (current() && !controller.signal.aborted) recognitionProgress.value = t('document.pdfReading.recognizing', prog);}})
      : await recognitionWorkflow.recognize(doc, {sourceLanguage: props.config.from, startPage: index, pageIndexes: [index], signal: controller.signal, isCurrent: current});
    if (!recognized || !current()) return;
    if (recognized === doc) {errorMessage.value = t('document.pdfReading.ocrEmpty'); return;}
    const result = reconcilePdfRecognition(doc, recognized, targetPage.pageNumber, {translations: translatedSegments.value, confirmedTranslationIds: confirmedTranslationIds.value, retainedRevisions: task.retainedRevisions});
    if (!result) {errorMessage.value = t('document.sourceEdit.applyFailed'); return;}
    commitPdfSourceResult(result);
    showTaskbarToast(t('document.sourceEdit.recognized'));
  } catch (error) {
    if (current() && !controller.signal.aborted) {runState.value = 'failed'; errorMessage.value = error instanceof Error ? error.message : String(error);}
  } finally {
    if (requestId === translationRequestId) {
      translating.value = false;
      recognitionProgress.value = '';
      if (abortController === controller) abortController = null;
      emit('persist-history');
    }
  }
}

function handlePageHide(persistedOrEvent: boolean | Event): void {
  const persisted = typeof persistedOrEvent === 'boolean'
    ? persistedOrEvent
    : Boolean((persistedOrEvent as PageTransitionEvent)?.persisted);
  if (persisted) {
    if (translating.value || batchRunning.value || jitModeActive.value) pauseTranslation();
    emit('persist-history');
    return;
  }
  pauseTranslation();
  exportWorkflow.reset();
  clearPdfFigureUiState();
  downloadDialog.value?.close();
  documentSettingsDialog.value?.close();
  downloadOpen.value = false;
  preparingDownload.value = false;
  cancelingDownload.value = false;
  downloadProgress.value = '';
  downloadPdfProgress.value = null;
}

watch(() => documentQueue.value.length, (length, previous) => {
  if (length > 1 && length > (previous ?? 0)) {
    sidebarTab.value = 'files';
    sidebarOpen.value = true;
  }
}, {immediate: true});

watch(activeDocumentId, () => {
  exportWorkflow.reset();
  downloadOpen.value = false;
  preparingDownload.value = false;
  cancelingDownload.value = false;
  downloadProgress.value = '';
  downloadPdfProgress.value = null;
  epubChapterIndex.value = 0;
  docxPartIndex.value = 0;
  xlsxSheetIndex.value = 0;
  readerPage.value = 1;
  readerTab.value = 'read';
  editorRequested.value = false;
  editorFocusSegmentId.value = null;
  jitModeActive.value = false;
  viewportJitScheduler.stop();
  dismissedNotices.value = new Set();
  documentAIContextOverride.value = null;
  rawRequestEvidence.value = null;
  evidenceOpen.value = false;
  settledTranslations.value = [...toRaw(translatedSegments.value)];
}, {flush: 'sync'});

watch(readerTab, (tab) => {
  if (tab === 'edit') editorRequested.value = true;
  else editorFocusSegmentId.value = null;
});
watch([parsedDocument, activeDocumentId], () => {sourceEditTarget.value = null;}, {flush: 'sync'});
watch([parsedDocument, readerTab], ([doc], [prev]) => {
  clearReaderZoomGestures();
  if (doc !== prev) {readerScale.value = 1; resetRichFrameState();}
  void nextTick().then(() => bindReaderZoomGestures());
}, {flush: 'sync'});
watch(parsedDocument, doc => {
  jsonTreeVisibleLimit.value = 200;
  jsonExpandedPaths.value = buildInitialJsonExpandedPaths(doc);
}, {immediate: true});
watch(readerPageCount, count => {if (readerPage.value > count) readerPage.value = count;});
watch([docxPartIndex, xlsxSheetIndex], () => {readerPage.value = 1;});
watch(readerPage, page => {
  if (!isPdfDocument.value && jitModeActive.value) {
    viewportJitScheduler.updateRange({firstPage: page, lastPage: page, currentPage: page});
  }
});
watch([translating, translationBatchVersion, editRevision], ([isTranslating]) => {
  if (isTranslating) return;
  settledTranslations.value = [...toRaw(translatedSegments.value)];
});
watch(currentFingerprint, fingerprint => {
  rawRequestEvidence.value = null;
  if (!glossarySaving.value) clearGlossaryReview();
  if (activeGlossaryRetranslation && activeGlossaryRetranslation.fingerprint !== fingerprint) pauseTranslation();
});
watch([effectiveDocumentService, selectedDocumentModel], () => {
  if (translating.value || batchRunning.value || jitModeActive.value) pauseTranslation();
}, {flush: 'sync'});
watch(() => props.pendingMaterialResumeId, id => {
  if (id && !props.materialPrivate) void restoreMaterialDocument(id);
}, {immediate: true});

onMounted(() => {
  window.addEventListener('resize', positionDownloadPanel);
  window.addEventListener('keydown', leaveFocusOnEscape);
  window.document.addEventListener?.('fullscreenchange', leaveFocusWithFullscreen);
  subscribeReadingMemory();
  settledTranslations.value = [...toRaw(translatedSegments.value)];
});

onUnmounted(() => {
  disposed = true;
  jitModeActive.value = false;
  viewportJitScheduler.dispose();
  clearReaderZoomGestures();
  disposeRichPreview();
  revokeEpubAssets();
  disposeReadingMemory();
  clearGlossaryReview();
  clearTaskbarToast();
  disposeMaterialSync();
  recognitionWorkflow.dispose();
  pdfFigureWorkflow.dispose();
  exportWorkflow.dispose();
  disposeReadAlong();
  pauseTranslation();
  window.removeEventListener('resize', positionDownloadPanel);
  window.removeEventListener('keydown', leaveFocusOnEscape);
  window.document.removeEventListener?.('fullscreenchange', leaveFocusWithFullscreen);
});

defineExpose({
  captureDocumentMaterialSelection,
  documentMaterialSelection,
  markDocumentSelection,
  applyMaterialResume,
  restoreMaterialDocument,
  buildRichPreview,
  pauseTranslation,
  hasUnsavedWork,
  handlePageHide,
  onConfigDisabled,
  translationComplete,
  progress,
  completedSegments,
  startTranslation,
  startJitTranslation,
  editSegment,
  downloadDocument,
  requestReset,
  requestTranslation,
  updateDelimitedColumns,
  setJitMode,
  openDownload,
  openSourceEditor,
  docxOutline: documentOutline,
});
</script>

<style>
.fr-doc-workspace {
  position: relative;
  height: 100dvh;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--fr-color-canvas);
  color: var(--fr-color-ink);
}

.fr-doc-workspace > :is(.fr-doc-topbar, .fr-doc-pdf-subbar) {
  flex: none;
}

.fr-doc-focus-exit {
  position: fixed;
  top: var(--fr-space-3);
  left: 50%;
  transform: translate3d(-50%, 0, 0);
  z-index: 900;
  min-height: 32px;
  display: inline-flex;
  align-items: center;
  gap: var(--fr-space-2);
  padding: 0 var(--fr-space-3);
  border: 1px solid var(--fr-color-line);
  border-radius: var(--fr-radius-full);
  background: var(--fr-surface-elevated);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  box-shadow: var(--fr-shadow-md);
  cursor: pointer;
}

.fr-doc-focus-exit kbd {
  padding: 1px 5px;
  border-radius: var(--fr-radius-xs);
  background: var(--fr-neutral-badge-bg);
  color: var(--fr-neutral-badge-ink);
  font-family: var(--fr-font-mono);
  font-size: var(--fr-text-xs);
}

.fr-doc-pdf-subbar {
  display: flex;
  align-items: center;
  gap: var(--fr-space-2);
  min-height: 40px;
  padding: var(--fr-space-1) var(--fr-space-4);
  border-bottom: 1px solid var(--fr-border-subtle);
  background: var(--fr-color-surface);
  overflow-x: auto;
}

.fr-doc-workspace-body {
  position: relative;
  flex: 1 1 0;
  display: flex;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}

.fr-doc-sidebar {
  width: 268px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: var(--fr-space-3);
  min-height: 0;
  padding: var(--fr-space-3);
  border-right: 1px solid var(--fr-border-subtle);
  background: var(--fr-color-canvas);
  overflow: hidden;
}

.fr-doc-sidebar-tabs {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 2px;
  margin: 0;
  padding: 3px;
  border: 1px solid var(--fr-border-subtle);
  border-radius: var(--fr-radius-md);
  background: var(--fr-field-bg);
  flex-shrink: 0;
}

.fr-doc-sidebar-tabs.is-single-tab {
  grid-template-columns: minmax(0, 1fr);
}

.fr-doc-sidebar-tabs button {
  min-height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  border: 0;
  border-radius: calc(var(--fr-radius-md) - 3px);
  background: transparent;
  color: var(--fr-color-muted);
  font-size: var(--fr-text-xs);
  font-weight: 500;
  cursor: pointer;
  transition: background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-sidebar-tabs button.selected {
  background: var(--fr-thumb-bg);
  color: var(--fr-color-ink);
  box-shadow: var(--fr-shadow-thumb);
}

.fr-doc-sidebar-tabs small {
  font-variant-numeric: tabular-nums;
  color: var(--fr-color-muted);
}

.fr-doc-sidebar .fr-doc-sidebar-action {
  width: 100%;
  min-height: 36px;
  margin: var(--fr-space-2) 0 0;
  border: 1px dashed var(--fr-color-line-strong);
  border-radius: var(--fr-radius-lg);
  background: var(--fr-color-surface);
  color: var(--fr-color-ink);
  font-size: var(--fr-text-sm);
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--fr-duration-micro) var(--fr-ease-out), background-color var(--fr-duration-micro) var(--fr-ease-out), color var(--fr-duration-micro) var(--fr-ease-out);
}

.fr-doc-sidebar .fr-doc-sidebar-action:hover:not(:disabled) {
  border-color: var(--fr-color-brand);
  background: var(--fr-color-brand-soft);
  color: var(--fr-color-brand-on-soft);
}

.fr-doc-sidebar-columns {
  margin-top: auto;
  padding: var(--fr-space-2) 0 0;
  border-top: 1px solid var(--fr-border-subtle);
}

.fr-doc-reading-pane {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--fr-color-canvas);
}

.fr-doc-workspace .batch-progress b {
  display: block;
  width: 100%;
  height: 100%;
  transform-origin: left center;
}

@media (max-width: 760px) {
  .fr-doc-sidebar {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    z-index: 60;
    width: min(280px, 84vw);
    box-shadow: var(--fr-shadow-lg);
  }
}
@media (prefers-reduced-motion:reduce){.fr-doc-sidebar-tabs button,.fr-doc-sidebar .fr-doc-sidebar-action{transition:none!important}}
</style>
