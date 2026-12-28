/**
 * @file src/app/background/dictionaryRuntime.ts
 * 文件职责：为后台划词与学习卡导出装配词典工作区能力。
 * 主要内容：等待现有配置水合，选择内置词典或静态导入的配方服务，并注入本机 Anki 导出（Chrome/Edge MV3 Service Worker 禁止运行时动态 `import()`）。
 * 模块边界：仅组合配置和 feature 端口，不解析文件、不实现查询协议、不创建并行存储。
 */
import {parseCustomHeaders} from '@/src/core/config/customHeaders';
import {config, configReady} from '@/src/services/config/store';
import {lookupWord} from '@/src/features/selection-translation/services/wordDictionary';
import {createDictionaryCardHandler} from '@/src/features/selection-translation/background/dictionaryCardHandler';
import {lookupDictionaryRecipe} from '@/src/features/selection-translation/dictionary/service';
import {sendDictionaryCardToAnki} from '@/src/features/selection-translation/dictionary/anki';
export async function lookupSelectionDictionary(word: string, targetLanguage?: string) {
    await configReady;
    const recipe = config.selectionDictionaryWorkspace?.recipes.find(item => item.id === config.selectionDictionaryRecipe);
    if (!recipe) return lookupWord(word, config.selectionDictionarySource, targetLanguage);
    const headers = config.customHeaders[`dictionary:${recipe.id}`];
    return lookupDictionaryRecipe(word, {...recipe, headers: headers ? (parseCustomHeaders(headers) ?? recipe.headers) : recipe.headers});
}
export function createDictionaryRuntimeHandler<T>() {
    return createDictionaryCardHandler<T>({ready: configReady, settings: () => config.selectionDictionaryWorkspace.anki, send: (card, settings) => sendDictionaryCardToAnki(card, settings)});
}
