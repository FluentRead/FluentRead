# Firefox source review

Use the Node.js version pinned in `.nvmrc` and the pnpm version pinned in `package.json`. Run these commands from the root of the extracted Firefox source ZIP.

```sh
pnpm install --frozen-lockfile
npm run build-for-amo
```

The extension is built in `.output/firefox-mv2`. The build needs no private credentials, `.env` file, or OS-specific native compilation. The AMO warning fixes and source-reproduction build match the pinned toolchain (`Node.js 22.23.4` in `.nvmrc` and `pnpm 12.18.0` in `package.json`).

## Build inputs and adaptations

- The review ZIP contains the Firefox extension build inputs, including the lockfile. The source package excludes website assets, test evidence, and other distribution targets.
- `build-for-amo` runs `build:firefox` and normalizes the indentation of the generated `manifest.json`. The extension runtime uses pure TypeScript cryptography (`src/shared/crypto/lightCrypto.ts` and `@noble/hashes`) and does not bundle `crypto-js` (`crypto-js` remains a dev dependency only for userscript vendor packaging and test oracles).
- The build checks the source hashes before applying its adaptations. [CSP adaptations](../testing/extension-csp-build.ts) replace global-object fallbacks with `globalThis`, reject string timer callbacks, keep PDF.js on its interpreter, and use a static closure for the ONNX Emscripten invoker. [Defuddle's adaptation](../testing/defuddle-entity-build.ts) uses the shared `entities` decoder. [WASM packaging](../wasm/package-diagnostics.ts) leaves the WASM binaries intact.
- The original ppu-paddle-ocr, JSZip, PDF.js, fontkit, lodash-es, ONNX Runtime Web, and Defuddle sources are available from npm at the versions recorded in [the lockfile](../../pnpm-lock.yaml). See the [OCR and manga notice](../../public/fluent-read-manga/NOTICE.md) and [third-party notices](../../public/third-party-notices/) for vendored sources and licenses.
