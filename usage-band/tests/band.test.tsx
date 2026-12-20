import { expect, test } from 'claude-code/testing'
import type { SessionMessage } from 'claude-code'

const BAND = {
  plugin: 'usage-band',
  component: 'AbovePrompt',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: false,
    maxRows: 10,
    bodyColumns: 40,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

test('畫出剩餘用量、context、花費，並在跨過門檻時提醒一次', async ($, on) => {
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('clock.now', () => ({ value: 0 }))

  await $.session.measure({
    context: { tokens: 76000, window: 200000, percent: 38 },
    rateLimits: [
      { kind: 'five_hour', percentUsed: 27.5 },
      { kind: 'seven_day', percentUsed: 85 },
    ],
    cost: { usd: 1.234 },
    changed: ['context', 'rateLimits', 'cost'],
  })

  // 桌面版：表格式，每個數值在自己的欄位
  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' })
  for (const text of [/^5小時 剩$/, /^73%$/, /^7天 剩$/, /^15%$/, /^Context$/, /^38%$/, /^76k\/200k$/, /^花費 \$1\.23$/]) {
    expect((await desk.find({ type: 'Text', text })) != null).toBe(true)
  }
  expect((await desk.find({ type: 'Text', text: /\d\.\d%/ })) == null).toBe(true)
  await desk.unmount()

  for (const surface of ['mobile', 'terminal', 'vscode'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /73%/ })) != null).toBe(true)
    expect((await ui.find({ type: 'Text', text: /15%/ })) != null).toBe(true)
    expect((await ui.find({ type: 'Text', text: /\d\.\d%/ })) == null).toBe(true)
    expect((await ui.find({ type: 'Text', text: /Context 已用 .* 38% \(76k\/200k\)/ })) != null).toBe(true)
    expect((await ui.find({ type: 'Text', text: /花費 \$1\.23/ })) != null).toBe(true)
    await ui.unmount()
  }

  // 7天已用 85% → 一次提醒；再量一次同樣數值不重複提醒
  await $.session.measure({
    context: { tokens: 76000, window: 200000, percent: 38 },
    rateLimits: [{ kind: 'seven_day', percentUsed: 86 }],
    changed: ['rateLimits'],
  })
  expect(toasts).toEqual(['用量提醒：7天 剩 15%'])
})

test('/usage-band 可隱藏、再輸入一次可顯示', async ($, on) => {
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('clock.now', () => ({ value: 0 }))
  await $.session.measure({
    context: { window: 200000, percent: 5 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 10 }],
    changed: ['context', 'rateLimits'],
  })

  const hidden = await $.command.run({ command: 'usage-band', args: '' } as never)
  expect(hidden.text).toContain('已隱藏')
  let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /90%/ })) == null).toBe(true)
  await ui.unmount()

  await $.command.run({ command: 'usage-band', args: '' } as never)
  ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /90%/ })) != null).toBe(true)
  await ui.unmount()
})

test('舊版存下的資料會被丟棄，不會壞掉', async ($, on) => {
  // 只回答 snapshot：舊版（無 shape 標記）存下的格式
  on('state.get', ($, e, next) =>
    (e as { key?: string }).key === 'snapshot'
      ? { value: { value: { limits: [{ kind: 'five_hour', percentUsed: 10 }], contextPercent: 5 }, version: 1 } }
      : next(e),
  )
  on('clock.now', () => ({ value: 0 }))
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /等待第一次回應/ })) != null).toBe(true)
  await ui.unmount()
})

test('自動讀取實際 context 上限：1M 模型、實驗視窗 40 萬時顯示 400k', async ($, on) => {
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('clock.now', () => ({ value: 0 }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('session.usage', (_, e) => ({
    value: {
      startedAt: 0,
      context: {
        window: 1_000_000,
        ...((e as { breakdown?: string }).breakdown
          ? { breakdown: { rawMaxTokens: 400_000, maxTokens: 400_000, autocompactSource: 'experiment' } }
          : {}),
      },
      rateLimits: [],
    } as never,
  }))

  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  await $.session.measure({
    context: { tokens: 143000, window: 1000000, percent: 14 },
    rateLimits: [],
    changed: ['context'],
  })
  const desk = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await desk.find({ type: 'Text', text: /^36%$/ })) != null).toBe(true)
  expect((await desk.find({ type: 'Text', text: /^143k\/400k$/ })) != null).toBe(true)
  await desk.unmount()
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Context 已用 .* 36% \(143k\/400k\)/ })) != null).toBe(true)
  await ui.unmount()
})

test('讀不到實際上限時，退回模型本身的上限', async ($, on) => {
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('clock.now', () => ({ value: 0 }))
  await $.session.measure({
    context: { tokens: 143000, window: 1000000, percent: 14 },
    rateLimits: [],
    changed: ['context'],
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Context 已用 .* 14% \(143k\/1M\)/ })) != null).toBe(true)
  await ui.unmount()
})

test('換模型或壓縮後，不等回應結束就更新 context 上限', async ($, on) => {
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('clock.now', () => ({ value: 0 }))
  let live = { window: 1_000_000 } as { tokens?: number; window: number; percent?: number }
  on('session.usage', () => ({
    value: { startedAt: 0, context: live, rateLimits: [{ kind: 'five_hour', percentUsed: 10 }] },
  }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  const summary: SessionMessage[] = [{ role: 'user', text: '摘要', toolUses: [] }]
  on('session.compact', () => ({ messages: summary }))

  await $.session.measure({
    context: { tokens: 76000, window: 200000, percent: 38 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 10 }],
    changed: ['context', 'rateLimits'],
  })

  // 用 /model 換成 1M context 後送出下一則訊息
  await $.turn.start({ text: 'hi', turnId: 't1' } as never)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /上限 1M，下次回應後更新/ })) != null).toBe(true)
    expect((await ui.find({ type: 'Text', text: /200k/ })) == null).toBe(true)
    await ui.unmount()
  }

  // /compact 之後
  live = { tokens: 120000, window: 1_000_000, percent: 12 }
  await $.session.compact({ trigger: 'manual', messages: summary } as never)
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text', text: /Context 已用 .* 12% \(120k\/1M\)/ })) != null).toBe(true)
  await ui.unmount()
})
