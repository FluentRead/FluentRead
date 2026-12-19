/**
 * @file scripts/testing/pdfjs-assets.mjs
 * 文件职责：声明 PDF.js 本地图像解码器、标准字体及其许可证的打包白名单。
 * 主要内容：保留 JPEG 2000、JBIG2 的预编译 WASM 及其许可证，并打包 14 份 PDF.js 标准字体与许可证以保证离线预览/高亮字宽一致且零外网 CDN 报错。
 * 模块边界：构建和产物校验共享此清单，不包含未启用的 PDF 脚本沙箱与色彩资源；Zotero 仍仅复用 PDFJS_DECODER_FILES。
 */
export const PDFJS_DECODER_FILES = Object.freeze([
    'openjpeg.wasm', 'LICENSE_OPENJPEG', 'LICENSE_PDFJS_OPENJPEG',
    'jbig2.wasm', 'LICENSE_JBIG2', 'LICENSE_PDFJS_JBIG2',
]);

export const PDFJS_STANDARD_FONT_FILES = Object.freeze([
    'FoxitDingbats.pfb',
    'FoxitFixed.pfb',
    'FoxitFixedBold.pfb',
    'FoxitFixedBoldItalic.pfb',
    'FoxitFixedItalic.pfb',
    'FoxitSerif.pfb',
    'FoxitSerifBold.pfb',
    'FoxitSerifBoldItalic.pfb',
    'FoxitSerifItalic.pfb',
    'FoxitSymbol.pfb',
    'LiberationSans-Bold.ttf',
    'LiberationSans-BoldItalic.ttf',
    'LiberationSans-Italic.ttf',
    'LiberationSans-Regular.ttf',
    'LICENSE_FOXIT',
    'LICENSE_LIBERATION',
]);
