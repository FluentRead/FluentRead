/**
 * @file src/features/selection-translation/dictionary/anki.ts
 * 文件职责：将用户主动提交的双面学习卡发送到本机 AnkiConnect，支持预检去重、覆写更新、GUI 跳转与安全模板渲染。
 * 主要内容：限定回环服务和字段长度，转义卡片 HTML，支持 canAddNotesWithErrorDetail 预检、collection/deck/deck-root 去重范围、prevent/new/overwrite 策略、保留高亮标记覆写、guiBrowse 定位笔记与模板字段渲染。
 * 模块边界：复用统一 HTTP 端口，不保存凭据、不自动创建牌组、不读取词书或页面内容。
 */
import {normalizeDictionaryWorkspace, type DictionaryWorkspace} from '@/src/core/config/dictionaryWorkspace';
import {createRuntimeAbortContext, runtimeFetch} from '@/src/platform/http/runtime';
import {escapeAnkiHtml, renderAnkiFields, type AnkiTemplateContext} from './ankiTemplate';
import {readDictionaryJson} from './service';

export type AnkiDuplicateScope = 'collection' | 'deck' | 'deck-root';
export type AnkiDuplicateBehavior = 'prevent' | 'new' | 'overwrite';

export interface AnkiNoteDuplicateScopeOptions {
    deckName?: string;
    checkChildren?: boolean;
    checkAllModels?: boolean;
}

export interface AnkiNoteOptions {
    allowDuplicate: boolean;
    duplicateScope?: 'collection' | 'deck';
    duplicateScopeOptions?: AnkiNoteDuplicateScopeOptions;
}

export interface AnkiNotePayload {
    deckName: string;
    modelName: string;
    fields: Record<string, string>;
    options: AnkiNoteOptions;
    tags: string[];
}

export interface AnkiCanAddDetail {
    canAdd: boolean;
    error: string | null;
}

export interface AnkiNoteInfoField {
    value: string;
    order: number;
}

export interface AnkiNoteInfo {
    noteId: number;
    fields: Record<string, AnkiNoteInfoField>;
}

export interface AnkiSendOptions {
    duplicateBehavior?: AnkiDuplicateBehavior;
    duplicateScope?: AnkiDuplicateScope;
    fieldTemplates?: Record<string, string>;
    templateContext?: AnkiTemplateContext;
    preserveHighlights?: boolean;
    tags?: string[];
    preFlight?: boolean;
}

export interface AnkiSendResult {
    noteId: number | null;
    status: 'added' | 'updated' | 'duplicate';
    duplicateNoteIds: number[];
    error: string | null;
}

const ANKI_MAX_FIELD_LENGTH = 65536;
const ANKI_TIMEOUT_MS = 5000;
const HIGHLIGHT_MARK_RE = /<mark\b[^>]*>([\s\S]*?)<\/mark>/gi;

function validateAnkiSettings(settings: DictionaryWorkspace['anki']): DictionaryWorkspace['anki'] {
    const normalized = normalizeDictionaryWorkspace({anki: settings}).anki;
    if (normalized.url !== new URL(settings.url).href) {
        throw new Error('Invalid Anki card or endpoint');
    }
    return normalized;
}

async function invokeAnkiConnect<T>(
    url: string,
    action: string,
    params: Record<string, unknown>,
): Promise<T> {
    const abort = createRuntimeAbortContext(ANKI_TIMEOUT_MS);
    try {
        const response = await runtimeFetch(url, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            credentials: 'omit',
            redirect: 'error',
            signal: abort.signal,
            body: JSON.stringify({action, version: 6, params}),
        });
        const payload = await readDictionaryJson(response, ANKI_MAX_FIELD_LENGTH) as {result?: unknown; error?: unknown};
        if (!payload || payload.error) {
            throw new Error(typeof payload?.error === 'string' ? `AnkiConnect error: ${payload.error}` : 'AnkiConnect did not confirm the card');
        }
        return payload.result as T;
    } finally {
        abort.cleanup();
    }
}

export function getAnkiRootDeckName(deckName: string): string {
    const separatorIndex = deckName.indexOf('::');
    return separatorIndex === -1 ? deckName : deckName.slice(0, separatorIndex);
}

function escapeAnkiQueryValue(value: string): string {
    return value.replaceAll('"', '');
}

export function buildAnkiDuplicateQuery(
    note: Pick<AnkiNotePayload, 'deckName' | 'fields'>,
    duplicateScope: AnkiDuplicateScope = 'collection',
): string {
    const fieldEntries = Object.entries(note.fields);
    if (fieldEntries.length === 0) return '';
    const [firstFieldName, firstFieldValue] = fieldEntries[0];
    const fieldPart = `"${firstFieldName.toLowerCase()}:${escapeAnkiQueryValue(firstFieldValue)}"`;
    if (duplicateScope === 'deck') {
        return `"deck:${escapeAnkiQueryValue(note.deckName)}" ${fieldPart}`;
    }
    if (duplicateScope === 'deck-root') {
        return `"deck:${escapeAnkiQueryValue(getAnkiRootDeckName(note.deckName))}" ${fieldPart}`;
    }
    return fieldPart;
}

export function buildAnkiNoteOptions(
    deckName: string,
    duplicateBehavior: AnkiDuplicateBehavior,
    duplicateScope: AnkiDuplicateScope,
): AnkiNoteOptions {
    const allowDuplicate = duplicateBehavior === 'new';
    if (duplicateScope === 'deck') {
        return {
            allowDuplicate,
            duplicateScope: 'deck',
            duplicateScopeOptions: {deckName, checkChildren: false},
        };
    }
    if (duplicateScope === 'deck-root') {
        return {
            allowDuplicate,
            duplicateScope: 'deck',
            duplicateScopeOptions: {deckName: getAnkiRootDeckName(deckName), checkChildren: true},
        };
    }
    return {
        allowDuplicate,
        duplicateScope: 'collection',
    };
}

export function buildAnkiNoteFields(
    card: {front: string; back: string},
    settings: DictionaryWorkspace['anki'],
    options?: Pick<AnkiSendOptions, 'fieldTemplates' | 'templateContext'>,
): Record<string, string> {
    if (options?.fieldTemplates && Object.keys(options.fieldTemplates).length > 0) {
        const context: AnkiTemplateContext = {
            word: card.front,
            definition: card.back,
            ...options.templateContext,
        };
        return renderAnkiFields(options.fieldTemplates, context);
    }
    return {
        [settings.frontField]: escapeAnkiHtml(card.front),
        [settings.backField]: escapeAnkiHtml(card.back),
    };
}

export function mergePreservedHighlights(existingHtml: string, nextHtml: string): string {
    let merged = nextHtml;
    for (const match of existingHtml.matchAll(HIGHLIGHT_MARK_RE)) {
        const fullTag = match[0];
        const innerText = match[1];
        if (!innerText || merged.includes(fullTag) || !merged.includes(innerText)) continue;
        merged = merged.replace(innerText, fullTag);
    }
    return merged;
}

export async function checkCanAddAnkiNotes(
    notes: AnkiNotePayload[],
    settings: DictionaryWorkspace['anki'],
): Promise<AnkiCanAddDetail[]> {
    const normalized = validateAnkiSettings(settings);
    const result = await invokeAnkiConnect<unknown>(normalized.url, 'canAddNotesWithErrorDetail', {notes});
    if (!Array.isArray(result) || result.length !== notes.length) {
        throw new Error('Unexpected AnkiConnect canAddNotesWithErrorDetail response');
    }
    return result.map((entry) => {
        if (!entry || typeof entry !== 'object' || typeof (entry as {canAdd?: unknown}).canAdd !== 'boolean') {
            throw new Error('Unexpected AnkiConnect canAddNotesWithErrorDetail entry');
        }
        const raw = entry as {canAdd: boolean; error?: unknown};
        return {
            canAdd: raw.canAdd,
            error: typeof raw.error === 'string' ? raw.error : null,
        };
    });
}

export async function findAnkiNotes(
    query: string,
    settings: DictionaryWorkspace['anki'],
): Promise<number[]> {
    const normalized = validateAnkiSettings(settings);
    if (!query.trim()) return [];
    const result = await invokeAnkiConnect<unknown>(normalized.url, 'findNotes', {query});
    if (!Array.isArray(result) || result.some((item) => typeof item !== 'number')) {
        throw new Error('Unexpected AnkiConnect findNotes response');
    }
    return result;
}

export async function getAnkiNotesInfo(
    noteIds: number[],
    settings: DictionaryWorkspace['anki'],
): Promise<AnkiNoteInfo[]> {
    const normalized = validateAnkiSettings(settings);
    if (noteIds.length === 0) return [];
    const result = await invokeAnkiConnect<unknown>(normalized.url, 'notesInfo', {notes: noteIds});
    if (!Array.isArray(result)) {
        throw new Error('Unexpected AnkiConnect notesInfo response');
    }
    return result.filter((item): item is AnkiNoteInfo => Boolean(
        item && typeof item === 'object' && typeof (item as {noteId?: unknown}).noteId === 'number'
        && (item as {fields?: unknown}).fields && typeof (item as {fields?: unknown}).fields === 'object',
    ));
}

export async function updateAnkiNoteFields(
    noteId: number,
    fields: Record<string, string>,
    settings: DictionaryWorkspace['anki'],
): Promise<void> {
    const normalized = validateAnkiSettings(settings);
    if (!Number.isSafeInteger(noteId) || noteId <= 0) {
        throw new Error('Invalid Anki note ID');
    }
    await invokeAnkiConnect<null>(normalized.url, 'updateNoteFields', {note: {id: noteId, fields}});
}

export async function openNoteInAnkiGui(
    noteId: number,
    settings: DictionaryWorkspace['anki'],
): Promise<number[]> {
    const normalized = validateAnkiSettings(settings);
    if (!Number.isSafeInteger(noteId) || noteId <= 0) {
        throw new Error('Invalid Anki note ID');
    }
    const result = await invokeAnkiConnect<unknown>(normalized.url, 'guiBrowse', {query: `nid:${noteId}`});
    if (!Array.isArray(result) || result.some((item) => typeof item !== 'number')) {
        throw new Error('Unexpected AnkiConnect guiBrowse response');
    }
    return result;
}

export async function sendAnkiCardWithOptions(
    card: {front: string; back: string},
    settings: DictionaryWorkspace['anki'],
    options: AnkiSendOptions = {},
): Promise<AnkiSendResult> {
    const normalized = validateAnkiSettings(settings);
    if (!card.front.trim() || !card.back.trim() || card.front.length > ANKI_MAX_FIELD_LENGTH || card.back.length > ANKI_MAX_FIELD_LENGTH) {
        throw new Error('Invalid Anki card or endpoint');
    }

    const duplicateBehavior: AnkiDuplicateBehavior = options.duplicateBehavior ?? 'prevent';
    const duplicateScope: AnkiDuplicateScope = options.duplicateScope ?? 'collection';
    const fields = buildAnkiNoteFields(card, normalized, options);
    const note: AnkiNotePayload = {
        deckName: normalized.deck,
        modelName: normalized.model,
        fields,
        options: buildAnkiNoteOptions(normalized.deck, duplicateBehavior, duplicateScope),
        tags: options.tags ?? ['FluentRead'],
    };

    const shouldPreFlight = options.preFlight ?? duplicateBehavior !== 'new';
    if (shouldPreFlight) {
        const [detail] = await checkCanAddAnkiNotes([note], normalized);
        if (!detail.canAdd) {
            const duplicateNoteIds = await findAnkiNotes(buildAnkiDuplicateQuery(note, duplicateScope), normalized);
            if (duplicateBehavior === 'overwrite') {
                if (duplicateNoteIds.length === 0) {
                    throw new Error(detail.error ?? 'AnkiConnect cannot add note and no existing note was found');
                }
                const targetNoteId = duplicateNoteIds[0];
                let fieldsToUpdate = fields;
                if (options.preserveHighlights) {
                    const [existing] = await getAnkiNotesInfo([targetNoteId], normalized);
                    if (existing) {
                        fieldsToUpdate = {};
                        for (const [fieldName, nextValue] of Object.entries(fields)) {
                            const existingValue = existing.fields[fieldName]?.value;
                            fieldsToUpdate[fieldName] = typeof existingValue === 'string'
                                ? mergePreservedHighlights(existingValue, nextValue)
                                : nextValue;
                        }
                    }
                }
                await updateAnkiNoteFields(targetNoteId, fieldsToUpdate, normalized);
                return {noteId: targetNoteId, status: 'updated', duplicateNoteIds, error: null};
            }
            return {noteId: null, status: 'duplicate', duplicateNoteIds, error: detail.error};
        }
    }

    const noteId = await invokeAnkiConnect<unknown>(normalized.url, 'addNote', {note});
    if (typeof noteId !== 'number') {
        throw new Error('AnkiConnect did not confirm the card');
    }
    return {noteId, status: 'added', duplicateNoteIds: [], error: null};
}

export async function sendDictionaryCardToAnki(
    card: {front: string; back: string},
    settings: DictionaryWorkspace['anki'],
    options?: AnkiSendOptions,
): Promise<number> {
    if (options) {
        const outcome = await sendAnkiCardWithOptions(card, settings, options);
        if (outcome.noteId === null) {
            throw new Error(outcome.error ?? 'Duplicate Anki note prevented');
        }
        return outcome.noteId;
    }

    const normalized = validateAnkiSettings(settings);
    if (!card.front.trim() || !card.back.trim() || card.front.length > ANKI_MAX_FIELD_LENGTH || card.back.length > ANKI_MAX_FIELD_LENGTH) {
        throw new Error('Invalid Anki card or endpoint');
    }
    const fields = buildAnkiNoteFields(card, normalized);
    const noteId = await invokeAnkiConnect<unknown>(normalized.url, 'addNote', {
        note: {
            deckName: normalized.deck,
            modelName: normalized.model,
            fields,
            options: {allowDuplicate: false},
            tags: ['FluentRead'],
        },
    });
    if (typeof noteId !== 'number') {
        throw new Error('AnkiConnect did not confirm the card');
    }
    return noteId;
}
