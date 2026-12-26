/**
 * @file src/features/image-translation/ocr/mangaOcrTiles.ts
 * 文件职责：为本地图片与漫画 OCR 规划原像素重叠瓦片，并把识别结果安全映回整图。
 * 主要内容：单边不超 1920 像素保持单瓦片以消除 1080p 与 Retina 截屏的重叠切分悬崖；超界大图沿两轴均匀分配最长边 1536、至少 256 像素重叠的识别窗口；限制 8192 边长与 16MP 输入；合并重叠窗口中的同一物理行时优先保留未被内部边界裁切的完整结果，消除跨瓦片高覆盖碎片段并对同排左右及同列上下双边裁切接缝执行坐标与重叠文本拼接，同时保留相邻独立文字。
 * 模块边界：纯几何与数据算法，不读取像素、不创建 Canvas、不运行模型，不推测或拼接未识别出的文字。
 */
import type {MangaOcrItem} from '../core/mangaRegions';
import {numericEvidenceKey,numericProtection} from '../core/mangaNumeric';

export interface MangaOcrTile {x: number; y: number; width: number; height: number}
export interface MangaOcrTileResult {tile: MangaOcrTile; results: MangaOcrItem[]; numericEvidence?: MangaOcrItem[]}
const TILE_SIDE = 1536;
export const SINGLE_TILE_MAX_SIDE = 1920;
const TILE_STRIDE = 1280;

/** 去重前收集数值物理证据，按瓦片可见边界映回整图；每框保留首项、最低置信项和异值项，不改变正常识别结果的去重。 */
export function collectMangaOcrTileNumericEvidence(pages:MangaOcrTileResult[],width:number,height:number):MangaOcrItem[] {
    const boxes=new Map<string,{first:MangaOcrItem;weakest:MangaOcrItem;conflict?:MangaOcrItem;value:string}>();
    const confidence=(item:MangaOcrItem)=>Number.isFinite(item.confidence)&&item.confidence>=0&&item.confidence<=1?item.confidence:-Infinity;
    for(const {tile,results,numericEvidence} of pages)for(const item of numericEvidence??results){
        if(!numericProtection(item.text?.replace(/\s+/gu,' ').trim()??''))continue;
        const b=item.box;
        if(!b||![tile.x,tile.y,tile.width,tile.height,b.x,b.y,b.width,b.height].every(Number.isFinite)
            ||tile.width<=0||tile.height<=0||b.width<=0||b.height<=0)throw new Error('图片数字保护位置无效，已保留原图');
        const x=Math.max(0,tile.x,tile.x+b.x),y=Math.max(0,tile.y,tile.y+b.y);
        const right=Math.min(width,tile.x+tile.width,tile.x+b.x+b.width),bottom=Math.min(height,tile.y+tile.height,tile.y+b.y+b.height);
        if(right<=x||bottom<=y)continue;
        const key=[x,y,right,bottom].join(','),previous=boxes.get(key);
        if(previous){
            const weaker=confidence(item)<confidence(previous.weakest);
            const conflict=!previous.conflict && numericEvidenceKey(item.text)!==previous.value;
            if(weaker||conflict){
                const mapped={...item,box:{x,y,width:right-x,height:bottom-y}};
                if(weaker)previous.weakest=mapped;
                if(conflict)previous.conflict=mapped;
            }
            continue;
        }
        if(boxes.size>=4096)throw new Error('图片数字保护区域过于复杂，已保留原图');
        const mapped={...item,box:{x,y,width:right-x,height:bottom-y}};
        boxes.set(key,{first:mapped,weakest:mapped,value:numericEvidenceKey(item.text)});
    }
    const output:MangaOcrItem[]=[];
    for(const {first,weakest,conflict} of boxes.values()){
        output.push(first);
        if(weakest!==first)output.push(weakest);
        if(conflict&&conflict!==first&&conflict!==weakest)output.push(conflict);
    }
    return output;
}

const ENDS_EAST_ASIAN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const STARTS_EAST_ASIAN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function visibleSlice(tile: MangaOcrTile, whole: MangaOcrItem['box']) {
    const left = Math.max(whole.x, tile.x), top = Math.max(whole.y, tile.y);
    const right = Math.min(whole.x + whole.width, tile.x + tile.width);
    const bottom = Math.min(whole.y + whole.height, tile.y + tile.height);
    if (right <= left || bottom <= top) return undefined;
    const area = (right - left) * (bottom - top);
    if (area >= whole.width * whole.height) return undefined;
    return {left, top, right, bottom, area};
}

/** 检测框可能退让边缘数像素；另一完整框跨越本窗口时，以其真实可见切片核对裁边证据。 */
function matchesVisibleSlice(candidate: {item: MangaOcrItem; tile: MangaOcrTile}, whole: MangaOcrItem['box']): boolean {
    const slice = visibleSlice(candidate.tile, whole);
    if (!slice) return false;
    const {box} = candidate.item;
    const overlap = Math.max(0, Math.min(box.x + box.width, slice.right) - Math.max(box.x, slice.left))
        * Math.max(0, Math.min(box.y + box.height, slice.bottom) - Math.max(box.y, slice.top));
    return overlap >= Math.max(box.width * box.height, slice.area) * 0.65;
}

function isNormalizedTextFragment(fragmentText: string, wholeText: string): boolean {
    const compactFragment = fragmentText.replace(/\s+/gu, '').toLowerCase();
    const compactWhole = wholeText.replace(/\s+/gu, '').toLowerCase();
    return compactFragment.length > 0 && compactWhole.includes(compactFragment);
}

function hasCompatibleThickness(a: MangaOcrItem['box'], b: MangaOcrItem['box']): boolean {
    const aThickness = Math.min(a.width, a.height), bThickness = Math.min(b.width, b.height);
    return Math.max(aThickness, bThickness) <= Math.min(aThickness, bThickness) * 1.8;
}

function sharesTileIndex(a: Set<number>, b: Set<number>): boolean {
    for (const index of b) if (a.has(index)) return true;
    return false;
}

/** 拼接跨瓦片双边裁切接缝处的左右片段，去重首尾重叠字符且不误伤单拉丁字母巧合。 */
function stitchTileSeamText(leftText: string, rightText: string): string {
    const left = leftText.trim();
    const right = rightText.trim();
    if (!left || !right) return left || right;
    const leftLower = left.toLowerCase();
    const rightLower = right.toLowerCase();
    const maxLen = Math.min(leftLower.length, rightLower.length);
    for (let len = maxLen; len >= 1; len -= 1) {
        if (leftLower.slice(leftLower.length - len) !== rightLower.slice(0, len)) continue;
        if (len >= 2 || ENDS_EAST_ASIAN.test(left.slice(left.length - 1))) {
            return left + right.slice(len);
        }
    }
    const separator = ENDS_EAST_ASIAN.test(left) && STARTS_EAST_ASIAN.test(right) ? '' : ' ';
    return left + separator + right;
}

/** 小图与 1080p（<=1920px）复用整图；大图各窗口保持原像素，避免最长边缩放让整条长图的小字消失。 */
export function planMangaOcrTiles(width: number, height: number): MangaOcrTile[] {
    if (![width, height].every(value => Number.isSafeInteger(value) && value > 0 && value <= 8192)
        || width * height > 16_777_216) throw new Error('图片尺寸超出本地识别范围');
    const axis = (length: number) => {
        if (length <= SINGLE_TILE_MAX_SIDE) return {starts: [0], size: length};
        const distance = length - TILE_SIDE;
        const steps = Math.ceil(distance / TILE_STRIDE);
        return {
            starts: Array.from({length: steps + 1}, (_, index) => Math.round(index * distance / steps)),
            size: TILE_SIDE,
        };
    };
    const cols = axis(width), rows = axis(height);
    return rows.starts.flatMap(y => cols.starts.map(x => ({
        x, y, width: cols.size, height: rows.size,
    })));
}

/** 只在不同瓦片间去重；高重叠行优先保留完整裁剪，不能用中心点分区丢弃跨边界文字。 */
export function mergeMangaOcrTiles(pages: MangaOcrTileResult[], width: number, height: number): MangaOcrItem[] {
    const candidates = pages.flatMap(({tile, results}, tileIndex) => results.flatMap(item => {
        const {box} = item;
        if (![box.x, box.y, box.width, box.height, item.confidence].every(Number.isFinite)
            || box.width <= 0 || box.height <= 0) return [];
        const x = Math.max(0, tile.x + box.x), y = Math.max(0, tile.y + box.y);
        const right = Math.min(width, tile.x + box.x + box.width);
        const bottom = Math.min(height, tile.y + box.y + box.height);
        if (right <= x || bottom <= y) return [];
        const leftClipped = tile.x > 0 && box.x <= 2;
        const rightClipped = tile.x + tile.width < width && box.x + box.width >= tile.width - 2;
        const topClipped = tile.y > 0 && box.y <= 2;
        const bottomClipped = tile.y + tile.height < height && box.y + box.height >= tile.height - 2;
        const clipped = leftClipped || rightClipped || topClipped || bottomClipped;
        return [{
            item: {...item, box: {x, y, width: right - x, height: bottom - y}},
            tileIndex,
            tileIndices: new Set([tileIndex]),
            tile,
            leftClipped,
            rightClipped,
            topClipped,
            bottomClipped,
            edgeClipped: clipped,
            clipped,
        }];
    }));
    for (const candidate of candidates) {
        candidate.clipped ||= candidates.some(other => {
            if (other.tileIndex === candidate.tileIndex || other.edgeClipped) return false;
            if (matchesVisibleSlice(candidate, other.item.box)) return true;
            const a = candidate.item.box, b = other.item.box;
            if (!hasCompatibleThickness(a, b)) return false;
            if (b.width * b.height <= a.width * a.height) return false;
            const overlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
                * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
            return overlap >= a.width * a.height * 0.75
                && (Boolean(visibleSlice(candidate.tile, b)) || isNormalizedTextFragment(candidate.item.text, other.item.text));
        });
    }
    candidates.sort((a, b) => Number(a.clipped) - Number(b.clipped)
        || b.item.confidence - a.item.confidence
        || b.item.box.width * b.item.box.height - a.item.box.width * a.item.box.height);
    const stitchClippedPair = (target: (typeof candidates)[number], other: (typeof candidates)[number]): boolean => {
        if (!target.clipped || !other.clipped) return false;
        const a = other.item.box, b = target.item.box;
        const overlapX = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
        const overlapY = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
        if (overlapX <= 0 || overlapY <= 0) return false;
        if (overlapY >= Math.min(a.height, b.height) * 0.5) {
            const [left, right] = b.x <= a.x ? [target, other] : [other, target];
            const leftBox = left.item.box, rightBox = right.item.box;
            if (left.rightClipped && right.leftClipped
                && leftBox.x < rightBox.x && rightBox.x + rightBox.width > leftBox.x + leftBox.width) {
                const top = Math.min(leftBox.y, rightBox.y);
                const bottom = Math.max(leftBox.y + leftBox.height, rightBox.y + rightBox.height);
                target.item = {
                    ...left.item,
                    text: stitchTileSeamText(left.item.text, right.item.text),
                    confidence: Math.max(left.item.confidence, right.item.confidence),
                    box: {x: leftBox.x, y: top, width: rightBox.x + rightBox.width - leftBox.x, height: bottom - top},
                };
                target.leftClipped = left.leftClipped;
                target.rightClipped = right.rightClipped;
                target.topClipped = left.topClipped || right.topClipped;
                target.bottomClipped = left.bottomClipped || right.bottomClipped;
                target.clipped = target.leftClipped || target.rightClipped || target.topClipped || target.bottomClipped;
                for (const index of other.tileIndices) target.tileIndices.add(index);
                return true;
            }
        }
        if (overlapX >= Math.min(a.width, b.width) * 0.5) {
            const [topSeg, bottomSeg] = b.y <= a.y ? [target, other] : [other, target];
            const topBox = topSeg.item.box, bottomBox = bottomSeg.item.box;
            if (topSeg.bottomClipped && bottomSeg.topClipped
                && topBox.y < bottomBox.y && bottomBox.y + bottomBox.height > topBox.y + topBox.height) {
                const left = Math.min(topBox.x, bottomBox.x);
                const right = Math.max(topBox.x + topBox.width, bottomBox.x + bottomBox.width);
                target.item = {
                    ...topSeg.item,
                    text: stitchTileSeamText(topSeg.item.text, bottomSeg.item.text),
                    confidence: Math.max(topSeg.item.confidence, bottomSeg.item.confidence),
                    box: {x: left, y: topBox.y, width: right - left, height: bottomBox.y + bottomBox.height - topBox.y},
                };
                target.topClipped = topSeg.topClipped;
                target.bottomClipped = bottomSeg.bottomClipped;
                target.leftClipped = topSeg.leftClipped || bottomSeg.leftClipped;
                target.rightClipped = topSeg.rightClipped || bottomSeg.rightClipped;
                target.clipped = target.leftClipped || target.rightClipped || target.topClipped || target.bottomClipped;
                for (const index of other.tileIndices) target.tileIndices.add(index);
                return true;
            }
        }
        return false;
    };
    const selected: typeof candidates = [];
    for (const candidate of candidates) {
        const a = candidate.item.box;
        let duplicate = false;
        for (const previous of selected) {
            if (previous.tileIndices.has(candidate.tileIndex)) continue;
            const b = previous.item.box;
            // 按另一完整框在本瓦片内的可见切片确认同一物理行；无需猜测文字或依赖固定退边像素。
            if (candidate.clipped && !previous.clipped && matchesVisibleSlice(candidate, b)) {
                duplicate = true;
                break;
            }
            // 不把另一窗口偶然检测到的整块气泡当成其中每条文字的重复结果。
            if (!hasCompatibleThickness(a, b)) continue;
            // 同排双边裁切接缝且左右互补延伸时，拼接边界框并去重重叠接缝文字，随后回扫已选片段链式补全跨多瓦片行。
            if (stitchClippedPair(previous, candidate)) {
                let chained = true;
                while (chained && previous.clipped) {
                    chained = false;
                    for (let peerIndex = 0; peerIndex < selected.length; peerIndex += 1) {
                        const peer = selected[peerIndex]!;
                        if (peer === previous || sharesTileIndex(previous.tileIndices, peer.tileIndices)
                            || !hasCompatibleThickness(previous.item.box, peer.item.box)
                            || !stitchClippedPair(previous, peer)) continue;
                        selected.splice(peerIndex, 1);
                        chained = true;
                        break;
                    }
                }
                duplicate = true;
                break;
            }
            const overlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
                * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
            // 完整框之间必须双向覆盖，不能因长框包住独立短标签就删掉后者。
            // 只有完整框与裁边片段配对时，才允许用单向覆盖丢弃不完整片段。
            const area = previous.clipped !== candidate.clipped
                ? Math.min(a.width * a.height, b.width * b.height)
                : Math.max(a.width * a.height, b.width * b.height);
            if (overlap >= area * 0.65) {
                duplicate = true;
                break;
            }
        }
        if (!duplicate) selected.push(candidate);
    }
    return selected.map(candidate => candidate.item).sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
}
