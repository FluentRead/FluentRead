# Input field translation

Write in your own language inside chats, emails, or comments, then tap <kbd>Space</kbd> three times to translate in place—it never auto-sends (off by default). Enable in **Settings → Translation & Interaction → Input & Writing → Input fields**.

<LiveDemo kind="input-live" en />

## Quick start

1. Open **Settings → Translation & Interaction → Input & Writing → Input fields** and turn it on.
2. Pick your **target language**, **trigger**, and **output mode**. Unless customized, it uses your default webpage provider. Choose **Auto-detect** as the target language to follow the current page's declared language (`<html lang>`), falling back to English when unavailable or unsupported.
3. Type your message, tap <kbd>Space</kbd> three times (or press your custom shortcut), review the result, and send when ready.

::: info Built-in safeguards
Password inputs and code editors are excluded automatically. Press <kbd>Esc</kbd>, click **Cancel**, or keep typing to abort a pending translation.
:::

## Output modes

| Mode | Result inside the box | Best for |
| --- | --- | --- |
| Replace original (default) | Replaces your draft directly with the translation | Everyday chat, email, GitHub comments |
| Original first, then translation | Keeps your original and appends the translation below | Cross-language collaboration |
| Translation first, then original | Places the translation on top with your original below | Foreign readers first, original for reference |

- Bilingual output requires multi-line inputs; single-line boxes keep your original text and show why.
- To undo, click **Restore original** in the toast before editing again. If a rich-text editor blocks direct writing, copy from the toast and paste.

## Triggers & prompts

- **Trigger & timing**: Supports triple <kbd>Space</kbd> / <kbd>=</kbd> / <kbd>-</kbd> or any custom shortcut (legacy <kbd>Ctrl</kbd> + <kbd>Enter</kbd> still works). Adjust **Triple-press speed** (`200–2000 ms`, default `600 ms`) to balance speed against accidental triggers; held keys and IME composition are ignored.
- **Custom AI prompt**: When using an AI provider, click **Edit from default prompt** to tune tone with these placeholders:
  - <code v-pre>{{origin}}</code> for your source text
  - <code v-pre>{{to}}</code> for the target language

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/writing-assistant">Writing assistant →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
    <a href="/en/guide/custom-hotkey">Shortcuts →</a>
  </div>
</div>
