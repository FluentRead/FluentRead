/**
 * @file src/features/image-translation/core/sceneIr.ts
 * 文件职责：定义图片翻译单遍版面分析与渲染规划共享的纯类型场景中间表示（Scene IR），统一 worker、offscreen 与排版层的数据契约。
 * 主要内容：声明像素框与 RGB 色值别名、单行字形度量 LineGlyphMetrics、段落 LayoutParagraph、分栏树节点 LayoutColumn、整页版面 PageLayoutIR，以及矢量擦除矩形、高亮擦除跨度、纹理补丁描述符、文本绘制块与渲染计划 ImageRenderPlan；全部字段均可序列化传输且不绑定 Canvas 或浏览器对象。
 * 模块边界：仅提供无运行时副作用的 TypeScript 类型定义，复用 shared 层 OcrLine 坐标类型；不导入 app、area-translation 或其他运行时实现，也不读取配置或执行像素扫描。
 */
import type {OcrLine} from '@/src/shared/image/types';

/** 原图像素坐标系下的半开轴对齐矩形框 [x0, y0, x1, y1)。 */
export type ImageBox = OcrLine['bbox'];

/** 不透明 sRGB 像素颜色三元组，通道范围 0..255。 */
export type ImageRgb = readonly [number, number, number];

/** 归一化后的源字体粗细等级。 */
export type ImageFontWeight = 400 | 600 | 700;

/** 归一化后的源字体家族风格。 */
export type ImageFontStyle = 'sans' | 'serif' | 'mono';

/** 段落或文本块的水平对齐方式。 */
export type ImageTextAlign = 'left' | 'center' | 'right';

/** 段落或文本块的语义角色分类。 */
export type ImageParagraphSemanticRole =
    | 'title'
    | 'heading'
    | 'body'
    | 'badge'
    | 'metadata'
    | 'inline-continuation';

/** 整页文章版面语义画像。 */
export interface ArticleLayoutProfile {
    readonly isArticle: boolean;
    readonly dominantColumnId: number;
    readonly columnLeftX: number;
    readonly columnRightX: number;
    readonly bodyParagraphIds: readonly number[];
    readonly bodyXHeight: number;
    readonly bodyBaselinePitch: number;
}

/** 单遍像素分解产出的单行字形与背景度量。 */
export interface LineGlyphMetrics {
    readonly id: number;
    readonly text: string;
    readonly preserveSource?: boolean;
    readonly rawBox: ImageBox;
    readonly tightBox: ImageBox;
    readonly xHeight: number;
    readonly capBand: readonly [number, number];
    readonly baselineY: number;
    readonly primaryBg: ImageRgb;
    readonly secondaryBg?: ImageRgb;
    readonly inkColor: ImageRgb;
    readonly fontWeight: ImageFontWeight;
    readonly fontStyle: ImageFontStyle;
    /** 紧凑前景笔画掩码（0=背景，1=前景墨迹），按 row-major 对应 strokeMaskBox。 */
    readonly strokeMask?: Uint8Array;
    readonly strokeMaskBox: ImageBox;
    readonly isLogoOrIcon?: boolean;
    /** 当行首存在独立图标或空心徽标时记录其原图像素框，供擦除保护与对齐投影复用。 */
    readonly iconSplitBox?: ImageBox;
    /** 剥离行首独立图标后正文墨迹的起始横坐标。 */
    readonly textStartX?: number;
    /** 若该行位于独立实底胶囊/徽标容器内，记录安全内缩后的容器像素框。 */
    readonly containerBox?: ImageBox;
    /** 该行是否被判定为独立实底胶囊/徽标容器。 */
    readonly isBadgeContainer?: boolean;
    readonly vertical?: boolean;
    readonly quarterTurn?: boolean;
    readonly guardOnly?: boolean;
    readonly numericUncertain?: boolean;
}

/** 经横向拼接、分栏切分与纵向聚合后的语义段落节点。 */
export interface LayoutParagraph {
    readonly id: number;
    readonly text: string;
    readonly bbox: ImageBox;
    readonly rawBox: ImageBox;
    readonly lineIds: readonly number[];
    readonly sourceBoxes: readonly ImageBox[];
    readonly primaryBg: ImageRgb;
    readonly secondaryBg?: ImageRgb;
    readonly inkColor: ImageRgb;
    readonly xHeight: number;
    readonly capHeight: number;
    readonly baselinePitch: number;
    readonly fontWeight: ImageFontWeight;
    readonly fontStyle: ImageFontStyle;
    readonly align: ImageTextAlign;
    readonly columnId: number;
    readonly containerBox?: ImageBox;
    readonly isBadgeContainer?: boolean;
    readonly semanticRole?: ImageParagraphSemanticRole;
    readonly hasLeftInlineSibling?: boolean;
    readonly preserveSource?: boolean;
    readonly isLogoOrIcon?: boolean;
}

/** 递归 XY-Cut 产生的栏/卡片叶子区域节点。 */
export interface LayoutColumn {
    readonly id: number;
    readonly bbox: ImageBox;
    readonly paragraphIds: readonly number[];
    readonly depth: number;
    readonly splitAxis?: 'x' | 'y' | 'leaf';
}

/** 整页单遍布局分析产出的可序列化场景中间表示。 */
export interface PageLayoutIR {
    readonly width: number;
    readonly height: number;
    readonly isOpaquePage: boolean;
    readonly lines: readonly LineGlyphMetrics[];
    readonly paragraphs: readonly LayoutParagraph[];
    readonly columns: readonly LayoutColumn[];
    readonly articleLayout?: ArticleLayoutProfile;
}

/** 可直接用纯色矢量填充的背景擦除矩形。 */
export interface VectorEraseRect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly fill: ImageRgb;
}

/** 保留高亮色底或双色分界时的局部高亮擦除跨度。 */
export interface HighlightEraseSpan {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly background: ImageRgb;
    readonly highlight: ImageRgb;
}

/** 需要像素回传的局部纹理修补补丁描述符。 */
export interface TexturePatchDescriptor {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly mimeType: 'image/png' | 'image/webp';
    readonly dataBase64: string;
}

/** 供矢量叠加层或 Canvas 绘制器消费的排版文本块。 */
export interface RenderTextBlock {
    readonly id: number;
    readonly text: string;
    readonly bbox: ImageBox;
    readonly align: ImageTextAlign;
    readonly verticalAlign?: 'top' | 'middle';
    readonly fontSize: number;
    readonly lineHeight: number;
    readonly fontWeight: ImageFontWeight;
    readonly fontStyle: ImageFontStyle;
    readonly color: string;
    readonly backgroundColor?: string;
    readonly strokeColor?: string;
    readonly preserveHighlight?: boolean;
}

/** 面向传输与合成层的整页渲染计划。 */
export interface ImageRenderPlan {
    readonly width: number;
    readonly height: number;
    readonly isOpaquePage: boolean;
    readonly mode: 'vector-overlay' | 'dirty-patches' | 'full-bitmap';
    readonly vectorErases: readonly VectorEraseRect[];
    readonly highlightErases: readonly HighlightEraseSpan[];
    readonly texturePatches: readonly TexturePatchDescriptor[];
    readonly textBlocks: readonly RenderTextBlock[];
}
