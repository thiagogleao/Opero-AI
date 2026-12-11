'use client'

/**
 * A box's last 30 days on the phone: one line from the daily closes (23:50
 * Brasília), with gaps where a day has no close. One series, so no legend;
 * steel blue, never the profit green (a balance going up is not profit). A
 * tap (or hover) on it reads that day's value in the caption under it; the
 * caption otherwise shows what the parent passes (the change over the window).
 */

import { useMemo, useState, type PointerEvent, type ReactNode } from 'react'
import { formatDdMm, formatMoney } from '@/lib/format'
import type { SeriesPoint } from '../_lib/financeView'
import s from '../m.module.css'

const W = 300
const H = 36
const PAD = 3

export function FinanceSpark({ points, label, idle }: { points: SeriesPoint[]; label: string; idle?: ReactNode }) {
  const [active, setActive] = useState<number | null>(null)
  const geo = useMemo(() => {
    const known = points.filter(p => p.value !== null).map(p => p.value!)
    if (known.length < 2) return null
    let lo = Math.min(...known), hi = Math.max(...known)
    if (hi - lo < 1) { lo -= 1; hi += 1 }
    const n = points.length
    const x = (i: number) => (n === 1 ? W / 2 : (i / (n - 1)) * W)
    const y = (v: number) => PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD)
    // one line through every known close: the imported history has a point
    // every few days, and dots alone read as noise
    const runs = [points.flatMap((p, i) => p.value === null ? [] : [`${x(i).toFixed(1)},${y(p.value).toFixed(1)}`]).join(' ')]
    const lastIdx = points.map(p => p.value !== null).lastIndexOf(true)
    // lone days (a close between two gaps) get a dot, or they would not show
    const lone: { p: SeriesPoint; i: number }[] = []
    return { x, y, runs, lastIdx, lone, zero: lo < 0 && hi > 0 ? y(0) : null }
  }, [points])

  if (!geo) return <div className={s.finSparkEmpty}>{points.some(p => p.value !== null) ? 'O gráfico começa hoje: ganha um ponto por dia, no fechamento das 23:50.' : `Sem fechamentos nos últimos ${points.length} dias.`}</div>

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const rel = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
    setActive(Math.round(rel * (points.length - 1)))
  }
  const last = points[geo.lastIdx]
  const a = active !== null ? points[active] : null
  const pct = (i: number) => `${(geo.x(i) / W) * 100}%`

  return (
    <div className={s.finSpark}>
      <div
        className={s.finSparkPlot}
        role="img"
        aria-label={`${label}: ${formatMoney(last.value)} em ${formatDdMm(last.date)}`}
        onPointerDown={pick}
        onPointerMove={e => { if (e.pointerType === 'mouse' || e.buttons) pick(e) }}
        onPointerLeave={e => { if (e.pointerType === 'mouse') setActive(null) }}
      >
        <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" aria-hidden="true">
          {geo.zero !== null && <line x1={0} x2={W} y1={geo.zero} y2={geo.zero} className={s.finSparkZero} vectorEffect="non-scaling-stroke" />}
          {geo.runs.map((pts, i) => <polyline key={i} points={pts} className={s.finSparkLine} vectorEffect="non-scaling-stroke" />)}
        </svg>
        {geo.lone.map(({ p, i }) => (
          <span key={p.date} className={s.finSparkDot} style={{ left: pct(i), top: geo.y(p.value!) }} />
        ))}
        <span className={s.finSparkDot} style={{ left: pct(geo.lastIdx), top: geo.y(last.value!) }} />
        {a && active !== null && <span className={s.finSparkHair} style={{ left: pct(active) }} />}
      </div>
      <div className={s.finSparkCap} aria-live="polite">
        {a ? <span><b>{formatDdMm(a.date)}</b> {a.value === null ? 'sem fechamento' : formatMoney(a.value)}</span> : idle}
      </div>
    </div>
  )
}
