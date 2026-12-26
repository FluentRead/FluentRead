/**
 * @file tests/pdfPipelinePassword.test.ts
 * 文件职责：验证 parsePdf 的加密 PDF 密码字符串透传、onPassword 按需回调（提供密码、空值取消、回调异常）以及结构化 PdfParseError 错误归类。
 * 主要内容：使用受控 pdfjs-dist 桩隔离 PDF.js 密码回调生命周期，覆盖 string 密码、need-password、incorrect-password 与回调拒绝路径。
 * 模块边界：仅测试 services/pdfParse 的加密与错误边界，不涉及真实文件 I/O 或浏览器 DOM。
 */
import {describe, expect, it, vi} from 'vitest';

const getDocumentMock = vi.fn();

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
    OPS: {},
    GlobalWorkerOptions: {workerSrc: ''},
    getDocument: (...args: unknown[]) => getDocumentMock(...args),
}));

import {parsePdf} from '@/src/features/document-translation/services/pdfParse';

const validHeader = new TextEncoder().encode('%PDF-1.7\n');

describe('parsePdf password and structured error handling', () => {
    it('passes string password to pdf.js and handles onPassword callback paths cleanly', async () => {
        // 1. String password succeeds
        getDocumentMock.mockImplementationOnce((params: {password?: string}) => {
            expect(params.password).toBe('secret');
            return {
                promise: Promise.resolve({
                    numPages: 0,
                }),
                destroy: vi.fn(async () => undefined),
            };
        });
        const ok = await parsePdf('enc.pdf', validHeader, undefined, undefined, 'secret');
        expect(ok.segments).toEqual([]);

        // 2. Callback supplies password on need-password (reason 1) -> resolves
        const supplied: string[] = [];
        getDocumentMock.mockImplementationOnce(() => {
            let resolveDoc!: (doc: {numPages: number}) => void;
            const task: {
                onPassword?: (update: (value: string) => void, reason: number) => void;
                promise: Promise<{numPages: number}>;
                destroy: () => Promise<void>;
            } = {
                promise: new Promise(resolve => {resolveDoc = resolve;}),
                destroy: vi.fn(async () => undefined),
            };
            queueMicrotask(() => {
                task.onPassword?.(value => {
                    supplied.push(value);
                    resolveDoc({numPages: 0});
                }, 1);
            });
            return task;
        });
        await parsePdf('enc2.pdf', validHeader, undefined, undefined, async reason => {
            expect(reason).toBe('need-password');
            return 'opened';
        });
        expect(supplied).toEqual(['opened']);

        // 3. Callback returns empty on incorrect-password (reason 2) -> destroys and classifies INVALID_PASSWORD
        const destroyEmpty = vi.fn(async () => undefined);
        getDocumentMock.mockImplementationOnce(() => {
            let rejectDoc!: (error: unknown) => void;
            const task: {
                onPassword?: (update: (value: string) => void, reason: number) => void;
                promise: Promise<never>;
                destroy: () => Promise<void>;
            } = {
                promise: new Promise((_, reject) => {rejectDoc = reject;}),
                destroy: () => {
                    rejectDoc({name: 'PasswordException', code: 2, message: 'Incorrect Password'});
                    return destroyEmpty();
                },
            };
            queueMicrotask(() => {
                task.onPassword?.(() => undefined, 2);
            });
            return task;
        });
        await expect(parsePdf('enc3.pdf', validHeader, undefined, undefined, async reason => {
            expect(reason).toBe('incorrect-password');
            return '';
        })).rejects.toMatchObject({code: 'INVALID_PASSWORD'});
        expect(destroyEmpty).toHaveBeenCalled();

        // 4. Callback throws -> destroys cleanly and classifies PASSWORD_REQUIRED
        const destroyThrow = vi.fn(async () => undefined);
        getDocumentMock.mockImplementationOnce(() => {
            let rejectDoc!: (error: unknown) => void;
            const task: {
                onPassword?: (update: (value: string) => void, reason: number) => void;
                promise: Promise<never>;
                destroy: () => Promise<void>;
            } = {
                promise: new Promise((_, reject) => {rejectDoc = reject;}),
                destroy: () => {
                    rejectDoc({name: 'PasswordException', code: 1, message: 'No password given'});
                    return destroyThrow();
                },
            };
            queueMicrotask(() => {
                task.onPassword?.(() => undefined, 1);
            });
            return task;
        });
        await expect(parsePdf('enc4.pdf', validHeader, undefined, undefined, async () => {
            throw new Error('user cancelled prompt');
        })).rejects.toMatchObject({code: 'PASSWORD_REQUIRED'});
        expect(destroyThrow).toHaveBeenCalled();
    });

    it('forwards options.password through parseDocumentFile and runs getTextContent/getOperatorList concurrently', async () => {
        const {parseDocumentFile} = await import('@/src/features/document-translation/services/binary');
        let observedPassword: string | undefined;
        getDocumentMock.mockImplementationOnce((params: {password?: string}) => {
            observedPassword = params.password;
            return {
                promise: Promise.resolve({numPages: 0}),
                destroy: vi.fn(async () => undefined),
            };
        });
        const file = {
            name: 'protected.pdf',
            size: validHeader.byteLength,
            arrayBuffer: async () => validHeader.slice().buffer,
            text: async () => '',
        };
        await parseDocumentFile(file, {password: 'forwarded-secret'});
        expect(observedPassword).toBe('forwarded-secret');

        let resolveText!: (value: {items: unknown[]; styles: Record<string, unknown>}) => void;
        let operatorListCalled = false;
        let cleanupCalled = 0;
        getDocumentMock.mockImplementationOnce(() => ({
            promise: Promise.resolve({
                numPages: 2,
                getPage: async (pageNumber: number) => ({
                    getViewport: () => ({width: 400, height: 300, rotation: 0, transform: [1, 0, 0, -1, 0, 300]}),
                    getTextContent: () => pageNumber === 1
                        ? new Promise(resolve => {resolveText = resolve;})
                        : Promise.resolve({items: [], styles: {}}),
                    ...(pageNumber === 1 ? {
                        getOperatorList: async () => {
                            operatorListCalled = true;
                            resolveText({items: [], styles: {}});
                            return {fnArray: [], argsArray: []};
                        },
                    } : {}),
                    cleanup: () => {cleanupCalled += 1;},
                }),
            }),
            destroy: vi.fn(async () => undefined),
        }));
        const parsed = await parsePdf('concurrent-extract.pdf', validHeader);
        expect(operatorListCalled).toBe(true);
        expect(cleanupCalled).toBe(2);
        expect(parsed.binary?.kind).toBe('pdf');
        if (parsed.binary?.kind === 'pdf') expect(parsed.binary.pages).toHaveLength(2);
    });
});
