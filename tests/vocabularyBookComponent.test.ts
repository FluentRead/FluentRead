import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(process.cwd(), 'src/features/vocabulary/ui/VocabularyBook.vue'), 'utf8');

function extractBlock(startNeedle: string, endNeedle: string): string {
  const start = source.indexOf(startNeedle);
  const end = source.indexOf(endNeedle, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end);
}

describe('VocabularyBook component lifecycle wiring', () => {
  it('opens selection settings when selection translation is disabled', () => {
    expect(source).toContain("emit('navigate', 'settings-selection')");
    expect(source).not.toContain("emit('navigate', 'settings-shortcuts')");
  });

  it('keeps learning and domain actions in the wordbook while routing full restore to one page', () => {
    expect(source).toContain("emit('navigate', 'settings-data')");
    const center = readFileSync(resolve(process.cwd(), 'src/features/settings/ui/LearningCenter.vue'), 'utf8');
    const toolbar = readFileSync(resolve(process.cwd(), 'src/features/vocabulary/ui/VocabularyToolbar.vue'), 'utf8');
    const combined = `${source}\n${toolbar}`;
    expect(center).toContain("emit('navigate', 'settings-data')");
    expect(source).toContain('>从备份恢复</button>');
    expect(toolbar).toContain("lc['saved.exportAnki']");
    expect(toolbar).toContain("lc['saved.clearAll']");
    expect(combined).not.toContain('独立备份与迁移');
    expect(combined).not.toContain('分别管理');
    expect(combined).not.toContain('class="data-panel"');
    expect(combined).not.toContain('导出 FluentRead JSON');
  });

  it('registers async listeners and initial load only after configReady is still active', () => {
    const mountedBlock = extractBlock('onMounted(async () => {', 'onBeforeUnmount(() => {');
    const guardedInitialization = extractBlock(
      'await lifecycle.runAfterReady(configReady, async () => {',
      '});\n});\n\nonBeforeUnmount',
    );

    expect(mountedBlock).not.toContain('await configReady;');
    expect(guardedInitialization).toContain('unsubscribeConfig = subscribeConfig');
    expect(guardedInitialization).toContain('browser.runtime.onMessage.addListener(handleBookChanged)');
    expect(guardedInitialization).toContain("window.addEventListener('keydown', handleReviewKeyboard)");
    expect(guardedInitialization).toContain("document.addEventListener('visibilitychange', handleVisibilityChange)");
    expect(guardedInitialization).toContain('await loadEntries();');
  });

  it('disposes the lifecycle guard before removing listeners', () => {
    const unmountBlock = extractBlock('onBeforeUnmount(() => {', '</script>');
    expect(unmountBlock.indexOf('lifecycle.dispose();')).toBeGreaterThanOrEqual(0);
    expect(unmountBlock.indexOf('lifecycle.dispose();')).toBeLessThan(
      unmountBlock.indexOf('browser.runtime.onMessage.removeListener(handleBookChanged)'),
    );
  });
});
