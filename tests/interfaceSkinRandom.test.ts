import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {runInNewContext} from 'node:vm'
import {describe, expect, it} from 'vitest'
import {interfaceSkinOptions, type InterfaceSkin} from '@/src/core/config/interfaceAppearance'
import {
  ALL_INTERFACE_SKIN_IDS,
  formatLocalDateKey,
  getLocalDayIndex,
  pickNextRandomInterfaceSkin,
  resolveDailyRandomInterfaceSkin,
  resolveInterfaceSkinForMode,
} from '@/src/core/config/interfaceSkinRandom'
import {
  interfaceSkinRandomChineseMessages,
  interfaceSkinRandomLegacyText,
  interfaceSkinRandomMessages,
} from '@/src/core/i18n/messages/interfaceSkinRandom'

describe('随机皮肤纯算法引擎', () => {
  it('按本地日期格式化 YYYY-MM-DD 并在无效 Date 下安全回退', () => {
    expect(formatLocalDateKey(new Date(2026, 0, 5, 12, 0, 0))).toBe('2026-01-05')
    expect(formatLocalDateKey(new Date(2026, 10, 30, 23, 59, 59))).toBe('2026-11-30')
    expect(formatLocalDateKey()).toMatch(/^\d{4}-\d{2}-\d{2}$/u)
    expect(formatLocalDateKey(new Date(Number.NaN))).toBe(formatLocalDateKey(new Date(0)))
  })

  it('本地日序跨年、跨闰年与夏令时月份严格每日加 1，兼容历史负日序与无效 Date', () => {
    const start = new Date(2024, 0, 1, 12, 0, 0)
    let previous = getLocalDayIndex(start)
    for (let offset = 1; offset <= 400; offset += 1) {
      const current = getLocalDayIndex(new Date(2024, 0, 1 + offset, 12, 0, 0))
      expect(current - previous).toBe(1)
      previous = current
    }
    expect(getLocalDayIndex(new Date(1969, 11, 31, 12, 0, 0))).toBeLessThan(0)
    expect(getLocalDayIndex(new Date(Number.NaN))).toBe(getLocalDayIndex(new Date(0)))
    expect(Number.isInteger(getLocalDayIndex())).toBe(true)
  })

  it('每日随机在同一天确定性一致，每 16 天遍历全部 16 套皮肤且连续 400 天零重复', () => {
    expect(ALL_INTERFACE_SKIN_IDS).toEqual(interfaceSkinOptions.map((item) => item.value))
    expect(ALL_INTERFACE_SKIN_IDS).toContain(resolveDailyRandomInterfaceSkin())

    const morning = new Date(2026, 10, 30, 0, 0, 1)
    const night = new Date(2026, 10, 30, 23, 59, 59)
    expect(resolveDailyRandomInterfaceSkin(morning)).toBe(resolveDailyRandomInterfaceSkin(night))

    const baseDate = new Date(2026, 0, 1, 12, 0, 0)
    const sequence: InterfaceSkin[] = []
    for (let day = 0; day < 400; day += 1) {
      const skin = resolveDailyRandomInterfaceSkin(new Date(2026, 0, 1 + day, 12, 0, 0))
      expect(ALL_INTERFACE_SKIN_IDS).toContain(skin)
      if (day > 0) {
        expect(skin, `day ${day} repeated`).not.toBe(sequence[day - 1])
      }
      sequence.push(skin)
    }

    // 对齐周期起点后，每个 16 天完整周期应精确覆盖全部 16 款皮肤一次。
    const baseIndex = getLocalDayIndex(baseDate)
    const firstCycleStartOffset = (16 - (((baseIndex % 16) + 16) % 16)) % 16
    for (let cycle = 0; cycle < 10; cycle += 1) {
      const slice = sequence.slice(firstCycleStartOffset + cycle * 16, firstCycleStartOffset + (cycle + 1) * 16)
      expect(slice).toHaveLength(16)
      expect(new Set(slice).size).toBe(16)
    }

    // 跨周期碰撞防重（用 3 款池连续 90 天必然触发跨周期首尾交换，并验证 0 连续重复及每 3 天全覆盖）。
    const miniPool: readonly InterfaceSkin[] = ['default', 'cyber', 'matcha']
    let prevMini: InterfaceSkin | null = null
    for (let day = -30; day < 90; day += 1) {
      const current = resolveDailyRandomInterfaceSkin(new Date(2026, 0, 1 + day, 12, 0, 0), miniPool)
      expect(miniPool).toContain(current)
      if (prevMini) expect(current).not.toBe(prevMini)
      prevMini = current
    }
  })

  it('每日随机正确处理空池、单元素池、双元素池及重复或未知皮肤池', () => {
    const day0 = new Date(2026, 5, 10, 12, 0, 0)
    const day1 = new Date(2026, 5, 11, 12, 0, 0)
    expect(resolveDailyRandomInterfaceSkin(day0, [])).toBe('default')
    expect(resolveDailyRandomInterfaceSkin(day0, ['sakura'])).toBe('sakura')
    expect(resolveDailyRandomInterfaceSkin(day0, ['sakura', 'sakura'])).toBe('sakura')

    const twoPool: readonly InterfaceSkin[] = ['cyber', 'matcha', 'cyber']
    const first = resolveDailyRandomInterfaceSkin(day0, twoPool)
    const second = resolveDailyRandomInterfaceSkin(day1, twoPool)
    expect(['cyber', 'matcha']).toContain(first)
    expect(['cyber', 'matcha']).toContain(second)
    expect(first).not.toBe(second)
  })

  it('每次随机保证跳过上次皮肤并安全处理异常随机值与退化皮肤池', () => {
    expect(ALL_INTERFACE_SKIN_IDS).toContain(pickNextRandomInterfaceSkin())
    expect(pickNextRandomInterfaceSkin(null, () => 0)).toBe('default')
    expect(pickNextRandomInterfaceSkin('default', () => 0)).toBe('liquid-glass')
    expect(pickNextRandomInterfaceSkin('starlight', () => 0.999999)).toBe('blueprint')

    for (const skin of ALL_INTERFACE_SKIN_IDS) {
      for (const sample of [0, 0.25, 0.5, 0.75, 0.999999, -5, 1, 99, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const picked = pickNextRandomInterfaceSkin(skin, () => sample)
        expect(ALL_INTERFACE_SKIN_IDS).toContain(picked)
        expect(picked).not.toBe(skin)
      }
    }

    expect(pickNextRandomInterfaceSkin('default', () => {throw new Error('rng failed')})).toBe('liquid-glass')
    expect(pickNextRandomInterfaceSkin('default', () => 0, [])).toBe('default')
    expect(pickNextRandomInterfaceSkin('aurora', () => 0.5, ['aurora'])).toBe('aurora')
    expect(pickNextRandomInterfaceSkin('cyber', () => 0, ['matcha', 'sakura'])).toBe('matcha')
    // 未知或已退役的 lastSkin 不应被规范化为 default 而误排除 default
    expect(pickNextRandomInterfaceSkin('retired-skin' as InterfaceSkin, () => 0)).toBe('default')
  })

  it('resolveInterfaceSkinForMode 按模式分发固定、每日随机与每次随机', () => {
    const date = new Date(2026, 10, 30, 12, 0, 0)
    expect(resolveInterfaceSkinForMode({interfaceSkin: 'aurora', interfaceSkinMode: 'fixed'})).toBe('aurora')
    expect(resolveInterfaceSkinForMode({interfaceSkin: 'unknown', interfaceSkinMode: 'invalid'})).toBe('default')
    expect(resolveInterfaceSkinForMode({interfaceSkin: 'aurora', interfaceSkinMode: 'random-daily', date}))
      .toBe(resolveDailyRandomInterfaceSkin(date))
    expect(resolveInterfaceSkinForMode({
      interfaceSkin: 'aurora',
      interfaceSkinMode: 'random-each',
      lastSkin: 'default',
      random: () => 0,
    })).toBe('liquid-glass')
  })
})

describe('随机皮肤模块化八语文案与启动脚本防闪烁', () => {
  it('八种语言完整覆盖语义键与差异标签，非中日语言无汉字泄漏', () => {
    const expectedKeys = Object.keys(interfaceSkinRandomChineseMessages).sort()
    expect(expectedKeys).toEqual([
      'settings.interface.skinRandom.daily',
      'settings.interface.skinRandom.dailyBadge',
      'settings.interface.skinRandom.dailyHint',
      'settings.interface.skinRandom.each',
      'settings.interface.skinRandom.eachBadge',
      'settings.interface.skinRandom.eachHint',
      'settings.interface.skinRandom.fixed',
      'settings.interface.skinRandom.modeAppliedAnnouncement',
      'settings.interface.skinRandom.modeLabel',
      'settings.interface.skinRandom.rerollPreview',
    ])

    for (const [locale, messages] of Object.entries(interfaceSkinRandomMessages)) {
      expect(Object.keys(messages).sort(), locale).toEqual(expectedKeys)
      for (const [key, value] of Object.entries(messages)) {
        expect(value.trim().length, `${locale}:${key}`).toBeGreaterThan(0)
      }
      expect(messages['settings.interface.skinRandom.dailyHint'], locale).toContain('{skin}')
      expect(messages['settings.interface.skinRandom.modeAppliedAnnouncement'], locale).toContain('{mode}')
    }

    const expectedLegacyKeys = ['固定皮肤', '每日随机', '每次随机', '皮肤切换方式']
    for (const [locale, legacy] of Object.entries(interfaceSkinRandomLegacyText)) {
      expect(Object.keys(legacy).sort(), locale).toEqual(expectedLegacyKeys)
      for (const [key, value] of Object.entries(legacy)) {
        expect(value.trim().length, `${locale}:legacy:${key}`).toBeGreaterThan(0)
      }
    }

    for (const locale of ['en-US', 'ko-KR', 'fr-FR', 'ru-RU', 'es-ES'] as const) {
      for (const value of [
        ...Object.values(interfaceSkinRandomMessages[locale]),
        ...Object.values(interfaceSkinRandomLegacyText[locale]),
      ]) {
        expect(value, `${locale} leaked Han`).not.toMatch(/\p{Script=Han}/u)
      }
    }
  })

  it('popup-startup.js 在当日有效的每日随机下恢复画布，过期每日或每次随机仅恢复明暗极性避免错肤闪屏', () => {
    const script = readFileSync(resolve(process.cwd(), 'public/popup-startup.js'), 'utf8')
    const today = formatLocalDateKey(new Date())
    const createRoot = () => {
      const props = new Map<string, string>()
      const classes = new Set<string>()
      return {
        dataset: {} as Record<string, string>,
        style: {setProperty: (k: string, v: string) => props.set(k, v), get: (k: string) => props.get(k)},
        classList: {
          toggle: (name: string, force?: boolean) => {if (force) classes.add(name); else classes.delete(name)},
          has: (name: string) => classes.has(name),
        },
      }
    }

    const dailyFresh = createRoot()
    runInNewContext(script, {
      document: {documentElement: dailyFresh},
      localStorage: {
        getItem: () => JSON.stringify({
          skin: 'matcha',
          skinKind: 'craft',
          width: 322,
          theme: 'light',
          mode: 'random-daily',
          dailyDate: today,
          bgLight: '#d7e7d6',
          bgDark: '#101913',
          darkOnly: false,
        }),
      },
      matchMedia: () => ({matches: false}),
    })
    expect(dailyFresh.dataset).toEqual({interfaceSkin: 'matcha', interfaceSkinKind: 'craft', fluentreadStartupTheme: '1'})
    expect(dailyFresh.style.get('--interface-popup-width')).toBe('322px')
    expect(dailyFresh.style.get('--popup-startup-bg')).toBe('#d7e7d6')
    expect(dailyFresh.classList.has('dark')).toBe(false)

    const dailyStale = createRoot()
    runInNewContext(script, {
      document: {documentElement: dailyStale},
      localStorage: {
        getItem: () => JSON.stringify({
          skin: 'matcha',
          skinKind: 'craft',
          width: 322,
          theme: 'dark',
          mode: 'random-daily',
          dailyDate: '2020-01-01',
          bgLight: '#d7e7d6',
          bgDark: '#101913',
          darkOnly: false,
        }),
      },
      matchMedia: () => ({matches: false}),
    })
    expect(dailyStale.dataset).toEqual({fluentreadStartupTheme: '1'})
    expect(dailyStale.style.get('--popup-startup-bg')).toBe('#14171c')
    expect(dailyStale.classList.has('dark')).toBe(true)

    const eachAuto = createRoot()
    runInNewContext(script, {
      document: {documentElement: eachAuto},
      localStorage: {
        getItem: () => JSON.stringify({
          skin: 'cyber',
          skinKind: 'craft',
          width: 324,
          theme: 'auto',
          mode: 'random-each',
          bgLight: '#080616',
          bgDark: '#080616',
          darkOnly: true,
        }),
      },
      matchMedia: () => ({matches: false}),
    })
    expect(eachAuto.dataset).toEqual({fluentreadStartupTheme: '1'})
    expect(eachAuto.style.get('--popup-startup-bg')).toBe('#ffffff')
    expect(eachAuto.style.get('--interface-popup-width')).toBeUndefined()
    expect(eachAuto.classList.has('dark')).toBe(false)

    const eachLightOnDarkOs = createRoot()
    runInNewContext(script, {
      document: {documentElement: eachLightOnDarkOs},
      localStorage: {
        getItem: () => JSON.stringify({
          skin: 'cyber',
          skinKind: 'craft',
          width: 324,
          theme: 'light',
          mode: 'random-each',
          bgLight: '#080616',
          bgDark: '#080616',
          darkOnly: true,
        }),
      },
      matchMedia: () => ({matches: true}),
    })
    expect(eachLightOnDarkOs.dataset).toEqual({fluentreadStartupTheme: '1'})
    expect(eachLightOnDarkOs.style.get('--popup-startup-bg')).toBe('#ffffff')
    expect(eachLightOnDarkOs.classList.has('dark')).toBe(false)
  })
})
