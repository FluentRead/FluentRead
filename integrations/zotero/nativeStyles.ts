/**
 * @file integrations/zotero/nativeStyles.ts
 * 文件职责：为 Zotero 阅读器工具栏、划词浮层、阅读辅助弹层与右侧信息栏提供轻量级原生适配样式。
 * 主要内容：遵循 FluentRead DESIGN.md 色阶与微交互规范，兼容 Zotero 7–10 亮/暗主题与高对比度，所有选择器均以 .fr-z-* 命名空间隔离。
 * 模块边界：只导出纯样式字符串与幂等注入工具，不操作业务状态或 Zotero 宿主接口。
 */

export const READER_STYLE_ID = 'fluentread-zotero-reader-ui-style';
export const ITEM_PANE_STYLE_ID = 'fluentread-zotero-item-pane-style';

export const READER_UI_CSS = `
.fr-z-toolbar-group{display:inline-flex;align-items:center;gap:4px;position:relative;}
.fr-z-tb-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:4px;width:auto!important;min-width:28px;height:26px;padding:0 6px;margin:0 2px;border:0;border-radius:6px;background:transparent;color:inherit;cursor:pointer;white-space:nowrap;flex-shrink:0;box-sizing:border-box;transition:background-color 140ms cubic-bezier(0.23,1,0.32,1),color 140ms ease,transform 120ms ease;}
.fr-z-tb-btn+.fr-z-tb-btn{margin-left:4px;}
.fr-z-brand-img,.fr-z-brand-svg{width:16px;height:16px;border-radius:4px;display:block;flex-shrink:0;pointer-events:none;}
.fr-z-sel-error-row{display:flex;align-items:center;justify-content:space-between;gap:8px;}
.fr-z-tb-btn:hover{background:rgba(127,127,127,0.14);}
.fr-z-tb-btn:active{transform:scale(0.96);}
.fr-z-tb-btn.is-active{color:#ef4776;background:rgba(239,71,118,0.11);}
.fr-z-tb-dot{position:absolute;top:4px;right:4px;width:6px;height:6px;border-radius:9999px;background:#24b47e;box-shadow:0 0 0 1.5px var(--material-toolbar,#fff);}
.fr-z-tb-dot.is-brand{background:#ef4776;}
.fr-z-tb-pct{font-size:11px;font-weight:600;font-variant-numeric:tabular-nums;color:#d4235a;line-height:1;margin-left:1px;}
.fr-z-popover{position:fixed;z-index:2147483000;width:256px;max-height:calc(100vh - 52px);overflow-y:auto;box-sizing:border-box;padding:10px;border-radius:11px;background:#ffffff;color:#172033;border:1px solid #e7eaf1;box-shadow:0 12px 32px rgba(22,27,38,0.16),0 2px 6px rgba(22,27,38,0.06);font:12px/1.45 system-ui,-apple-system,"PingFang SC",sans-serif;}
.fr-z-pop-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;padding-bottom:6px;border-bottom:1px solid #e7eaf1;}
.fr-z-pop-title{font-size:12px;font-weight:600;display:inline-flex;align-items:center;gap:6px;}
.fr-z-pop-row{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 4px;border-radius:7px;cursor:pointer;}
.fr-z-pop-row:hover{background:#f7f8fb;}
.fr-z-pop-label{display:inline-flex;align-items:center;gap:7px;font-size:12px;font-weight:500;}
.fr-z-switch{position:relative;width:30px;height:17px;border-radius:9999px;background:#d2d7e2;flex-shrink:0;transition:background-color 160ms ease;}
.fr-z-switch::after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:9999px;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,0.18);transition:transform 160ms cubic-bezier(0.23,1,0.32,1);}
.fr-z-switch.is-on{background:#ef4776;}
.fr-z-switch.is-on::after{transform:translateX(13px);}
.fr-z-pop-sub{padding:4px 4px 8px;display:flex;flex-direction:column;gap:7px;}
.fr-z-pills{display:inline-flex;gap:4px;background:#f4f5f8;padding:2px;border-radius:7px;}
.fr-z-pill{border:0;background:transparent;color:#5d6678;font-size:11px;font-weight:500;padding:3px 8px;border-radius:5px;cursor:pointer;}
.fr-z-pill.is-active{background:#fff;color:#d4235a;box-shadow:0 1px 2px rgba(23,32,51,0.08);}
.fr-z-swatches{display:flex;align-items:center;gap:6px;}
.fr-z-swatch{width:16px;height:16px;border-radius:9999px;border:2px solid transparent;cursor:pointer;padding:0;transition:transform 120ms ease;}
.fr-z-swatch:hover{transform:scale(1.12);}
.fr-z-swatch.is-active{box-shadow:0 0 0 2px #fff,0 0 0 3.5px #172033;}
.fr-z-pop-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:6px;padding-top:7px;border-top:1px solid #e7eaf1;}
.fr-z-icon-link{display:inline-flex;align-items:center;gap:5px;border:0;background:transparent;color:#5d6678;font-size:11px;font-weight:500;padding:4px 6px;border-radius:6px;cursor:pointer;}
.fr-z-icon-link:hover{background:#f7f8fb;color:#172033;}
.fr-z-sel-wrap{display:flex;flex-direction:column;gap:6px;width:100%;max-width:340px;font:12.5px/1.55 system-ui,-apple-system,"PingFang SC",sans-serif;}
.fr-z-sel-bar{display:flex;align-items:center;gap:5px;}
.fr-z-sel-trigger{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:#ef4776;cursor:pointer;transition:background-color 140ms ease,transform 120ms ease;}
.fr-z-sel-trigger:hover{background:rgba(239,71,118,0.12);}
.fr-z-sel-trigger:active{transform:scale(0.94);}
.fr-z-dir-pill{display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 7px;border:1px solid #e7eaf1;border-radius:9999px;background:#f7f8fb;color:#5d6678;font-size:10.5px;font-weight:600;cursor:pointer;transition:background-color 120ms ease,border-color 120ms ease,color 120ms ease;}
.fr-z-dir-pill:hover{background:#eef1f6;color:#172033;}
.fr-z-dir-pill.is-reversed{background:rgba(239,71,118,0.1);border-color:rgba(239,71,118,0.34);color:#d4235a;}
.fr-z-sel-card{padding:8px 10px;border-radius:8px;background:#f7f8fb;border:1px solid #e7eaf1;color:#172033;max-height:240px;overflow:auto;}
.fr-z-sel-card:not(.is-bilingual) .fr-bi-source{display:none;}
.fr-z-sel-card.is-bilingual .fr-bi-source{display:block;font-size:11.5px;line-height:1.5;color:#5d6678;border-left:2px solid rgba(239,71,118,0.35);padding-left:7px;margin-bottom:6px;white-space:pre-wrap;word-break:break-word;}
.fr-z-sel-card .fr-bi-target{white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.58;}
.fr-z-sel-loading{color:#5d6678;font-size:12px;display:inline-flex;align-items:center;gap:6px;}
.fr-z-sel-error{color:#b42348;font-size:12px;}
.fr-z-sel-actions{display:flex;align-items:center;justify-content:space-between;gap:6px;margin-top:6px;padding-top:5px;border-top:1px solid #e7eaf1;}
.fr-z-sel-act-group{display:inline-flex;align-items:center;gap:2px;margin-left:auto;}
.fr-z-sel-term-btn{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 7px;border:1px solid #e7eaf1;border-radius:6px;background:transparent;color:#5d6678;font-size:11px;font-weight:500;cursor:pointer;transition:background-color 120ms ease,color 120ms ease,border-color 120ms ease;}
.fr-z-sel-term-btn:hover{background:rgba(239,71,118,0.08);border-color:rgba(239,71,118,0.32);color:#d4235a;}
.fr-z-sel-term-btn.is-done{border-color:rgba(20,126,92,0.35);color:#147e5c;background:rgba(36,180,126,0.08);}
.fr-z-act-icon{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:#5d6678;cursor:pointer;transition:background-color 120ms ease,color 120ms ease;}
.fr-z-act-icon:hover{background:rgba(23,32,51,0.06);color:#172033;}
.fr-z-act-icon.is-active{background:rgba(239,71,118,0.12);color:#d4235a;}
.fr-z-act-icon.is-done{color:#147e5c;}
.fr-bi-sentence{border-radius:3px;transition:background-color 120ms ease;}
.fr-bi-sentence.is-pair-active{background:rgba(239,71,118,0.16);box-shadow:0 0 0 1px rgba(239,71,118,0.32);}
@media(prefers-color-scheme:dark){
  .fr-z-tb-btn.is-active{color:#f46590;background:rgba(244,101,144,0.16);}
  .fr-z-tb-pct{color:#ff85ab;}
  .fr-z-popover{background:#1c2028;color:#f1f3f7;border-color:#2f3542;box-shadow:0 14px 36px rgba(0,0,0,0.48);}
  .fr-z-pop-head,.fr-z-pop-foot{border-color:#2f3542;}
  .fr-z-pop-row:hover,.fr-z-icon-link:hover{background:#232833;color:#f1f3f7;}
  .fr-z-switch{background:#3a4252;}
  .fr-z-switch.is-on{background:#f46590;}
  .fr-z-pills{background:#232833;}
  .fr-z-pill{color:#a5aebf;}
  .fr-z-pill.is-active{background:#2f3542;color:#ff85ab;}
  .fr-z-swatch.is-active{box-shadow:0 0 0 2px #1c2028,0 0 0 3.5px #f1f3f7;}
  .fr-z-sel-card{background:#232833;border-color:#2f3542;color:#f1f3f7;}
  .fr-z-sel-card.is-bilingual .fr-bi-source{color:#a5aebf;border-left-color:rgba(244,101,144,0.45);}
  .fr-z-dir-pill{background:#232833;border-color:#2f3542;color:#a5aebf;}
  .fr-z-dir-pill:hover{background:#2f3542;color:#f1f3f7;}
  .fr-z-dir-pill.is-reversed{background:rgba(244,101,144,0.18);border-color:rgba(244,101,144,0.48);color:#ff85ab;}
  .fr-z-sel-term-btn{border-color:#2f3542;color:#a5aebf;}
  .fr-z-sel-term-btn:hover{background:rgba(244,101,144,0.16);border-color:rgba(244,101,144,0.45);color:#ff85ab;}
  .fr-z-sel-term-btn.is-done{border-color:rgba(140,224,196,0.4);color:#8ce0c4;background:rgba(36,180,126,0.14);}
  .fr-z-sel-actions{border-color:#2f3542;}
  .fr-z-sel-loading,.fr-z-icon-link,.fr-z-act-icon{color:#a5aebf;}
  .fr-z-act-icon:hover{background:rgba(255,255,255,0.08);color:#f1f3f7;}
  .fr-z-act-icon.is-active{background:rgba(244,101,144,0.18);color:#ff85ab;}
  .fr-z-act-icon.is-done{color:#8ce0c4;}
  .fr-z-sel-error{color:#f5a3b8;}
  .fr-bi-sentence.is-pair-active{background:rgba(244,101,144,0.22);box-shadow:0 0 0 1px rgba(244,101,144,0.48);}
}
`;

export const ITEM_PANE_CSS = `
.fr-pane{display:flex;flex-direction:column;gap:8px;padding:4px 2px 6px;font:12.5px/1.5 system-ui,-apple-system,"PingFang SC",sans-serif;color:inherit;}
.fr-pane-card{padding:9px 10px;border-radius:9px;border:1px solid rgba(127,127,127,0.22);background:rgba(127,127,127,0.04);display:flex;flex-direction:column;gap:7px;}
.fr-pane-row{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;}
.fr-pane-status{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;min-width:0;}
.fr-pane-dot{width:7px;height:7px;border-radius:9999px;flex-shrink:0;background:#94a3b8;}
.fr-pane-dot.is-ready{background:#24b47e;box-shadow:0 0 0 3px rgba(36,180,126,0.18);}
.fr-pane-dot.is-running{background:#ef4776;box-shadow:0 0 0 3px rgba(239,71,118,0.18);}
.fr-pane-dot.is-error{background:#b42348;}
.fr-pane-meta{font-size:11px;opacity:0.72;font-variant-numeric:tabular-nums;}
.fr-pane-bar{height:3px;border-radius:9999px;background:rgba(127,127,127,0.2);overflow:hidden;}
.fr-pane-bar>i{display:block;height:100%;background:#ef4776;border-radius:9999px;transition:width 160ms ease;}
.fr-pane-actions{display:flex;align-items:center;gap:5px;flex-wrap:wrap;}
.fr-pane-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:26px;padding:0 9px;border-radius:7px;border:1px solid rgba(127,127,127,0.28);background:transparent;color:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,transform 120ms ease;}
.fr-pane-btn:hover{background:rgba(127,127,127,0.1);}
.fr-pane-btn:active{transform:scale(0.97);}
.fr-pane-btn.is-primary{background:#eb3a70;border-color:#eb3a70;color:#ffffff;}
.fr-pane-btn.is-primary:hover{background:#dc2d63;border-color:#dc2d63;}
.fr-pane-btn.is-icon{width:26px;padding:0;}
.fr-pane-btn.is-active{border-color:#ef4776;color:#d4235a;background:rgba(239,71,118,0.1);}
.fr-pane-chip{display:inline-flex;align-items:center;gap:4px;font-size:11px;padding:2px 7px;border-radius:9999px;background:rgba(127,127,127,0.1);border:0;color:inherit;cursor:pointer;}
.fr-pane-chip:hover{background:rgba(239,71,118,0.14);color:#d4235a;}
.fr-pane-bi{display:flex;flex-direction:column;gap:6px;max-height:280px;overflow:auto;}
.fr-pane-meta-title{font-size:12.5px;font-weight:600;line-height:1.45;padding-bottom:5px;border-bottom:1px solid rgba(127,127,127,0.18);}
.fr-pane-meta-actions{display:flex;align-items:center;justify-content:flex-end;gap:4px;padding-top:4px;border-top:1px solid rgba(127,127,127,0.14);}
.fr-pane-bi .fr-bi-source{font-size:11.5px;opacity:0.75;border-left:2px solid rgba(127,127,127,0.3);padding-left:7px;white-space:pre-wrap;}
.fr-pane-bi .fr-bi-target{font-size:12.5px;line-height:1.58;white-space:pre-wrap;}
.fr-pane-bi .fr-bi-sentence{border-radius:3px;transition:background-color 120ms ease;}
.fr-pane-bi .fr-bi-sentence.is-pair-active{background:rgba(239,71,118,0.16);box-shadow:0 0 0 1px rgba(239,71,118,0.34);}
.fr-pane-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-top:2px;}
.fr-pane-badge{font-size:10.5px;font-weight:600;padding:0 5px;border-radius:9999px;background:#ef4776;color:#fff;font-variant-numeric:tabular-nums;}
@media(prefers-color-scheme:dark){
  .fr-pane-btn.is-active{color:#ff85ab;border-color:#f46590;background:rgba(244,101,144,0.16);}
  .fr-pane-chip:hover{color:#ff85ab;}
  .fr-pane-bi .fr-bi-sentence.is-pair-active{background:rgba(244,101,144,0.24);box-shadow:0 0 0 1px rgba(244,101,144,0.5);}
}
`;

export function injectScopedStyle(doc: Document, id: string, css: string): void {
    if (doc.getElementById(id)) return;
    const style = doc.createElement('style');
    style.id = id;
    style.textContent = css;
    (doc.head ?? doc.documentElement)?.appendChild(style);
}
