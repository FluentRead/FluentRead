# AI usage

Open **Settings → Rules & Tools → Translation statistics → Model usage** to view total tokens, call success rate, prompt cache hit rate, output speed, and trends across AI services and models.

<GuideVisual kind="stats" en />

## Check usage

1. By default, the view shows the last 7 days. Switch between Today, 7 days, or 30 days, and filter by service or model.
2. Check **Token mix** to see the share of regular input, prompt cache reads, and model output alongside per-call averages.
3. Click any row in **By service & model** to filter that model, and click again to clear.
4. Expand **Recent model calls** at the bottom to inspect individual calls by purpose, status, or cache state.

A **token** is a unit of text processed by a model, not a character or word count. Counts come directly from provider responses without estimation; cache reads are part of input tokens, and reasoning tokens are part of output tokens.

## Read the numbers

Tracking covers AI translation, page summary, reading, writing, and connection tests. Always rely on your provider's billing dashboard for actual charges.

**Output speed (token/s)** divides reported output tokens by total duration (including wait and transfer time) across measurable successful calls; missing data displays `—`.

## Storage and clearing

Statistics stay local in this browser and never save text, prompts, page URLs, or API keys. Hourly rollups keep 48 hours, daily rollups keep 90 days, and detailed logs keep the latest 1,000 calls. Full backup and restore live in **Settings → System and data → Backup and restore**; **Clear stats** leaves API keys, settings, and translation cache intact.

## Related guides

- [Translation statistics](/en/guide/translation-stats)
- [Translation services](/en/config/translation-engines)
