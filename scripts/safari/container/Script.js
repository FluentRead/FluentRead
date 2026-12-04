// Safari 容器只负责系统扩展启用指引，不读取扩展配置或重复全局首次引导。
let currentLanguage = 'en';
const messages = {
    en: {
        lang: 'en',
        name: 'FluentRead', subtitle: 'Translate in Safari', heading: 'Enable the Safari extension',
        enable: 'Turn on FluentRead in Safari Extensions.',
        access: 'Allow access to the websites you want to translate. You control this in Safari.',
        use: 'Return to a webpage in Safari and choose FluentRead from the page menu to translate.',
        iosPath: 'Manual path: Settings → Apps → Safari → Extensions → FluentRead.',
        macPath: 'Manual path: Safari → Settings → Extensions → FluentRead.',
        button: 'Open Safari extension settings',
        enabled: 'FluentRead is enabled. You can adjust website access in Safari.',
        disabled: 'FluentRead is currently turned off. Enable it in Safari Settings to begin.',
        failed: 'Settings could not be opened. Follow the manual path above.',
    },
    'zh-Hans': {
        lang: 'zh-Hans',
        name: '流畅阅读', subtitle: '在 Safari 中阅读与翻译', heading: '启用 Safari 扩展',
        enable: '在 Safari 扩展中启用「流畅阅读」。',
        access: '允许访问需要翻译的网站。你可以随时在 Safari 中调整权限。',
        use: '返回 Safari 网页，从页面菜单选择「流畅阅读」，即可开始翻译。',
        iosPath: '手动打开：设置 → App → Safari浏览器 → 扩展 → 流畅阅读。',
        macPath: '手动打开：Safari → 设置 → 扩展 → 流畅阅读。',
        button: '打开 Safari 扩展设置',
        enabled: '流畅阅读已启用，可在 Safari 中调整网站访问权限。',
        disabled: '流畅阅读当前未启用，请在 Safari 扩展设置中勾选开启。',
        failed: '暂时无法打开设置，请按上方路径手动启用。',
    },
    'zh-Hant': {
        lang: 'zh-Hant',
        name: '流暢閱讀', subtitle: '在 Safari 中閱讀與翻譯', heading: '啟用 Safari 延伸功能',
        enable: '在 Safari 延伸功能中啟用「流暢閱讀」。',
        access: '允許存取需要翻譯的網站。你可以隨時在 Safari 中調整權限。',
        use: '返回 Safari 網頁，從頁面選單選擇「流暢閱讀」，即可開始翻譯。',
        iosPath: '手動開啟：設定 → App → Safari → 延伸功能 → 流暢閱讀。',
        macPath: '手動開啟：Safari → 設定 → 延伸功能 → 流暢閱讀。',
        button: '開啟 Safari 延伸功能設定',
        enabled: '流暢閱讀已啟用，可在 Safari 中調整網站存取權限。',
        disabled: '流暢閱讀目前未啟用，請在 Safari 延伸功能設定中勾選開啟。',
        failed: '暫時無法開啟設定，請依照上方路徑手動啟用。',
    },
    ja: {
        lang: 'ja',
        name: 'FluentRead', subtitle: 'Safari で二言語翻訳', heading: 'Safari 機能拡張を有効にする',
        enable: 'Safari 機能拡張で FluentRead をオンにします。',
        access: '翻訳したい Web サイトへのアクセスを許可します。権限はいつでも Safari で変更できます。',
        use: 'Safari の Web ページに戻り、ページメニューから FluentRead を選んで翻訳を始めましょう。',
        iosPath: '手動設定：設定 → アプリ → Safari → 機能拡張 → FluentRead。',
        macPath: '手動設定：Safari → 設定 → 機能拡張 → FluentRead。',
        button: 'Safari 機能拡張の設定を開く',
        enabled: 'FluentRead は有効です。Safari で Web サイトごとの権限を調整できます。',
        disabled: 'FluentRead は現在オフです。Safari の設定で有効にしてください。',
        failed: '設定を開けませんでした。上の手順に沿って手動で有効にしてください。',
    },
    ko: {
        lang: 'ko',
        name: 'FluentRead', subtitle: 'Safari에서 웹페이지 번역', heading: 'Safari 확장 프로그램 활성화',
        enable: 'Safari 확장 프로그램에서 FluentRead를 켭니다.',
        access: '번역할 웹사이트의 접근 권한을 허용하세요. 권한은 Safari에서 언제든 변경할 수 있습니다.',
        use: 'Safari 웹페이지로 돌아가 페이지 메뉴에서 FluentRead를 선택해 번역을 시작하세요.',
        iosPath: '수동 경로: 설정 → 앱 → Safari → 확장 프로그램 → FluentRead.',
        macPath: '수동 경로: Safari → 설정 → 확장 프로그램 → FluentRead.',
        button: 'Safari 확장 프로그램 설정 열기',
        enabled: 'FluentRead가 활성화되었습니다. Safari에서 웹사이트 접근 권한을 조정할 수 있습니다.',
        disabled: 'FluentRead가 현재 꺼져 있습니다. Safari 설정에서 활성화하세요.',
        failed: '설정을 열 수 없습니다. 위의 수동 경로를 따라 활성화하세요.',
    },
    es: {
        lang: 'es',
        name: 'FluentRead', subtitle: 'Traduce en Safari', heading: 'Activar la extensión de Safari',
        enable: 'Activa FluentRead en las extensiones de Safari.',
        access: 'Permite el acceso a los sitios web que quieras traducir. Puedes cambiarlo en Safari en cualquier momento.',
        use: 'Vuelve a una página en Safari y elige FluentRead en el menú de la página para traducir.',
        iosPath: 'Ruta manual: Ajustes → Apps → Safari → Extensiones → FluentRead.',
        macPath: 'Ruta manual: Safari → Ajustes → Extensiones → FluentRead.',
        button: 'Abrir ajustes de extensiones de Safari',
        enabled: 'FluentRead está activada. Puedes ajustar el acceso a sitios web en Safari.',
        disabled: 'FluentRead está desactivada actualmente. Actívala en los ajustes de Safari.',
        failed: 'No se pudieron abrir los ajustes. Sigue la ruta manual indicada arriba.',
    },
    fr: {
        lang: 'fr',
        name: 'FluentRead', subtitle: 'Traduire dans Safari', heading: 'Activer l’extension Safari',
        enable: 'Activez FluentRead dans les extensions Safari.',
        access: 'Autorisez l’accès aux sites web que vous souhaitez traduire. Vous pouvez le modifier à tout moment dans Safari.',
        use: 'Revenez sur une page web dans Safari et choisissez FluentRead dans le menu de la page pour traduire.',
        iosPath: 'Chemin manuel : Réglages → Apps → Safari → Extensions → FluentRead.',
        macPath: 'Chemin manuel : Safari → Réglages → Extensions → FluentRead.',
        button: 'Ouvrir les réglages des extensions Safari',
        enabled: 'FluentRead est activée. Vous pouvez ajuster l’accès aux sites web dans Safari.',
        disabled: 'FluentRead est actuellement désactivée. Activez-la dans les réglages de Safari.',
        failed: 'Impossible d’ouvrir les réglages. Suivez le chemin manuel ci-dessus.',
    },
    ru: {
        lang: 'ru',
        name: 'FluentRead', subtitle: 'Перевод в Safari', heading: 'Включите расширение Safari',
        enable: 'Включите FluentRead в разделе «Расширения» Safari.',
        access: 'Разрешите доступ к сайтам, которые хотите переводить. Доступ можно изменить в Safari в любое время.',
        use: 'Вернитесь на веб-страницу в Safari и выберите FluentRead в меню страницы, чтобы начать перевод.',
        iosPath: 'Вручную: Настройки → Приложения → Safari → Расширения → FluentRead.',
        macPath: 'Вручную: Safari → Настройки → Расширения → FluentRead.',
        button: 'Открыть настройки расширений Safari',
        enabled: 'Расширение FluentRead включено. Доступ к сайтам можно настроить в Safari.',
        disabled: 'Расширение FluentRead сейчас выключено. Включите его в настройках Safari.',
        failed: 'Не удалось открыть настройки. Выполните шаги вручную по пути выше.',
    },
};

function resolveLocale(language) {
    const normalized = String(language || 'en').trim().toLowerCase().replaceAll('_', '-');
    if (normalized.startsWith('zh')) {
        if (normalized.includes('hant') || normalized.includes('-tw') || normalized.includes('-hk') || normalized.includes('-mo')) {
            return 'zh-Hant';
        }
        return 'zh-Hans';
    }
    const prefix = normalized.split('-')[0];
    return Object.prototype.hasOwnProperty.call(messages, prefix) ? prefix : 'en';
}

function show(platform, language, canOpenSettings, enabled, version) {
    currentLanguage = resolveLocale(language);
    const copy = messages[currentLanguage];
    document.documentElement.lang = copy.lang;
    document.querySelector('h1').textContent = copy.name;
    document.title = copy.name;
    const versionBadge = document.getElementById('app-version');
    if (versionBadge) {
        const cleanVersion = typeof version === 'string' ? version.trim() : '';
        versionBadge.textContent = cleanVersion ? `v${cleanVersion}` : '';
        versionBadge.hidden = !cleanVersion;
    }
    for (const [id, key] of Object.entries({subtitle: 'subtitle', heading: 'heading', 'step-enable': 'enable', 'step-access': 'access', 'step-use': 'use'})) {
        document.getElementById(id).textContent = copy[key];
    }
    document.getElementById('manual-path').textContent = copy[platform === 'ios' ? 'iosPath' : 'macPath'];
    const button = document.getElementById('open-settings');
    button.textContent = copy.button;
    button.hidden = !canOpenSettings;
    document.getElementById('status').textContent = enabled === true
        ? copy.enabled
        : enabled === false
            ? copy.disabled
            : '';
}
function settingsFailed() {
    document.getElementById('status').textContent = messages[currentLanguage].failed;
}
document.getElementById('open-settings').addEventListener('click', () => {
    window.webkit.messageHandlers.controller.postMessage('open-settings');
});
