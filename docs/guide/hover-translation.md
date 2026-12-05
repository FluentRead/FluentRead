# 悬浮段落翻译

鼠标停在任意段落上按 <kbd>Control</kbd> 即时译出，再按一次恢复原文，适合阅读时随手查读难段。在**工具栏弹窗 → 鼠标悬停翻译**开启。

<LiveDemo kind="hover-live" />

## 开始使用

1. 打开**工具栏弹窗 → 鼠标悬停翻译**卡片（或前往**设置 → 翻译与交互 → 网页翻译 → 悬浮与局部**），确认开关与默认键 <kbd>Control</kbd> 已开启。
2. 将鼠标停在任意正文段落上，按一下 <kbd>Control</kbd>。
3. 译文立即出现在段落下方。按住 <kbd>Control</kbd> 移动鼠标可连续翻译相邻段落；再按一次 <kbd>Control</kbd> 恢复该段原文。

::: tip 打字时不会误触
光标位于输入框、评论栏或中文输入法组词状态时，悬浮快捷键会自动让行，不会打断输入。
:::

## 常用定制

| 需求 | 设置位置 |
| --- | --- |
| 更换触发键或响应延迟 | 前往[快捷键](/guide/custom-hotkey)修改，延迟设为 `0` 可立即响应 |
| 一键复制悬停段落 | 按 <kbd>Alt</kbd> + <kbd>C</kbd>（Mac 为 <kbd>Option</kbd> + <kbd>C</kbd>，默认关闭），在**设置 → 翻译与交互 → 网页翻译 → 阅读辅助**开启并选择原文、译文或双语 |
| 绑定多套独立方案 | 悬浮翻译支持最多 8 套方案，可分别指定不同快捷键、目标语言和翻译服务 |

## 常见排查

- **单段翻译失败**：点击段落旁的错误提示重试，或聚焦提示后按 <kbd>Enter</kbd>。
- **切标签或滚动后未译出**：切换后台或滚动页面会取消尚未开始的请求，回到段落重新悬停按键即可。

<div class="doc-next">
  <p class="doc-next-label">继续阅读</p>
  <div class="doc-next-links">
    <a href="/guide/custom-hotkey">快捷键 →</a>
    <a href="/guide/webpage-translation">全文与局部翻译 →</a>
    <a href="/config/translation-engines">翻译服务与模型 →</a>
  </div>
</div>
