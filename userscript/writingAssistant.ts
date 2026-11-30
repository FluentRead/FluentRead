/** 油猴没有扩展写作入口；保留内容运行时静态导入的空桩契约，不打包网页写作运行时。 */
import type {ContentScriptContext} from 'wxt/utils/content-script-context';

export async function mountWritingAssistant(_ctx: ContentScriptContext): Promise<void> {}
export function unmountWritingAssistant(): void {}
export function isWritingAssistantMounted(): boolean { return false; }
export function isWritingAssistantActiveOnGenericPage(): boolean { return false; }
export function releaseGenericWritingAssistant(): void {}
export async function openWritingAssistantForActiveEditor(_ctx: ContentScriptContext, _preferredTarget?: Element | null): Promise<boolean> { return false; }
export function mountWritingShortcut(_ctx: ContentScriptContext): () => void { return () => {}; }
