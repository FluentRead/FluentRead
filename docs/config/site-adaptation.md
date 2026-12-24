# 网站阅读范围与偏好

按域名配置自动翻译、仅显示译文或禁用扩展，也可修正漏译的正文区域。

常用开关可在扩展弹窗一键切换；完整列表请在**设置 → 规则与工具 → 网站规则**中管理，包含**网站偏好**、**正文适配**与**生效预览**三个标签页。

<LiveDemo kind="site-rules-live" />

## 规则生效顺序

当同一页面命中多项规则时，系统按以下优先级从高到低生效：

| 优先级 | 规则来源 | 生效行为 |
| --- | --- | --- |
| **1（最高）** | 禁用扩展 | 立即恢复原文并停用该域名下的全部功能 |
| **2** | 自定义正文规则 | 按自定义 CSS 选择器与 `forceTranslate` 覆盖默认识别 |
| **3** | 内置专站适配 | 自动保护常见站点（如 GitHub、X）的界面按钮与用户名 |
| **4** | 通用正文识别 | 随阅读视口逐步提取并翻译页面正文段落 |

## 网站偏好设置 {#每次都翻译-或始终保持原样}

在扩展弹窗可直接勾选**始终翻译此网站**或**在此网站禁用扩展**，也可前往**规则与工具 → 网站规则 → 网站偏好**集中管理：

| 网站偏好 | 实际效果 |
| --- | --- |
| **始终翻译** | 打开该网站新页面时自动翻译；当前页手动还原后会保持原文 |
| **禁用扩展** | 立即恢复原文并停用所有扩展功能，优先级最高 |
| **隐藏悬浮球** | 仅隐藏页面悬浮球，弹窗与快捷键照常可用 |
| **仅显示译文** | 仅对该网站隐藏原文对照，已有译文立即生效 |

> 网站偏好按**主域名**匹配并自动覆盖子域名，不区分路径与端口。

## 正文漏译排查 {#正文漏译}

1. 安装或更新扩展后，先刷新一次当前网页。
2. 向下滚动页面——默认随阅读视口逐段翻译。
3. 需要连同菜单、侧栏和按钮一并翻译时，在**翻译与交互 → 网页翻译 → 全文翻译 → 高级**中开启**识别全部节点**，还原后重新翻译。
4. 图片、图表或漫画中的文字请改用[图片与漫画翻译](/guide/image-translation)或[圈选翻译](/guide/area-translation)。

::: info 常见站点内置保护
GitHub 用户名与仓库名、话题标签、X 展开按钮、Twitch 登录名与 `@` 提及默认保留原文，避免误译影响页面交互。
:::

## 自定义正文规则 {#仍然识别不对}

大多数网站无需手写规则。如果某个站点依然漏译正文或误译导航栏，请打开**规则与工具 → 网站规则 → 正文适配**，按[自定义网站正文规则](/guide/custom-site-rules)编写 CSS 选择器，并在**生效预览**中输入完整网址验证命中顺序。

### 突破禁译标记 {#指定区域被禁译标记阻挡}

部分站点会给评论区或正文外层加上 `translate="no"` 或 `.notranslate`。在**正文适配 → 高级 JSON** 中使用 `forceTranslate` 可精准放行目标容器，内部代码块、输入框与 `protect` 区域仍保持原样：

```json
{
  "version": 1,
  "rules": [{
    "id": "itch-comments",
    "name": "itch.io 评论",
    "match": {"hosts": ["*.itch.io"]},
    "forceTranslate": ["div[id^='game_comments_react_'][id*='_Game-Comments_']"],
    "content": [{"css": [".post_body", ".post_body p", ".post_body li"], "atomic": false}]
  }]
}
```

如果不熟悉 CSS 选择器，欢迎在 [GitHub Issues](https://github.com/FluentRead/FluentRead/issues) 提交公开网址与去敏截图。完整字段定义见[规则包 JSON Schema](https://github.com/FluentRead/FluentRead/blob/main/docs/public/site-rule-pack.schema.json) 与 [TypeScript 类型定义](https://github.com/FluentRead/FluentRead/blob/main/src/core/site-adaptation/types.ts)。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/custom-site-rules">自定义网站正文规则 →</a>
    <a href="/guide/webpage-translation">全文与局部翻译 →</a>
    <a href="/guide/faq">常见问题 →</a>
  </div>
</div>
