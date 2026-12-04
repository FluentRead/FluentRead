# AI model usage

Track per-model request volume, success rates, token trends, and output speed across AI services to estimate usage.

Open **Settings → Rules & Tools → Translation statistics → Model usage**.

<LiveDemo kind="stats-live" en />

## Inspect & filter

1. Open **Rules & Tools → Translation statistics → Model usage** and pick a time range.
2. Click any service or model row to filter its records, and click again to clear.
3. Filter requests by scenario, status, or cache hit to spot retries and errors, or export records anytime.

> **What is a token?** A token is a unit of text processed by an AI model—not an exact character or word count. Input tokens cover source text and context, output tokens cover the response, and tokenization varies by model. When a provider returns usage fields, FluentRead separates input, output, and cached tokens.

## Reading the metrics

- **Coverage & billing:** Tracks AI calls wired into usage logging (including some connection checks, retries, and multi-segment batches). Calls without provider usage fields, untracked flows, or calls from other devices do not appear here—**always refer to your provider's billing dashboard for actual charges**.
- **Output speed (token/s):** Computed from output tokens and total duration (including wait and transfer time) across successful calls. Shows `—` when data is missing and `0` when output is zero; average duration covers all calls.

## Storage & saving tokens

- **Local storage:** Records stay locally in your browser and can be exported or cleared anytime. They are usage logs rather than translation backups, and clearing them does not affect provider charges.
- **Reducing tokens:** Translate only what you need (using [Hover translation](/en/guide/hover-translation) or section translation), and keep optional AI Context or selection context narrow to cut input tokens.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/translation-stats">Translation statistics →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/config/backup-sync">Backup & sync →</a>
  </div>
</div>
