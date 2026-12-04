# Translation statistics

Inspect request volume, success rates, P95 latency, cache reuse, and failure causes across engines to tune speed and rate limits.

Open **Settings → Rules & Tools → Translation statistics**, which includes **Translation overview** and **Model usage** tabs.

<LiveDemo kind="stats-live" en />

## Overview metrics

Switch between **Today**, **7 days**, and **30 days**, and filter by service or model. Toggle the trend chart between request count, average duration, and text volume.

| Metric | How to read it |
| --- | --- |
| **Translation requests** | Total count and success rate; errors and timeouts track separately, and cancellations from leaving a page do not count as failures |
| **Text translated** | Source characters, segments, and payload size sent in requests |
| **Average duration** | End-to-end request time, alongside P95, max duration, and service wait time |
| **Cache reuse** | Share of segments served directly from local cache without calling a provider |

## Compare providers

- **Service performance table:** Click column headers to sort, or click a service row to filter its records (click again to clear). Durations measure successful external calls only and exclude cache hits.
- **P95 & throughput:** **P95** shows the time within which 95% of requests finish. Batched requests carry more text and naturally take slightly longer per call—compare characters per second alongside latency.
- **Free translation routes:** Select **Free translation combo** to inspect **Free translation routes**. Because failures retry backup routes, attempts can exceed total requests. Adjust enabled routes or priority under **Basics → Translation services → Free translation combo**.

## Latency & failures

Duration and size charts reveal whether a few oversized batches or a broader slowdown caused latency. Failure groups separate key/permission errors, rate/quota limits, timeouts, and network issues. When rate limits accumulate, lower concurrency or requests per second under [Request limits](/en/config/#request-limits).

In **Request history**, filter by status or sort by **Slowest** to inspect individual outliers:

| Source | Meaning |
| --- | --- |
| **Service** | Text was sent to the selected translation provider |
| **Cache hit** | All segments reused existing local translations |
| **Partly cached** | Some segments hit cache; the rest called the provider |
| **Merged** | Reused the result of an identical request already in flight |

## Storage & clearing

All statistics stay locally in your browser, retaining the latest 5,000 requests and 90 days of hourly summaries. **Clear statistics** resets only this view without affecting translation cache, AI model usage, or settings.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/model-usage">AI model usage →</a>
    <a href="/en/config/translation-engines">Translation services →</a>
    <a href="/en/config/#request-limits">Request limits →</a>
  </div>
</div>
