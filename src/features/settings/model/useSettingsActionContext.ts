/**
 * @file src/features/settings/model/useSettingsActionContext.ts
 * 文件职责：为设置组件保留既有操作上下文 composable 的命名兼容重导出入口。
 * 主要内容：直接将 src/ui/composables/useActionContext.ts 的 useActionContext 重导出为 useSettingsActionContext。
 * 模块边界：纯重导出门面，不包含独立实现、持久化或网络逻辑。
 */
export {useActionContext as useSettingsActionContext} from '@/src/ui/composables/useActionContext';
