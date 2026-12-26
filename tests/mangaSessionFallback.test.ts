import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe,expect,it,vi} from 'vitest';
import {protectMangaSession, type MangaInferenceSessionLike} from '@/src/features/image-translation/runtime/offscreen/mangaSessionFallback';
function session(){return {run:vi.fn(async(..._args:unknown[])=>({output:'pixels'})),release:vi.fn(async()=>{})};}
describe('漫画模型 GPU 推理回退',()=>{
    it('使用结构化会话契约，不直接依赖 onnxruntime-web 类型包',()=>{
        const source=readFileSync(resolve(process.cwd(),'src/features/image-translation/runtime/offscreen/mangaSessionFallback.ts'),'utf8');
        expect(source).not.toMatch(/from\s+['"]onnxruntime-web/u);
        const structural:MangaInferenceSessionLike=session();
        expect(typeof structural.run).toBe('function');
        expect(typeof structural.release).toBe('function');
    });
    it('健康 GPU 沿用输入输出，不创建 CPU；销毁只释放一次',async()=>{
        const gpu=session(),run=gpu.run,release=gpu.release,create=vi.fn();
        const check=protectMangaSession(gpu,create,()=>undefined);
        const input={x:'tensor'};expect(await gpu.run(input)).toEqual({output:'pixels'});expect(run).toHaveBeenCalledWith(input);expect(create).not.toHaveBeenCalled();expect(check).not.toThrow();
        await gpu.release();await gpu.release();expect(release).toHaveBeenCalledOnce();
    });
    it('GPU 失效后同一张量只重试一次，随后直接复用 CPU 并正确释放',async()=>{
        const gpu=session(),cpu=session(),run=gpu.run,release=gpu.release,create=vi.fn(async()=>cpu);
        run.mockRejectedValueOnce(new Error('GPU lost'));release.mockRejectedValueOnce(new Error('device gone'));
        protectMangaSession(gpu,create,()=>undefined);
        const input={x:'same tensor'};expect(await gpu.run(input)).toEqual({output:'pixels'});expect(cpu.run).toHaveBeenCalledWith(input);
        await gpu.run(input);expect(run).toHaveBeenCalledOnce();expect(create).toHaveBeenCalledOnce();
        await gpu.release();await gpu.release();expect(cpu.release).toHaveBeenCalledOnce();expect(release).toHaveBeenCalledOnce();
    });
    it('CPU 创建或重试失败不会循环创建，取消不重试',async()=>{
        const gpu=session(),run=gpu.run,create=vi.fn().mockRejectedValue(new Error('CPU create'));
        run.mockRejectedValue(new Error('GPU'));const check=protectMangaSession(gpu,create,()=>undefined);
        await expect(gpu.run()).rejects.toThrow('CPU create');expect(check).toThrow('CPU create');expect(check).not.toThrow();await expect(gpu.run()).rejects.toThrow('GPU');expect(create).toHaveBeenCalledOnce();await gpu.release();
        const broken=session(),cpu=session();broken.run.mockRejectedValue(new Error('GPU'));cpu.run.mockRejectedValue(new Error('CPU inference'));cpu.release.mockRejectedValue(new Error('CPU release'));
        const cpuCreate=vi.fn(async()=>cpu);protectMangaSession(broken,cpuCreate,()=>undefined);
        await expect(broken.run()).rejects.toThrow('CPU inference');await expect(broken.run()).rejects.toThrow('CPU inference');expect(cpuCreate).toHaveBeenCalledOnce();await expect(broken.release()).rejects.toThrow('CPU release');
        const stopped=session(),controller=new AbortController();controller.abort();stopped.run.mockRejectedValue(new Error('cancelled'));const unnecessary=vi.fn();
        protectMangaSession(stopped,unnecessary,()=>controller.signal);await expect(stopped.run()).rejects.toThrow('cancelled');expect(unnecessary).not.toHaveBeenCalled();await stopped.release();
    });
    it('释放失效 GPU 后若 CPU 创建失败或中止，调用 onBroken 通知上层重建',async()=>{
        const gpu=session(),controller=new AbortController(),onBroken=vi.fn();
        gpu.run.mockRejectedValueOnce(new Error('GPU lost'));
        const createCpu=vi.fn(async()=>{controller.abort();throw new DOMException('已取消','AbortError');});
        protectMangaSession(gpu,createCpu,()=>controller.signal,onBroken);
        await expect(gpu.run()).rejects.toMatchObject({name:'AbortError'});
        expect(onBroken).toHaveBeenCalledOnce();
        // 健康回退不触发 onBroken。
        const okGpu=session(),okCpu=session(),okBroken=vi.fn();
        okGpu.run.mockRejectedValueOnce(new Error('GPU lost'));
        protectMangaSession(okGpu,async()=>okCpu,()=>undefined,okBroken);
        await expect(okGpu.run()).resolves.toEqual({output:'pixels'});
        expect(okBroken).not.toHaveBeenCalled();
    });
});
