import {describe,expect,it} from 'vitest';
import {appendMangaRecognitionCtcNodes,assertMangaRecognitionInput,MANGA_REC_ARGMAX_OUTPUT,MANGA_REC_MAXPROB_OUTPUT,MANGA_REC_SPACEPROB_OUTPUT,optimizeVerifiedMangaRecognition,MANGA_RECOGNITION_SOURCE_SHA} from '@/src/features/image-translation/ocr/mangaRecognitionShapes';
import {field,model,recognitionWireToy,scalar,string} from './helpers/mangaOnnxFixture';
const asset={bytes:21159378,sha256:MANGA_RECOGNITION_SOURCE_SHA};
describe('固定来源的私有漫画识别形状配方',()=>{
    it('appendMangaRecognitionCtcNodes 在 opset>=11 合法单输出图上追加三输出并在非法/低版本图安全回退',()=>{
        const outField=field(12,new Uint8Array([...string(1,'softmax_out'),...field(2,field(1,scalar(1,1)))]));
        const fixed64=new Uint8Array([0x09,0,0,0,0,0,0,0,0]);
        const fixed32=new Uint8Array([0x0d,0,0,0,0]);
        const valid=model(new Uint8Array([...fixed64,...fixed32,...field(1,new Uint8Array([...string(1,'x'),...string(2,'softmax_out'),...string(4,'Identity')])),...outField]));
        const appended=appendMangaRecognitionCtcNodes(valid.buffer as ArrayBuffer,18709);
        const text=new TextDecoder('latin1').decode(appended);
        expect(text).toContain(MANGA_REC_ARGMAX_OUTPUT);expect(text).toContain(MANGA_REC_MAXPROB_OUTPUT);expect(text).toContain(MANGA_REC_SPACEPROB_OUTPUT);
        const customDomainOpset=field(8,new Uint8Array([...string(1,'com.other'),...scalar(2,1)]));
        const aiOnnxOpset=field(8,new Uint8Array([...string(1,'ai.onnx'),...scalar(2,13)]));
        const validMultiOpset=new Uint8Array([...scalar(1,6),...customDomainOpset,...aiOnnxOpset,...field(7,outField)]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(validMultiOpset)).not.toBe(validMultiOpset);
        const toBuf=(arr:number[])=>new Uint8Array(arr).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(toBuf([0x0a,0x7f]))).toBeInstanceOf(ArrayBuffer);
        for(const raw of [
            [0x80,0x80],
            [0x08,0x80,0x80,0x80,0x80,0x80,0x01],
            [0x08,0x80,0x80],
            [0x00],
            [0x0a,0x05,0x01],
            [0x08,0x80,0x80,0x80,0x80,0x80,0x80,0x80,0x80,0x80,0x80,0x80],
            [0x0b],
            [0x09,0x01],
        ]){const buf=toBuf(raw);expect(appendMangaRecognitionCtcNodes(buf)).toBe(buf);}
        const multiByteTagVarint=new Uint8Array([0x88,0x01,0x01,...aiOnnxOpset,...field(7,outField)]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(multiByteTagVarint)).not.toBe(multiByteTagVarint);
        const hugeOpset=new Uint8Array([...scalar(1,6),...field(8,new Uint8Array([0x10,0x80,0x80,0x80,0x80,0x80,0x01])),...field(7,outField)]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(hugeOpset)).toBe(hugeOpset);
        const badOutSub=new Uint8Array([...scalar(1,6),...aiOnnxOpset,...field(7,field(12,new Uint8Array([0x0b])))]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(badOutSub)).toBe(badOutSub);
        const badOpsetSub=new Uint8Array([...field(8,new Uint8Array([0x00]))]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(badOpsetSub)).toBe(badOpsetSub);
        const missingOpsetVer=new Uint8Array([...field(8,string(1,'ai.onnx'))]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(missingOpsetVer)).toBe(missingOpsetVer);
        const oldOpset=new Uint8Array([...scalar(1,6),...field(8,scalar(2,9)),...field(7,outField)]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(oldOpset)).toBe(oldOpset);
        const noGraph=new Uint8Array([...scalar(1,6),...aiOnnxOpset]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(noGraph)).toBe(noGraph);
        const badGraph=new Uint8Array([...scalar(1,6),...aiOnnxOpset,...field(7,new Uint8Array([0x00]))]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(badGraph)).toBe(badGraph);
        const twoOuts=new Uint8Array([...scalar(1,6),...aiOnnxOpset,...field(7,new Uint8Array([...outField,...outField]))]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(twoOuts)).toBe(twoOuts);
        const emptyOutName=new Uint8Array([...scalar(1,6),...aiOnnxOpset,...field(7,field(12,string(1,'')))]).buffer as ArrayBuffer;
        expect(appendMangaRecognitionCtcNodes(emptyOutName)).toBe(emptyOutName);
    });
    it('无来源支持的未来模型原样返回，不推断固定宽度或另取模型',()=>{
        const unknown=new ArrayBuffer(2);expect(optimizeVerifiedMangaRecognition(unknown,{bytes:2,sha256:'new-model'})).toBe(unknown);
    });
    it('已声明固定来源却容量/图不匹配，明确失败而不回旧图掩盖告警',()=>{
        expect(()=>optimizeVerifiedMangaRecognition(new ArrayBuffer(1),asset)).toThrow('容量');
        expect(()=>optimizeVerifiedMangaRecognition(new ArrayBuffer(asset.bytes),{...asset,bytes:1})).toThrow('容量');
        expect(()=>optimizeVerifiedMangaRecognition(new ArrayBuffer(asset.bytes),asset)).toThrow('配方');
    });
    it('真实wire的便携toy改写成独占内存，来源元数据与原缓冲不变，不创建模型/下载',()=>{
        const original=recognitionWireToy(),before=new Uint8Array(original).slice();
        const result=optimizeVerifiedMangaRecognition(original,asset);
        expect(result).not.toBe(original);expect(result.byteLength).toBe(21158034);expect(Buffer.compare(Buffer.from(original),Buffer.from(before.buffer))).toBe(0);
    });
    it('预取消不解析、不分配；改写期间观察到取消也不能发布结果',()=>{
        const abort=new AbortController();abort.abort();expect(()=>optimizeVerifiedMangaRecognition(new ArrayBuffer(0),asset,abort.signal)).toThrow(expect.objectContaining({name:'AbortError'}));
        const original=recognitionWireToy();let reads=0;
        const observed={get aborted(){return ++reads>1;}} as AbortSignal;
        expect(()=>optimizeVerifiedMangaRecognition(original,asset,observed)).toThrow(expect.objectContaining({name:'AbortError'}));
    });
    it.each([1,2,6,9])('保持动态batch %s 与最小/宽幅输入，不固定序列长度',n=>{
        for(const width of [8,9,31,48,319,4096])expect(()=>assertMangaRecognitionInput({x:{type:'float32',dims:[n,3,48,width]}})).not.toThrow();
    });
    it.each([
        undefined,null,{}, {x:{}},{x:{type:'float32',dims:'1,3,48,8'}},{x:{type:'float32',dims:[1,3,48]}},
        {x:{type:'float32',dims:[0,3,48,8]}},{x:{type:'float32',dims:[1.5,3,48,8]}},{x:{type:'float32',dims:[Infinity,3,48,8]}},
        {x:{type:'float32',dims:[1,4,48,8]}},{x:{type:'float32',dims:[1,3,32,8]}},{x:{type:'float32',dims:[1,3,48,0]}},
        {x:{type:'float32',dims:[1,3,48,7]}},{x:{type:'float32',dims:[1,3,48,8.5]}},{x:{type:'float32',dims:[1,3,48,NaN]}},
        {x:{type:'int64',dims:[1,3,48,8]}},
    ])('未来/不支持输入域在原生推理前拒绝 %#',feeds=>expect(()=>assertMangaRecognitionInput(feeds)).toThrow('支持范围'));
});
