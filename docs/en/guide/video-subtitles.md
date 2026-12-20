# Video & meeting captions

Display live bilingual captions across streaming sites, online courses, and web meetings, with offline AI speech transcription. Open from the **FluentRead player icon** or **Settings → Translation & Interaction → Video Subtitles**.

<LiveDemo kind="video-live" en />

## Quick start {#videos-with-captions}

1. Confirm **Settings → Translation & Interaction → Video Subtitles → Translation & display** is on (enabled by default) and turn on native captions in the video player.
2. Click the **FluentRead icon** in the player bar (usually beside CC or fullscreen).
3. Pick **Bilingual**, **Translation**, or **Original**, or select **Off** to hide temporarily.

### Listening shortcut

Enable **Caption mode shortcut** under **Settings → Translation & Interaction → Video Subtitles → Translation & display** (<kbd>Alt</kbd> + <kbd>M</kbd> / Mac <kbd>Option</kbd> + <kbd>M</kbd>, off by default; displays a brief toast even in fullscreen):

- **Listening practice (`Off → Original → Bilingual`)**: Listen blind first, reveal the original, then check bilingual—reusing cached translations with zero extra API calls.
- Also supports **Bilingual ↔ Original**, **Show ↔ Off**, and full four-state cycling.

## Supported platforms

| Category | Platforms & highlights |
| --- | --- |
| Streaming & video | YouTube (human captions first), Bilibili (standard / multi-P / PGC; off by default, opt in via Settings), Netflix, Prime Video, Disney+, TED, Vimeo, X |
| Online courses | Udemy (auto-attaches across lessons), Coursera, edX (with sentence study & export) |
| Web meetings | Google Meet, Microsoft Teams, Zoom Web (`/wc/`) — translates live platform captions without recording or cloud transcription |
| Missing captions & local files | X, Bilibili, standard HTML media, and local audio/video via in-browser Whisper or local Qwen3 ASR |

<span id="meeting-and-human-captions"></span>

## Offline transcription {#html-audio-and-video}

<span id="local-audio-and-video"></span>

When no native captions exist, audio is decoded and transcribed locally in your browser without uploading tracks:

1. **Web videos without captions**: Open the FluentRead menu on X, Bilibili, or standard HTML media and manually click **Generate AI captions** (never auto-records; up to 20 min direct decode, 1× live capture for streams).
2. **Local audio/video files**: Open **Settings → Translation & Interaction → Video Subtitles → Local AI subtitles → Local offline transcription** and drop `.mp4`, `.webm`, `.mp3`, `.m4a`, `.wav`, `.ogg`, or `.flac` (up to 200 MB / 20 min) to transcribe offline, loop sentences, and export.

## Styling & export {#appearance-and-saving-captions}

- **Live appearance preview**: Adjust font size, outline, colors, position, and bilingual order under **Settings → Translation & Interaction → Video Subtitles → Subtitle appearance**.
- **Timing offset (`±10 s`)**: Nudge captions in `±0.5 s` steps from the player menu when audio and captions drift.
- **Export SRT / WebVTT / Markdown**: Click the download icon in the player menu to export Original, Translation, or merged Bilingual captions.

## Speech models & study

- **In-browser Whisper**: Manage models under **Settings → Translation & Interaction → Video Subtitles → Local AI subtitles**. **Small (~590 MB)** is recommended (Tiny ~100 MB and Base ~150 MB are also available), with an optional shared local folder across browsers.
- **Local Qwen3 ASR (vLLM)**: Run `vllm serve Qwen/Qwen3-ASR-1.7B --host 127.0.0.1 --port 8000` locally and connect to `http://127.0.0.1:8000` (loopback only).
- **Phonetics & word highlight**: Optional romaji, Korean romanization, pinyin, and transliteration for Russian, Greek, Arabic, Hindi, and Thai, plus word-by-word progress highlights on YouTube and X.
- **Full sentence study**: Click **Start sentence study** on videos with complete captions—press <kbd>←</kbd> / <kbd>→</kbd> to step sentences, <kbd>R</kbd> to loop, <kbd>Q</kbd> to pause at sentence end, request on-demand AI notes, or save timestamps to the [Learning center](/en/guide/vocabulary-book).
- **AI sentence splitting** is off by default. Choose a service and model in Video Subtitles, then click **Split with AI** in the study panel to send just the current passage and candidate boundary IDs. You can undo and reapply the split without another analysis. Text and timing stay intact. Unavailable in private windows.
- **Media limits**: DRM-protected streams and CORS-blocked audio cannot be decoded locally.

## Troubleshooting

- **No captions showing**: Confirm the player's native captions are on; if none exist, click **Generate AI captions** in the FluentRead menu.
- **Translation failed**: Original captions and timestamps stay intact—retry or switch providers without re-transcribing audio.

<div class="doc-next">
  <p class="doc-next-label">Continue reading</p>
  <div class="doc-next-links">
    <a href="/en/guide/vocabulary-book">Learning center →</a>
    <a href="/en/config/translation-engines">Providers &amp; models →</a>
    <a href="/en/guide/privacy">Privacy policy →</a>
  </div>
</div>
