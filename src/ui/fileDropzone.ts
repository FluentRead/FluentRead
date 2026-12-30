/**
 * @file src/ui/fileDropzone.ts
 * 文件职责：提供无框架依赖的拖拽上传状态机与文件类型校验器，准确处理嵌套 dragenter/dragleave 深度计数、拖拽期类型预判与落盘文件接收/拒绝分流。
 * 主要内容：定义 DropzoneState、AcceptRule 与 FileValidationResult 类型；导出 parseAcceptRules、matchesAcceptRule、isFileAccepted、validateFiles、inspectDragItems 纯函数及 createDropzoneController 状态控制器，支持扩展名、完整 MIME 与通配符规则。
 * 模块边界：仅封装拖拽状态与文件元数据匹配逻辑，不读取文件内容、不发起网络上传或直接操作 Vue 组件模板；供 FrFileDropzone 及相关业务入口复用。
 */

export type DropzoneState = 'idle' | 'drag-accept' | 'drag-reject' | 'busy' | 'error';

export type AcceptRule = string;

export interface FileValidationResult {
  accepted: File[];
  rejected: File[];
}

export interface FileLike {
  name?: string;
  type?: string;
}

export interface DropzoneControllerOptions {
  accept?: string;
  multiple?: boolean;
  busy?: boolean;
  error?: boolean;
}

export interface DropzoneController {
  getState: () => DropzoneState;
  setAccept: (accept?: string) => void;
  setMultiple: (multiple: boolean) => void;
  setBusy: (busy: boolean) => void;
  setError: (hasError: boolean) => void;
  reset: () => void;
  handleDragEnter: (event: DragEvent) => DropzoneState;
  handleDragOver: (event: DragEvent) => DropzoneState;
  handleDragLeave: () => DropzoneState;
  handleDrop: (event: DragEvent) => { state: DropzoneState; result: FileValidationResult };
}

/**
 * Parses a comma-separated HTML `accept` string into normalized lowercase rules.
 */
export function parseAcceptRules(accept?: string): AcceptRule[] {
  if (!accept) return [];
  return accept
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Checks whether a single file-like descriptor matches a normalized accept rule.
 */
export function matchesAcceptRule(file: FileLike, rule: AcceptRule): boolean {
  const normalizedRule = rule.trim().toLowerCase();
  if (!normalizedRule || normalizedRule === '*/*') return true;
  if (normalizedRule.startsWith('.')) {
    return (file.name ?? '').toLowerCase().endsWith(normalizedRule);
  }
  const mime = (file.type ?? '').toLowerCase();
  if (normalizedRule.endsWith('/*')) {
    return mime.startsWith(normalizedRule.slice(0, -1));
  }
  return mime === normalizedRule;
}

/**
 * Returns true when `file` satisfies at least one rule in `accept` (or when `accept` is empty).
 */
export function isFileAccepted(file: FileLike, accept?: string): boolean {
  const rules = parseAcceptRules(accept);
  if (rules.length === 0) return true;
  return rules.some((rule) => matchesAcceptRule(file, rule));
}

/**
 * Splits dropped or selected files into `accepted` and `rejected` arrays.
 * When `multiple` is false, only the first accepted file is kept and subsequent matches are rejected.
 */
export function validateFiles(
  files: ArrayLike<File>,
  accept?: string,
  multiple = true,
): FileValidationResult {
  const accepted: File[] = [];
  const rejected: File[] = [];

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (isFileAccepted(file, accept) && (multiple || accepted.length === 0)) {
      accepted.push(file);
    } else {
      rejected.push(file);
    }
  }

  return { accepted, rejected };
}

/**
 * Inspects `DataTransfer` metadata during dragenter/dragover to predict accept or reject feedback.
 * Empty item MIME types are treated as tentatively accepted because browsers omit them for some extensions until drop.
 */
export function inspectDragItems(
  dataTransfer: DataTransfer | null | undefined,
  accept?: string,
): 'empty' | 'accept' | 'reject' {
  if (!dataTransfer) return 'empty';
  const rules = parseAcceptRules(accept);

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const fileItems: DataTransferItem[] = [];
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (item.kind === 'file') fileItems.push(item);
    }
    if (fileItems.length === 0) return 'empty';
    if (rules.length === 0) return 'accept';
    const hasMatch = fileItems.some(
      (item) => !item.type || rules.some((rule) => matchesAcceptRule({ type: item.type }, rule)),
    );
    return hasMatch ? 'accept' : 'reject';
  }

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return validateFiles(dataTransfer.files, accept, true).accepted.length > 0 ? 'accept' : 'reject';
  }

  return 'empty';
}

/**
 * Creates a dropzone state machine tracking nested dragenter/dragleave depth and file validation transitions.
 */
export function createDropzoneController(options: DropzoneControllerOptions = {}): DropzoneController {
  let accept = options.accept;
  let multiple = options.multiple ?? true;
  let busy = options.busy ?? false;
  let hasError = options.error ?? false;
  let dragDepth = 0;
  let state: DropzoneState = busy ? 'busy' : hasError ? 'error' : 'idle';

  const baseState = (): DropzoneState => (hasError ? 'error' : 'idle');

  const evaluateDrag = (dataTransfer: DataTransfer | null | undefined): DropzoneState => {
    if (!dataTransfer) return baseState();
    const verdict = inspectDragItems(dataTransfer, accept);
    if (verdict === 'accept') {
      dataTransfer.dropEffect = 'copy';
      return 'drag-accept';
    }
    if (verdict === 'reject') {
      dataTransfer.dropEffect = 'none';
      return 'drag-reject';
    }
    return baseState();
  };

  return {
    getState: () => state,
    setAccept: (next) => {
      accept = next;
    },
    setMultiple: (next) => {
      multiple = next;
    },
    setBusy: (next) => {
      busy = next;
      if (busy) {
        dragDepth = 0;
        state = 'busy';
      } else if (state === 'busy') {
        state = baseState();
      }
    },
    setError: (next) => {
      hasError = next;
      if (!busy && dragDepth === 0) {
        state = baseState();
      }
    },
    reset: () => {
      dragDepth = 0;
      hasError = false;
      state = busy ? 'busy' : 'idle';
    },
    handleDragEnter: (event) => {
      dragDepth += 1;
      if (busy) {
        state = 'busy';
        return state;
      }
      state = evaluateDrag(event.dataTransfer);
      return state;
    },
    handleDragOver: (event) => {
      if (busy) {
        state = 'busy';
        return state;
      }
      state = evaluateDrag(event.dataTransfer);
      return state;
    },
    handleDragLeave: () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        state = baseState();
      }
      return state;
    },
    handleDrop: (event) => {
      dragDepth = 0;
      const files = event.dataTransfer?.files ?? ([] as unknown as FileList);
      if (busy) {
        state = 'busy';
        return { state, result: { accepted: [], rejected: [] } };
      }
      const result = validateFiles(files, accept, multiple);
      hasError = result.accepted.length === 0 && result.rejected.length > 0;
      state = baseState();
      return { state, result };
    },
  };
}
