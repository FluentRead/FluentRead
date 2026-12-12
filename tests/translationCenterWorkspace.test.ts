import {describe, expect, it} from 'vitest';
import type {ComparisonCard} from '@/src/features/translation-center/model/comparison';
import {
  filterAndGroupServices,
  formatCopyAllPayload,
  formatLatency,
  mergePersistedServiceOrder,
  moveServiceByOffset,
  reorderServiceList,
  resolveCardStatus,
  resolveInitialServices,
  sameServiceOrder,
} from '@/src/features/translation-center/model/workspace';

const makeCard = (overrides: Partial<ComparisonCard> = {}): ComparisonCard => ({
  service: 'google',
  status: 'idle',
  result: '',
  error: '',
  duration: 0,
  run: 0,
  input: null,
  ...overrides,
});

describe('translation center workspace pure helpers', () => {
  it('compares service orders strictly by length and element position', () => {
    expect(sameServiceOrder(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameServiceOrder(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameServiceOrder(['a'], ['a', 'b'])).toBe(false);
  });

  it('merges persisted order while retaining unavailable services in place and appending additions', () => {
    const merged = mergePersistedServiceOrder(
      ['microsoft', 'google', 'deepseek'],
      ['chromeTranslator', 'google', 'microsoft'],
      service => service !== 'chromeTranslator',
    );
    expect(merged).toEqual(['chromeTranslator', 'microsoft', 'google', 'deepseek']);

    const trimmed = mergePersistedServiceOrder(
      ['google'],
      ['chromeTranslator', 'google', 'microsoft'],
      service => service !== 'chromeTranslator',
    );
    expect(trimmed).toEqual(['chromeTranslator', 'google']);
  });

  it('reorders and moves services safely while ignoring invalid or no-op requests', () => {
    expect(reorderServiceList(['a', 'b', 'c'], 'c', 'a')).toEqual(['c', 'a', 'b']);
    expect(reorderServiceList(['a', 'b'], 'missing', 'a')).toBeNull();
    expect(reorderServiceList(['a', 'b'], 'a', 'missing')).toBeNull();
    expect(reorderServiceList(['a', 'b'], 'a', 'a')).toBeNull();

    expect(moveServiceByOffset(['a', 'b', 'c'], 'b', -1)).toEqual(['b', 'a', 'c']);
    expect(moveServiceByOffset(['a', 'b', 'c'], 'b', 1)).toEqual(['a', 'c', 'b']);
    expect(moveServiceByOffset(['a', 'b'], 'a', -1)).toBeNull();
    expect(moveServiceByOffset(['a', 'b'], 'b', 1)).toBeNull();
    expect(moveServiceByOffset(['a', 'b'], 'missing', 1)).toBeNull();
  });

  it('resolves stored services first and falls back to ready default no-key services', () => {
    const available = new Set(['openai', 'freeTranslation', 'google', 'microsoft']);
    expect(resolveInitialServices('openai', available, s => s === 'openai', ['microsoft', 'microsoft', 'gone'])).toEqual(['microsoft']);
    expect(resolveInitialServices('openai', available, s => s === 'openai', [])).toEqual(['freeTranslation', 'google']);
    expect(resolveInitialServices('microsoft', available, () => false, [])).toEqual(['microsoft', 'freeTranslation', 'google']);
  });

  it('derives card status across loading, stale, settled, needsConfig and ready states', () => {
    const input = {text: 'hi', sourceLanguage: 'en', targetLanguage: 'zh-Hans', model: ''};
    expect(resolveCardStatus(makeCard({status: 'loading', input}), true, false)).toBe('loading');
    expect(resolveCardStatus(makeCard({status: 'success', input}), true, false)).toBe('stale');
    expect(resolveCardStatus(makeCard({status: 'success', input}), false, false)).toBe('success');
    expect(resolveCardStatus(makeCard({status: 'error', input}), false, false)).toBe('error');
    expect(resolveCardStatus(makeCard({status: 'cancelled'}), false, false)).toBe('cancelled');
    expect(resolveCardStatus(makeCard({status: 'idle'}), false, true)).toBe('needsConfig');
    expect(resolveCardStatus(makeCard({status: 'idle'}), false, false)).toBe('ready');
  });

  it('filters services by label, id, description or model and splits into ready vs configure groups', () => {
    const items = [
      {value: 'google', label: 'Google', description: 'Fast machine'},
      {value: 'openai', label: 'OpenAI'},
    ];
    const groups = filterAndGroupServices(
      items,
      'gpt-4',
      service => service === 'openai' ? ['gpt-4.1'] : [],
      service => service === 'openai',
      {ready: 'Ready', configure: 'Needs config'},
    );
    expect(groups).toEqual([{key: 'configure', label: 'Needs config', items: [items[1]]}]);

    const allGroups = filterAndGroupServices(
      items,
      '',
      () => [],
      service => service === 'openai',
      {ready: 'Ready', configure: 'Needs config'},
    );
    expect(allGroups.map(group => group.key)).toEqual(['ready', 'configure']);

    // Match by label, id (distinct from label), description, multi-word cross-field query, and ready-only group
    const mixedItems = [...items, {value: 'deepseek', label: '深度求索'}];
    expect(filterAndGroupServices(mixedItems, 'Google', () => [], () => false, {ready: 'Ready', configure: 'Needs config'}))
      .toEqual([{key: 'ready', label: 'Ready', items: [items[0]]}]);
    expect(filterAndGroupServices(mixedItems, 'deepseek', () => [], () => false, {ready: 'Ready', configure: 'Needs config'})
      .map(g => g.items[0].value)).toEqual(['deepseek']);
    expect(filterAndGroupServices(mixedItems, 'machine', () => [], () => false, {ready: 'Ready', configure: 'Needs config'})
      .map(g => g.items[0].value)).toEqual(['google']);
    expect(filterAndGroupServices(mixedItems, 'google fast', () => [], () => false, {ready: 'Ready', configure: 'Needs config'})
      .map(g => g.items[0].value)).toEqual(['google']);
    expect(filterAndGroupServices(mixedItems, 'openai openai', s => s === 'openai' ? ['gpt-4.1'] : [], () => false, {ready: 'Ready', configure: 'Needs config'})
      .map(g => g.items[0].value)).toEqual(['openai']);
    expect(filterAndGroupServices(mixedItems, 'no such service', () => [], () => false, {ready: 'Ready', configure: 'Needs config'}))
      .toEqual([]);
  });

  it('formats aggregate copy payload and concise human-readable latencies', () => {
    const payload = formatCopyAllPayload(
      [makeCard({service: 'google', result: '你好'}), makeCard({service: 'openai', result: '您好'})],
      service => service.toUpperCase(),
    );
    expect(payload).toBe('GOOGLE\n你好\n\nOPENAI\n您好');
    expect(formatLatency(0)).toBe('1ms');
    expect(formatLatency(342.4)).toBe('342ms');
    expect(formatLatency(1000)).toBe('1.0s');
    expect(formatLatency(2450)).toBe('2.5s');
  });
});
