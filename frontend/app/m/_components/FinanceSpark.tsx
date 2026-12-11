'use client'

/**
 * A box's last 30 days on the phone: one line from the daily closes (23:50
 * Brasília), with gaps where a day has no close. One series, so no legend;
 * steel blue, never the profit green (a balance going up is not profit). A
 * tap (or hover) on it reads that day's value in the caption under it; the
 * caption otherwise shows what the parent passes (the change over the window).
 * An optional second series (the projection) is drawn dashed on the same scale.
 */

import { useMemo, useState, type PointerEvent, type ReactNode } from 'react'
import { formatDdMm, formatMoney } from '@/lib/format'
import type { SeriesPoint } from '../_lib/financeView'
import s from '../m.module.css'

const W = 300
const H = 36
const PAD = 3

export function FinanceSpark({ points, label, idle, second }: {
  points: SeriesPoint[]; label: string; idle?: ReactNode
  /** drawn dashed, same days and scale; its name labels it in the caption */
  second?: { points: SeriesPoint[]; name: string; mainName: string }
}) {
  const [active, setActive] = useState<number | null>(null)
  const geo = useMemo(() => {
    const known = points.filter(p => p.value !== null).map(p => p.value!)
    const scale = [...known, ...(second?.points ?? []).filter(p => p.value !== null).map(p => p.value!)]
    if (known.length < 2) return null
    let lo = Math.min(...scale), hi = Math.max(...scale)
    if (hi - lo < 1) { lo -= 1; hi += 1 }
    const n = points.length
    const x = (i: number) => (n === 1 ? W / 2 : (i / (n - 1)) * W)
    const y = (v: number) => PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD)
    // one line through every known close: the imported history has a point
    // every few days, and dots alone read as noise
    const line = (list: SeriesPoint[]) => list.flatMap((p, i) => p.value === null ? [] : [`${x(i).toFixed(1)},${y(p.value).toFixed(1)}`]).join(' ')
    const runs = [line(points)]
    const secondRun = second && second.points.filter(p => p.value !== null).length >= 2 ? line(second.points) : null
    const secondLast = second ? second.points.map(p => p.value !== null).lastIndexOf(true) : -1
    const lastIdx = points.map(p => p.value !== null).lastIndexOf(true)
    // lone days (a close between two gaps) get a dot, or they would not show
    const lone: { p: SeriesPoint; i: number }[] = []
    return { x, y, runs, lastIdx, lone, secondRun, secondLast, zero: lo < 0 && hi > 0 ? y(0) : null }
  }, [points, second])

  if (!geo) return <div className={s.finSparkEmpty}>{points.some(p => p.value !== null) ? 'O gráfico começa hoje: ganha um ponto por dia, no fechamento das 23:50.' : `Sem fechamentos nos últimos ${points.length} dias.`}</div>

  const pick = (e: PointerEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    const rel = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width))
    setActive(Math.round(rel * (points.length - 1)))
  }
  const last = points[geo.lastIdx]
  const a = active !== null ? points[active] : null
  const a2 = active !== null && second ? second.points[active] : null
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
          {geo.secondRun && <polyline points={geo.secondRun} className={s.finSparkProj} vectorEffect="non-scaling-stroke" />}
          {geo.runs.map((pts, i) => <polyline key={i} points={pts} className={s.finSparkLine} vectorEffect="non-scaling-stroke" />)}
        </svg>
        {geo.lone.map(({ p, i }) => (
          <span key={p.date} className={s.finSparkDot} style={{ left: pct(i), top: geo.y(p.value!) }} />
        ))}
        {geo.secondRun && second && geo.secondLast >= 0 && (
          <span className={`${s.finSparkDot} ${s.finSparkDotProj}`} style={{ left: pct(geo.secondLast), top: geo.y(second.points[geo.secondLast].value!) }} />
        )}
        <span className={s.finSparkDot} style={{ left: pct(geo.lastIdx), top: geo.y(last.value!) }} />
        {a && active !== null && <span className={s.finSparkHair} style={{ left: pct(active) }} />}
      </div>
      <div className={s.finSparkCap} aria-live="polite">
        {a ? (
          <span><b>{formatDdMm(a.date)}</b> {a.value === null ? 'sem fechamento' : <>{second ? `${second.mainName} ` : ''}{formatMoney(a.value)}</>}
            {second && a2 && a2.value !== null && <> · {second.name} {formatMoney(a2.value)}</>}</span>
        ) : idle}
      </div>
      {geo.secondRun && second && (
        <div className={s.finSparkKey} aria-hidden="true">
          <span><i className={s.finSparkKeyMain} />{second.mainName}</span>
          <span><i className={s.finSparkKeyProj} />{second.name}</span>
        </div>
      )}
    </div>
  )
}
