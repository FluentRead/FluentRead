// Safari 容器仅负责系统扩展启用指引与实时状态展示，不读取扩展配置或重复全局首次引导。
let currentLanguage = 'en';
let currentPlatform = 'mac';

const messages = {
    en: {
        lang: 'en',
        name: 'FluentRead',
        subtitle: 'Translate in Safari',
        heading: 'Enable the Safari extension',
        statusChecking: 'Checking…',
        statusEnabled: 'Enabled in Safari',
        statusDisabled: 'Not enabled in Safari',
        statusUnregistered: 'Waiting for Safari',
        statusLocalPreview: 'Local preview · Unsigned',
        statusIosReady: 'Safari Extension',
        readyNote: 'Click FluentRead in the Safari toolbar on any webpage to start translating.',
        enable: 'Turn on FluentRead in Safari Extensions',
        access: 'Allow access to the websites you want to translate',
        use: 'Click FluentRead in the Safari toolbar to translate',
        devTitle: 'Allow unsigned extensions in Safari',
        devStep1: 'Safari → Settings → Advanced → Show web developer features',
        devStep2: 'Menu bar: Develop → Allow Unsigned Extensions',
        devPathHint: 'Tip: Move FluentRead.app into /Applications to avoid duplicate entries.',
        iosPath: 'Manual path: Settings → Apps → Safari → Extensions → FluentRead.',
        macPath: 'Manual path: Safari → Settings → Extensions → FluentRead.',
        button: 'Open Safari extension settings',
        buttonManageLink: 'Manage Safari extension settings',
        buttonOpenSafari: 'Open Safari',
        enabled: 'FluentRead is enabled. You can adjust website access in Safari.',
        disabled: 'FluentRead is currently turned off. Enable it in Safari Settings to begin.',
        unregistered: 'Safari has not activated this extension yet. Enable unsigned extensions in Develop first.',
        fallbackOpened: 'Safari opened. Complete the steps above, then enable FluentRead in Settings → Extensions.',
        failed: 'Settings could not be opened. Follow the manual path above.',
    },
    'zh-Hans': {
        lang: 'zh-Hans',
        name: '流畅阅读',
        subtitle: '在 Safari 中阅读与翻译',
        heading: '启用 Safari 扩展',
        statusChecking: '检测中…',
        statusEnabled: '已在 Safari 启用',
        statusDisabled: '待在 Safari 中启用',
        statusUnregistered: '等待 Safari 识别',
        statusLocalPreview: '本地预览 · 未签名',
        statusIosReady: 'Safari 扩展',
        readyNote: '在任意 Safari 网页点击工具栏「流畅阅读」图标即可开始翻译。',
        enable: '在 Safari 扩展设置中勾选「流畅阅读」',
        access: '按需允许需要翻译的网站访问权限',
        use: '点击 Safari 工具栏「流畅阅读」即可开始翻译',
        devTitle: '需先在 Safari 开启未签名扩展',
        devStep1: 'Safari → 设置 → 高级 → 显示网页开发者功能',
        devStep2: '菜单栏「开发」→ 勾选「允许未签名的扩展」',
        devPathHint: '提示：建议将 FluentRead.app 移至 /Applications。',
        iosPath: '手动打开：设置 → App → Safari浏览器 → 扩展 → 流畅阅读。',
        macPath: '手动打开：Safari → 设置 → 扩展 → 流畅阅读。',
        button: '打开 Safari 扩展设置',
        buttonManageLink: '管理 Safari 扩展设置',
        buttonOpenSafari: '打开 Safari',
        enabled: '流畅阅读已启用，可在 Safari 中调整网站访问权限。',
        disabled: '流畅阅读当前未启用，请在 Safari 扩展设置中勾选开启。',
        unregistered: 'Safari 尚未识别此扩展，请先在开发菜单勾选「允许未签名的扩展」。',
        fallbackOpened: '已打开 Safari，请按上方步骤开启后前往「设置 → 扩展」启用。',
        failed: '暂时无法打开设置，请按上方路径手动启用。',
    },
    'zh-Hant': {
        lang: 'zh-Hant',
        name: '流暢閱讀',
        subtitle: '在 Safari 中閱讀與翻譯',
        heading: '啟用 Safari 延伸功能',
        statusChecking: '檢查中…',
        statusEnabled: '已在 Safari 啟用',
        statusDisabled: '待於 Safari 中啟用',
        statusUnregistered: '等待 Safari 辨識',
        statusLocalPreview: '本機預覽 · 未簽署',
        statusIosReady: 'Safari 延伸功能',
        readyNote: '在任意 Safari 網頁點擊工具列「流暢閱讀」圖示即可開始翻譯。',
        enable: '在 Safari 延伸功能設定中勾選「流暢閱讀」',
        access: '按需允許需要翻譯的網站存取權限',
        use: '點擊 Safari 工具列「流暢閱讀」即可開始翻譯',
        devTitle: '需先於 Safari 允許未簽署延伸功能',
        devStep1: 'Safari → 設定 → 進階 → 顯示網頁開發者功能',
        devStep2: '選單列「開發」→ 勾選「允許未簽署的延伸功能」',
        devPathHint: '提示：建議將 FluentRead.app 移至 /Applications。',
        iosPath: '手動開啟：設定 → App → Safari → 延伸功能 → 流暢閱讀。',
        macPath: '手動開啟：Safari → 設定 → 延伸功能 → 流暢閱讀。',
        button: '開啟 Safari 延伸功能設定',
        buttonManageLink: '管理 Safari 延伸功能設定',
        buttonOpenSafari: '開啟 Safari',
        enabled: '流暢閱讀已啟用，可在 Safari 中調整網站存取權限。',
        disabled: '流暢閱讀目前未啟用，請在 Safari 延伸功能設定中勾選開啟。',
        unregistered: 'Safari 尚未辨識此延伸功能，請先於開發選單允許未簽署延伸功能。',
        fallbackOpened: '已開啟 Safari，請依上方步驟開啟後至「設定 → 延伸功能」啟用。',
        failed: '暫時無法開啟設定，請依照上方路徑手動啟用。',
    },
    ja: {
        lang: 'ja',
        name: 'FluentRead',
        subtitle: 'Safari で二言語翻訳',
        heading: 'Safari 機能拡張を有効にする',
        statusChecking: '確認中…',
        statusEnabled: 'Safari で有効',
        statusDisabled: 'Safari で未有効',
        statusUnregistered: 'Safari の認識待ち',
        statusLocalPreview: 'ローカルプレビュー',
        statusIosReady: 'Safari 機能拡張',
        readyNote: 'Safari のツールバーから FluentRead をクリックして翻訳を始められます。',
        enable: 'Safari 機能拡張で FluentRead をオンにする',
        access: '翻訳したい Web サイトへのアクセスを許可する',
        use: 'Safari ツールバーの FluentRead から翻訳を開始',
        devTitle: 'Safari で未署名の機能拡張を許可',
        devStep1: 'Safari → 設定 → 詳細 → Web デベロッパ用機能を表示',
        devStep2: 'メニューバー「開発」→「署名なしの機能拡張を許可」',
        devPathHint: 'ヒント：FluentRead.app を /Applications へ移動してください。',
        iosPath: '手動設定：設定 → アプリ → Safari → 機能拡張 → FluentRead。',
        macPath: '手動設定：Safari → 設定 → 機能拡張 → FluentRead。',
        button: 'Safari 機能拡張の設定を開く',
        buttonManageLink: 'Safari 機能拡張の設定を管理',
        buttonOpenSafari: 'Safari を開く',
        enabled: 'FluentRead は有効です。Safari で Web サイトごとの権限を調整できます。',
        disabled: 'FluentRead は現在オフです。Safari の設定で有効にしてください。',
        unregistered: 'Safari がまだ機能拡張を認識していません。開発メニューで許可してください。',
        fallbackOpened: 'Safari を開きました。上記手順の後、設定 → 機能拡張で有効にしてください。',
        failed: '設定を開けませんでした。上の手順に沿って手動で有効にしてください。',
    },
    ko: {
        lang: 'ko',
        name: 'FluentRead',
        subtitle: 'Safari에서 웹페이지 번역',
        heading: 'Safari 확장 프로그램 활성화',
        statusChecking: '확인 중…',
        statusEnabled: 'Safari에서 활성화됨',
        statusDisabled: 'Safari에서 비활성화됨',
        statusUnregistered: 'Safari 인식 대기 중',
        statusLocalPreview: '로컬 미리보기 · 미서명',
        statusIosReady: 'Safari 확장 프로그램',
        readyNote: 'Safari 도구 막대에서 FluentRead 아이콘을 클릭해 번역을 시작하세요.',
        enable: 'Safari 확장 프로그램에서 FluentRead 켜기',
        access: '번역할 웹사이트 접근 권한 허용하기',
        use: 'Safari 도구 막대에서 FluentRead를 선택해 번역 시작',
        devTitle: 'Safari에서 서명되지 않은 확장 허용',
        devStep1: 'Safari → 설정 → 고급 → 웹 개발자용 기능 보기',
        devStep2: '메뉴 막대「개발자용」→「서명되지 않은 확장 프로그램 허용」',
        devPathHint: '팁: FluentRead.app을 /Applications로 이동하세요.',
        iosPath: '수동 경로: 설정 → 앱 → Safari → 확장 프로그램 → FluentRead.',
        macPath: '수동 경로: Safari → 설정 → 확장 프로그램 → FluentRead.',
        button: 'Safari 확장 프로그램 설정 열기',
        buttonManageLink: 'Safari 확장 프로그램 설정 관리',
        buttonOpenSafari: 'Safari 열기',
        enabled: 'FluentRead가 활성화되었습니다. Safari에서 웹사이트 접근 권한을 조정할 수 있습니다.',
        disabled: 'FluentRead가 현재 꺼져 있습니다. Safari 설정에서 활성화하세요.',
        unregistered: 'Safari가 확장 프로그램을 인식하지 못했습니다. 개발자용 메뉴를 확인하세요.',
        fallbackOpened: 'Safari를 열었습니다. 위 단계 후 설정 → 확장 프로그램에서 활성화하세요.',
        failed: '설정을 열 수 없습니다. 위의 수동 경로를 따라 활성화하세요.',
    },
    es: {
        lang: 'es',
        name: 'FluentRead',
        subtitle: 'Traduce en Safari',
        heading: 'Activar la extensión de Safari',
        statusChecking: 'Comprobando…',
        statusEnabled: 'Activada en Safari',
        statusDisabled: 'Desactivada en Safari',
        statusUnregistered: 'Esperando a Safari',
        statusLocalPreview: 'Vista previa local',
        statusIosReady: 'Extensión de Safari',
        readyNote: 'Haz clic en FluentRead en la barra de Safari para empezar a traducir.',
        enable: 'Activa FluentRead en las extensiones de Safari',
        access: 'Permite el acceso a los sitios web que quieras traducir',
        use: 'Elige FluentRead en la barra de Safari para traducir',
        devTitle: 'Permitir extensiones sin firmar en Safari',
        devStep1: 'Safari → Ajustes → Avanzado → Mostrar funciones de desarrollo',
        devStep2: 'Barra de menús: Desarrollo → Permitir extensiones sin firmar',
        devPathHint: 'Consejo: mueve FluentRead.app a /Applications.',
        iosPath: 'Ruta manual: Ajustes → Apps → Safari → Extensiones → FluentRead.',
        macPath: 'Ruta manual: Safari → Ajustes → Extensiones → FluentRead.',
        button: 'Abrir ajustes de extensiones de Safari',
        buttonManageLink: 'Gestionar ajustes de extensiones',
        buttonOpenSafari: 'Abrir Safari',
        enabled: 'FluentRead está activada. Puedes ajustar el acceso a sitios web en Safari.',
        disabled: 'FluentRead está desactivada actualmente. Actívala en los ajustes de Safari.',
        unregistered: 'Safari aún no ha detectado esta extensión. Activa extensiones sin firmar en Desarrollo.',
        fallbackOpened: 'Safari abierto. Completa los pasos y activa FluentRead en Ajustes → Extensiones.',
        failed: 'No se pudieron abrir los ajustes. Sigue la ruta manual indicada arriba.',
    },
    fr: {
        lang: 'fr',
        name: 'FluentRead',
        subtitle: 'Traduire dans Safari',
        heading: 'Activer l’extension Safari',
        statusChecking: 'Vérification…',
        statusEnabled: 'Activée dans Safari',
        statusDisabled: 'Désactivée dans Safari',
        statusUnregistered: 'En attente de Safari',
        statusLocalPreview: 'Aperçu local non signé',
        statusIosReady: 'Extension Safari',
        readyNote: 'Cliquez sur FluentRead dans la barre d’outils Safari pour commencer à traduire.',
        enable: 'Activez FluentRead dans les extensions Safari',
        access: 'Autorisez l’accès aux sites web à traduire',
        use: 'Cliquez sur FluentRead dans la barre Safari pour traduire',
        devTitle: 'Autoriser les extensions non signées',
        devStep1: 'Safari → Réglages → Avancées → Afficher le menu Développement',
        devStep2: 'Barre des menus : Développement → Autoriser les extensions non signées',
        devPathHint: 'Astuce : déplacez FluentRead.app dans /Applications.',
        iosPath: 'Chemin manuel : Réglages → Apps → Safari → Extensions → FluentRead.',
        macPath: 'Chemin manuel : Safari → Réglages → Extensions → FluentRead.',
        button: 'Ouvrir les réglages des extensions Safari',
        buttonManageLink: 'Gérer les réglages d’extension Safari',
        buttonOpenSafari: 'Ouvrir Safari',
        enabled: 'FluentRead est activée. Vous pouvez ajuster l’accès aux sites web dans Safari.',
        disabled: 'FluentRead est actuellement désactivée. Activez-la dans les réglages de Safari.',
        unregistered: 'Safari n’a pas encore détecté l’extension. Activez les extensions non signées.',
        fallbackOpened: 'Safari ouvert. Suivez les étapes puis activez FluentRead dans Réglages → Extensions.',
        failed: 'Impossible d’ouvrir les réglages. Suivez le chemin manuel ci-dessus.',
    },
    ru: {
        lang: 'ru',
        name: 'FluentRead',
        subtitle: 'Перевод в Safari',
        heading: 'Включите расширение Safari',
        statusChecking: 'Проверка…',
        statusEnabled: 'Включено в Safari',
        statusDisabled: 'Выключено в Safari',
        statusUnregistered: 'Ожидание Safari',
        statusLocalPreview: 'Локальная сборка',
        statusIosReady: 'Расширение Safari',
        readyNote: 'Нажмите на значок FluentRead на панели Safari, чтобы начать перевод.',
        enable: 'Включите FluentRead в разделе «Расширения» Safari',
        access: 'Разрешите доступ к сайтам, которые хотите переводить',
        use: 'Нажмите FluentRead на панели Safari для перевода',
        devTitle: 'Разрешите неподписанные расширения',
        devStep1: 'Safari → Настройки → Дополнения → Функции веб-разработчика',
        devStep2: 'Меню «Разработка» → «Разрешить неподписанные расширения»',
        devPathHint: 'Совет: переместите FluentRead.app в /Applications.',
        iosPath: 'Вручную: Настройки → Приложения → Safari → Расширения → FluentRead.',
        macPath: 'Вручную: Safari → Настройки → Расширения → FluentRead.',
        button: 'Открыть настройки расширений Safari',
        buttonManageLink: 'Управление настройками Safari',
        buttonOpenSafari: 'Открыть Safari',
        enabled: 'Расширение FluentRead включено. Доступ к сайтам можно настроить в Safari.',
        disabled: 'Расширение FluentRead сейчас выключено. Включите его в настройках Safari.',
        unregistered: 'Safari еще не распознал расширение. Разрешите неподписанные расширения.',
        fallbackOpened: 'Safari открыт. Выполните шаги выше и включите FluentRead в Настройки → Расширения.',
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

function setText(id, text) {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
}

function setHidden(id, hidden) {
    const node = document.getElementById(id);
    if (node) node.hidden = Boolean(hidden);
}

function setAttr(node, name, value) {
    if (!node) return;
    if (typeof node.setAttribute === 'function') {
        if (value === null || value === undefined || value === false) {
            if (typeof node.removeAttribute === 'function') node.removeAttribute(name);
        } else {
            node.setAttribute(name, value === true ? '' : String(value));
        }
    }
}

function setClassName(node, className) {
    if (node) node.className = className;
}

function postControllerAction(action) {
    const handler = window?.webkit?.messageHandlers?.controller;
    if (handler && typeof handler.postMessage === 'function') {
        handler.postMessage(action);
    }
}

function resolveState(platform, enabled, options) {
    const explicit = options && typeof options.state === 'string' ? options.state : '';
    if (explicit) return explicit;
    if (platform === 'ios') return 'ios-guide';
    if (enabled === true) return 'enabled';
    if (enabled === false) return 'disabled';
    return 'checking';
}

function show(platform, language, canOpenSettings, enabled, version, options) {
    currentLanguage = resolveLocale(language);
    const copy = messages[currentLanguage];
    const resolvedPlatform = platform === 'ios' ? 'ios' : 'mac';
    currentPlatform = resolvedPlatform;
    const state = resolveState(resolvedPlatform, enabled, options);
    const signingMode = options && options.signingMode === 'local-unsigned' ? 'local-unsigned' : 'signed';
    const inHiddenPath = Boolean(options && options.inHiddenPath);
    const isEnabled = state === 'enabled' || enabled === true;
    const isLocalUnsigned = resolvedPlatform === 'mac' && signingMode === 'local-unsigned';
    const showLocalDevCard = isLocalUnsigned && state === 'unregistered';

    document.documentElement.lang = copy.lang;
    setAttr(document.documentElement, 'data-platform', resolvedPlatform);

    const headingTitle = document.querySelector('h1');
    if (headingTitle) headingTitle.textContent = copy.name;
    document.title = copy.name;

    const versionBadge = document.getElementById('app-version');
    if (versionBadge) {
        const cleanVersion = typeof version === 'string' ? version.trim() : '';
        versionBadge.textContent = cleanVersion ? `v${cleanVersion}` : '';
        versionBadge.hidden = !cleanVersion;
    }

    const copyMap = {
        subtitle: 'subtitle',
        heading: 'heading',
        'ready-note': 'readyNote',
        'step-enable': 'enable',
        'step-access': 'access',
        'step-use': 'use',
        'dev-tip-title': 'devTitle',
        'dev-tip-step-1': 'devStep1',
        'dev-tip-step-2': 'devStep2',
        'dev-tip-path': 'devPathHint',
    };
    for (const [id, key] of Object.entries(copyMap)) {
        setText(id, copy[key]);
    }

    // Single live status pill
    const pill = document.getElementById('status-pill');
    const pillState = showLocalDevCard ? 'local-preview' : state;
    setAttr(pill, 'data-state', pillState);
    const pillTextMap = {
        checking: copy.statusChecking,
        enabled: copy.statusEnabled,
        disabled: copy.statusDisabled,
        unregistered: copy.statusUnregistered,
        'local-preview': copy.statusLocalPreview,
        'ios-guide': copy.statusIosReady,
    };
    setText('status-pill-text', pillTextMap[pillState] || copy.statusChecking);

    // Exactly ONE contextual body section is visible at a time
    setHidden('ready-view', !isEnabled);
    setHidden('local-dev-tip', !showLocalDevCard);
    setHidden('dev-tip-path', !(showLocalDevCard && inHiddenPath));
    setHidden('setup-card', isEnabled || showLocalDevCard);

    // Actions: ONE primary button + optional quiet text link
    const safariBtn = document.getElementById('open-safari');
    const safariLabel = document.getElementById('open-safari-label');
    const settingsBtn = document.getElementById('open-settings');
    const settingsLabel = document.getElementById('open-settings-label');

    if (safariLabel) safariLabel.textContent = copy.buttonOpenSafari;

    if (resolvedPlatform === 'mac' && isEnabled) {
        if (safariBtn) {
            safariBtn.hidden = false;
            setClassName(safariBtn, 'btn btn-primary');
        }
        if (settingsLabel) settingsLabel.textContent = copy.buttonManageLink;
        if (settingsBtn) {
            settingsBtn.hidden = !canOpenSettings;
            setClassName(settingsBtn, 'btn btn-link');
        }
    } else {
        if (safariBtn) {
            safariBtn.hidden = !showLocalDevCard;
            setClassName(safariBtn, 'btn btn-link');
        }
        if (settingsLabel) {
            settingsLabel.textContent = copy.button;
        } else if (settingsBtn) {
            settingsBtn.textContent = copy.button;
        }
        if (settingsBtn) {
            settingsBtn.hidden = !canOpenSettings;
            setClassName(settingsBtn, 'btn btn-primary');
        }
    }

    // Manual path: visible on iOS (or macOS error fallback), hidden on macOS normal states
    const manualPath = document.getElementById('manual-path');
    if (manualPath) {
        manualPath.textContent = copy[resolvedPlatform === 'ios' ? 'iosPath' : 'macPath'];
        manualPath.hidden = resolvedPlatform === 'mac';
    }

    // Fixed-height reserved feedback slot (opacity 0 in normal states → zero layout shift on click)
    const statusNode = document.getElementById('status');
    if (statusNode) {
        setAttr(statusNode, 'data-visible', 'false');
        setAttr(statusNode, 'data-tone', false);
        if (state === 'enabled') {
            statusNode.textContent = copy.enabled;
        } else if (state === 'unregistered') {
            statusNode.textContent = copy.unregistered;
        } else if (state === 'disabled') {
            statusNode.textContent = copy.disabled;
        } else {
            statusNode.textContent = '';
        }
    }
}

function settingsFailed(openedSafari) {
    const copy = messages[currentLanguage];
    const statusNode = document.getElementById('status');
    if (statusNode) {
        statusNode.textContent = openedSafari ? copy.fallbackOpened : copy.failed;
        setAttr(statusNode, 'data-visible', 'true');
        setAttr(statusNode, 'data-tone', openedSafari ? 'info' : 'error');
    }
    if (currentPlatform === 'ios') {
        setHidden('manual-path', false);
    }
}

const openSettingsButton = document.getElementById('open-settings');
if (openSettingsButton && typeof openSettingsButton.addEventListener === 'function') {
    openSettingsButton.addEventListener('click', () => postControllerAction('open-settings'));
}

const openSafariButton = document.getElementById('open-safari');
if (openSafariButton && typeof openSafariButton.addEventListener === 'function') {
    openSafariButton.addEventListener('click', () => postControllerAction('open-safari'));
}
