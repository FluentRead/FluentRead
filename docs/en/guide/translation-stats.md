# Translation statistics

Open **Settings → Rules & Tools → Translation statistics** to review translation volume, character count, average speed, and cache savings at a glance.

<GuideVisual kind="stats" en />

## Start with the overview

By default, the overview shows the last 7 days. Switch between Today, 7 days, or 30 days, and filter by service or model.

| Metric | Meaning |
| --- | --- |
| Translation requests | Total requests and success rate; hover the hint for succeeded/failed/cancelled counts (cancellations do not reduce success rate) |
| Text translated | Total source characters translated and average characters per request |
| Average speed | Average duration for successful service calls, excluding results served directly from local cache |
| Cache savings | Share of requests answered from local cache or reused in-flight requests instead of calling a service again |

The trend chart switches between requests, text volume, and average duration, with hover and keyboard navigation.

## Compare services

In **Service performance**, sort by volume, success rate, or average duration. Click any row to filter that service, and click again to clear. Hover the info hint next to average duration to see average size and longest duration.

When filtering **Free translation**, a **Free translation routes** breakdown appears below. Because failed attempts fall back to other routes, attempts can outnumber requests. Manage enabled routes under **Basics → Translation services → Free translation combo**.

## Inspect failures and request details

A **Failure breakdown** appears only when failed or timed-out requests occur in the selected range, grouped by cause (key/permission, rate limit, timeout, network, etc.).

**Recent requests** stays collapsed by default to keep the overview clean. Expand it to filter by source or status, or sort by **Slowest** to inspect specific calls.

| Source | Meaning |
| --- | --- |
| Service | Text was sent to a translation service |
| Cache hit | All segments used existing local translations |
| Partly cached | Some segments used cache; the rest called a service |
| Shared | Reused an identical request already in progress |

## Storage and clearing

Statistics stay local in this browser and never store source text, translations, or page URLs. Hourly rollups keep 48 hours, daily rollups keep 90 days, and detailed logs keep the latest 500 requests. **Clear stats** leaves translation cache, model usage, and settings untouched.

For AI token usage, see [AI usage](/en/guide/model-usage).

## Related guides

- [Translation services](/en/config/translation-engines)
- [Troubleshooting](/en/guide/faq)
