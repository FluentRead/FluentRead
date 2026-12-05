# Sentence structure

Break complex sentences into color-coded clause roles and parts of speech so nested grammar makes sense at a glance. Open from **Selection card header → Structure**.

<GrammarDemo en />

## Quick start

1. Open **Settings → Translation & Interaction → Selection translation**, enable selection (Card view), and configure an AI provider and model under **AI deep explanation**.
2. Highlight a complex sentence on any webpage, open its selection card, and click **Structure**.
3. Click any phrase, or use <kbd>←</kbd> / <kbd>→</kbd> to step through its meaning and grammatical role.

::: tip Sentence role vs. part of speech
The top line keeps the original word order while labels underneath show both **sentence role** (subject, predicate, object, modifier) and **part of speech** (noun phrase, verb, infinitive). A noun phrase can serve as a subject in one clause and an object in another.
:::

## Usage & fallback

- **On-demand AI calls**: Opening a selection card never spends tokens. Requests run only when you click **Structure**, sending only your selection and permitted snippet context.
- **Alignment fallback**: Annotations are AI-generated for study reference. If a model's output cannot align cleanly to exact spans, the card keeps the full text explanation so you can retry or try a stronger model.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/deepseek-harness">Selection translation →</a>
    <a href="/en/guide/vocabulary-book">Learning center →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
  </div>
</div>
