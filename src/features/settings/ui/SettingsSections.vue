<!--
 * @file src/features/settings/ui/SettingsSections.vue
 * 文件职责：承载 FluentRead Options 页面各业务设置分区，连接运行时配置、服务选择、快捷键、站点规则、翻译中心、OCR、词书以及导入导出和历史恢复。
 * 服务目录移除和加回：确认前展示移除影响和默认服务的替代项，正在编辑的服务移除后回到默认详情；自定义服务窗口可加回已移除项，保留原服务配置。两种操作均校验活跃上下文后再持久化。
 * 主要内容：扩展设置入口可通过已校验的 service 查询参数选择服务编辑区，目录浏览不改写默认翻译服务，目录开关停用服务时自动切换默认服务并阻止新请求；详情标题栏显式设为默认后复用现有配置补丁持久化并同步其他页面；图片设置统一使用本地 PaddleOCR 识别资源并按需展开模型与入口；服务能力仅从当前编辑目标派生，翻译设置首先展示带交互示例的阅读辅助，普通页面与网站规则连续展示任务分组并标记顶部导航的滚动定位目标，统计保留按任务切换的视图，集中分配功能服务并将模型用量合并到翻译统计，保留已访问表单实例，术语库按分区及缓存活跃状态同步显示快照，自定义快捷键弹窗按显示状态挂载并在离开所属分区时取消草稿；包含正文/全部节点识别范围，网站适配区域复用来源返回条并隔离配置及范围变化后的迟到操作，划词设置顶部提供不带修复说明的来源返回按钮并按所属配置及分区启停；模板按 activeSection 展示业务分区，通用设置首先展示全局翻译开关，再按基础配置、网页辅助、基本偏好组织控件，网页辅助和主题说明用稳定 key 直接渲染，软件语言控件随分区及缓存活跃状态启停，并保留固定 Language 识别词以便选错语言后恢复，提供当前默认服务的配置入口，将专项服务分配按需展开，并把译文样式与翻译设置跨页入口放入对应分组标题；图片与圈选合并在同页，共用统一 PaddleOCR 本地识别资源；服务连接在主页面的服务目录内编辑，在界面风格页组织译文样式、风格与菜单栏布局，仅在高级选项激活时挂载缓存管理；脚本复用配置编辑会话隔离草稿与权威基线，批量水合时暂停完整草稿扫描，在途与失败编辑保留字段归属，继续同步保存和离页补丁交接，协调网站入口、配置及凭据保存、历史恢复和能力过滤。
 * 锚点编排：翻译设置保留连续表单，双语逐句阅读辅助与智能高亮各有独立锚点；智能高亮仅在翻译设置分区激活时挂载，定位不隐藏其他分组，既有表单配置保持原归属。新建兼容服务对话框只在首次请求打开时挂载，此后保留实例与关闭动画；加载中或失败时在添加入口旁显示可关闭提示，并停用入口说明气泡以免遮挡反馈，离开后不复活旧提示，草稿仍由原有活跃上下文和关闭流程管理。
 * 两点选取：在划词触发组内按需显示紧凑开关与快捷键编辑，分区活跃状态限制录制归属。
 * 交互延迟归属：悬浮与划词延迟只在所属活跃分区确认后提交，外部同步或离开使旧输入失效，保留原步长、范围及空值恢复规则。
 * 多段预算：全文页使用独立紧凑组件编辑片段与字符上限，每次预算更新由父组件原子交接现有配置队列。
 * 请求数值归属：高级页的 AI 超时、重试次数、密钥恢复与退避等待共用活跃配置身份；分区、缓存状态、配置同步或卸载会同步失效旧控件回调，秒/分钟确认后交接毫秒配置，退避上下限一次提交完整快照。缓存管理表单保留实例和未保存限额，通过 active 传递高级页及缓存面板归属，离开时结束旧等待、返回时刷新统计。
 * 设置同步：Safari 仅保存权威配置，由后台通知实际 content 接收者同步功能；其他浏览器保留合并后的即时标签页广播，卸载后不继续投递。
 * 通用设置：提供工具栏图标打开面板或一键翻译的选择，脚本与邮件宿主不显示该浏览器选项；脚本构建在编译期排除该设置组件。
 * 课程字幕：站点自动开启开关合并在同一设置行，保留各自保存状态，复用既有主题和紧凑开关。
 * 模块边界：该组件负责设置 UI 编排但不实现 provider 网络、配置仓库或 feature 运行时；校验与迁移来自 core/config，持久化经 services/config，复杂子界面保持在各自 feature/组件内；ChatGPT 登录模块在公开构建中隐藏，旧默认或深链接只回退编辑目标，不迁移或删除用户数据；脚本入口已拦截的扩展专属分区在构建期不引入其子 UI，原入口提示与数据接口保持。
 -->
<template>
  <!-- 通用设置：单一核心配置 + 基本偏好 + 按需展开的功能服务分配 -->
  <section v-if="hasVisitedSection('settings-general')" v-show="props.activeSection === 'settings-general'" id="settings-general" class="settings-section general-settings-section">
    <SettingsGroup id="plugin-master-setting" class="plugin-master-setting" data-testid="plugin-master-setting">
      <FeatureEnableCard v-model="config.on" :title="t('settings.general.masterTitle')" :description="t('settings.general.masterHelp')" @update:model-value="handlePluginStateChange" />
    </SettingsGroup>
    <SettingsGroup
      title="基础配置"
      data-testid="translation-display-settings"
      data-settings-anchor="basics" data-settings-anchor-label="基础配置"
    >
      <SettingsItem label="默认网页翻译服务" id="default-service-setting" :description="t('quickTranslation.defaultServiceDescription')">
        <div
          class="service-default-control general-service-control"
          data-testid="default-translation-service-card"
          :data-default-service="config.service"
        >
          <el-select v-model="config.service" aria-label="默认网页翻译服务" placeholder="请选择翻译服务" :search-placeholder="t('select.searchService')" filterable>
            <template #prefix><ServiceIcon :service="config.service" :label="defaultTextServiceLabel" size="small" /></template>
            <el-option v-if="selectedTextServiceUnavailableMessage" :label="defaultTextServiceLabel" :value="config.service" disabled />
            <el-option-group v-for="group in textServiceGroups" :key="group.value" :label="group.label">
              <el-option v-for="item in group.options" :key="item.value" :label="item.label" :value="item.value" :disabled="item.disabled">
                <span class="fluentread-service-option"><ServiceIcon :service="item.value" :label="item.label" size="small" /><span>{{ item.label }}</span></span>
              </el-option>
            </el-option-group>
          </el-select>
          <button
            type="button"
            class="general-service-configure"
            data-testid="configure-default-translation-service"
            @click="openInputServiceSettings(config.service)"
          >
            配置服务
          </button>
        </div>
      </SettingsItem>
      <SettingsItem
        id="default-target-language-setting"
        data-testid="translation-language-setting"
        :label="t('settings.general.defaultTargetLanguage')"
      >
        <el-select v-model="config.to" data-config-field="to" :aria-label="t('settings.general.defaultTargetLanguage')" :placeholder="t('settings.general.targetLanguagePlaceholder')" filterable>
          <el-option v-for="item in options.to" :key="item.value" data-i18n-ignore class="select-left" :label="getMultilingualTargetLanguageLabel(item.value, item.label, language)" :value="item.value" />
        </el-select>
      </SettingsItem>
      <SettingsItem id="display-mode-setting" label="翻译模式">
        <SegmentedControl v-model="config.display" :options="options.display" label="翻译模式" />
      </SettingsItem>
    </SettingsGroup>
    <div v-if="selectedTextServiceUnavailableMessage" class="disabled-section" role="status">
      <strong>{{ defaultTextServiceLabel }}</strong>
      <p><span>{{ selectedTextServiceUnavailableMessage }}</span><template v-if="language !== 'zh-CN' && language !== 'zh-TW' && language !== 'ja-JP'"> </template><span data-i18n-ignore>{{ t('settings.services.library.chooseAvailableAbove') }}</span></p>
    </div>
    <SettingsGroup :title="t('settings.general.preferences')" data-settings-anchor="preferences" :data-settings-anchor-label="t('settings.general.preferences')">
      <SettingsItem id="ui-language-setting" data-testid="ui-language-setting" :label="t('settings.general.language')">
        <template #copy>
          <strong data-i18n-ignore>{{ t('settings.general.language') }}<span v-if="language !== 'en-US'" lang="en"> / Language</span></strong>
        </template>
        <UiLanguageSelector compact :active="viewActive && props.activeSection === 'settings-general'" />
      </SettingsItem>
      <SettingsItem id="theme-mode-setting" :label="t('settings.general.theme')">
        <SegmentedControl v-model="config.theme" :options="options.theme" :label="t('settings.general.theme')" />
      </SettingsItem>
      <ToolbarClickSetting v-if="ToolbarClickSetting" :config="config" />
    </SettingsGroup>
    <FeatureServiceSettings id="feature-services" data-settings-anchor="services" :data-settings-anchor-label="t('featureServices.assignments')" :active="viewActive && props.activeSection === 'settings-general'" :config="config" :service-options="availableServiceOptions" @configure-service="openInputServiceSettings" />
    <div v-if="CommandPaletteSettings" id="command-palette-settings">
      <CommandPaletteSettings :config="config" :active="viewActive && props.activeSection === 'settings-general'" />
    </div>
    <ScenarioPresetsSettings v-if="ScenarioPresetsSettings" :config="config" :active="viewActive && props.activeSection === 'settings-general'" :apply-patch="persistConfigPatch" />
  </section>

  <!-- 网站规则 -->
  <section v-if="hasVisitedSection('settings-sites')" v-show="props.activeSection === 'settings-sites'" id="settings-sites" class="settings-section site-settings-section">
    <SettingsPanel name="rules" :active="props.activePanel">
      <SitePreferencesSettings :settings="config" :save-preferences="persistConfigPatch" />
    </SettingsPanel>
    <SettingsPanel name="adaptation" :active="props.activePanel">
      <ServiceRepairReturn :active="viewActive && props.activeSection === 'settings-sites' && (!props.activePanel || props.activePanel === 'adaptation')" :context="siteRepairContext" context-key="settings-sites:adaptation" />
      <SiteAdaptationSettings :model-value="config.siteAdaptation" :save-settings="saveSiteAdaptationSettings" :inspect-rule-id="siteRuleInspectId" :active="viewActive && props.activeSection === 'settings-sites' && (!props.activePanel || props.activePanel === 'adaptation')"
        :official-release="officialSiteRuleRelease" :official-updates-enabled="officialSiteRuleUpdatesEnabled" :checking-official-rules="checkingOfficialSiteRules"
        @refresh-official="updateOfficialSiteRules(true)" />
    </SettingsPanel>
    <SettingsPanel name="preview" :active="props.activePanel">
      <SiteRulePreview :settings="config" :adaptation="config.siteAdaptation" :scope="config.translationScope"
        :official-pack="officialSiteRuleRelease?.pack" @inspect-rule="inspectSiteRule" />
    </SettingsPanel>
  </section>

  <!-- 翻译中心 -->
  <section v-if="hasVisitedSection('settings-translation-center')" v-show="props.activeSection === 'settings-translation-center'" id="settings-translation-center" class="settings-section translation-center-section">
    <TranslationCenter @configure-service="openInputServiceSettings" />
  </section>

  <!-- 输入与写作 -->
  <section v-if="hasVisitedSection('settings-writing')" v-show="props.activeSection === 'settings-writing'" id="settings-writing" class="settings-section">
    <SettingsPanel name="input" :active="props.activePanel">
      <InputTranslationSettings id="input-translation-settings" :active="viewActive && props.activeSection === 'settings-writing' && (!props.activePanel || props.activePanel === 'input')" :config="config" :service-options="availableServiceOptions" @trigger-change="handleInputBoxTranslationTriggerChange" @configure-service="openInputServiceSettings" @manage-service="openFeatureServiceSettings" />
    </SettingsPanel>
    <SettingsPanel v-if="browserCapabilities.browser !== 'userscript' && WritingSettings" name="writing" :active="props.activePanel">
      <WritingSettings :active="viewActive && props.activeSection === 'settings-writing' && (!props.activePanel || props.activePanel === 'writing')" :config="config" :service-options="availableServiceOptions" @configure-service="openInputServiceSettings" @manage-service="openFeatureServiceSettings" />
    </SettingsPanel>
  </section>

  <!-- 划词翻译 -->
  <section v-if="hasVisitedSection('settings-selection')" v-show="props.activeSection === 'settings-selection'" id="settings-selection" class="settings-section">
    <ServiceRepairReturn :active="viewActive && props.activeSection === 'settings-selection'" :context="config" context-key="settings-selection" :show-repair-hint="false" />
    <SelectionSettings :config="config">
      <SettingsGroup id="selection-trigger-settings" title="触发与显示" data-settings-anchor="trigger" data-settings-anchor-label="触发与显示">
        <SettingsItem label="显示内容">
          <SegmentedControl v-model="config.selectionTranslatorMode" :options="selectionTranslatorModeOptions.filter(item => item.value !== 'disabled')" label="划词显示内容" />
        </SettingsItem>
        <SettingsItem label="划词触发方式" :help="t('selectionTrigger.modeDescription')">
          <template #description>
            <small v-if="config.selectionTranslatorTrigger === 'direct'" class="selection-context-menu-hint">直接弹出会在每次划词后打开译文，容易打断阅读</small>
            <small v-if="config.selectionTranslatorTrigger === 'contextMenu'" class="selection-context-menu-hint" :class="{ 'is-unavailable': browserCapabilities.browser === 'thunderbird' || config.contextMenuEnabled === false || config.contextMenuEntries?.translateSelection === false }">
              {{ t(browserCapabilities.browser === 'thunderbird' || config.contextMenuEnabled === false || config.contextMenuEntries?.translateSelection === false ? 'selectionTrigger.contextMenuUnavailable' : 'selectionTrigger.contextMenuHint') }}
            </small>
          </template>
          <div class="hotkey-config">
            <el-select :model-value="config.selectionTranslatorTrigger" aria-label="划词翻译触发方式" placeholder="选择触发方式" @change="handleSelectionTriggerChange">
              <el-option v-for="item in selectionTranslatorTriggers" :key="item.value" :label="item.value === 'contextMenu' ? t('selectionTrigger.contextMenu') : item.label" :value="item.value" />
            </el-select>
            <div v-if="config.selectionTranslatorTrigger === 'custom'" class="custom-hotkey-display">
              <span class="hotkey-text" v-if="config.customSelectionTranslatorHotkey">
                {{ getCustomSelectionHotkeyDisplayName() }}
              </span>
              <span class="hotkey-text placeholder-text" v-else>
                点击设置自定义快捷键
              </span>
              <el-button size="small" type="text" class="edit-button" aria-label="编辑划词翻译快捷键" title="编辑划词翻译快捷键" @click="openCustomSelectionHotkeyDialog">
                <el-icon><Edit /></el-icon>
              </el-button>
            </div>
          </div>
        </SettingsItem>
        <ClickSelectionSettings :config="config" :active="viewActive && props.activeSection === 'settings-selection'" />
        <SettingsItem :label="t('settings.selection.multiClickTrigger')" :description="t('settings.selection.multiClickTriggerDescription')">
          <el-switch v-model="config.selectionTranslatorMultiClick" class="settings-toggle" :aria-label="t('settings.selection.multiClickTrigger')" />
        </SettingsItem>
        <SettingsItem label="继续阅读时自动收起" description="滚动页面或复制原文时自动收起卡片外入口">
          <el-switch v-model="config.selectionTranslatorAutoDismiss" class="settings-toggle" aria-label="继续阅读时自动收起" />
        </SettingsItem>
        <SettingsItem
          v-if="['en', 'zh-Hans', 'zh-Hant'].includes(config.to)"
          label="中英双向划词"
        >
          <el-switch v-model="config.selectionTranslatorBidirectional" class="settings-toggle" aria-label="中英双向划词" />
        </SettingsItem>
        <details class="settings-inline-disclosure" data-testid="selection-timing-advanced">
          <summary>
            <span>{{ t('settings.selection.triggerAdvanced') }}</span>
            <small>{{ config.selectionTranslatorDelay }} ms</small>
          </summary>
          <SettingsItem label="划词显示延迟" help="从选区稳定后开始计时，再显示图标、小点或翻译面板；快捷键在等待结束后按下会立即显示">
            <SettingsNumberInput
              :key="selectionDelayContext.revision.value"
              :model-value="config.selectionTranslatorDelay"
              :disabled="!selectionDelayContext.active.value"
              unit="ms"
              aria-label="划词翻译显示延迟"
              :min="SELECTION_TRANSLATOR_DELAY_MIN"
              :max="SELECTION_TRANSLATOR_DELAY_MAX"
              :step="SELECTION_TRANSLATOR_DELAY_STEP"
              :onChange="selectionDelayChange"
            />
          </SettingsItem>
          <SettingsItem v-if="config.selectionTranslatorTrigger === 'hover'" label="悬停等待" description="鼠标停在划词图标上达到设定时间后打开译文">
            <SettingsNumberInput v-model="config.harness.hoverDelay" unit="ms" :min="200" :max="3000" :step="100" aria-label="悬停等待时间" />
          </SettingsItem>
        </details>
      </SettingsGroup>
      <template #advanced><LocalTtsSettings :config="config" :active="viewActive && props.activeSection === 'settings-selection'" :context="config" /></template>
    </SelectionSettings>
  </section>

  <!-- 术语库 -->
  <section v-if="hasVisitedSection('settings-glossary')" v-show="props.activeSection === 'settings-glossary'" id="settings-glossary" class="settings-section">
    <GlossarySettings :active="viewActive && props.activeSection === 'settings-glossary'" />
  </section>

  <div class="settings-main-sections">
    <!-- 翻译服务 -->
    <section v-if="hasVisitedSection('settings-services')" v-show="props.activeSection === 'settings-services'" id="settings-services" class="settings-section">
      <SettingsPanel name="connections" :active="props.activePanel">
      <ServiceCatalog :active="viewActive && props.activeSection === 'settings-services'" :context="config"
        :add-service-feedback-visible="customProviderFeedbackVisible"
        :service="selectedConfigurationService"
        :default-service="config.service"
        :website="selectedConfigurationWebsite"
        :credential-guide="selectedConfigurationCredentialGuide"
        :selected-model="selectedConfigurationModel"
        :services="catalogServiceOptions"
        :favorite-services="config.favoriteServices"
        :disabled-services="config.disabledTranslationServices"
        :configured-services="configuredServiceIds"
        :model-options="configurationModelOptions"
        :show-model="configurationCompute.showModel"
        :maximum-models="MAX_CUSTOM_OPENAI_MODELS_PER_PROVIDER"
        :maximum-model-length="MAX_CUSTOM_OPENAI_MODEL_LENGTH"
        :custom-model-count="selectedConfigurationCustomModelCount"
        :allow-custom-models="configurationCompute.allowCustomModels"
        @update:service="setConfigurationService"
        @update:default-service="setDefaultConfigurationService"
        @toggle-availability="requestServiceRemoval"
        @update:model="selectConfigurationModel"
        @add:service="openCustomProviderDialog"
        @add:model="addConfigurationModel"
        @remove:model="removeConfigurationModel"
      >
        <template #add-service-status>
          <div v-if="customProviderFeedbackVisible" class="custom-provider-load-feedback">
            <p v-if="customProviderLoadState === 'error'" data-testid="custom-service-load-error" role="alert">{{ t('learning.panelLoadError') }}</p>
            <p v-else data-testid="custom-service-load-status" role="status">{{ t('common.loading') }}</p>
            <button type="button" data-testid="custom-service-load-close" :onClick="customProviderFeedbackActions.close">{{ t('common.close') }}</button>
          </div>
        </template>
        <template #configuration="{ connectionActionTarget, modelActionTarget }">
          <ServiceConfiguration
            :active="viewActive && props.activeSection === 'settings-services'"
            :connection-action-target="connectionActionTarget"
            :model-action-target="modelActionTarget"
            :config="config"
            :service="selectedConfigurationService"
            :selected-model-thinking="selectedConfigurationModelThinking"
            :compute="configurationCompute"
            :options="options"
            :is-valid-azure-endpoint="isValidAzureEndpoint"
            :custom-provider="selectedCustomProvider"
            :script-provider="selectedScriptProvider"
            @update:model-thinking="updateSelectedConfigurationModelThinking"
            @update:custom-provider="updateSelectedCustomProvider"
            @delete:custom-provider="deleteSelectedCustomProvider"
            @update:script-provider="updateSelectedScriptProvider"
            @delete:script-provider="deleteSelectedScriptProvider"
            @remove:service="deleteSelectedCompositeProvider"
          />
        </template>
      </ServiceCatalog>
      </SettingsPanel>
    </section>

    <!-- 外观与界面 -->
    <section v-if="hasVisitedSection('settings-interface')" v-show="props.activeSection === 'settings-interface'" id="settings-interface" class="settings-section">
      <InterfaceSettings :config="config" :active-panel="props.activePanel" :active="viewActive && props.activeSection === 'settings-interface'" />
    </section>

    <!-- 网页翻译：全文 / 悬浮与局部 / 阅读辅助 / 排除语言 -->
    <section v-if="hasVisitedSection('settings-translation')" v-show="props.activeSection === 'settings-translation'" id="settings-translation" class="settings-section">
      <SettingsPanel name="page" id="full-page-settings" :active="props.activePanel">
        <SettingsGroup title="全文翻译">
          <SettingsItem :label="t('quickTranslation.commonFullPageShortcut')">
            <div class="hotkey-config">
              <el-select :model-value="config.floatingBallHotkey" aria-label="全文翻译快捷键" placeholder="选择快捷键" @change="handleHotkeyChange">
                <el-option v-for="item in options.floatingBallHotkeys" :key="item.value" :label="item.label" :value="item.value" :disabled="Boolean('disabled' in item && item.disabled)" :class="{ 'select-divider': Boolean('disabled' in item && item.disabled) }" />
              </el-select>
              <div v-if="config.floatingBallHotkey === 'custom'" class="custom-hotkey-display">
                <span v-if="config.customFloatingBallHotkey" class="hotkey-text">{{ getCustomHotkeyDisplayName() }}</span>
                <span v-else class="hotkey-text placeholder-text">点击设置自定义快捷键</span>
                <el-button size="small" type="text" class="edit-button" aria-label="编辑全文翻译快捷键" title="编辑全文翻译快捷键" @click="openCustomHotkeyDialog">
                  <el-icon><Edit /></el-icon>
                </el-button>
              </div>
            </div>
          </SettingsItem>
          <SettingsItem label="全文翻译范围" help="“按阅读进度”预翻译可视区域附近的内容；“立即翻译到网页底部”处理已加载的整页及后续新增内容，可能增加无限滚动页面的请求量和费用；下次启动全文翻译时生效">
            <SegmentedControl v-model="config.fullPageTranslationMode" :options="fullPageTranslationModeOptions" label="全文翻译范围" />
          </SettingsItem>
          <SettingsItem id="page-source-language-only-setting" :label="t('settings.pageTranslation.sourceLanguageOnly')" :description="t('settings.pageTranslation.sourceLanguageOnlyDescription')">
            <el-switch v-model="config.pageSourceLanguageOnly" class="settings-toggle" :disabled="config.from === 'auto'" :aria-label="t('settings.pageTranslation.sourceLanguageOnly')" />
          </SettingsItem>
          <SettingsItem id="ai-context-setting" :label="t('popup.aiContext.settingsTitle')" :description="t('popup.aiContext.how')">
            <el-switch v-model="config.enableAIContext" class="settings-toggle" :aria-label="t('popup.aiContext.settingsTitle')" />
          </SettingsItem>
          <SettingsItem id="progress-panel-setting" :label="t('settings.general.progressPanel')" :description="t('settings.general.progressPanelDescription')">
            <el-switch v-model="config.translationProgressPanelEnabled" class="settings-toggle" :aria-label="t('settings.general.progressPanel')" @change="handleTranslationProgressPanelChange" />
          </SettingsItem>
          <details id="page-recognition-settings" class="settings-inline-disclosure" data-testid="full-page-strategy-advanced">
            <summary>
              <span>{{ t('settings.translation.advancedStrategy') }}</span>
            </summary>
            <AiMultiSegmentSettings :config="config" :active="viewActive && props.activeSection === 'settings-translation' && (!props.activePanel || props.activePanel === 'page')"
              @update:limits="setAIMultiSegmentLimits" />
            <SettingsItem :label="t('settings.pageRecognition.allNodes')" :description="t('settings.pageRecognition.description')">
              <el-switch v-model="config.translationScope" active-value="all" inactive-value="content" class="settings-toggle" :aria-label="t('settings.pageRecognition.allNodes')" />
            </SettingsItem>
            <SettingsItem :label="t('settings.pageRecognition.pageTitle')" :description="t('settings.pageRecognition.pageTitleDescription')">
              <el-switch v-model="config.pageTitleTranslationEnabled" class="settings-toggle" :aria-label="t('settings.pageRecognition.pageTitle')" />
            </SettingsItem>
            <SettingsItem :label="t('settings.pageRecognition.sidebar')" :description="t('settings.pageRecognition.sidebarDescription')">
              <el-switch v-model="config.sidebarTranslationEnabled" class="settings-toggle" :aria-label="t('settings.pageRecognition.sidebar')" />
            </SettingsItem>
            <ParagraphHandlingSettings :config="config" />
            <QuickTranslationProfiles :active="viewActive && props.activeSection === 'settings-translation' && (!props.activePanel || props.activePanel === 'page')" :config="config" action="full-page" :profiles="config.quickTranslationProfiles"
              @update:profiles="config.quickTranslationProfiles = $event" />
          </details>
        </SettingsGroup>
        <WholePageTranslateSettings v-if="WholePageTranslateSettings" :config="config" :active="viewActive && props.activeSection === 'settings-translation' && (!props.activePanel || props.activePanel === 'page')" />
      </SettingsPanel>

      <SettingsPanel name="hover" id="hover-translation-settings" :active="props.activePanel">
        <SettingsGroup title="鼠标悬浮翻译" description="按住快捷键并移到段落上即可翻译">
          <SettingsItem :label="t('quickTranslation.commonHoverShortcut')">
            <div class="hotkey-config">
              <el-select :model-value="config.hotkey" aria-label="鼠标悬浮快捷键" placeholder="请选择快捷键" @change="handleMouseHotkeyChange">
                <el-option v-for="item in options.keys" :key="item.value" :label="item.label" :value="item.value" :disabled="item.disabled" :class="{ 'select-divider': item.disabled }" />
              </el-select>
              <div v-if="config.hotkey === 'custom'" class="custom-hotkey-display">
                <span class="hotkey-text" v-if="config.customHotkey">
                  {{ getCustomMouseHotkeyDisplayName() }}
                </span>
                <span class="hotkey-text placeholder-text" v-else>
                  点击设置自定义快捷键
                </span>
                <el-button size="small" type="text" class="edit-button" aria-label="编辑鼠标悬浮快捷键" title="编辑鼠标悬浮快捷键" @click="openCustomMouseHotkeyDialog">
                  <el-icon><Edit /></el-icon>
                </el-button>
              </div>
            </div>
          </SettingsItem>
          <details class="settings-inline-disclosure" data-testid="hover-translation-advanced">
            <summary>
              <span>{{ t('settings.translation.hoverAdvanced') }}</span>
              <small>{{ config.mouseHoverTranslationDelay }} ms</small>
            </summary>
            <SettingsItem label="悬浮翻译延迟" help="按住悬浮快捷键并移动鼠标后，等待设定时间再翻译；增加延迟可减少 Ctrl+C 等组合键的误触">
              <SettingsNumberInput
                :key="hoverDelayContext.revision.value"
                :model-value="config.mouseHoverTranslationDelay"
                :disabled="!hoverDelayContext.active.value"
                unit="ms"
                aria-label="悬浮翻译延迟"
                :min="MOUSE_HOVER_TRANSLATION_DELAY_MIN"
                :max="MOUSE_HOVER_TRANSLATION_DELAY_MAX"
                :step="MOUSE_HOVER_TRANSLATION_DELAY_STEP"
                :onChange="hoverDelayChange"
              />
            </SettingsItem>
            <QuickTranslationProfiles :active="viewActive && props.activeSection === 'settings-translation' && (!props.activePanel || props.activePanel === 'hover')" :config="config" action="hover" :profiles="config.quickTranslationProfiles"
              @update:profiles="config.quickTranslationProfiles = $event" />
          </details>
        </SettingsGroup>
        <div id="section-translation-settings">
          <SectionTranslationSettings :config="config" :active="viewActive && props.activeSection === 'settings-translation' && (!props.activePanel || props.activePanel === 'hover')" />
        </div>
      </SettingsPanel>

      <SettingsPanel name="reading" :active="props.activePanel">
        <SentenceHighlightStyleSettings :config="config" />
        <InformationHighlightSettings v-if="browserCapabilities.browser !== 'userscript' && props.activeSection === 'settings-translation'" :config="config" :active="viewActive && props.activeSection === 'settings-translation'" />
        <SettingsGroup v-if="browserCapabilities.browser !== 'userscript'" id="personal-corrections-settings">
          <SettingsItem :label="t('settings.personalCorrections.title')" :description="t('settings.personalCorrections.description')" :help="t('settings.personalCorrections.help')">
            <el-switch v-model="config.personalCorrectionsEnabled" class="settings-toggle" data-testid="personal-corrections-enabled" :aria-label="t('settings.personalCorrections.title')" />
          </SettingsItem>
        </SettingsGroup>
        <div id="paragraph-copy-settings">
          <ParagraphCopySettings :config="config" :active="viewActive && props.activeSection === 'settings-translation' && (!props.activePanel || props.activePanel === 'reading')" />
        </div>
      </SettingsPanel>

      <SettingsPanel name="excluded-languages" id="excluded-language-settings" :active="props.activePanel">
        <ExcludedLanguageSettings v-model="config.excludedLanguages" />
      </SettingsPanel>
      <SettingsPanel name="excluded-tags" id="excluded-tag-settings" :active="props.activePanel">
        <ExcludedTagSettings v-model="config.excludedTags" />
      </SettingsPanel>
    </section>

    <!-- 悬浮球与右键 -->
    <section v-if="hasVisitedSection('settings-interactions')" v-show="props.activeSection === 'settings-interactions'" id="settings-interactions" class="settings-section">
      <SettingsPanel name="floating-ball" id="floating-ball-settings" :active="props.activePanel">
        <FloatingBallSettings :config="config" @toggle="broadcastFeatureState(['toggleFloatingBall'])" />
      </SettingsPanel>
      <SettingsPanel v-if="browserCapabilities.browser !== 'thunderbird' && browserCapabilities.browser !== 'userscript' && ContextMenuSettings" name="context-menu" id="context-menu-settings" :active="props.activePanel">
        <ContextMenuSettings :active="viewActive && props.activeSection === 'settings-interactions' && (!props.activePanel || props.activePanel === 'context-menu')" :config="config" />
      </SettingsPanel>
    </section>

    <!-- 图片与漫画 -->
    <section v-if="hasVisitedSection('settings-image-translation')" v-show="props.activeSection === 'settings-image-translation'" id="settings-image-translation" class="settings-section image-translation-settings">
      <MangaSettings v-if="props.activeSection === 'settings-image-translation'" v-model:image-enabled="imageTranslationEnabled" :settings="config" :available="browserCapabilities.imageTranslation">
        <div id="settings-area-translation" data-settings-anchor="area" :data-settings-anchor-label="t('area.settings.title')">
          <AreaTranslationSettings :config="config" :service-options="availableServiceOptions" :enabled="selectionAreaTranslationEnabled" :active="viewActive && props.activeSection === 'settings-image-translation'" :show-ocr="false" compact @update:enabled="selectionAreaTranslationEnabled = $event" />
        </div>
      </MangaSettings>
    </section>

    <!-- 视频字幕 -->
    <section v-if="hasVisitedSection('settings-video')" v-show="props.activeSection === 'settings-video'" id="settings-video" class="settings-section">
      <SettingsPanel id="video-subtitles-general" name="general" :active="props.activePanel">
        <SettingsGroup>
          <FeatureEnableCard :model-value="config.videoTranslationEnabled" title="视频字幕翻译" :description="t('video.description')" @update:model-value="handleVideoTranslationEnabledChange" />
          <template v-if="config.videoTranslationEnabled">
            <p v-if="selectedVideoServiceUnavailableMessage" class="video-service-warning" role="status">{{ selectedVideoServiceLabel }} · {{ selectedVideoServiceUnavailableMessage }}</p>
            <SettingsItem :label="t('video.bilibili.enabled')" :description="t('video.bilibili.enabledDescription')">
              <el-switch v-model="config.videoBilibiliEnabled" class="settings-toggle" :aria-label="t('video.bilibili.enabled')" data-testid="video-bilibili-enabled" />
            </SettingsItem>
            <SettingsItem :label="t('video.course.auto')">
              <div class="video-course-auto-sites" role="group" :aria-label="t('video.course.auto')">
                <div v-for="site in visibleCourseAutoSites" :key="site" class="video-course-auto-site">
                  <span>{{ courseSiteLabels[site] }}</span>
                  <el-switch v-model="config.videoCourseAutoStart[site]" size="small" class="settings-toggle" :aria-label="`${courseSiteLabels[site]} ${t('video.course.auto')}`" :data-video-course-auto="site" />
                </div>
              </div>
            </SettingsItem>
            <SettingsItem label="会议平台自动开启双语字幕" description="支持 Teams、Zoom、Google Meet">
              <el-switch v-model="config.videoMeetingAutoEnabled" class="settings-toggle" aria-label="会议平台自动开启双语字幕" />
            </SettingsItem>
            <SettingsItem label="优先使用人工字幕" description="适用于 YouTube、Udemy、Disney+">
              <el-switch v-model="config.videoPreferHumanSubtitles" class="settings-toggle" aria-label="优先使用人工字幕" />
            </SettingsItem>
            <SettingsItem
              v-if="config.glossaryLibraries.length || config.glossaryEnabled"
              :label="t('glossary.title')"
              :description="videoGlossaryDescription"
            >
              <GlossaryLibrarySelect
                v-model="config.videoGlossaryIds"
                :libraries="config.glossaryLibraries"
                :enabled="config.glossaryEnabled"
                :show-copy="false"
              >
                <template #mode-control="{mode, changeMode}">
                  <el-select
                    :model-value="mode"
                    :aria-label="t('glossary.mode')"
                    @update:model-value="changeMode"
                  >
                    <el-option value="inherit" :label="t('glossary.inherit')" />
                    <el-option value="none" :label="t('glossary.none')" />
                    <el-option value="selected" :label="t('glossary.choose')" :disabled="!config.glossaryLibraries.length" />
                  </el-select>
                </template>
              </GlossaryLibrarySelect>
            </SettingsItem>
          </template>
        </SettingsGroup>
        <VideoSubtitleShortcutSettings
          v-if="config.videoTranslationEnabled && VideoSubtitleShortcutSettings"
          :config="config"
          :active="viewActive && props.activeSection === 'settings-video' && (!props.activePanel || props.activePanel === 'general')"
        />
      </SettingsPanel>
      <SettingsPanel v-if="config.videoTranslationEnabled" id="video-subtitles-appearance" name="appearance" :active="props.activePanel">
        <VideoSubtitleAppearanceSettings :config="config" />
      </SettingsPanel>
      <SettingsPanel v-if="config.videoTranslationEnabled" name="video-learning" :active="props.activePanel">
        <VideoSentenceLearningAppearanceSettings :config="config" />
        <SettingsGroup v-if="VideoSemanticSegmentationSettings && browserCapabilities.extensionDom">
          <VideoSemanticSegmentationSettings :config="config" :services="availableServiceOptions" />
        </SettingsGroup>
      </SettingsPanel>
      <SettingsPanel v-if="config.videoTranslationEnabled" id="video-subtitles-local" name="local" :active="props.activePanel">
        <SettingsDisclosure :title="t('settings.video.localAiSummary')" :description="translateLegacy('为没有原生字幕的 X 视频生成字幕')" :status="config.videoTranscriptionProvider === 'native-qwen' ? 'Qwen3 ASR' : 'Whisper'">
          <SettingsGroup class="video-local-group">
            <SettingsItem label="视频原语言" :help="translateLegacy('仅用于 X 没有原生字幕时的本地识别；模型和音频留在当前浏览器，下载后可离线识别')" :disabled="!browserCapabilities.extensionDom">
              <el-select v-model="config.videoSourceLanguage" aria-label="视频原语言" :disabled="!browserCapabilities.extensionDom" placeholder="请选择视频原语言">
                <el-option v-for="item in VIDEO_SOURCE_LANGUAGE_OPTIONS" :key="item.value" :label="item.label" :value="item.value" />
              </el-select>
            </SettingsItem>
            <VideoLocalModelSettings :config="config" :active="viewActive && props.activeSection === 'settings-video' && (!props.activePanel || props.activePanel === 'local')" :context="config" />
            <LocalMediaTranscriptionPanel v-if="LocalMediaTranscriptionPanel" :config="config" :active="viewActive && props.activeSection === 'settings-video' && (!props.activePanel || props.activePanel === 'local')" />
          </SettingsGroup>
        </SettingsDisclosure>
      </SettingsPanel>
    </section>

    <!-- 高级与隐私 -->
    <section v-if="hasVisitedSection('settings-advanced')" v-show="props.activeSection === 'settings-advanced'" id="settings-advanced" class="settings-section">
      <SettingsPanel name="privacy" :active="props.activePanel">
        <PrivacyProtectionSettings id="privacy-protection-settings" :config="config" :active="viewActive && props.activeSection === 'settings-advanced' && (!props.activePanel || props.activePanel === 'privacy')">
          <template v-if="PrivacyActivityLog" #activity>
            <PrivacyActivityLog :config="config" :active="viewActive && props.activeSection === 'settings-advanced' && (!props.activePanel || props.activePanel === 'privacy')" />
          </template>
        </PrivacyProtectionSettings>
      </SettingsPanel>
      <SettingsPanel id="request-limits-settings" name="requests" :active="props.activePanel">
        <SettingsGroup :title="t('settings.requestLimits.globalTitle')" :description="t('settings.requestLimits.globalHelp')">
          <div data-testid="translation-scheduler-settings">
            <RequestLimitFields :active="viewActive && props.activeSection === 'settings-advanced'" :model-value="config" @update:model-value="Object.assign(config, $event)" />
            <SettingsItem data-testid="ai-request-timeout-settings" :label="t('settings.requestLimits.aiTimeout')" :help="t('settings.requestLimits.aiTimeoutHelp')">
              <SettingsNumberInput
                :key="requestSettingsContext.revision.value"
                :model-value="aiRequestTimeoutSeconds"
                :disabled="!requestSettingsContext.active.value"
                :unit="t('settings.requestLimits.seconds')"
                :aria-label="t('settings.requestLimits.aiTimeout')"
                :min="MIN_AI_REQUEST_TIMEOUT_MS / 1000"
                :max="MAX_AI_REQUEST_TIMEOUT_MS / 1000"
                :step="1"
                :onChange="requestSettingsActions.timeout"
              />
            </SettingsItem>
            <SettingsItem label="失败后最多重试">
              <SettingsNumberInput :key="requestSettingsContext.revision.value" :model-value="config.translationMaxRetries" :disabled="!requestSettingsContext.active.value" aria-label="失败后最多重试" :min="0" :max="10" :onChange="requestSettingsActions.retries" />
            </SettingsItem>
            <SettingsItem
              :label="t('settings.requestLimits.apiKeyRecovery')"
              :help="t('settings.requestLimits.apiKeyRecoveryHelp')"
            >
              <div data-testid="api-key-recovery-setting">
                <SettingsNumberInput
                  :key="requestSettingsContext.revision.value"
                  :disabled="!requestSettingsContext.active.value"
                  :model-value="apiKeyRecoveryMinutes"
                  :unit="t('settings.requestLimits.minutes')"
                  :aria-label="t('settings.requestLimits.apiKeyRecovery')"
                  :min="MIN_API_KEY_RECOVERY_MINUTES"
                  :max="MAX_API_KEY_RECOVERY_MINUTES"
                  :step="1"
                  :onChange="requestSettingsActions.keyRecovery"
                />
              </div>
            </SettingsItem>
            <details class="request-retry-settings" data-testid="translation-retry-settings">
              <summary>{{ t('settings.requestLimits.retryIntervals') }}</summary>
              <SettingsItem :label="t('settings.requestLimits.initialRetryWait')">
                <SettingsNumberInput :key="requestSettingsContext.revision.value" :disabled="!requestSettingsContext.active.value" :model-value="config.translationBackoffBaseMs" unit="ms" :aria-label="t('settings.requestLimits.initialRetryWait')" :min="MIN_TRANSLATION_BACKOFF_BASE_MS" :max="MAX_TRANSLATION_BACKOFF_BASE_MS" :step="100" :onChange="requestSettingsActions.backoffBase" />
              </SettingsItem>
              <SettingsItem :label="t('settings.requestLimits.maximumRetryWait')">
                <SettingsNumberInput :key="requestSettingsContext.revision.value" :disabled="!requestSettingsContext.active.value" :model-value="config.translationBackoffMaxMs" unit="ms" :aria-label="t('settings.requestLimits.maximumRetryWait')" :min="Math.max(MIN_TRANSLATION_BACKOFF_MAX_MS, config.translationBackoffBaseMs)" :max="MAX_TRANSLATION_BACKOFF_MAX_MS" :step="1000" :onChange="requestSettingsActions.backoffMax" />
              </SettingsItem>
            </details>
          </div>
        </SettingsGroup>
        <SmartRoutingSettings :config="config" :service-options="availableServiceOptions" />
      </SettingsPanel>
      <SettingsPanel id="translation-cache-settings" name="cache" :active="props.activePanel">
        <TranslationCacheSettings :config="config" :active="viewActive && props.activeSection === 'settings-advanced' && (!props.activePanel || props.activePanel === 'cache')" />
      </SettingsPanel>
      <SettingsPanel v-if="EdgeAiResourceHub" name="edge-ai" :active="props.activePanel"><EdgeAiResourceHub :active="viewActive && props.activeSection === 'settings-advanced' && (!props.activePanel || props.activePanel === 'edge-ai')" /><LocalCompanionSettings v-if="LocalCompanionSettings" :active="viewActive && props.activeSection === 'settings-advanced' && (!props.activePanel || props.activePanel === 'edge-ai')" /></SettingsPanel>
    </section>

    <div v-if="hasVisitedSection('settings-translation-stats')" v-show="props.activeSection === 'settings-translation-stats'">
      <SettingsPanel name="overview" :active="props.activePanel">
        <TranslationStatsDashboard v-if="visitedStatsPanels.overview" :active="viewActive && props.activeSection === 'settings-translation-stats' && props.activePanel !== 'usage'" />
      </SettingsPanel>
      <SettingsPanel name="usage" :active="props.activePanel">
        <ModelUsageDashboard v-if="visitedStatsPanels.usage" :active="viewActive && props.activeSection === 'settings-translation-stats' && props.activePanel === 'usage'" :query-root="props.queryRoot" />
      </SettingsPanel>
    </div>
    <ConfigManagement v-if="hasVisitedSection('settings-data')" v-show="props.activeSection === 'settings-data'" id="settings-data" :config="config" :active="viewActive && props.activeSection === 'settings-data'" :active-panel="props.activePanel" />
  </div>

  <!-- 自定义快捷键对话框 -->
    <CustomHotkeyInput
      v-if="showCustomHotkeyDialog"
      v-model="showCustomHotkeyDialog"
      :current-value="config.customFloatingBallHotkey"
      :validate="validateCustomFullPageHotkey"
      @confirm="handleCustomHotkeyConfirm"
      @cancel="handleCustomHotkeyCancel"
    />

    <!-- 自定义鼠标悬浮快捷键对话框 -->
    <CustomHotkeyInput
      v-if="showCustomMouseHotkeyDialog"
      v-model="showCustomMouseHotkeyDialog"
      :current-value="config.customHotkey"
      :validate="validateCustomMouseHotkey"
      @confirm="handleCustomMouseHotkeyConfirm"
      @cancel="handleCustomMouseHotkeyCancel"
    />
    <CustomHotkeyInput
      v-if="showCustomSelectionHotkeyDialog"
      v-model="showCustomSelectionHotkeyDialog"
      :current-value="config.customSelectionTranslatorHotkey"
      :validate="validateCustomSelectionHotkey"
      @confirm="handleCustomSelectionHotkeyConfirm"
      @cancel="handleCustomSelectionHotkeyCancel"
    />
  <CustomOpenAIProviderDialog v-if="customProviderDialogRequested"
    v-model="customProviderDialogOpen" :active="serviceAvailabilityContext.active.value" :config="config" :context="config"
    :restore-services="removedServiceOptions"
    @submit="createCustomProvider" @submit:composite="createCompositeProvider" @submit:script="createScriptProvider" @submit:restore="restoreService"
  />
  <el-dialog v-if="pendingServiceAvailability" :model-value="true" data-service-availability-dialog
    :title="t('settings.services.library.removeNamedService', {service: pendingServiceAvailability.item.label})"
    width="min(400px, calc(100vw - 24px))" align-center :show-close="false" :close-on-click-modal="false"
    :onUpdate:modelValue="serviceAvailabilityActions.update"
    @keydown.enter.exact="serviceAvailabilityActions.handleEnter">
    <p>{{ t('settings.services.library.availabilityHelp') }}</p>
    <p v-if="pendingServiceAvailability.replacement">{{ t('settings.services.library.defaultReplacement', {service: pendingServiceAvailability.replacement.label}) }}</p>
    <template #footer>
      <el-button data-service-availability-cancel :onClick="serviceAvailabilityActions.cancel">{{ t('common.cancel') }}</el-button>
      <el-button data-service-availability-confirm type="danger" :onClick="serviceAvailabilityActions.confirm">{{ t('common.confirm') }}</el-button>
    </template>
  </el-dialog>
</template>

<script lang="ts" setup>
import SettingsPanel from './components/SettingsPanel.vue';
import {VIDEO_COURSE_PLATFORMS} from '@/src/core/config/videoCourse';
const courseSiteLabels = {bilibili: 'Bilibili', udemy: 'Udemy', edx: 'edX'};
const visibleCourseAutoSites = computed(() => VIDEO_COURSE_PLATFORMS.filter(site => site !== 'bilibili' || config.value.videoBilibiliEnabled));
import ServiceRepairReturn from './services/ServiceRepairReturn.vue';
import FeatureEnableCard from '@/src/ui/components/FeatureEnableCard.vue';

// Main 处理配置信息
import { computed, defineAsyncComponent, inject, nextTick, ref, shallowRef, watch, onActivated, onBeforeUnmount, onDeactivated, onUnmounted } from 'vue'

import {isValidAzureEndpoint} from '@/src/core/config/azure';
import { getMultilingualTargetLanguageLabel, options, resolveConfiguredModel, services } from '@/src/core/config/catalog';
const GlossaryLibrarySelect = defineAsyncComponent(() => import('@/src/ui/components/GlossaryLibrarySelect.vue').then(module => module.default));
import {
  getCustomOpenAIProvider,
  isCustomOpenAIProviderId,
  MAX_CUSTOM_OPENAI_MODEL_LENGTH,
  MAX_CUSTOM_OPENAI_MODELS_PER_PROVIDER,
  withCustomOpenAIServiceOptions,
} from '@/src/core/config/customOpenAI';
import {getCompositeTranslationProvider, isCompositeTranslationProviderId, withCompositeTranslationServiceOptions} from '@/src/core/config/compositeTranslation';
import {getCustomScriptProvider, isCustomScriptProviderId} from '@/src/core/config/customScriptProvider';
import {resolveAreaTranslationHotkey} from '@/src/core/config/areaTranslation';
import {resolveReservedClickSelectionHotkey} from '@/src/core/config/clickSelection';
import {resolveCommandPaletteHotkey} from '@/src/core/config/commandPalette';
import {resolveWholePageTranslateHotkey} from '@/src/core/config/wholePageTranslate';
import {resolveParagraphCopyHotkey} from '@/src/core/config/paragraphCopy';
import {findEnabledQuickTranslationHotkeyConflict, inputBoxTranslationTriggerHotkey, quickTranslationActionKey} from '@/src/core/config/quickTranslation';
import {resolveSectionTranslationHotkey} from '@/src/core/config/sectionTranslation';
import {resolveVideoSubtitleModeHotkey} from '@/src/core/config/videoSubtitleShortcut';
import {resolveWritingHotkey} from '@/src/core/config/writing';
import {canonicalizeHotkey, resolveConfiguredHotkey} from '@/src/core/hotkey';
import {useServiceCatalogActions} from './useServiceCatalogActions';
import {
  Config,
  MOUSE_HOVER_TRANSLATION_DELAY_MAX,
  MOUSE_HOVER_TRANSLATION_DELAY_MIN,
  MOUSE_HOVER_TRANSLATION_DELAY_STEP,
  MAX_TRANSLATION_BACKOFF_BASE_MS,
  MAX_TRANSLATION_BACKOFF_MAX_MS,
  API_KEY_RECOVERY_MINUTE_MS,
  MAX_API_KEY_RECOVERY_MINUTES,
  MIN_API_KEY_RECOVERY_MINUTES,
  MIN_TRANSLATION_BACKOFF_BASE_MS,
  MIN_TRANSLATION_BACKOFF_MAX_MS,
  MAX_AI_REQUEST_TIMEOUT_MS,
  MIN_AI_REQUEST_TIMEOUT_MS,
  SELECTION_TRANSLATOR_DELAY_MAX,
  SELECTION_TRANSLATOR_DELAY_MIN,
  SELECTION_TRANSLATOR_DELAY_STEP,
  VIDEO_SOURCE_LANGUAGE_OPTIONS,
  normalizeConfig,
  normalizeMouseHoverTranslationDelay,
  normalizeSelectionTranslatorDelay,
  normalizeApiKeyRecoveryMs,
  normalizeAiRequestTimeoutMs,
  normalizeTranslationBackoffBaseMs,
  normalizeTranslationBackoffMaxMs,
} from '@/src/core/config/model';
import { Edit } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import browser from 'webextension-polyfill';
import {isBrowserTabId} from '@/src/platform/browser/ids';

const CustomHotkeyInput = defineAsyncComponent(() => import('@/src/ui/components/CustomHotkeyInput.vue'));
import ServiceIcon from '@/src/ui/components/ServiceIcon.vue';
import UiLanguageSelector from '@/src/ui/components/UiLanguageSelector.vue';
import FeatureServiceSettings from './FeatureServiceSettings.vue';
import { hasSavedServiceConfiguration } from '@/src/ui/view-model/serviceLibrary';
import {getServiceCredentialGuide, getServiceWebsite} from '@/src/ui/view-model/serviceCatalog';
const ServiceCatalog = defineAsyncComponent(() => import('./services/ServiceCatalog.vue'));
const ServiceConfiguration = defineAsyncComponent(() => import('./services/ServiceConfiguration.vue'));
const SmartRoutingSettings = defineAsyncComponent(() => import('./services/SmartRoutingSettings.vue'));
const EdgeAiResourceHub = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./EdgeAiResourceHub.vue'));
const LocalCompanionSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./LocalCompanionSettings.vue'));
const customProviderLoadState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
const CustomOpenAIProviderDialog = defineAsyncComponent(async () => {
  customProviderLoadState.value = 'loading';
  try {
    const component = await import('./services/CustomOpenAIProviderDialog.vue');
    if (!disposed) customProviderLoadState.value = 'ready';
    return component.default;
  } catch {
    // 失败由添加入口旁的明确提示呈现；保留本次组件缓存，不能假装重复点击能重新下载失败的 ESM。
    if (!disposed) customProviderLoadState.value = 'error';
    return {name: 'CustomProviderLoadFailure', inheritAttrs: false, render: () => null};
  }
});
const TranslationCenter = defineAsyncComponent(() => import('@/src/features/translation-center/public').then(module => module.TranslationCenter));
const openInputServiceSettings = (service: string) => { setConfigurationService(service); openSettingsSection('settings-services', 'connections'); };
const openFeatureServiceSettings = () => { openSettingsSection('settings-general', 'feature-services'); };
const WritingSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./WritingSettings.vue'));
// 单文件 userscript 没有扩展模型端口，构建期移除不可用组件与下载 UI。
const InformationHighlightSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./InformationHighlightSettings.vue'));
const ClickSelectionSettings = defineAsyncComponent(() => import('./ClickSelectionSettings.vue'));
const SelectionSettings = defineAsyncComponent(() => import('./SelectionSettings.vue'));
const GlossarySettings = defineAsyncComponent(() => import('@/src/features/glossary/public').then(module => module.GlossarySettings));
const FloatingBallSettings = defineAsyncComponent(() => import('./FloatingBallSettings.vue'));
import ToolbarClickSettingComponent from './components/ToolbarClickSetting.vue';
const ToolbarClickSetting = import.meta.env.BROWSER === 'userscript' || browserCapabilities.browser === 'thunderbird' ? null : ToolbarClickSettingComponent;
const SiteAdaptationSettings = defineAsyncComponent(() => import('./SiteAdaptationSettings.vue'));
const SitePreferencesSettings = defineAsyncComponent(() => import('./SitePreferencesSettings.vue'));
const SiteRulePreview = defineAsyncComponent(() => import('./SiteRulePreview.vue'));
const siteRuleInspectId = ref('');
async function inspectSiteRule(id: string) {
  siteRuleInspectId.value = '';
  const revision = navigationRevision;
  await nextTick();
  // 清空可能没有触发更新；再等待同一轮父导航，避免恢复已离开的规则预览。
  await nextTick();
  if (disposed || !viewActive.value || revision !== navigationRevision) return;
  siteRuleInspectId.value = id;
  openSettingsSection('settings-sites', 'adaptation');
}
import type {SiteAdaptationSettings as SiteAdaptationConfig} from '@/src/core/site-adaptation/types';
import type {OfficialSiteRuleRelease} from '@/src/core/site-adaptation/officialRelease';
import {
  officialSiteRuleUpdatesEnabled, readOfficialSiteRuleRelease, refreshOfficialSiteRuleRelease,
} from '@/src/services/site-adaptation/officialClient';
const MangaSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('@/src/features/image-translation/ui/public').then(module => module.MangaSettings));
const VideoSemanticSegmentationSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./VideoSemanticSegmentationSettings.vue'));
const VideoLocalModelSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./VideoLocalModelSettings.vue'));
const LocalMediaTranscriptionPanel = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('@/src/features/video-subtitle/local-media/public').then(module => module.LocalMediaTranscriptionPanel));
const ScenarioPresetsSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./ScenarioPresetsSettings.vue'));
const CommandPaletteSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./CommandPaletteSettings.vue'));
const WholePageTranslateSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./WholePageTranslateSettings.vue'));
const VideoSubtitleShortcutSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./VideoSubtitleShortcutSettings.vue'));
const LocalTtsSettings = defineAsyncComponent(() => import('./LocalTtsSettings.vue'));
const VideoSubtitleAppearanceSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./VideoSubtitleAppearanceSettings.vue'));
const VideoSentenceLearningAppearanceSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./VideoSentenceLearningAppearanceSettings.vue'));
const SentenceHighlightStyleSettings = defineAsyncComponent(() => import('./SentenceHighlightStyleSettings.vue'));
const ModelUsageDashboard = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('@/src/features/model-usage/public').then(module => module.ModelUsageDashboard));
const TranslationStatsDashboard = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('@/src/features/translation-stats/public').then(module => module.TranslationStatsDashboard));
const InterfaceSettings = defineAsyncComponent(() => import('./InterfaceSettings.vue'));
const AreaTranslationSettings = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./AreaTranslationSettings.vue'));
const InputTranslationSettings = defineAsyncComponent(() => import('./InputTranslationSettings.vue'));
import {browserCapabilities} from '@/src/platform/browser/capabilities';
const selectionTranslatorTriggers = options.selectionTranslatorTriggers.filter(item => (browserCapabilities.browser !== 'thunderbird' && browserCapabilities.browser !== 'userscript') || item.value !== 'contextMenu');
const ParagraphCopySettings = defineAsyncComponent(() => import('./ParagraphCopySettings.vue'));
const SectionTranslationSettings = defineAsyncComponent(() => import('./SectionTranslationSettings.vue'));
const ParagraphHandlingSettings = defineAsyncComponent(() => import('./ParagraphHandlingSettings.vue'));
const TranslationCacheSettings = defineAsyncComponent(() => import('./TranslationCacheSettings.vue'));
const AiMultiSegmentSettings = defineAsyncComponent(() => import('./AiMultiSegmentSettings.vue').then(module => module.default));
import type {AiMultiSegmentLimits} from '@/src/core/config/aiMultiSegment';
import SettingsGroup from './components/SettingsGroup.vue';
import SettingsDisclosure from './components/SettingsDisclosure.vue';
const ExcludedLanguageSettings = defineAsyncComponent(() => import('./ExcludedLanguageSettings.vue').then(module => module.default));
const ExcludedTagSettings = defineAsyncComponent(() => import('./ExcludedTagSettings.vue').then(module => module.default));
import SettingsItem from './components/SettingsItem.vue';
import SettingsNumberInput from './components/SettingsNumberInput.vue';
import RequestLimitFields from './services/RequestLimitFields.vue';
import SegmentedControl from './components/SegmentedControl.vue';
import {localizeServiceOptions, useUiI18n} from '@/src/ui/i18n';
import {applyInterfaceTheme} from '@/src/ui/interfaceAppearance';
const ConfigManagement = defineAsyncComponent(() => import('./ConfigManagement.vue'));
const QuickTranslationProfiles = defineAsyncComponent(() => import('./QuickTranslationProfiles.vue'));
const ContextMenuSettings = import.meta.env.BROWSER === 'userscript' || browserCapabilities.browser === 'thunderbird' ? null : defineAsyncComponent(() => import('./ContextMenuSettings.vue'));
const PrivacyProtectionSettings = defineAsyncComponent(() => import('./PrivacyProtectionSettings.vue'));
const PrivacyActivityLog = import.meta.env.BROWSER === 'userscript' ? null : defineAsyncComponent(() => import('./PrivacyActivityLog.vue'));
import {useTranslationShortcutSettings} from './useTranslationShortcutSettings';
import {useSettingsActionContext} from '../model/useSettingsActionContext';
import {useConfigEditor} from '../model/useConfigEditor';
import {
  config as runtimeConfig,
  configReady,
  requestConfigPatch,
  handoffPendingConfigPatches,
  subscribeConfig,
} from '@/src/services/config/store';
import {
  filterAvailableTranslationServices,
  getTranslationServiceUnavailableMessage,
  supportsTranslationGlossary,
} from '@/src/services/translation/capabilities';
import {markDisabledTranslationServices} from '@/src/core/config/serviceAvailability';
import {chatGPTPlanDevelopmentEnabled} from '@/src/platform/chatgpt-plan/buildMode';

const props = withDefaults(defineProps<{
  activeSection?: string
  activePanel?: string
  /** userscript 的 Options 页面把路由放在原网页 URL 的 hash 前缀后。 */
  settingsHashPrefix?: string
  /** 在 closed ShadowRoot 内定位需要滚动到的设置项。 */
  queryRoot?: ParentNode | null
  /** 主题类应写到 Shadow host，而不是宿主网页的 documentElement。 */
  appearanceRoot?: HTMLElement | null
  /** 外部入口（如油猴快捷面板）指定的初始编辑服务。 */
  initialService?: string
  /** Options 根组件处理导航；页内回退时不能改写宿主网页的 hash。 */
  onNavigateSection?: (section: string, targetId?: string) => void
}>(), {
  activeSection: 'settings-general',
})
const optionsUiRoot = inject<HTMLElement | null | undefined>('fluentread:options-ui-root', undefined);
const showWarningMessage = (message: string) => ElMessage.warning(optionsUiRoot ? {message, appendTo: optionsUiRoot} : message);
// 分区首次访问后继续保留实例，避免切换菜单时销毁未保存的编辑副本或异步组件状态。
const visitedSections = ref(new Set<string>())
const visitedStatsPanels = ref({overview: false, usage: false})
const hasVisitedSection = (section: string): boolean => visitedSections.value.has(section)
watch(() => [props.activeSection, props.activePanel] as const, ([section, panel]) => {
  if (section && !visitedSections.value.has(section)) visitedSections.value = new Set([...visitedSections.value, section])
  if (section === 'settings-translation-stats') visitedStatsPanels.value[panel === 'usage' ? 'usage' : 'overview'] = true
}, {immediate: true})
const {language, t, translateLegacy} = useUiI18n();
const viewActive = ref(true);
let disposed = false;
const officialSiteRuleRelease = shallowRef<OfficialSiteRuleRelease | null>(null);
const checkingOfficialSiteRules = ref(false);
async function updateOfficialSiteRules(refresh = false): Promise<void> {
  if (!officialSiteRuleUpdatesEnabled || checkingOfficialSiteRules.value || disposed) return;
  checkingOfficialSiteRules.value = true;
  try {
    const release = await (refresh ? refreshOfficialSiteRuleRelease() : readOfficialSiteRuleRelease());
    if (!disposed && release) officialSiteRuleRelease.value = release;
  } finally {
    if (!disposed) checkingOfficialSiteRules.value = false;
  }
}
if (import.meta.env.BROWSER !== 'userscript') {
  watch(() => viewActive.value && props.activeSection === 'settings-sites', active => {
    if (active) void updateOfficialSiteRules();
  }, {immediate: true});
}
let navigationRevision = 0;
let pendingScroll: number | undefined;
let scrollDestination: string | undefined;

function cancelPendingScroll(): void {
  navigationRevision += 1;
  if (pendingScroll !== undefined) window.cancelAnimationFrame(pendingScroll);
  pendingScroll = undefined;
  scrollDestination = undefined;
}
onActivated(() => {viewActive.value = true;});
onDeactivated(() => {
  viewActive.value = false;
  customProviderDialogOpen.value = false;
  cancelPendingScroll();
});
onBeforeUnmount(() => {disposed = true;viewActive.value = false;cancelPendingScroll();});
watch(() => props.activeSection, (section) => {
  if (section !== scrollDestination) cancelPendingScroll();
  if (section !== 'settings-services') customProviderDialogOpen.value = false;
});

function openSettingsSection(section: string, targetId?: string): void {
  if (disposed || !viewActive.value) return;
  cancelPendingScroll();
  // 根组件已有带取消和布局观察的定位链，不能再启动第二条逐帧滚动。
  if (props.onNavigateSection) {props.onNavigateSection(section, targetId);return;}
  else {
    const nextHash = props.settingsHashPrefix
      ? `${props.settingsHashPrefix}/${section}`
      : `#${section}`;
    if (window.location.hash !== nextHash) window.location.hash = nextHash;
  }
  if (!targetId) return;
  scrollDestination = section;
  const revision = navigationRevision;
  let attempts = 0;
  const scrollWhenMounted = () => {
    if (disposed || !viewActive.value || revision !== navigationRevision) return;
    pendingScroll = undefined;
    const target = (props.queryRoot || document).querySelector<HTMLElement>(`#${targetId}`);
    if (target) {
      target.scrollIntoView({block: 'start'});
      return;
    }
    attempts += 1;
    if (attempts < 20) pendingScroll = window.requestAnimationFrame(scrollWhenMounted);
  };
  pendingScroll = window.requestAnimationFrame(scrollWhenMounted);
}

const darkModeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
function updateTheme(theme: string) {
  if (disposed) return;
  applyInterfaceTheme(theme === 'auto' ? darkModeMediaQuery.matches : theme === 'dark', props.appearanceRoot);
}
// 配置信息
const config = ref(new Config());
// 适配修复的返回操作只属于当前配置与识别范围；保存或外部更新后旧查询不能激活网页。
const siteRepairContext = computed(() => [config.value, JSON.stringify([config.value.siteAdaptation, config.value.translationScope])]);
const sendConfigMessage = browser.runtime.sendMessage.bind(browser.runtime);
const persistConfigPatch = (value: unknown) => requestConfigPatch(value, sendConfigMessage);
// 适配器有显式 JSON 保存动作，等待后台提交后才确认；订阅会同步权威状态，避免触发另一份全量快照保存。
const saveSiteAdaptationSettings = (value: SiteAdaptationConfig): Promise<void> =>
  persistConfigPatch({siteAdaptation: value});
let hydrated = false;
let pageExitSaveStarted = false;
const configEditor = useConfigEditor({
  copySnapshot: normalizeConfig,
  readDraft: () => config.value,
  writeDraft: snapshot => {Object.assign(config.value, snapshot);},
  saveDraft: snapshot => persistConfigPatch(snapshot),
  subscribe: subscribeConfig,
  ready: configReady,
  readAuthority: () => runtimeConfig,
  flush: 'sync',
  onEdited: () => {pageExitSaveStarted = false;},
  onSaved: () => {},
  onSaveError: error => console.warn('[FluentRead] 保存设置失败', error),
  onReady: () => {
    // 动态 profile 要等配置水合后解析；同步 watcher 不能把尚未到达的合法直达目标提前清空。
    const canResolveRequestedService = Boolean(props.initialService) || /^(?:chrome|moz)-extension:$/u.test(window.location.protocol);
    if (configurationService.value === null && canResolveRequestedService && requestedConfigurationService
      && (getCustomOpenAIProvider(config.value.customOpenAIProviders, requestedConfigurationService)
        || getCustomScriptProvider(config.value.customScriptProviders, requestedConfigurationService)
        || getCompositeTranslationProvider(config.value.compositeTranslationProviders, requestedConfigurationService))) {
      configurationService.value = requestedConfigurationService;
    }
    hydrated = true;
    updateTheme(config.value.theme || 'auto');
  },
  onReadyError: error => console.warn('[FluentRead] 无法读取本地配置', error),
});

const {
  getCustomHotkeyDisplayName,
  getCustomMouseHotkeyDisplayName,
  getCustomSelectionHotkeyDisplayName,
  handleCustomHotkeyCancel,
  handleCustomHotkeyConfirm,
  handleCustomMouseHotkeyCancel,
  handleCustomMouseHotkeyConfirm,
  handleCustomSelectionHotkeyCancel,
  handleCustomSelectionHotkeyConfirm,
  handleHotkeyChange,
  handleInputBoxTranslationTriggerChange,
  handleMouseHotkeyChange,
  handleSelectionTriggerChange,
  openCustomHotkeyDialog,
  openCustomMouseHotkeyDialog,
  openCustomSelectionHotkeyDialog,
  quickTranslationConflictMessage,
  showCustomHotkeyDialog,
  showCustomMouseHotkeyDialog,
  showCustomSelectionHotkeyDialog,
  validateCustomFullPageHotkey,
  validateCustomMouseHotkey,
  validateCustomSelectionHotkey,
} = useTranslationShortcutSettings(config,
  kind => viewActive.value && props.activeSection === (
    kind === 'selection' ? 'settings-selection'
      : kind === 'input' ? 'settings-writing'
        : 'settings-translation'
  ),
  () => configEditor.applying);
const customProviderDialogOpen = ref(false);
const customProviderDialogRequested = ref(false);
const customProviderFeedbackContext = useSettingsActionContext(
  () => !disposed && viewActive.value && props.activeSection === 'settings-services'
    && customProviderDialogOpen.value && (customProviderLoadState.value === 'loading' || customProviderLoadState.value === 'error'),
  () => [config.value],
);
const customProviderFeedbackVisible = computed(() => customProviderFeedbackContext.active.value);
const customProviderFeedbackActions = computed(() => {
  const owns = customProviderFeedbackContext.capture();
  return {close: () => {if (owns()) customProviderDialogOpen.value = false;}};
});
// 设置页关闭前同步交接尚未确认的字段补丁链，后台继续按 sequence 去重和字段 CAS 保存。
// beforeunload 在扩展消息通道仍可用时先交接，pagehide/unmounted 回退且只交接一次。
// 不阻止关闭或弹出确认；空队列不发送消息或新增历史。
// 先捕获最终草稿，再交接完整前驱链，不能把整份替换排入即将随页面销毁的本地队列。
function persistOnPageExit() {
  if (!hydrated || pageExitSaveStarted) return;
  pageExitSaveStarted = true;
  void persistConfigPatch(config.value).catch((error) => console.warn('[FluentRead] 设置页关闭前后台保存失败', error));
  void handoffPendingConfigPatches(sendConfigMessage, sendConfigMessage)
    .catch((error) => console.warn('[FluentRead] 设置页关闭前交接设置失败', error));
}

onUnmounted(() => {
  persistOnPageExit();
  window.removeEventListener('beforeunload', persistOnPageExit);
  window.removeEventListener('pagehide', saveOnPageHide);
});

function saveOnPageHide() {
  persistOnPageExit();
}
window.addEventListener('beforeunload', persistOnPageExit);
window.addEventListener('pagehide', saveOnPageHide);

// 设置页左侧列表只切换正在编辑的服务，不改变网页翻译实际使用的默认服务。
const requestedConfigurationService = props.initialService || new URLSearchParams(window.location.search).get('service');
const allowRequestedConfigurationService = Boolean(props.initialService) || /^(?:chrome|moz)-extension:$/u.test(window.location.protocol);
const configurationService = ref<string | null>(
  allowRequestedConfigurationService
    && Object.values(services).some(service => service === requestedConfigurationService)
    ? requestedConfigurationService : null,
);
watch(() => props.initialService, (nextService) => {
  if (!nextService) return;
  if (Object.values(services).some(service => service === nextService)
    || getCustomOpenAIProvider(config.value.customOpenAIProviders, nextService)
    || getCustomScriptProvider(config.value.customScriptProviders, nextService)
    || getCompositeTranslationProvider(config.value.compositeTranslationProviders, nextService)) {
    configurationService.value = nextService;
  }
});
const selectedConfigurationService = computed(() => {
  const service = configurationService.value ?? config.value.service;
  // 隐藏可选接入模块只改变详情编辑目标；不改写旧默认、模型或功能分配。
  return service === services.chatgptPlan && !chatGPTPlanDevelopmentEnabled ? services.freeTranslation : service;
});
const selectedConfigurationWebsite = computed(() => {
  const service = selectedConfigurationService.value;
  const endpoint = isCustomOpenAIProviderId(service) ? getCustomOpenAIProvider(config.value.customOpenAIProviders, service)?.endpoint
    : isCustomScriptProviderId(service) ? getCustomScriptProvider(config.value.customScriptProviders, service)?.endpoint
      : service === services.newapi ? config.value.newApiUrl : config.value.custom;
  return getServiceWebsite(service, {endpoint, minimaxRegion: config.value.minimaxRegion, browser: browserCapabilities.browser});
});
const selectedConfigurationCredentialGuide = computed(() => getServiceCredentialGuide(selectedConfigurationService.value));

// 目录移除、导入或撤销都可能使编辑目标失效。回到默认服务，避免渲染已移除的详情。
watch(
  () => [configurationService.value, config.value.disabledTranslationServices.includes(configurationService.value ?? ''),
    config.value.customOpenAIProviders.map(p => p.id), config.value.customScriptProviders.map(p => p.id), config.value.compositeTranslationProviders.map(p => p.id)] as const,
  ([service, removed]) => {
    if (service && (removed || isCustomOpenAIProviderId(service) && !getCustomOpenAIProvider(config.value.customOpenAIProviders, service)
      || isCustomScriptProviderId(service) && !getCustomScriptProvider(config.value.customScriptProviders, service)
      || isCompositeTranslationProviderId(service) && !getCompositeTranslationProvider(config.value.compositeTranslationProviders, service))) {
      configurationService.value = null;
    }
  },
  {immediate: true, flush: 'sync'},
);

const setConfigurationService = (value: string) => { configurationService.value = value; };

const serviceOptionsWithCustomProviders = computed(() => localizeServiceOptions(
  withCompositeTranslationServiceOptions(withCustomOpenAIServiceOptions(options.services, config.value.customOpenAIProviders, config.value.customScriptProviders), config.value.compositeTranslationProviders),
  [...config.value.customOpenAIProviders, ...config.value.customScriptProviders, ...config.value.compositeTranslationProviders],
  translateLegacy,
));
const platformAvailableServiceOptions = computed(() => filterAvailableTranslationServices(serviceOptionsWithCustomProviders.value));
const catalogServiceOptions = computed(() => {
  if (browserCapabilities.browserTranslation || !['chrome', 'edge', 'firefox'].includes(browserCapabilities.browser)) {
    return platformAvailableServiceOptions.value;
  }
  // 可浏览服务说明，但不能把当前环境无法运行的服务设为默认。
  const available = new Set(platformAvailableServiceOptions.value.map(option => option.value));
  return serviceOptionsWithCustomProviders.value.flatMap(option => option.value === services.chromeTranslator
    ? [{...option, disabled: true}]
    : available.has(option.value) ? [option] : []);
});
const availableServiceOptions = computed(() => markDisabledTranslationServices(platformAvailableServiceOptions.value, config.value.disabledTranslationServices));
const {
  updateConfigAtomically,
  setDefaultConfigurationService,
  removedServiceOptions,
  serviceAvailabilityContext,
  pendingServiceAvailability,
  requestServiceRemoval,
  serviceAvailabilityActions,
  restoreService,
  textServiceGroups,
  selectedConfigurationCustomModelCount,
  configurationModelOptions,
  selectedCustomProvider,
  selectedScriptProvider,
  selectedConfigurationModel,
  selectedConfigurationModelThinking,
  openCustomProviderDialog,
  createCompositeProvider,
  deleteSelectedCompositeProvider,
  createCustomProvider,
  updateSelectedCustomProvider,
  deleteSelectedCustomProvider,
  createScriptProvider,
  updateSelectedScriptProvider,
  deleteSelectedScriptProvider,
  selectConfigurationModel,
  updateSelectedConfigurationModelThinking,
  addConfigurationModel,
  removeConfigurationModel,
  configurationCompute,
} = useServiceCatalogActions({
  config,
  configurationService,
  selectedConfigurationService,
  platformAvailableServiceOptions,
  availableServiceOptions,
  viewActive,
  activeSection: () => props.activeSection,
  activePanel: () => props.activePanel,
  isDisposed: () => disposed,
  customProviderDialogOpen,
  customProviderDialogRequested,
});
const defaultTextServiceLabel = computed(() => (
  serviceOptionsWithCustomProviders.value.find((item: any) => item.value === config.value.service)?.label || config.value.service
));
const selectedVideoServiceLabel = computed(() => {
  const service = config.value.videoService || config.value.service;
  return serviceOptionsWithCustomProviders.value.find(item => item.value === service)?.label || service;
});
const configuredServiceIds = computed(() => !hasVisitedSection('settings-services') ? []
  : platformAvailableServiceOptions.value
    .filter(item => !item.disabled && hasSavedServiceConfiguration(item.value, config.value))
    .map(item => item.value));
const videoGlossaryDescription = computed(() => {
  if (!config.value.glossaryEnabled) return t('glossary.disabledHint');
  const service = config.value.videoService || config.value.service;
  const model = resolveConfiguredModel(config.value.model[service], config.value.customModel[service]);
  return t(supportsTranslationGlossary(service, model) ? 'glossary.scopeHint' : 'glossary.unsupportedHint');
});
const selectedTextServiceUnavailableMessage = computed(() => config.value.disabledTranslationServices.includes(config.value.service)
  ? t('settings.services.library.serviceDisabledMessage') : getTranslationServiceUnavailableMessage(config.value.service));
const selectedVideoServiceUnavailableMessage = computed(() => {
  const service = config.value.videoService || config.value.service;
  return config.value.disabledTranslationServices.includes(service)
    ? t('settings.services.library.serviceDisabledMessage') : getTranslationServiceUnavailableMessage(service);
});
const fullPageTranslationModeOptions = [
  {value: 'viewport', label: '按阅读进度'},
  {value: 'all', label: '翻译到页底'},
];
const selectionTranslatorModeOptions = [
  {value: 'disabled', label: '已关闭'},
  {value: 'bilingual', label: '双语'},
  {value: 'translation-only', label: '仅译文'},
];

function setAIMultiSegmentLimits(limits: AiMultiSegmentLimits): void {
  updateConfigAtomically(draft => Object.assign(draft, limits));
}

watch(() => config.value.theme, (newTheme) => { updateTheme(newTheme || 'auto'); });
const handleSystemThemeChange = () => { if (config.value.theme === 'auto') updateTheme('auto'); };
if (typeof darkModeMediaQuery.addEventListener === 'function') darkModeMediaQuery.addEventListener('change', handleSystemThemeChange);
else darkModeMediaQuery.onchange = handleSystemThemeChange;
onUnmounted(() => {
  if (typeof darkModeMediaQuery.removeEventListener === 'function') darkModeMediaQuery.removeEventListener('change', handleSystemThemeChange);
  else darkModeMediaQuery.onchange = null;
  configEditor.dispose();
});

// 一次待完成查询复用当前编辑状态，避免快速切换向页面发送过时的开关值。
// 查询失败只影响即时通知；持久化仍由统一配置链路负责。
type SettingsBroadcastType = 'toggleFloatingBall' | 'toggleImageTranslator' | 'toggleSelectionAreaTranslator'
  | 'toggleTranslationProgressPanel' | 'updateSelectionTranslatorMode';
const pendingBroadcasts = new Set<SettingsBroadcastType>();
let pendingTabsQuery: ReturnType<typeof browser.tabs.query> | undefined;
function broadcastFeatureState(types: readonly SettingsBroadcastType[]): void {
  // Safari 由已保存配置的后台通知驱动 content reconcile，避免设置回读再次枚举所有标签页。
  if (disposed || browserCapabilities.browser === 'safari') return;
  for (const type of types) pendingBroadcasts.add(type);
  if (pendingTabsQuery) return;
  const query = Promise.resolve().then(() => browser.tabs.query({}));
  pendingTabsQuery = query;
  void query.then(tabs => {
    if (pendingTabsQuery !== query) return;
    pendingTabsQuery = undefined;
    const requested = [...pendingBroadcasts];
    pendingBroadcasts.clear();
    if (disposed) return;
    const current = config.value;
    const messages = requested.map(type => type === 'updateSelectionTranslatorMode'
      ? {type, mode: current.on ? current.selectionTranslatorMode : 'disabled'}
      : {type, isEnabled: type === 'toggleTranslationProgressPanel'
        ? current.translationProgressPanelEnabled
        : current.on && (type === 'toggleFloatingBall' ? !current.disableFloatingBall
          : type === 'toggleImageTranslator' ? !current.disableImageTranslator : current.selectionAreaEnabled)});
    for (const tab of tabs) {
      if (!isBrowserTabId(tab.id)) continue;
      for (const message of messages) {
        try {void browser.tabs.sendMessage(tab.id, message).catch(() => undefined);} catch { /* 当前标签页没有可用消息通道。 */ }
      }
    }
  }).catch(() => {
    if (pendingTabsQuery !== query) return;
    pendingTabsQuery = undefined;
    pendingBroadcasts.clear();
  });
}

const imageTranslationEnabled = computed({
  get: () => !config.value.disableImageTranslator,
  set: (value) => {
    config.value.disableImageTranslator = !value;
    broadcastFeatureState(['toggleImageTranslator']);
  },
});
const selectionAreaTranslationEnabled = computed({
  get: () => config.value.selectionAreaEnabled,
  set: (value) => {
    const conflictMessage = value
      ? quickTranslationConflictMessage(resolveAreaTranslationHotkey(config.value.selectionAreaHotkey, config.value.customSelectionAreaHotkey))
      : '';
    if (conflictMessage) {showWarningMessage(conflictMessage);return;}
    config.value.selectionAreaEnabled = value;
    broadcastFeatureState(['toggleSelectionAreaTranslator']);
  },
});
const handleTranslationProgressPanelChange = (_isEnabled: boolean) => {
  broadcastFeatureState(['toggleTranslationProgressPanel']);
};
watch(() => config.value.selectionTranslatorMode, (newMode) => {
  config.value.disableSelectionTranslator = newMode === 'disabled';
  broadcastFeatureState(['updateSelectionTranslatorMode']);
}, {flush: 'sync'});
const handlePluginStateChange = (_isEnabled: boolean) => {
  // 总开关只控制当前运行状态，不覆盖各功能的已保存偏好。
  broadcastFeatureState(['toggleFloatingBall', 'updateSelectionTranslatorMode', 'toggleSelectionAreaTranslator']);
};
function findVideoSubtitleConflictFeature(c: Config): string {
  const hotkey = resolveVideoSubtitleModeHotkey(c.videoSubtitleModeHotkey, c.customVideoSubtitleModeHotkey), id = canonicalizeHotkey(hotkey).toLowerCase();
  const owners: [string, string][] = [
    [resolveReservedClickSelectionHotkey(c), translateLegacy('两点选取')], [resolveConfiguredHotkey(c.hotkey, c.customHotkey), t('popup.hoverTranslation')],
    [resolveConfiguredHotkey(c.floatingBallHotkey, c.customFloatingBallHotkey), t('quickTranslation.commonFullPageShortcut')],
    [c.selectionTranslatorMode === 'disabled' || c.disableSelectionTranslator === true ? '' : resolveConfiguredHotkey(c.selectionTranslatorTrigger, c.customSelectionTranslatorHotkey), t('popup.selectionTranslation')],
    [c.selectionAreaEnabled ? resolveAreaTranslationHotkey(c.selectionAreaHotkey, c.customSelectionAreaHotkey) : '', t('popup.areaTranslation')],
    [c.paragraphCopyEnabled ? resolveParagraphCopyHotkey(c.paragraphCopyHotkey, c.customParagraphCopyHotkey) : '', t('paragraphCopy.settings.title')],
    [c.sectionTranslationHotkeyEnabled ? resolveSectionTranslationHotkey(c.sectionTranslationHotkey, c.customSectionTranslationHotkey) : '', t('sectionTranslation.settings.title')],
    [c.commandPaletteEnabled ? resolveCommandPaletteHotkey(c.commandPaletteHotkey, c.customCommandPaletteHotkey) : '', t('commandPalette.title')],
    [c.wholePageTranslateEnabled ? resolveWholePageTranslateHotkey(c.wholePageTranslateHotkey, c.customWholePageTranslateHotkey) : '', t('wholePageTranslate.conflicts.owner')],
    [c.informationHighlight?.hotkeyEnabled === true ? c.informationHighlight.hotkey ?? '' : '', t('informationHighlight.title')],
    [inputBoxTranslationTriggerHotkey(c.inputBoxTranslationTrigger, c.customInputBoxTranslationHotkey), translateLegacy('输入框翻译')], [resolveWritingHotkey(c.writing), translateLegacy('写作助手')],
  ];
  const owner = owners.find(([taken]) => canonicalizeHotkey(taken).toLowerCase() === id);
  const profile = owner ? null : findEnabledQuickTranslationHotkeyConflict(c.quickTranslationProfiles ?? [], hotkey);
  return owner ? owner[1] : profile ? t(`quickTranslation.heading.${quickTranslationActionKey(profile.action)}`) : '';
}
function handleVideoTranslationEnabledChange(enabled: boolean): void {
  const feature = enabled && config.value.videoSubtitleModeHotkeyEnabled ? findVideoSubtitleConflictFeature(config.value) : '';
  if (feature) {updateConfigAtomically(draft => {draft.videoTranslationEnabled = true; draft.videoSubtitleModeHotkeyEnabled = false;}); showWarningMessage(t('video.modeShortcut.disabledByConflict', {feature})); return;}
  config.value.videoTranslationEnabled = enabled;
}

const hoverDelayContext = useSettingsActionContext(
  () => !disposed && viewActive.value && props.activeSection === 'settings-translation'
    && (!props.activePanel || props.activePanel === 'hover'),
  () => [config.value, props.activePanel, config.value.mouseHoverTranslationDelay],
);
const hoverDelayChange = computed(() => {
  const owns = hoverDelayContext.capture();
  return (value: number | undefined) => { if (owns()) config.value.mouseHoverTranslationDelay = normalizeMouseHoverTranslationDelay(value); };
});
const selectionDelayContext = useSettingsActionContext(
  () => !disposed && viewActive.value && props.activeSection === 'settings-selection'
    && config.value.selectionTranslatorMode !== 'disabled',
  () => [config.value, config.value.selectionTranslatorDelay, config.value.selectionTranslatorMode],
);
const selectionDelayChange = computed(() => {
  const owns = selectionDelayContext.capture();
  return (value: number | undefined) => { if (owns()) config.value.selectionTranslatorDelay = normalizeSelectionTranslatorDelay(value); };
});

const apiKeyRecoveryMinutes = computed(() => Math.round(normalizeApiKeyRecoveryMs(config.value.apiKeyRecoveryMs) / API_KEY_RECOVERY_MINUTE_MS));

const aiRequestTimeoutSeconds = computed(() => normalizeAiRequestTimeoutMs(config.value.aiRequestTimeoutMs) / 1000);
const requestSettingsContext = useSettingsActionContext(
  () => !disposed && viewActive.value && props.activeSection === 'settings-advanced'
    && (!props.activePanel || props.activePanel === 'requests'),
  () => [config.value, props.activePanel, config.value.aiRequestTimeoutMs, config.value.translationMaxRetries,
    config.value.apiKeyRecoveryMs, config.value.translationBackoffBaseMs, config.value.translationBackoffMaxMs],
);
const requestSettingsActions = computed(() => {
  const owns = requestSettingsContext.capture();
  return {
    timeout: (value: number | undefined) => {
      if (!owns() || value === undefined || !Number.isFinite(value)) return;
      config.value.aiRequestTimeoutMs = normalizeAiRequestTimeoutMs(value * 1000);
    },
    retries: (value: number | undefined) => {
      if (!owns() || value === undefined || !Number.isSafeInteger(value) || value < 0 || value > 10) return;
      config.value.translationMaxRetries = value;
    },
    keyRecovery: (value: number | undefined) => {
      if (!owns() || value === undefined || !Number.isFinite(value)) return;
      config.value.apiKeyRecoveryMs = normalizeApiKeyRecoveryMs(value * API_KEY_RECOVERY_MINUTE_MS);
    },
    backoffBase: (value: number | undefined) => {
      if (!owns() || value === undefined || !Number.isSafeInteger(value)) return;
      const nextBase = normalizeTranslationBackoffBaseMs(value);
      updateConfigAtomically(next => {
        next.translationBackoffBaseMs = nextBase;
        next.translationBackoffMaxMs = Math.max(next.translationBackoffMaxMs, nextBase);
      });
    },
    backoffMax: (value: number | undefined) => {
      if (!owns() || value === undefined || !Number.isSafeInteger(value)) return;
      config.value.translationBackoffMaxMs = Math.max(config.value.translationBackoffBaseMs, normalizeTranslationBackoffMaxMs(value));
    },
  };
});

</script>

<style scoped src="./settings-sections.css"></style>
