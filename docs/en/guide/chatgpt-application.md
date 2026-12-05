---
title: Maintainers — apply for ChatGPT access
---

# Maintainers — apply for ChatGPT access

Maintainer reference for submitting OpenAI's **Sign in with ChatGPT** interest form. Everyday users should see [ChatGPT plan availability](/en/config/chatgpt-plan).

> **Status as of October 14, 2026:** FluentRead had not submitted an application or received public approval, and no hosted backend was deployed. Links and fields below record that date.

## Open interest form

Open [Request a client ID](https://developers.openai.com/siwc/request-client-id) and click **Sign in with ChatGPT interest form**, or open the [English form](https://openai.com/form/sign-in-with-chatgpt-interest/) / [Chinese form](https://openai.com/zh-Hans-CN/form/sign-in-with-chatgpt-interest/) directly. Submitting this form does not issue a client ID right away.

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/01-request-client-id.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/01-request-client-id.jpg" alt="Interest form link on the official OpenAI page" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>OpenAI Developers (October 14, 2026; actual page, unmodified).</figcaption>
</figure>

At that check, OpenAI described a limited trial for selected commercial partners and directed open-source developers to docs. Individual maintainers can present their project truthfully, though acceptance and review timelines were not guaranteed. If you have an OpenAI representative, contact them per the [website guide](https://developers.openai.com/siwc/website).

FluentRead aims to provide a public extension flow using ChatGPT plans. The [open-source plan documentation](https://developers.openai.com/siwc/token-sharing-open-source) directs paid or remotely hosted apps to the interest form; open-source status alone does not grant public hosting permission.

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/02-interest-form-top.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/02-interest-form-top.jpg" alt="Commercial partner and open-source guidance on the Chinese interest form" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>OpenAI Chinese interest form header (October 14, 2026; fields empty, not submitted).</figcaption>
</figure>

## Project details

These eight fields were recorded on that date (`*` marks required fields). Enter accurate details without inventing a company or role:

| Field | Information |
| --- | --- |
| Work email * | A real address that can receive review replies |
| Last name * | Your family name |
| First name * | Your given name |
| Company name * | Your real company; for personal projects, state e.g. `Independent open-source developer / FluentRead project` (does not guarantee eligibility) |
| Website URL * | `https://read.thinkstu.com/`, with the repository URL in the product description |
| Job title | Your actual role, e.g. `Open-source maintainer` (optional) |
| Capabilities * | The second option: sign-in and ChatGPT plan AI requests |
| Products * | Features, open-source status, extension flow, and planned hosting (see draft below) |

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/03-interest-form-fields.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/03-interest-form-fields.jpg" alt="Personal, project, and capability fields in the interest form" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>Personal, project, and capability fields in the OpenAI interest form (October 14, 2026; not submitted).</figcaption>
</figure>

Identity sign-in alone does not permit plan AI requests. The [official quickstart](https://developers.openai.com/siwc/quickstart) separates both capabilities, and users must also meet account eligibility and authorize plan usage.

## Description draft

Verify current project status before copying. This draft describes the request accurately without claiming approval or a deployed backend:

```text
FluentRead is an open-source browser extension for bilingual webpage translation, reading assistance, and writing. We would like eligible users to sign in with ChatGPT and authorize ChatGPT plan usage for these AI features.

Our intended public experience is sign-in and automatic return to the extension, without asking users to install a local runtime or perform developer setup. We are requesting approval for a hosted backend to manage the approved authentication and inference flow. This backend is planned and is not currently deployed.

Please confirm the supported client type, registered callback requirements, ChatGPT plan usage permissions, and whether this hosted browser-extension integration is eligible.

Project: https://github.com/FluentRead/FluentRead
Website: https://read.thinkstu.com/
```

<figure class="doc-figure">
  <a href="/guides/chatgpt-application/04-interest-form-plan-and-product.jpg" target="_blank" rel="noopener">
    <img class="doc-screenshot" src="/guides/chatgpt-application/04-interest-form-plan-and-product.jpg" alt="Plan permissions, product description, and submit action in the interest form" width="1280" height="720" loading="lazy" />
  </a>
  <figcaption>Plan permissions, product description, and submit section (October 14, 2026; not submitted).</figcaption>
</figure>

The initial form on that date did not ask for a callback URL, client ID, or live OAuth server. These screenshots are not a submission; submitting still requires eligibility and permission confirmation.

## Confirm after reply

Before designing or deploying, confirm four requirements with OpenAI:

- **Application & client type:** Approval for the extension and hosted backend, public vs. confidential client type, and assigned client ID.
- **Callbacks:** Exact dev and production callback URLs and supported return flow to the extension (FluentRead has no approved public callback).
- **Plan usage:** Confirmation that approval covers plan AI requests, plus scopes, account rules, models, and limits.
- **Hosting rules:** Requirements for token exchange, storage protection, refresh, and inference.

At that check, the [website guide](https://developers.openai.com/siwc/website) covered identity only, and the [open-source plan sign-in guide](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) used an HTTP `127.0.0.1` callback without documenting extension `chrome.identity` or HTTPS plan callbacks. Public extension support still requires official confirmation.

A hosted backend would change the data flows in the current [privacy policy](/en/guide/privacy). After approval and before launch, update disclosures for credential storage, content forwarding, revocation/deletion, and retention, and complete approval, deployment, and live-account verification before opening to users.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/config/chatgpt-plan">ChatGPT plan availability →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
