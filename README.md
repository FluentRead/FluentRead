<div align="center">

<img src="./assets/brand/icon-512.png" alt="FluentRead" width="84" />

# FluentRead

**Closer languages. A bigger world.**

An open-source, free browser extension for bilingual translation.

[**Chrome**](https://chromewebstore.google.com/detail/djnlaiohfaaifbibleebjggkghlmcpcj) · [**Edge**](https://microsoftedge.microsoft.com/addons/detail/kakgmllfpjldjhcnkghpplmlbnmcoflp) · [**Firefox**](https://addons.mozilla.org/en-US/firefox/addon/%E6%B5%81%E7%95%85%E9%98%85%E8%AF%BB/) · [Safari](./docs/en/guide/mobile-safari.md) · [Userscript](./docs/en/guide/userscript.md)

[Website](https://read.thinkstu.com/en/) · [User Guide](https://read.thinkstu.com/en/guide/) · [▶ 56s Intro](https://read.thinkstu.com/videos/fluentread-promo-en.mp4) · [Full Video (Bilibili)](https://www.bilibili.com/video/BV1qhHJ6uEiF/) · [简体中文](./misc/README_ZH.md) · [GPL-3.0](./LICENSE)

<br />

<a href="./docs/public/screenshots/en/readme-hero-en.png"><img src="./docs/public/screenshots/en/readme-hero-en.png" alt="FluentRead overview: bilingual webpage reading, image and manga translation, document translation, and flexible translation engines" width="820" /></a>

</div>

---

## Highlights

- **Natural bilingual webpage reading** — Full-page bilingual or translation-only mode, hover/selection/section translation, instant original-text restoration, and per-site rules that keep page layouts clean.
- **Documents, images & manga** — Side-by-side translation and export across 19 document formats (PDF, ePub, Word, PPT, Excel, Markdown, subtitles, and more), plus in-place image, manga, and area screenshot translation.
- **Open source, free & flexible engines** — Open source and free since January 2024; start immediately with built-in free engines, connect DeepL or AI models (OpenAI, Claude, Gemini, DeepSeek), or run local Ollama / on-device models—with custom glossaries and styles.
- **Built for video, learning & writing** — Bilingual subtitles for YouTube, X, Bilibili, and meetings, contextual AI reading cards, offline dictionaries with Anki sync, input-box polishing, and an `Alt+K` command palette.

<details>
<summary><strong>Full feature list, supported formats &amp; ecosystem</strong></summary>

- **Webpage & writing** — Full-page bilingual or translation-only reading, hover/selection/section translation, original-text restoration, per-site rules, zero-download pure-local cross-paragraph TF-IDF smart highlighting, input-box translation and polishing, and automatic sensitive-data redaction before cloud requests.
- **19 document formats** — PDF (up to 300 MB, including scanned PDF OCR), ePub, Word (`.docx`/`.doc`), PowerPoint (`.pptx`/`.ppt`), Excel (`.xlsx`/`.xls`), LaTeX, Markdown, HTML, TXT, JSON/CSV/TSV, and SRT/VTT/ASS/LRC subtitles — with side-by-side bilingual reading, inline revision editing, and export.
- **Manga, images & video** — PaddleOCR text detection and LaMa background inpainting for seamless continuous manga reading, webpage image translation, and area screenshot translation; bilingual subtitles for YouTube, X, Bilibili, and online meetings with local Whisper and Qwen3-ASR offline transcription when native captions are unavailable.
- **Learning & customization** — Contextual AI reading cards with sentence analysis and follow-up Q&A, built-in offline dictionaries, wordbook, AnkiConnect sync, Re-encounter passive review, glossaries, custom prompts, translation styles, and 8 UI languages (`简体中文`, `繁體中文`, English, 日本語, 한국어, Français, Русский, Español).
- **Sync & integrations** — Optional end-to-end encrypted cloud sync via Google Drive, OneDrive, Dropbox, GitHub Gist, Browser Native Sync, and WebDAV, plus companion [integrations](./integrations/) for Obsidian, Zotero, and Thunderbird.

See the [User Guide](https://read.thinkstu.com/en/guide/) for instructions and supported formats. AI explanations require a configured AI service; third-party pricing and availability depend on the provider.

</details>

## Quick Start

1. Install the extension from a store above and refresh the webpage you want to read.
2. Open FluentRead, pick your interface language, and optionally apply a scenario preset (Academic Papers, Tech Docs, Social Feeds, Manga, or Videos & Learning).
3. Click **Translate page**, or press `Alt+K` anytime to open the Global Command Palette.

Store updates may arrive at different times; the userscript covers core webpage translation. See the [installation guide](https://read.thinkstu.com/en/guide/getting-started) for browser and feature availability.

## Privacy & License

- **Local-first by default** — Settings and learning records stay on your device; optional automatic redaction masks sensitive content before cloud translation requests.
- **Encrypted cloud sync (optional)** — Sync settings via Google Drive, OneDrive, Dropbox, GitHub Gist, Browser Native Sync, or [WebDAV](https://read.thinkstu.com/en/guide/webdav) with end-to-end encryption (`PBKDF2-SHA256` + `HKDF` + `AES-256-GCM`). Wordbooks and API keys are off by default (opt-in); chat history, translation cache, and usage statistics are excluded. See the [Privacy Policy](https://read.thinkstu.com/en/guide/privacy) for full encryption boundaries, provider scopes, and data removal details.
- **Open source** — Released under [GPL-3.0](./LICENSE). See [third-party notices](./public/third-party-notices/) for component attribution and licenses.

## Contributing & Local Development

Report bugs or suggest ideas via [Issues](https://github.com/FluentRead/FluentRead/issues), contribute PRs for code, documentation, interface translations, and [website adaptation](./docs/en/config/site-adaptation.md), or join discussions on [LINUX DO](https://linux.do).

<details>
<summary><strong>Local development &amp; build commands</strong></summary>

Use the Node.js version in `.nvmrc` and run pnpm through Corepack to match the version pinned in `package.json`:

```sh
nvm install
corepack pnpm install --frozen-lockfile
corepack pnpm dev        # Start local development
corepack pnpm zip        # Build and package the Chrome extension
corepack pnpm storybook  # Preview components and design system
```

[Extension source](./src/) · [Integrations](./integrations/) · [Documentation source](./docs/) · [Component previews](./docs/development/storybook/) · [Tests](./tests/) · [Other browsers](./docs/maintainers/releases.md#本地打包) · [Firefox source review](./scripts/amo/README.md)

</details>

## Sponsorship & Support

FluentRead currently costs several hundred US dollars per month to maintain, and all sponsorships go entirely toward project maintenance. Thank you to everyone who supports the project.

**Sponsors**

- <img src="./docs/public/support/bilibili.svg" width="20" height="20" align="absmiddle" alt="" /> [**bilibili Index-Translate**](https://index-translate.bilibili.com/) — Open translation model by bilibili, built in for free in FluentRead.
- <img src="./docs/public/support/88api-icon.png" width="20" height="20" align="absmiddle" alt="" /> [**88API**](https://88api.net/sign-up?aff=vnFk) — One-stop multi-model API platform for text, image, audio, and video models, built into FluentRead as a preset.

**Sponsorship**: [Become a sponsor](https://read.thinkstu.com/en/guide/support#sponsorship) · [Email us](mailto:a1914493943@gmail.com?subject=FluentRead%20sponsorship) · [Add on WeChat](https://read.thinkstu.com/support/wechat-contact.jpg)

<table>
<tr><th>WeChat Support</th><th>Ko-fi · International</th></tr>
<tr>
<td align="center"><a href="./misc/approve.jpg"><img src="./misc/approve.jpg" width="200" alt="Thinkstu’s WeChat support code" /></a><br /><sub>Scan with WeChat. Click to enlarge.</sub></td>
<td align="center"><a href="https://ko-fi.com/thinkstu"><strong>Support thinkstu on Ko-fi ↗</strong></a><br /><br /><sub>ko-fi.com/thinkstu</sub></td>
</tr>
</table>

## Acknowledgments

FluentRead grows alongside a vibrant open-source community. We are grateful to the following projects and their contributors:

- [Read Frog](https://github.com/mengxi-ream/read-frog)
- [KISS Translator](https://github.com/fishjar/kiss-translator)
- [Duo Translator](https://github.com/linuxscreen/duo-translator)
- [InfoLens](https://github.com/dqy08/InfoLens)

<!-- contributors:start -->
<a href="https://github.com/FluentRead/FluentRead/graphs/contributors">
  <table>
    <tr>
      <th>
        <br>
        <img src="https://avatars.githubusercontent.com/u/91378285?s=96&v=4" width="48" height="48" alt="Bistutu"><img src="https://avatars.githubusercontent.com/u/69024461?s=96&v=4" width="48" height="48" alt="ArietidsZ"><img src="https://avatars.githubusercontent.com/u/3325888?s=96&v=4" width="48" height="48" alt="faintbear"><img src="https://avatars.githubusercontent.com/u/267095040?s=96&v=4" width="48" height="48" alt="amanayayatu-tech"><img src="https://avatars.githubusercontent.com/u/67351121?s=96&v=4" width="48" height="48" alt="WindChimeEcho"><img src="https://avatars.githubusercontent.com/u/6224049?s=96&v=4" width="48" height="48" alt="zhitiao"><img src="https://avatars.githubusercontent.com/u/66169324?s=96&v=4" width="48" height="48" alt="ryanuo"><img src="https://avatars.githubusercontent.com/u/15028142?s=96&v=4" width="48" height="48" alt="df123"><img src="https://avatars.githubusercontent.com/u/27531296?s=96&v=4" width="48" height="48" alt="Meursau1T"><img src="https://avatars.githubusercontent.com/u/10784701?s=96&v=4" width="48" height="48" alt="memwey"><img src="https://avatars.githubusercontent.com/u/16676760?s=96&v=4" width="48" height="48" alt="hhelibeb"><img src="https://avatars.githubusercontent.com/u/360470?s=96&v=4" width="48" height="48" alt="hewigovens"><img src="https://avatars.githubusercontent.com/u/106456682?s=96&v=4" width="48" height="48" alt="RayySummers"><img src="https://avatars.githubusercontent.com/u/68281696?s=96&v=4" width="48" height="48" alt="joe0515"><img src="https://avatars.githubusercontent.com/u/26181899?s=96&v=4" width="48" height="48" alt="Traveler0014"><img src="https://avatars.githubusercontent.com/u/45133544?s=96&v=4" width="48" height="48" alt="520250"><img src="https://avatars.githubusercontent.com/u/104964583?s=96&v=4" width="48" height="48" alt="lemonteaau"><img src="https://avatars.githubusercontent.com/u/4397354?s=96&v=4" width="48" height="48" alt="seiry"><img src="https://avatars.githubusercontent.com/u/65748067?s=96&v=4" width="48" height="48" alt="JoeHQiao"><img src="https://avatars.githubusercontent.com/u/114637243?s=96&v=4" width="48" height="48" alt="RalphFH"><img src="https://avatars.githubusercontent.com/u/61247483?s=96&v=4" width="48" height="48" alt="Calcium-Ion"><img src="https://avatars.githubusercontent.com/u/51481522?s=96&v=4" width="48" height="48" alt="celadonmist"><img src="https://avatars.githubusercontent.com/u/555720?s=96&v=4" width="48" height="48" alt="pluwen"><img src="https://avatars.githubusercontent.com/u/30524126?s=96&v=4" width="48" height="48" alt="z0gSh1u"><img src="https://avatars.githubusercontent.com/u/6076894?s=96&v=4" width="48" height="48" alt="lunring"><img src="https://avatars.githubusercontent.com/u/78135443?s=96&v=4" width="48" height="48" alt="LIBai11"><img src="https://avatars.githubusercontent.com/u/23336862?s=96&v=4" width="48" height="48" alt="landvd"><img src="https://avatars.githubusercontent.com/u/31530787?s=96&v=4" width="48" height="48" alt="damingsu"><img src="https://avatars.githubusercontent.com/u/86344183?s=96&v=4" width="48" height="48" alt="LinmonK"><img src="https://avatars.githubusercontent.com/u/8399882?s=96&v=4" width="48" height="48" alt="chen86860"><img src="https://avatars.githubusercontent.com/u/113257654?s=96&v=4" width="48" height="48" alt="Alkacid"><img src="https://avatars.githubusercontent.com/u/327629069?s=96&v=4" width="48" height="48" alt="aiapienthusiast"><img src="https://avatars.githubusercontent.com/u/10754850?s=96&v=4" width="48" height="48" alt="yolo2h"><img src="https://avatars.githubusercontent.com/u/253238660?s=96&v=4" width="48" height="48" alt="SyrupyTasty"><img src="https://avatars.githubusercontent.com/u/48842933?s=96&v=4" width="48" height="48" alt="heydryft"><img src="https://avatars.githubusercontent.com/u/19927582?s=96&v=4" width="48" height="48" alt="nicho810"><img src="https://avatars.githubusercontent.com/u/57394205?s=96&v=4" width="48" height="48" alt="NaCodermer"><img src="https://avatars.githubusercontent.com/u/57748455?s=96&v=4" width="48" height="48" alt="MrWangJustToDo"><img src="https://avatars.githubusercontent.com/u/4717125?s=96&v=4" width="48" height="48" alt="jiongxuan"><img src="https://avatars.githubusercontent.com/u/19755727?s=96&v=4" width="48" height="48" alt="hu3rror"><img src="https://avatars.githubusercontent.com/u/142159803?s=96&v=4" width="48" height="48" alt="Feather-P"><img src="https://avatars.githubusercontent.com/u/73932916?s=96&v=4" width="48" height="48" alt="BalconyJH"><img src="https://avatars.githubusercontent.com/u/274179610?s=96&v=4" width="48" height="48" alt="x7lovelife-dev"><br>
        <br>
      </th>
    </tr>
  </table>
</a>
<!-- contributors:end -->

Thank you to everyone who has contributed to FluentRead, including the many we couldn't name here, and to every user for embracing a product that is still far from perfect. We hope to keep building together with you, and to bring a little more good into the world.

## Star History

<table align="center"><tr><td>
<a href="https://star-history.com/#FluentRead/FluentRead&amp;Date"><img src="https://api.star-history.com/svg?repos=FluentRead/FluentRead&amp;type=Date" alt="FluentRead Star History chart" width="600" /></a>
</td></tr></table>
