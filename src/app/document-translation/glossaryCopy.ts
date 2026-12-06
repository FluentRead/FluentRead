/**
 * @file src/app/document-translation/glossaryCopy.ts
 * 文件职责：定义文档工作台术语候选界面专用的八语静态文案。
 * 主要内容：明确提取、人工复核、术语库语言范围、保存和定向重译状态，按共享界面语言归一化规则覆盖全部八种界面语言，未知语言回退简体中文。
 * 模块边界：仅由工作台加载，不进入网页翻译或 userscript 的共享语言包。
 */
import {normalizeUiLanguage} from '@/src/core/i18n/language';
import type {UiLanguage} from '@/src/core/i18n/types';

export interface DocumentGlossaryCopy {
    readonly title: string;
    readonly back: string;
    readonly extract: string;
    readonly empty: string;
    readonly suggesting: string;
    readonly suggestionUnavailable: string;
    readonly destination: string;
    readonly newLibrary: string;
    readonly libraryName: string;
    readonly anyLanguage: string;
    readonly target: string;
    readonly apply: string;
    readonly enableAndApply: string;
    readonly effects: string;
    readonly settingsChanged: string;
    readonly changedAfterSave: string;
    readonly library: string;
    readonly capacity: string;
    readonly entry: string;
    readonly saveFailed: string;
    readonly retry: string;
    readonly saved: string;
}

const messages: Readonly<Record<UiLanguage, DocumentGlossaryCopy>> = {
    'zh-CN': {
        title: '术语候选',
        back: '返回设置',
        extract: '提取术语候选',
        empty: '没有发现有明确定义的英文缩写或重复专名。',
        suggesting: '正在生成建议译法…',
        suggestionUnavailable: '建议译法暂不可用，可以手动填写。',
        destination: '加入术语库',
        newLibrary: '新建语言术语库',
        libraryName: '文档术语',
        anyLanguage: '任意',
        target: '建议译法',
        apply: '确认加入并重译相关段落',
        enableAndApply: '启用术语库并重译相关段落',
        effects: '成功重译会替换命中段落的译文和校订。',
        settingsChanged: '请先按当前语言和翻译设置更新译文，再应用新术语。',
        changedAfterSave: '词条已保存。翻译设置已变化，请核对后再翻译。',
        library: '该术语库的范围已变化，请重新选择。',
        capacity: '术语库容量已满，请选择另一个术语库或先清理现有词条。',
        entry: '请检查选中词条的译法，并移除重复词条。',
        saveFailed: '未能保存词条。请重新检查术语库后重试。',
        retry: '继续术语重译',
        saved: '术语已保存。',
    },
    'zh-TW': {
        title: '術語候選',
        back: '返回設定',
        extract: '擷取術語候選',
        empty: '沒有發現有明確定義的英文縮寫或重複專名。',
        suggesting: '正在產生建議譯法…',
        suggestionUnavailable: '建議譯法暫不可用，可以手動填寫。',
        destination: '加入術語庫',
        newLibrary: '新建語言術語庫',
        libraryName: '文件術語',
        anyLanguage: '任意',
        target: '建議譯法',
        apply: '確認加入並重譯相關段落',
        enableAndApply: '啟用術語庫並重譯相關段落',
        effects: '成功重譯會取代命中段落的譯文和校訂。',
        settingsChanged: '請先依目前語言與翻譯設定更新譯文，再套用新術語。',
        changedAfterSave: '詞條已儲存。翻譯設定已變更，請核對後再翻譯。',
        library: '此術語庫的範圍已變更，請重新選擇。',
        capacity: '術語庫容量已滿，請選擇其他術語庫或先清理現有詞條。',
        entry: '請檢查所選詞條的譯法，並移除重複詞條。',
        saveFailed: '未能儲存詞條。請重新檢查術語庫後重試。',
        retry: '繼續術語重譯',
        saved: '術語已儲存。',
    },
    'en-US': {
        title: 'Glossary candidates',
        back: 'Back to settings',
        extract: 'Find glossary candidates',
        empty: 'No defined English abbreviations or recurring proper names were found.',
        suggesting: 'Suggesting translations…',
        suggestionUnavailable: 'Suggestions are unavailable. You can enter translations manually.',
        destination: 'Glossary to update',
        newLibrary: 'Create a language glossary',
        libraryName: 'Document terms',
        anyLanguage: 'Any',
        target: 'Suggested translation',
        apply: 'Add terms and retranslate matching paragraphs',
        enableAndApply: 'Enable glossaries and retranslate matching paragraphs',
        effects: 'A successful retranslation replaces the translation and edits in matching paragraphs.',
        settingsChanged: 'Update this translation with the current language and service settings before applying new terms.',
        changedAfterSave: 'Terms were saved. Review the updated translation settings before translating.',
        library: 'The glossary scope has changed. Choose a glossary again.',
        capacity: 'The glossary limit was reached. Choose another glossary or remove existing entries.',
        entry: 'Check the selected translations and remove duplicate terms.',
        saveFailed: 'The terms could not be saved. Check the glossary and retry.',
        retry: 'Resume glossary retranslation',
        saved: 'Terms saved.',
    },
    'ja-JP': {
        title: '用語候補',
        back: '設定に戻る',
        extract: '用語候補を抽出',
        empty: '明確に定義された英語略語や反復する固有名詞は見つかりませんでした。',
        suggesting: '訳語案を生成中…',
        suggestionUnavailable: '訳語案を取得できませんでした。手動で入力できます。',
        destination: '追加先の用語集',
        newLibrary: '新しい言語用語集を作成',
        libraryName: 'ドキュメント用語',
        anyLanguage: '任意',
        target: '訳語案',
        apply: '追加して該当段落を再翻訳',
        enableAndApply: '用語集を有効にして該当段落を再翻訳',
        effects: '再翻訳に成功すると、該当段落の訳文と修正内容が置き換わります。',
        settingsChanged: '新しい用語を適用する前に、現在の言語と翻訳設定で訳文を更新してください。',
        changedAfterSave: '用語を保存しました。翻訳設定が変更されているため、確認してから翻訳してください。',
        library: 'この用語集の適用範囲が変更されました。もう一度選択してください。',
        capacity: '用語集の上限に達しています。別の用語集を選ぶか、既存の用語を整理してください。',
        entry: '選択した用語の訳語を確認し、重複する項目を取り除いてください。',
        saveFailed: '用語を保存できませんでした。用語集を確認して再試行してください。',
        retry: '用語の再翻訳を再開',
        saved: '用語を保存しました。',
    },
    'ko-KR': {
        title: '용어 후보',
        back: '설정으로 돌아가기',
        extract: '용어 후보 추출',
        empty: '명확히 정의된 영어 약어나 반복되는 고유명사를 찾지 못했습니다.',
        suggesting: '추천 번역 생성 중…',
        suggestionUnavailable: '추천 번역을 사용할 수 없습니다. 직접 입력할 수 있습니다.',
        destination: '추가할 용어집',
        newLibrary: '새 언어 용어집 만들기',
        libraryName: '문서 용어',
        anyLanguage: '전체',
        target: '추천 번역',
        apply: '추가 후 해당 문단 다시 번역',
        enableAndApply: '용어집 켜고 해당 문단 다시 번역',
        effects: '다시 번역하면 일치하는 문단의 번역문과 수정 내용이 교체됩니다.',
        settingsChanged: '새 용어를 적용하기 전에 현재 언어와 번역 설정으로 번역문을 업데이트하세요.',
        changedAfterSave: '용어가 저장되었습니다. 번역 설정이 변경되었으니 확인 후 번역하세요.',
        library: '용어집 적용 범위가 변경되었습니다. 다시 선택해 주세요.',
        capacity: '용어집 용량이 가득 찼습니다. 다른 용어집을 선택하거나 기존 항목을 정리하세요.',
        entry: '선택한 항목의 번역을 확인하고 중복 항목을 제거해 주세요.',
        saveFailed: '용어를 저장하지 못했습니다. 용어집을 확인한 뒤 다시 시도하세요.',
        retry: '용어 재번역 계속',
        saved: '용어가 저장되었습니다.',
    },
    'fr-FR': {
        title: 'Candidats de glossaire',
        back: 'Retour aux réglages',
        extract: 'Extraire des candidats',
        empty: 'Aucune abréviation anglaise définie ni aucun nom propre récurrent n’a été trouvé.',
        suggesting: 'Suggestion de traductions…',
        suggestionUnavailable: 'Les suggestions sont indisponibles. Vous pouvez saisir les traductions manuellement.',
        destination: 'Glossaire à mettre à jour',
        newLibrary: 'Créer un glossaire de langue',
        libraryName: 'Termes du document',
        anyLanguage: 'Toutes',
        target: 'Traduction suggérée',
        apply: 'Ajouter et retraduire les paragraphes concernés',
        enableAndApply: 'Activer le glossaire et retraduire les paragraphes concernés',
        effects: 'Une retraduction réussie remplace la traduction et les corrections des paragraphes concernés.',
        settingsChanged: 'Mettez d’abord à jour cette traduction avec les paramètres actuels avant d’appliquer de nouveaux termes.',
        changedAfterSave: 'Les termes ont été enregistrés. Vérifiez les réglages de traduction mis à jour avant de traduire.',
        library: 'La portée de ce glossaire a changé. Sélectionnez à nouveau un glossaire.',
        capacity: 'La limite du glossaire est atteinte. Choisissez un autre glossaire ou supprimez des entrées existantes.',
        entry: 'Vérifiez les traductions sélectionnées et supprimez les doublons.',
        saveFailed: 'Impossible d’enregistrer les termes. Vérifiez le glossaire et réessayez.',
        retry: 'Reprendre la retraduction des termes',
        saved: 'Termes enregistrés.',
    },
    'es-ES': {
        title: 'Candidatos de glosario',
        back: 'Volver a ajustes',
        extract: 'Buscar candidatos de glosario',
        empty: 'No se encontraron siglas inglesas definidas ni nombres propios recurrentes.',
        suggesting: 'Sugiriendo traducciones…',
        suggestionUnavailable: 'Las sugerencias no están disponibles. Puedes escribir las traducciones manualmente.',
        destination: 'Glosario a actualizar',
        newLibrary: 'Crear glosario de idioma',
        libraryName: 'Términos del documento',
        anyLanguage: 'Cualquiera',
        target: 'Traducción sugerida',
        apply: 'Añadir y retraducir párrafos coincidentes',
        enableAndApply: 'Activar glosarios y retraducir párrafos coincidentes',
        effects: 'Una retraducción correcta reemplaza la traducción y las correcciones de los párrafos coincidentes.',
        settingsChanged: 'Actualiza esta traducción con los ajustes actuales de idioma y servicio antes de aplicar nuevos términos.',
        changedAfterSave: 'Los términos se guardaron. Revisa los ajustes de traducción actualizados antes de traducir.',
        library: 'El alcance del glosario ha cambiado. Vuelve a elegir un glosario.',
        capacity: 'Se alcanzó el límite del glosario. Elige otro glosario o elimina entradas existentes.',
        entry: 'Revisa las traducciones seleccionadas y elimina los términos duplicados.',
        saveFailed: 'No se pudieron guardar los términos. Revisa el glosario e inténtalo de nuevo.',
        retry: 'Reanudar retraducción de términos',
        saved: 'Términos guardados.',
    },
    'ru-RU': {
        title: 'Кандидаты в глоссарий',
        back: 'Назад к настройкам',
        extract: 'Найти кандидатов в глоссарий',
        empty: 'Определённые английские аббревиатуры или повторяющиеся имена собственные не найдены.',
        suggesting: 'Подбор вариантов перевода…',
        suggestionUnavailable: 'Подсказки недоступны. Вы можете ввести перевод вручную.',
        destination: 'Глоссарий для обновления',
        newLibrary: 'Создать языковой глоссарий',
        libraryName: 'Термины документа',
        anyLanguage: 'Любой',
        target: 'Предложенный перевод',
        apply: 'Добавить и перевести совпавшие абзацы заново',
        enableAndApply: 'Включить глоссарий и перевести совпавшие абзацы заново',
        effects: 'Успешный повторный перевод заменит перевод и правки в совпавших абзацах.',
        settingsChanged: 'Сначала обновите перевод с текущими настройками языка и сервиса, затем примените новые термины.',
        changedAfterSave: 'Термины сохранены. Проверьте обновлённые настройки перевода перед запуском.',
        library: 'Область действия глоссария изменилась. Выберите глоссарий снова.',
        capacity: 'Достигнут предел глоссария. Выберите другой глоссарий или удалите лишние записи.',
        entry: 'Проверьте выбранные переводы и удалите повторяющиеся термины.',
        saveFailed: 'Не удалось сохранить термины. Проверьте глоссарий и повторите попытку.',
        retry: 'Продолжить перевод по глоссарию',
        saved: 'Термины сохранены.',
    },
};

export function getDocumentGlossaryCopy(language: string): DocumentGlossaryCopy {
    return messages[normalizeUiLanguage(language)];
}
