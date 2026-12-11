'use client'

/**
 * The month's spending on the phone (GET ?view=expenses): the total, the top
 * categories with a tap to see who was paid, what is still uncategorised and
 * what came in. Read-only here: categorising a movement is a desktop job (it
 * needs the whole list and the rule to remember).
 */

import { useState } from 'react'
import { Button, ErrorState, Skeleton } from '@/components/ui'
import { formatDdMm, formatMoney, plural } from '@/lib/format'
import { monthName, shiftMonth } from '../_lib/financeView'
import { useExpenses } from '../_lib/useFinance'
import s from '../m.module.css'

/** Personal first: that is what the owner asked to see split out. */
const SIDES = ['Pessoal', 'Empresa'] as const

export function FinanceExpenses({ thisMonth }: { thisMonth: string }) {
  const [month, setMonth] = useState(thisMonth)
  const [mine, setMine] = useState(true)
  const [shut, setShut] = useState<string[]>([])
  const [open, setOpen] = useState<string | null>(null)
  const exp = useExpenses(month, mine)
  const year = thisMonth.slice(0, 4)
  const groups = exp.data ? [...exp.data.groups].sort((a, b) => b.total - a.total) : []
  const max = groups.length ? Math.max(...groups.map(g => Math.abs(g.total))) : 0
  const unc = exp.data?.uncategorized ?? []
  const uncTotal = unc.reduce((t, u) => t + Math.abs(u.amountUsd), 0)

  const go = (delta: number) => { setMonth(m => shiftMonth(m, delta)); setOpen(null) }

  return (
    <section className={s.finCard} aria-label="Gastos do mês">
      <div className={s.finExpHead}>
        <button type="button" className={s.iconBtn} onClick={() => go(-1)} aria-label="Mês anterior">‹</button>
        <div className={s.finExpTitle}>
          <span>Gastos de {monthName(month, year)}</span>
          <b className={s.finMono}>{exp.data ? formatMoney(exp.data.total) : '—'}</b>
        </div>
        <button type="button" className={s.iconBtn} onClick={() => go(1)} disabled={month >= thisMonth} aria-label="Próximo mês">›</button>
      </div>
      <div className={s.finSeg} role="group" aria-label="De quem é o gasto">
        <button type="button" aria-pressed={mine} onClick={() => setMine(true)}>Minha parte</button>
        <button type="button" aria-pressed={!mine} onClick={() => setMine(false)}>Total das operações</button>
      </div>

      {exp.error && !exp.data ? (
        <ErrorState title="Gastos indisponíveis" action={<Button size="sm" icon="refresh" onClick={exp.reload}>Tentar de novo</Button>}>
          {exp.error.message}
        </ErrorState>
      ) : !exp.data ? (
        <div className={s.stack} aria-busy="true" aria-label="Carregando gastos">
          <Skeleton height={18} /><Skeleton height={18} width="80%" /><Skeleton height={18} width="60%" />
        </div>
      ) : (
        <>
          {groups.length === 0 ? (
            <p className={s.note}>Nenhum gasto categorizado em {monthName(month, year)}.</p>
          ) : (
            SIDES.map(side => {
              const list = groups.filter(g => g.group === side)
              if (!list.length) return null
              const sum = list.reduce((t, g) => t + g.total, 0)
              const closed = shut.includes(side)
              return (
                <div key={side} className={s.stack}>
                  <button type="button" className={s.finExpBtn} aria-expanded={!closed} onClick={() => setShut(x => closed ? x.filter(y => y !== side) : [...x, side])}>
                    <span className={s.finExpName}>
                      <b>{side}</b>
                      <small>{plural(list.length, 'categoria', 'categorias')}</small>
                    </span>
                    <b className={s.finMono}>{formatMoney(sum)}</b>
                  </button>
                  {!closed && (
                    <ul className={s.list}>
                      {list.map(g => {
                        const k = `${g.kind}|${g.category}`
                        const isOpen = open === k
                        return (
                          <li key={k} className={s.finExpRow}>
                            <button type="button" className={s.finExpBtn} aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : k)}>
                              <span className={s.finExpName}>
                                {g.category}
                                <small>{plural(g.count, 'lançamento', 'lançamentos')}</small>
                              </span>
                              <b className={s.finMono}>{formatMoney(g.total)}</b>
                              {/* a thin share of the biggest category: reading order, not a chart */}
                              <span className={s.finExpBar} aria-hidden="true"><i style={{ width: `${max ? (Math.abs(g.total) / max) * 100 : 0}%` }} /></span>
                            </button>
                            {isOpen && (
                              <ul className={s.finExpItems}>
                                {[...g.items].sort((a, b) => b.total - a.total).map(it => (
                                  <li key={it.counterparty}>
                                    <span>{it.counterparty || 'sem nome'}{it.count > 1 ? <small> ×{it.count}</small> : null}</span>
                                    <span className={s.finMono}>{formatMoney(it.total)}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </div>
              )
            })
          )}
          {exp.data.thirdPartyAds.spent !== 0 || exp.data.thirdPartyAds.received !== 0 ? (
            <p className={s.note}>
              Anúncios para terceiros: gastou {formatMoney(exp.data.thirdPartyAds.spent)}, recebeu {formatMoney(exp.data.thirdPartyAds.received)}.
            </p>
          ) : null}
          {exp.data.withdrawals.items.length > 0 && (
            <p className={s.note}>
              Retiradas de sócios (não são gasto): {formatMoney(exp.data.withdrawals.total)} em {plural(exp.data.withdrawals.items.length, 'movimento', 'movimentos')}.
            </p>
          )}
          {unc.length > 0 && (
            <details className={s.finUnmatched}>
              <summary>{plural(unc.length, 'movimento sem categoria', 'movimentos sem categoria')} · {formatMoney(uncTotal)}</summary>
              <ul>
                {unc.slice(0, 30).map(u => (
                  <li key={u.id}>{formatDdMm(u.occurredAt.slice(0, 10))} · {u.counterparty || u.description || u.source} · {formatMoney(u.amountUsd)}</li>
                ))}
                {unc.length > 30 && <li>… e mais {unc.length - 30}. Categorize no computador.</li>}
              </ul>
            </details>
          )}
          {exp.data.income.length > 0 && (
            <p className={s.note}>
              Entrou: {exp.data.income.map(i => `${i.category} ${formatMoney(i.total)}`).join(' · ')}
            </p>
          )}
          {exp.loading && <p className={s.note}>Atualizando…</p>}
        </>
      )}
    </section>
  )
}
