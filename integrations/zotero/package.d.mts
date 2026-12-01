export const ZOTERO7_WORKER_POLYFILL_MARKER: string;
export const ZOTERO7_WORKER_POLYFILL: string;
export const REQUIRED_ZOTERO_FILES: readonly string[];

export function patchPdfWorkerForZotero7(source: string): string;
export function listFiles(directory: string, relative?: string): Promise<string[]>;
export function packageZoteroArchive(pluginDir?: string, xpiPath?: string): Promise<Buffer>;
export function verifyZoteroPackage(options?: {
    pluginDir?: string;
    xpiPath?: string;
    checkArchive?: boolean;
}): Promise<{
    manifest_version: number;
    name?: string;
    version: string;
    description?: string;
    author?: string;
    homepage_url?: string;
    applications: {
        zotero: {
            id: string;
            strict_min_version: string;
            strict_max_version: string;
            update_url: string;
        };
    };
    icons: Record<string, string>;
}>;
