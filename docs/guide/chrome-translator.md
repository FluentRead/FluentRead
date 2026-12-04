# 浏览器内置翻译

直接调用桌面版 Chrome 138+ 与 Edge 148+ 自带的 Translator API，免密钥离线翻译网页。

入口位于**设置 → 基础配置 → 翻译服务 → 浏览器内置翻译**。

<LiveDemo kind="chrome-local-live" />

## 快速启用

1. 打开**基础配置 → 翻译服务 → 浏览器内置翻译**，查看当前源语言与目标语言的语言包状态。旧配置中的「Chrome 内置 AI 翻译」会自动迁移为此名称。
2. 点击**准备语言包**，让浏览器下载并校验该语言对模型。若之前已安装，点击**检查语言包**确认即可。
3. 状态变为**已就绪**后，点击**设为默认翻译服务**，回到网页即可离线翻译。阅读新语种组合时，按同样步骤再准备对应语言包即可。

## Firefox 方案

Firefox 自带设备端翻译（可通过浏览器菜单使用），但尚未向扩展开放翻译 API。

如果你在 Firefox 中希望文本全程留在设备本地，建议改用[内置本地模型翻译](/config/translation-engines#本地模型翻译)或本机 Ollama。

## 可用性与诊断

设置页会实时检测当前浏览器是否开放 Translator API。若某个语言对提示不可用，请检查浏览器版本、首次下载时的网络环境或企业策略，也可随时切回**免费翻译服务组合**、云 API 或内置本地模型。

- [Chrome Translator API 文档](https://developer.chrome.com/docs/ai/translator-api) · [Chrome 内置模型诊断指南](https://developer.chrome.com/docs/ai/debug-built-in-model)
- [Microsoft Edge Translator API 文档](https://learn.microsoft.com/microsoft-edge/web-platform/translator-api)
- [Firefox 本地翻译帮助](https://support.mozilla.org/kb/website-translation)

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/config/translation-engines#本地模型翻译">本机离线模型 →</a>
    <a href="/config/privacy-protection">翻译隐私防护 →</a>
    <a href="/guide/privacy">隐私政策 →</a>
  </div>
</div>
