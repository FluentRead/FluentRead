<!--
 * @file src/features/image-translation/ui/MangaModelSettings.vue
 * 运行信息按需显示当前阶段、最近成功会话配置的执行提供程序与自动 CPU 回退状态。
 * 文件职责：提供图片与漫画共用本地模型的准备状态、真实进度、离线导入和防误触两步缓存清理。
 * 主要内容：供漫画与单图共用，突出当前资源用途和准备状态，离线导入及两步确认清理收进次要入口；关闭漫画时只展示识别资源；图片识别的可选文字分割模型只在管理入口说明离线导入和就绪状态，不计入基础资源准备条件；定时读取后台模型缓存和下载快照，下载期间加快读取并安全计算百分比（总字节未知时回退不定进度条与已下载体积），错误会展开管理入口，清除操作在繁忙、下载中或空间清零时自动取消确认态；自动下载的来源与回退细节不进入用户界面。
 * 模块边界：不运行 OCR/修补、不下载远程代码、不上传选中文件；页面关闭只清理状态订阅，正在处理漫画的任务仍由 Offscreen 和页面取消入口管理。
 -->
<template>
  <section class="manga-model-settings" :class="{'is-embedded': embedded}" data-testid="manga-model-manager">
    <header class="manga-resource-heading" :class="{'settings-card-heading': !embedded}">
      <div>
        <h2>{{ translateLegacy(recognitionUse ? '标准识别' : '背景文字清除') }}</h2>
        <small v-if="recognitionUse">PaddleOCR · {{ translateLegacy(recognitionUse) }}</small>
        <small v-else>LaMa · {{ translateLegacy('约 197 MB') }}</small>
      </div>
      <span v-if="recognitionUse" class="manga-resource-current">{{ translateLegacy('当前使用') }}</span>
      <span v-else class="manga-resource-state" :class="{ready: status?.inpaintingReady}">{{ translateLegacy(inpaintingState) }}</span>
    </header>
    <div v-if="recognitionUse" class="manga-resource-list">
      <div class="manga-resource"><div><strong>{{ translateLegacy('图片文字识别') }}</strong><small>{{ translateLegacy('约 30 MB') }}</small></div><span class="manga-resource-state" :class="{ready: status?.ready}">{{ translateLegacy(!status ? '正在检查' : status.ready ? '已就绪' : '未下载') }}</span></div>
      <div v-if="showInpainting" class="manga-resource"><div><strong>{{ translateLegacy('背景文字清除') }}</strong><small>{{ translateLegacy('约 197 MB') }}</small></div><span class="manga-resource-state" :class="{ready: status?.inpaintingReady}">{{ translateLegacy(inpaintingState) }}</span></div>
    </div>
    <p v-if="recognitionUse && !status?.ready" class="manga-resource-hint">{{ translateLegacy('首次翻译时自动准备资源') }}</p>
    <div v-if="downloadInfo" class="manga-model-progress" role="status" data-i18n-ignore>
      <strong>{{ translateLegacy(phaseLabel) }}</strong><span>{{ downloadInfo.summary }}</span>
      <progress v-if="downloading && downloadInfo.knownTotal" :value="downloadInfo.loaded" :max="downloadInfo.total" />
      <progress v-else-if="downloading" />
    </div>
    <small v-if="error || statusError" class="manga-model-error" role="alert" data-i18n-ignore>{{ error || statusError }}</small>
    <details class="manga-download-settings" :open="detailsOpen">
      <summary>{{ translateLegacy('下载与管理') }}</summary>
      <div v-if="imageRecognition" class="manga-resource manga-optional-segmentation" data-testid="manga-optional-segmentation">
        <div><strong>{{ translateLegacy('精确文字分割（可选）') }}</strong><small>{{ translateLegacy('约 90 MB · 仅离线导入') }}</small><code data-i18n-ignore>{{ MANGA_TEXT_SEGMENTATION_ASSET.file }}</code></div>
        <span class="manga-resource-state" :class="{ready: status?.segmentationReady}">{{ translateLegacy(!status ? '正在检查' : status.segmentationReady ? '已就绪' : '未导入') }}</span>
      </div>
      <div class="manga-model-controls">
        <FrFileDropzone
          accept=".onnx,.ort,.txt"
          :multiple="true"
          :disabled="busy || downloading"
          :busy="busy"
          @files="handleDropzoneFiles"
          @reject="handleDropzoneReject"
        >
          <template #default="{ state, open }">
            <div class="fr-file-dropzone-body manga-dropzone-body">
              <span class="fr-file-dropzone-message manga-dropzone-message">{{ dropzoneStateLabels[state] }}</span>
              <button
                type="button"
                class="fr-file-dropzone-action manga-dropzone-browse"
                :disabled="busy || downloading"
                @click.stop="open"
              >{{ translateLegacy('导入已下载文件') }}</button>
              <small class="manga-dropzone-formats" data-i18n-ignore>.onnx · .ort · .txt</small>
            </div>
          </template>
        </FrFileDropzone>
      </div>
      <div v-if="status?.bytes" class="manga-model-storage">
        <small>{{ translateLegacy('已占用空间') }} · {{ Math.round(status.bytes / 1048576) }} MB</small>
        <div v-if="confirmingRemove" class="manga-model-remove-confirm">
          <button type="button" class="manga-model-remove-danger" :disabled="busy || downloading" @click="remove">{{ translateLegacy('确认清除') }}</button>
          <button ref="cancelRemoveButton" type="button" :disabled="busy || downloading" @click="confirmingRemove = false">{{ translateLegacy('取消') }}</button>
        </div>
        <button v-else ref="removeButton" type="button" :disabled="busy || downloading" @click="confirmingRemove = true">{{ translateLegacy('清除已下载资源') }}</button>
      </div>
    </details>
    <details v-if="status?.inference" class="manga-inference-diagnostics">
      <summary>{{ translateLegacy('运行信息') }}</summary>
      <p>{{ translateLegacy('当前处理阶段') }} · {{ translateLegacy(stageLabels[status.inference.stage]) }}</p>
      <p>{{ translateLegacy('最近会话后端') }} · <span data-i18n-ignore>{{ status.inference.executionProviders.join(' / ') || '—' }}</span></p>
      <p v-if="status.inference.cpuFallback">{{ translateLegacy('已自动回退 CPU（WASM）') }}</p>
    </details>
  </section>
</template>
<script setup lang="ts">
import {computed,nextTick,onBeforeUnmount,onMounted,ref,watch} from 'vue';
import browser from 'webextension-polyfill';
import FrFileDropzone from '@/src/ui/components/FrFileDropzone.vue';
import {useUiI18n} from '@/src/ui/i18n';
import {importMangaModel,MANGA_TEXT_SEGMENTATION_ASSET,type MangaDownloadState} from '../runtime/offscreen/mangaOcrAssets';
import type {MangaInferenceDiagnostics} from '../runtime/offscreen/mangaInferenceClient';
const props = withDefaults(defineProps<{showInpainting?: boolean; embedded?: boolean; imageRecognition?: boolean; mangaRecognition?: boolean}>(), {
  showInpainting: true, embedded: false, imageRecognition: true, mangaRecognition: true,
});
const {t,translateLegacy}=useUiI18n();
const dropzoneStateLabels=computed(()=>({
  idle:translateLegacy('请选择配套的漫画模型文件'),
  busy:translateLegacy('请选择配套的漫画模型文件'),
  'drag-accept':t('uiCraft.dropzone.dragAccept'),
  'drag-reject':t('uiCraft.dropzone.dragReject'),
  error:t('uiCraft.dropzone.dragReject'),
}));
const status=ref<{ready:boolean;inpaintingReady?:boolean;segmentationReady?:boolean;bytes:number;download?:MangaDownloadState;inference?:MangaInferenceDiagnostics}|null>(null);
const recognitionUse = computed(() => {
  const forManga = props.showInpainting && props.mangaRecognition;
  if (props.imageRecognition) return forManga ? '用于图片与漫画' : '用于图片翻译';
  return forManga ? '用于漫画翻译' : null;
});
const inpaintingState = computed(() => !status.value ? '正在检查' : status.value.inpaintingReady ? '已就绪' : '需要时下载');
const stageLabels={idle:'等待中',preparing:'正在准备…',initializing:'正在初始化本地模型…',recognizing:'正在处理图片',completed:'已完成',canceled:'已取消',error:'失败'} as const;
const busy=ref(false),error=ref(''),statusError=ref(''),confirmingRemove=ref(false),detailsOpen=ref(false),removeButton=ref<HTMLButtonElement>(),cancelRemoveButton=ref<HTMLButtonElement>();
const downloading=computed(()=>['downloading','verifying'].includes(status.value?.download?.phase??''));
const phaseLabel=computed(()=>({downloading:'正在下载漫画模型',verifying:'正在校验漫画模型',paused:'漫画模型下载已暂停',error:'漫画模型下载未完成'}[status.value?.download?.phase??'downloading']));
const downloadInfo=computed(()=>{
  const download=status.value?.download;
  if(!download)return null;
  const loadedMb=Math.round(download.loaded/1048576);
  const knownTotal=download.total>0;
  const summary=knownTotal
    ?`${Math.max(0,Math.min(100,Math.floor(download.loaded*100/download.total)))}% · ${loadedMb} / ${Math.round(download.total/1048576)} MB`
    :`${loadedMb} MB`;
  return {knownTotal,summary,loaded:download.loaded,total:download.total};
});
watch([busy,downloading,()=>status.value?.bytes],([isBusy,isDownloading,bytes])=>{
  if(isBusy||isDownloading||!bytes)confirmingRemove.value=false;
});
watch(()=>Boolean(error.value||statusError.value||status.value?.download?.phase==='error'),hasError=>{
  if(hasError)detailsOpen.value=true;
});
watch(confirmingRemove,async confirming=>{
  await nextTick();
  (confirming?cancelRemoveButton.value:removeButton.value)?.focus();
});
let disposed=false,timer:ReturnType<typeof setTimeout>|undefined;
async function load(){
  const response=await browser.runtime.sendMessage({type:'fluentReadMangaModelStatus'}) as {success?:boolean;error?:string;ready:boolean;inpaintingReady?:boolean;segmentationReady?:boolean;bytes:number;download?:MangaDownloadState;inference?:MangaInferenceDiagnostics};
  if(!response?.success)throw new Error(response?.error||'漫画识别模型状态读取失败');
  if(!disposed){
    status.value=response;statusError.value='';
  }
}
async function refresh(){
  if(document.visibilityState==='hidden'){timer=setTimeout(()=>void refresh(),1500);return;}
  try {await load();}catch{if(!disposed)statusError.value=translateLegacy('漫画识别模型状态读取失败');}
  // 下载期间读得更勤，让进度条跟上真实字节数；空闲时保持原来的低频读取。
  finally {if(!disposed)timer=setTimeout(()=>void refresh(),downloading.value?500:1500);}
}
async function handleDropzoneFiles(files:File[]){
  busy.value=true;error.value='';
  try{for(const file of files)await importMangaModel(file);}
  catch(cause){
    // 保留用户可以直接修正的文件校验提示，存储或网络边界的原始错误不暴露资源地址。
    const message=cause instanceof Error?cause.message:'';
    error.value=translateLegacy(['请选择配套的漫画模型文件','漫画识别模型文件不完整，请重试','漫画识别模型校验失败，请重试'].includes(message)?message:'漫画识别模型导入失败，请重试');
  }
  finally{busy.value=false;await load().catch(()=>{error.value=translateLegacy('漫画识别模型状态读取失败');});}
}
function handleDropzoneReject(){
  error.value=translateLegacy('请选择配套的漫画模型文件');
}
async function remove(){
  confirmingRemove.value=false;busy.value=true;error.value='';
  try{const response=await browser.runtime.sendMessage({type:'fluentReadMangaModelRemove'}) as {success?:boolean;error?:string};
    if(!response?.success)throw new Error(response?.error||'漫画识别模型清除失败');await load();
  }catch{error.value=translateLegacy('漫画识别模型清除失败');}
  finally{busy.value=false;}
}
onMounted(()=>{void refresh();});
onBeforeUnmount(()=>{disposed=true;clearTimeout(timer);});
</script>
<style scoped>
.manga-model-settings{--fr-mm-line:var(--line,#e7eaf1);--fr-mm-line-strong:var(--fr-color-line-strong,#d2d7e2);--fr-mm-surface:var(--surface,#ffffff);--fr-mm-surface-soft:var(--surface-soft,#f7f8fb);--fr-mm-surface-hover:var(--fr-color-surface-hover,#eff1f6);--fr-mm-ink:var(--ink,#172033);--fr-mm-muted:var(--muted,#5d6678);--fr-mm-brand:var(--brand,#ef4776);--fr-mm-brand-strong:var(--brand-strong,#d4235a);--fr-mm-brand-soft:var(--brand-soft,#fff0f5);--fr-mm-success:var(--fr-success,#147e5c);--fr-mm-success-soft:var(--fr-success-soft,#eaf7f3);--fr-mm-danger:var(--fr-danger,#b42348);--fr-mm-specular:rgba(255,255,255,0.72);padding:20px;border:1px solid var(--fr-mm-line);border-radius:var(--fr-radius-lg,12px);background:var(--fr-mm-surface);box-shadow:inset 0 1px 0 var(--fr-mm-specular),var(--fr-card-shadow,var(--fr-shadow-xs));color:var(--fr-mm-ink)}
:global(:root.dark) .manga-model-settings{--fr-mm-specular:rgba(255,255,255,0.08)}
.manga-model-settings header{display:flex;align-items:center;justify-content:space-between;gap:12px}.manga-model-settings h2{margin:0;font-size:var(--fr-text-lg,15px)}.manga-model-settings header>span{font-size:var(--fr-text-sm,12px);color:var(--fr-mm-muted)}.manga-model-settings p{margin:6px 0;font-size:var(--fr-text-base,13px);line-height:1.6;color:var(--fr-mm-muted)}.manga-model-settings small{display:block;font-size:var(--fr-text-sm,12px);color:var(--fr-mm-muted)}
.manga-resource-list{margin-top:12px}.manga-resource{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0;border-bottom:1px solid var(--fr-mm-line)}.manga-resource strong{font-size:var(--fr-text-md,14px)}.manga-resource>span{font-size:var(--fr-text-sm,12px);color:var(--fr-mm-muted);flex-shrink:0;font-variant-numeric:tabular-nums}.manga-resource>span.ready{color:var(--fr-mm-success)}.manga-resource small{margin-top:3px;font-variant-numeric:tabular-nums}
.manga-model-controls{display:block;margin:12px 0 6px}.manga-dropzone-body{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;width:100%;text-align:center}.manga-dropzone-message{font-size:var(--fr-text-sm,12px);font-weight:500;line-height:var(--fr-leading-ui,1.45);color:var(--fr-mm-ink)}.manga-dropzone-formats{margin:0;font-size:var(--fr-text-xs,11px);color:var(--fr-mm-muted);letter-spacing:0.02em;font-variant-numeric:tabular-nums}.manga-model-settings button{border:1px solid var(--fr-mm-line);border-radius:var(--fr-radius-sm,8px);padding:7px 12px;font:inherit;font-size:var(--fr-text-base,13px);background:var(--fr-mm-surface);color:var(--fr-mm-ink);cursor:pointer;flex-shrink:0;transition:border-color var(--fr-duration-instant,120ms) var(--fr-ease-out,cubic-bezier(0.23,1,0.32,1)),background-color var(--fr-duration-instant,120ms) var(--fr-ease-out,cubic-bezier(0.23,1,0.32,1)),color var(--fr-duration-instant,120ms) var(--fr-ease-out,cubic-bezier(0.23,1,0.32,1)),transform var(--fr-duration-instant,120ms) var(--fr-ease-out,cubic-bezier(0.23,1,0.32,1))}.manga-model-settings button.manga-dropzone-browse{padding:6px 14px;font-size:var(--fr-text-xs,11px);font-weight:600;box-shadow:inset 0 1px 0 var(--fr-mm-specular),var(--fr-shadow-xs)}.manga-model-settings button:hover:not(:disabled){border-color:var(--fr-mm-line-strong);background:var(--fr-mm-surface-hover)}.manga-model-settings button:active:not(:disabled){transform:scale(0.98)}.manga-model-settings button:disabled{opacity:.5;cursor:default}.manga-model-settings :is(button,summary):focus-visible{outline:var(--fr-focus-width,2px) solid var(--fr-mm-brand-strong);outline-offset:2px}
.manga-model-remove-confirm{display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap}
.manga-model-settings button.manga-model-remove-danger{border-color:var(--fr-mm-danger);color:var(--fr-mm-danger)}
.manga-model-progress{display:grid;gap:6px;margin-top:12px;padding:12px;border:1px solid color-mix(in srgb,var(--fr-mm-brand) 18%,transparent);border-radius:var(--fr-radius-sm,8px);background:var(--fr-mm-brand-soft);font-size:var(--fr-text-base,13px)}.manga-model-progress span{font-variant-numeric:tabular-nums;color:var(--fr-mm-muted);font-size:var(--fr-text-sm,12px)}.manga-model-progress progress{position:relative;appearance:none;-webkit-appearance:none;width:100%;height:6px;overflow:hidden;border:0;border-radius:var(--fr-radius-full,9999px);background:color-mix(in srgb,var(--fr-mm-brand) 14%,var(--fr-mm-surface));accent-color:var(--fr-mm-brand)}.manga-model-progress progress::-webkit-progress-bar{border-radius:var(--fr-radius-full,9999px);background:color-mix(in srgb,var(--fr-mm-brand) 14%,var(--fr-mm-surface))}.manga-model-progress progress::-webkit-progress-value{border-radius:var(--fr-radius-full,9999px);background:var(--fr-color-brand-action-gradient,var(--fr-mm-brand));transition:transform var(--fr-duration-normal,220ms) var(--fr-ease-out,cubic-bezier(0.23,1,0.32,1))}.manga-model-progress progress::-moz-progress-bar{border-radius:var(--fr-radius-full,9999px);background:var(--fr-color-brand-action-gradient,var(--fr-mm-brand))}.manga-model-progress progress:indeterminate::after{content:'';position:absolute;inset:0;border-radius:inherit;background:linear-gradient(90deg,transparent,var(--fr-mm-brand),transparent);transform:translate3d(-100%,0,0);animation:fr-mm-progress-slide 1.25s var(--fr-ease-out,cubic-bezier(0.23,1,0.32,1)) infinite}.manga-model-settings .manga-model-error{color:var(--fr-mm-danger);margin-top:8px}.manga-model-settings details{font-size:var(--fr-text-base,13px);margin-top:14px}.manga-model-settings summary{cursor:pointer}.manga-model-storage{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px}.manga-model-storage small{font-variant-numeric:tabular-nums}.manga-download-settings>summary{font-weight:600}
@keyframes fr-mm-progress-slide{from{transform:translate3d(-100%,0,0)}to{transform:translate3d(100%,0,0)}}
@media(max-width:600px){.manga-model-settings{padding:16px}.manga-model-settings header{align-items:flex-start;flex-direction:column}.manga-resource{gap:8px}.manga-model-storage{align-items:flex-start;flex-direction:column}}

.manga-model-settings > header.settings-card-heading { margin: -20px -20px 12px; padding: 12px 20px; border-bottom: 1px solid var(--fr-mm-line); border-radius: var(--fr-radius-lg,12px) var(--fr-radius-lg,12px) 0 0; }
.manga-model-settings.is-embedded { padding:0; border:0; border-radius:0; background:transparent; box-shadow:none; }
.is-embedded > header h2 { font-size:var(--fr-text-md,14px); }
.manga-resource-heading h2 { font-size:var(--fr-text-lg,15px); }
.manga-resource-heading small { margin-top:4px; }
.manga-resource-heading > .manga-resource-current { padding:4px 9px; border-radius:var(--fr-radius-xs,6px); color:var(--fr-mm-brand-strong); background:var(--fr-mm-brand-soft); font-size:var(--fr-text-xs,11px); font-weight:600; }
.manga-resource { padding:14px 0; }
.manga-resource:last-child { border-bottom:0; }
.manga-resource-state { padding:4px 9px; border-radius:var(--fr-radius-xs,6px); background:var(--fr-mm-surface-soft); }
.manga-resource-state.ready { background:var(--fr-mm-success-soft); color:var(--fr-mm-success); }
.manga-model-settings .manga-resource-hint { margin:4px 0 12px; font-size:var(--fr-text-sm,12px); }
.manga-download-settings { border-top:1px solid var(--fr-mm-line); }
:global(.settings-app .workspace .settings-card .manga-model-settings details > summary) { min-height:36px; padding:10px 0; border:0; border-radius:0; background:transparent; font-weight:500; }
.manga-model-settings .manga-model-controls { margin:8px 0 10px; }
.manga-optional-segmentation code { display:block; margin-top:5px; overflow-wrap:anywhere; font-size:var(--fr-text-xs,11px); color:var(--fr-mm-muted); }
@media (any-pointer: coarse) { .manga-model-settings button, .manga-model-settings button.manga-dropzone-browse { min-height: 44px; padding-inline: 16px; } }
@media (forced-colors: active) { .manga-model-settings { border-color: CanvasText; background: Canvas; color: CanvasText; box-shadow: none; } .manga-model-settings button { border-color: ButtonText; background: ButtonFace; color: ButtonText; box-shadow: none; } .manga-model-progress { border-color: CanvasText; background: Canvas; } .manga-model-progress progress:indeterminate::after { animation: none; opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .manga-model-settings button, .manga-model-progress progress::-webkit-progress-value { transition: none; } .manga-model-settings button:active:not(:disabled) { transform: none; } .manga-model-progress progress:indeterminate::after { animation: none; transform: none; opacity: 0.4; } }
:global(:root[data-reduced-motion="true"]) .manga-model-settings button, :global(:root[data-reduced-motion="true"]) .manga-model-progress progress::-webkit-progress-value { transition: none; }
:global(:root[data-reduced-motion="true"]) .manga-model-settings button:active:not(:disabled) { transform: none; }
:global(:root[data-reduced-motion="true"]) .manga-model-progress progress:indeterminate::after { animation: none; transform: none; opacity: 0.4; }
</style>
