/**
 * @file src/app/popup/startupFeedback.ts
 * 文件职责：在配置或界面模块加载缓慢及失败时提供可恢复的轻量启动反馈。
 * 主要内容：以内置八语短文案按浏览器语言（区分简繁体中文）展示等待、失败与手动重新打开入口，说明已保存设置仍保留；不展示异常内容，挂载完成或页面关闭后清理计时器和事件。
 * 模块边界：仅操作尚未挂载的扩展页占位，供 Popup 与 Options 入口复用；不读取或重置配置，不自动刷新或重试，不导入业务组件。
 */
type StartupLanguage = 'zh' | 'zh-TW' | 'en' | 'ja' | 'ko' | 'fr' | 'ru' | 'es';
const startupCopy: Record<StartupLanguage, {waiting: string; failed: string; preferences: string; reopen: string}> = {
  zh: {waiting: '正在读取设置…', failed: '暂时无法打开流畅阅读', preferences: '已保存的偏好会保留，可以重新打开后再试。', reopen: '重新打开'},
  'zh-TW': {waiting: '正在讀取設定…', failed: '暫時無法開啟流暢閱讀', preferences: '已儲存的偏好會保留，可以重新開啟後再試。', reopen: '重新開啟'},
  en: {waiting: 'Still loading your settings…', failed: 'Could not open FluentRead', preferences: 'Saved preferences are preserved. Reopen to try again.', reopen: 'Reopen'},
  ja: {waiting: '設定を読み込んでいます…', failed: 'FluentReadを開けませんでした', preferences: '保存した設定は保持されています。開き直して再試行してください。', reopen: '開き直す'},
  ko: {waiting: '설정을 불러오는 중…', failed: 'FluentRead를 열 수 없습니다', preferences: '저장한 설정은 유지됩니다. 다시 열어 시도하세요.', reopen: '다시 열기'},
  fr: {waiting: 'Chargement de vos paramètres…', failed: 'Impossible d’ouvrir FluentRead', preferences: 'Vos préférences sont conservées. Rouvrez pour réessayer.', reopen: 'Rouvrir'},
  ru: {waiting: 'Загружаем настройки…', failed: 'Не удалось открыть FluentRead', preferences: 'Сохранённые настройки не изменились. Откройте снова, чтобы повторить попытку.', reopen: 'Открыть снова'},
  es: {waiting: 'Cargando tu configuración…', failed: 'No se pudo abrir FluentRead', preferences: 'Tus preferencias se conservan. Vuelve a abrir para reintentarlo.', reopen: 'Volver a abrir'},
};
function resolveStartupLanguage(locale: string): StartupLanguage {
  const parts = locale.toLowerCase().split(/[-_]/u);
  const primary = parts[0];
  if (primary === 'zh') {
    if (parts.includes('hans')) return 'zh';
    if (parts.some((tag) => tag === 'hant' || tag === 'tw' || tag === 'hk' || tag === 'mo')) return 'zh-TW';
    return 'zh';
  }
  return Object.hasOwn(startupCopy, primary) ? primary as StartupLanguage : 'en';
}
const STARTUP_FEEDBACK_TIMEOUT_MS = 4_000;

function hasWarmupFailure(): boolean {
  return Boolean((globalThis as {__fluentReadPopupWarmupFailed?: boolean}).__fluentReadPopupWarmupFailed);
}

export function createPopupStartupFeedback(selector: string) {
  let disposed = false;
  const copy = startupCopy[resolveStartupLanguage(navigator.language)];
  function render(failed: boolean) {
    if (disposed) return;
    const root = document.querySelector(selector);
    if (!root) return;
    const section = document.createElement('section');
    section.className = 'popup-startup-recovery';
    section.setAttribute('role', 'status');
    section.style.display = 'flex';
    section.style.flexDirection = 'column';
    section.style.alignItems = 'center';
    section.style.justifyContent = 'center';
    section.style.textAlign = 'center';
    section.style.boxSizing = 'border-box';
    section.style.width = '100%';
    section.style.minHeight = 'min(100vh, max(320px, 60vh))';
    section.style.margin = '0 auto';
    section.style.padding = '24px';
    section.style.gap = '8px';
    const title = document.createElement('strong');title.textContent = failed ? copy.failed : copy.waiting;
    const detail = document.createElement('p');detail.textContent = copy.preferences;detail.style.margin = '0';
    const retry = document.createElement('button');retry.type = 'button';retry.textContent = copy.reopen;
    retry.style.marginTop = '8px';retry.style.padding = '6px 14px';retry.style.cursor = 'pointer';
    retry.addEventListener('click', () => {if (!disposed) location.reload();});
    section.append(title, detail, retry);root.replaceChildren(section);
  }
  const timer = setTimeout(() => render(hasWarmupFailure()), STARTUP_FEEDBACK_TIMEOUT_MS);
  function dispose() {disposed = true;clearTimeout(timer);window.removeEventListener('pagehide', dispose);}
  window.addEventListener('pagehide', dispose);
  return {fail: () => {clearTimeout(timer);render(true);}, dispose};
}
