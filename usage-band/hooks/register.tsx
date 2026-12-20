import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionContextUsage, SessionCost, SessionRateLimit, SessionUsage } from 'claude-code'

import type { Limit, Snapshot } from '../types'

// shape 標記：欄位變動時更換，舊版存下的值會被丟棄
const snapshot = atom({ plugin: 'usage-band', key: 'snapshot' } as const, null, { shape: 'snapshot-2' })
const isHidden = atom({ plugin: 'usage-band', key: 'isHidden' } as const, false)
// 每個指標已提醒過的等級（0 / 80 / 90，以「已用 %」計）
const warned = atom({ plugin: 'usage-band', key: 'warned' } as const, {})
// 實際 context 上限（與 /context 相同的視窗）：可能小於模型本身的上限，
// 例如實驗或設定把自動壓縮視窗設為 40 萬，而模型是 1M
const contextLimit = atom({ plugin: 'usage-band', key: 'contextLimit' } as const, null)

const NAMES: Record<string, string> = {
  five_hour: '5小時',
  seven_day: '7天',
  spend_limit: '額度',
}

function toSnapshot(
  context: SessionContextUsage,
  rateLimits: SessionRateLimit[],
  cost: SessionCost | undefined,
  limit: number | null,
): Snapshot {
  // 有讀到實際上限就用它（取與模型上限較小者），否則退回模型上限
  const window = limit && limit > 0 ? (context.window > 0 ? Math.min(context.window, limit) : limit) : context.window
  const percent =
    context.tokens !== undefined && window > 0
      ? Math.min(100, Math.round((context.tokens / window) * 100))
      : context.percent !== undefined && context.window > 0
        ? Math.min(100, Math.round((context.percent * context.window) / window))
        : undefined
  return {
    limits: rateLimits.map(l => ({ kind: l.kind, percentUsed: l.percentUsed, resetsAt: l.resetsAt })),
    contextPercent: percent,
    contextTokens: context.tokens,
    contextWindow: window > 0 ? window : undefined,
    usd: cost?.usd,
  }
}

function bar(fraction: number, width = 10): string {
  const filled = Math.max(0, Math.min(width, Math.round((fraction / 100) * width)))
  return '█'.repeat(filled) + '░'.repeat(width - filled)
}

function untilReset(iso: string | undefined, now: number): string {
  if (!iso) return ''
  const ms = Date.parse(iso) - now
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const min = Math.round(ms / 60000)
  const d = Math.floor(min / 1440)
  const h = Math.floor((min % 1440) / 60)
  const m = min % 60
  if (d > 0) return ` (${d}d${h}h 後重置)`
  if (h > 0) return ` (${h}h${m}m 後重置)`
  return ` (${m}m 後重置)`
}

// 百分比一律取整數顯示
// 限額以「剩餘 %」上色
function remainingColor(remaining: number): string {
  if (remaining <= 10) return 'error'
  if (remaining <= 30) return 'warning'
  return 'success'
}

// context 以「已用 %」上色
function usedColor(used: number): string | undefined {
  if (used >= 90) return 'error'
  if (used >= 80) return 'warning'
  return undefined
}

function kTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(1))}M`
  return n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`
}

// 重新讀取目前用量：/compact、/clear、/resume、換模型（context 上限改變）後，
// 不必等下一輪回應結束（session.measure）才更新
async function refresh($: EngineInterface) {
  const { usage, limit } = await measure($)
  await remember($, toSnapshot(usage.context, usage.rateLimits, usage.cost, limit))
}

// 讀用量，並以 summary breakdown（本機估算、不打 API）取得實際 context 上限
async function measure($: EngineInterface): Promise<{ usage: SessionUsage; limit: number | null }> {
  try {
    const usage = await $.session.usage({ breakdown: 'summary' })
    const raw = usage.context.breakdown?.rawMaxTokens
    const limit = typeof raw === 'number' && raw > 0 ? raw : null
    if (limit !== null) await update($, contextLimit, () => limit)
    return { usage, limit: limit ?? (await read($, contextLimit)) }
  } catch {
    return { usage: await $.session.usage(), limit: await read($, contextLimit) }
  }
}

// 每個指標跨過 已用 80%、90% 時各提醒一次；回落後可再次提醒
async function remember($: EngineInterface, s: Snapshot) {
  await update($, snapshot, () => s)
  const metrics: [string, string, number | undefined][] = [
    ['context', 'Context 已用', s.contextPercent],
    ...s.limits.map(l => [l.kind, `${NAMES[l.kind] ?? l.kind} 剩`, l.percentUsed] as [string, string, number]),
  ]
  const seen = await read($, warned)
  const levels: Record<string, number> = { ...seen }
  for (const [key, label, used] of metrics) {
    if (used === undefined) continue
    const level = used >= 90 ? 90 : used >= 80 ? 80 : 0
    if (level > (seen[key] ?? 0)) {
      const shown = key === 'context' ? Math.round(used) : Math.max(0, Math.round(100 - used))
      $.ui.toast(`用量提醒：${label} ${shown}%`)
    }
    levels[key] = level
  }
  await update($, warned, () => levels)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'usage-band', description: '顯示／隱藏輸入框上方的用量列' })
    const { usage, limit } = await measure($)
    await update($, snapshot, () => toSnapshot(usage.context, usage.rateLimits, usage.cost, limit))
    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await remember($, toSnapshot(e.context, e.rateLimits, e.cost, await read($, contextLimit)))
    return next(e)
  })

  // 壓縮後 context 用量下降
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    const r = await next(e)
    await refresh($)
    return r
  })

  // /clear、/resume、/branch、/rewind：換成另一段對話
  on('session.load', async ($, e, next) => {
    const r = await next(e)
    await refresh($)
    return r
  })

  // 每輪開始時（例如剛用 /model 換了 context 上限）先更新一次
  on('turn.start', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    await refresh($)
    return next(e)
  })

  on('command.run', { command: 'usage-band' }, async $ => {
    const hidden = await update($, isHidden, h => !h)
    return { text: hidden ? '用量列已隱藏，再輸入 /usage-band 可顯示。' : '用量列已顯示。' }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey || (await read($, isHidden))) return next(e)
    const s = await read($, snapshot)
    const { Box, Button, Text } = $.ui.resolve(e)
    const now = await $.clock.now()

    if (!s || (s.limits.length === 0 && s.contextPercent === undefined && !s.contextWindow)) {
      return (
        <Box>
          <Text dimColor>剩餘用量：等待第一次回應後顯示…</Text>
        </Box>
      )
    }

    const ctx = s.contextPercent
    const ctxTokens =
      s.contextTokens !== undefined && s.contextWindow ? ` (${kTokens(s.contextTokens)}/${kTokens(s.contextWindow)})` : ''
    // 已知上限、但還沒有新的用量（剛壓縮／換對話／換模型）
    const ctxPending = ctx === undefined && s.contextWindow ? `上限 ${kTokens(s.contextWindow)}，下次回應後更新` : undefined

    // 桌面版：表格式多行，每欄固定寬度，標籤／長條／百分比／說明各自對齊
    if (e.surface === 'desktop') {
      const COL = { label: 9, bar: 12, pct: 8 }
      const row = (key: string, label: string, fraction: number, pct: string, color: string | undefined, detail: string) => (
        <Box key={key} flexDirection="row">
          <Box width={COL.label}>
            <Text dimColor>{label}</Text>
          </Box>
          <Box width={COL.bar}>
            <Text color={color} dimColor={!color}>
              {bar(fraction)}
            </Text>
          </Box>
          <Box width={COL.pct} justifyContent="flex-end" paddingRight={2}>
            <Text color={color} dimColor={!color}>
              {pct}
            </Text>
          </Box>
          <Box flexGrow={1}>
            <Text dimColor>{detail}</Text>
          </Box>
        </Box>
      )

      return (
        <Box flexDirection="column">
          {s.limits.map((l: Limit) => {
            const remaining = Math.max(0, Math.round(100 - l.percentUsed))
            return row(
              l.kind,
              `${NAMES[l.kind] ?? l.kind} 剩`,
              remaining,
              `${remaining}%`,
              remainingColor(remaining),
              untilReset(l.resetsAt, now).replace(/^ \((.*)\)$/, '$1'),
            )
          })}
          {s.limits.length === 0 ? <Text dimColor>（非訂閱帳號，無限額資料）</Text> : null}
          {ctx !== undefined ? row('ctx', 'Context', ctx, `${Math.round(ctx)}%`, usedColor(ctx), ctxTokens.replace(/^ \((.*)\)$/, '$1')) : ctxPending ? row('ctx', 'Context', 0, '—', undefined, ctxPending) : null}
          <Box flexDirection="row" justifyContent="space-between" alignItems="center">
            <Text dimColor>{s.usd !== undefined ? `花費 $${s.usd.toFixed(2)}` : ''}</Text>
            <Button key="hide" label="隱藏" onPress={() => update($, isHidden, () => true)} />
          </Box>
        </Box>
      )
    }

    return (
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        {s.limits.map((l: Limit) => {
          const remaining = Math.max(0, Math.round(100 - l.percentUsed))
          return (
            <Text key={l.kind}>
              <Text dimColor>{NAMES[l.kind] ?? l.kind} 剩 </Text>
              <Text color={remainingColor(remaining)}>
                {bar(remaining)} {remaining}%
              </Text>
              <Text dimColor>{untilReset(l.resetsAt, now)}</Text>
            </Text>
          )
        })}
        {s.limits.length === 0 ? <Text dimColor>（非訂閱帳號，無限額資料）</Text> : null}
        {ctx !== undefined ? (
          <Text key="ctx" color={usedColor(ctx)} dimColor={!usedColor(ctx)}>
            Context 已用 {bar(ctx, 6)} {Math.round(ctx)}%{ctxTokens}
          </Text>
        ) : ctxPending ? (
          <Text key="ctx" dimColor>
            Context {ctxPending}
          </Text>
        ) : null}
        {s.usd !== undefined ? (
          <Text key="usd" dimColor>
            花費 ${s.usd.toFixed(2)}
          </Text>
        ) : null}
        <Button key="hide" label="隱藏" onPress={() => update($, isHidden, () => true)} />
      </Box>
    )
  })
}
