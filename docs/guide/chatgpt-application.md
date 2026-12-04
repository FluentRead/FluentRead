---
title: 维护者申请 ChatGPT 接入
---

# 维护者申请 ChatGPT 接入

本页是面向维护者的 **Sign in with ChatGPT** 意向表参考记录。普通用户请直接查看 [ChatGPT 套餐接入状态](/config/chatgpt-plan)。

> **核对状态（2026-10-14）**：流畅阅读尚未提交申请或获得公共接入批准，托管后端也未部署。以下入口与字段均为该日期的实测记录。

## 打开意向表

打开 OpenAI 的 [Request a client ID](https://developers.openai.com/siwc/request-client-id) 并点击 **Sign in with ChatGPT interest form**，或直接打开[中文表单](https://openai.com/zh-Hans-CN/form/sign-in-with-chatgpt-interest/) / [英文表单](https://openai.com/form/sign-in-with-chatgpt-interest/)。提交意向表不会立即获得 client ID。

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/01-request-client-id.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/01-request-client-id.jpg" alt="OpenAI 官方页面中的接入意向表链接" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>OpenAI Developers（2026-10-14 真实页面截图，未经改写）</figcaption>
</figure>

核对时，官方将入口描述为面向选定商业合作伙伴的有限试用，并将开源开发者引向开发文档。个人维护者可如实介绍项目，但没有获准承诺或公开审核时限。如已有 OpenAI 对接代表，可按[网站接入指南](https://developers.openai.com/siwc/website)联系对方。

流畅阅读计划申请的是公众在扩展内使用 ChatGPT 套餐的流程。[开源套餐文档](https://developers.openai.com/siwc/token-sharing-open-source)要求付费或远程托管应用通过意向表申请，开源身份本身不授予公共托管权限。

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/02-interest-form-top.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/02-interest-form-top.jpg" alt="中文意向表的商业合作伙伴与开源开发者说明" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>OpenAI 中文意向表顶部说明（2026-10-14，字段未填、未提交）</figcaption>
</figure>

## 填写项目资料

以下为核对时的 8 个字段（`*` 为必填）。请如实填写，切勿虚构公司或身份：

| 字段 | 填写内容 |
| --- | --- |
| 工作邮箱 * | 可接收审核回复的真实邮箱 |
| 姓氏 * | 维护者本人的姓氏 |
| 名字 * | 维护者本人的名字 |
| 公司名称 * | 真实公司；个人项目可如实填 `Independent open-source developer / FluentRead project`（不保证资格） |
| 网站 URL * | `https://read.thinkstu.com/`，并在产品介绍中补充仓库地址 |
| 职位 | 按实际填写，如 `Open-source maintainer`（可选） |
| 希望实现的功能 * | 第二项：**登录并使用 ChatGPT 套餐发起 AI 请求** |
| 将接入的产品介绍 * | 项目功能、开源属性、扩展场景与计划中的托管流程，可参考下一节 |

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/03-interest-form-fields.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/03-interest-form-fields.jpg" alt="中文意向表中的个人、项目与功能字段" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>OpenAI 中文意向表中的个人、项目与功能字段（2026-10-14，未提交）</figcaption>
</figure>

仅申请身份登录不能用于套餐 AI 请求。[官方 quickstart](https://developers.openai.com/siwc/quickstart) 将两项能力分开，用户也须符合账户资格并授权套餐使用。

## 产品介绍草稿

复制前请先核对当前项目状态。以下草稿如实说明申请目标，不声称已获批准或已部署后端：

```text
FluentRead is an open-source browser extension for bilingual webpage translation, reading assistance, and writing. We would like eligible users to sign in with ChatGPT and authorize ChatGPT plan usage for these AI features.

Our intended public experience is sign-in and automatic return to the extension, without asking users to install a local runtime or perform developer setup. We are requesting approval for a hosted backend to manage the approved authentication and inference flow. This backend is planned and is not currently deployed.

Please confirm the supported client type, registered callback requirements, ChatGPT plan usage permissions, and whether this hosted browser-extension integration is eligible.

Project: https://github.com/FluentRead/FluentRead
Website: https://read.thinkstu.com/
```

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/04-interest-form-plan-and-product.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/04-interest-form-plan-and-product.jpg" alt="中文意向表中的套餐权限、产品介绍与提交入口" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>OpenAI 中文意向表中的套餐权限、产品介绍与提交入口（2026-10-14，未提交）</figcaption>
</figure>

核对当日的初次表单不要求 callback URL、client ID 或已运行的 OAuth 服务器。以上截图不代表已提交申请，提交后仍需等待资格与权限确认。

## 获批前确认项

设计与部署前，需向 OpenAI 明确以下四项条件：

- **应用与 client 类型**：浏览器扩展及托管后端是否获准，使用 public 还是 confidential client，以及分配的 client ID。
- **回调地址**：开发与生产的精确 callback URL，以及返回扩展的支持方式（流畅阅读尚无已批准的公共回调）。
- **套餐使用**：批准是否包含套餐 AI 请求，以及 scopes、账户资格、模型与用量限制。
- **托管要求**：令牌交换、存储保护、续期与推理的许可及合规条件。

核对时，[网站指南](https://developers.openai.com/siwc/website)只说明身份登录，[开源套餐注册指南](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)使用 `127.0.0.1` HTTP 回调，未明确覆盖扩展的 `chrome.identity` 或 HTTPS 套餐回调。公共扩展支持方式仍需官方确认。

计划中的后端会改变当前[隐私政策](/guide/privacy)所述的数据流向。获批后、上线前，须按实际方案补充披露凭据存储、内容转发、撤销删除与留存规则，并在完成批准、部署与真实账户验证后再向普通用户开放。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/config/chatgpt-plan">ChatGPT 套餐接入状态 →</a>
    <a href="/config/translation-engines">翻译服务与模型配置 →</a>
    <a href="/guide/privacy">隐私政策 →</a>
  </div>
</div>
