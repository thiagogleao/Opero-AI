'use client'

/**
 * "Resultado da conta" under the phone's number band: what the Opero
 * account(s) of the selection made once the bank charges the engine never
 * sees are paid (lib/views/accountCash). Lucro above stays the headline; this
 * card is smaller and says how it gets from lucro to the account result.
 *
 * Tapping it opens a sheet with each account's charges, the rows "a
 * conferir" (not counted) and what was left out of the list (Meta, supplier,
 * transfers…), counted and summed.
 *
 * Fetched on its own (GET /api/mobile/charges), never by the 45 s poll. Until
 * the first answer arrives nothing is drawn, and an answer without accounts
 * (tables not set up, an archived store) draws nothing either.
 */

import { useState } from 'react'
import { Chip, Icon, Money } from '@/components/ui'
import { formatDate, formatMoney } from '@/lib/format'
import type { Selection } from '@/lib/period'
import { useAccountCash } from '../_lib/useAccountCash'
import {
  accountCashFigures, accountCashLabel, accountNotes, chargeMeta, chargesCount, checksLabel, formulaLine, storesLine,
  type AccountCashAccount, type AccountCashView, type MobileChargesResponse,
} from '../_lib/charges'
import { Sheet } from './Sheet'
import c from './accountCash.module.css'
import sh from '../sheet.module.css'

export function AccountCash({ sel, forceSignal, homeRange, pollSignal = 0 }: {
  sel: Selection | null
  forceSignal: number
  /** "from|to" of the home answer on screen, only when it answers this selection. */
  homeRange: string | null
  /** home.fetchedAt: a home poll refetches the card once it is stale. */
  pollSignal?: number
}) {
  const d = useAccountCash(sel, forceSignal, homeRange, pollSignal)
  const [open, setOpen] = useState(false)
  const current = d.data && d.dataKey === d.key ? d.data : null
  // The previous selection's card, dimmed, while this one loads.
  const shown = current ?? d.data
  const error = d.error && d.errorKey === d.key ? d.error : null
  const loading = d.loadingKey === d.key && d.key !== null

  if (error && !current) {
    return (
      <section className={c.card} aria-label="Resultado da conta">
        <span className={c.error}>
          <span>{error.kind === 'session' ? error.message : `Resultado da conta indisponível: ${error.message}`}</span>
          {error.kind !== 'session' && <button type="button" className={c.more} onClick={d.reload}>Tentar de novo</button>}
        </span>
      </section>
    )
  }
  if (!shown?.view) return null
  const stale = !current
  const view = shown.view

  return (
    <>
      <CashCard view={view} busy={stale || loading} onOpen={stale ? undefined : () => setOpen(true)} />
      {open && current?.view && <ChargesSheet answer={current} view={current.view} onClose={() => setOpen(false)} />}
    </>
  )
}

function CashCard({ view, busy, onOpen }: { view: AccountCashView; busy: boolean; onOpen?: () => void }) {
  const t = accountCashFigures(view)
  const several = view.accounts.length > 1
  const checks = checksLabel(t)
  const notes = accountNotes(view)
  return (
    <button
      type="button" className={`${c.card}${busy ? ` ${c.busy}` : ''}`} onClick={onOpen} disabled={!onOpen}
      aria-haspopup="dialog" aria-busy={busy || undefined}
    >
      <span className={c.label}>
        <span>{accountCashLabel(view)}</span>
        <span className={c.more}>ver cobranças<Icon name="chevRight" size={12} /></span>
      </span>
      <span className={`${c.value}${t.result < 0 ? ` ${c.neg}` : ''}`}>{formatMoney(t.result)}</span>
      <span className={c.formula}>{formulaLine(t)}</span>
      {!several && view.accounts[0] && view.accounts[0].stores.length > 0 && <span className={c.sub}>{storesLine(view.accounts[0])}</span>}
      {several && (
        <span className={c.accounts}>
          {view.accounts.map(a => (
            <span key={a.userId} className={c.account}>
              <span>{a.name}</span>
              <span className={`${c.accountVal}${a.result < 0 ? ` ${c.neg}` : ''}`}>{formatMoney(a.result)}</span>
            </span>
          ))}
        </span>
      )}
      {(checks || notes.length > 0) && (
        <span className={c.tags}>
          {checks && <Chip tone="warn" icon="alert" size="sm">{checks}</Chip>}
          {notes.map(n => <Chip key={n} tone="mut" size="sm">{n}</Chip>)}
        </span>
      )}
    </button>
  )
}

function ChargesSheet({ answer, view, onClose }: { answer: MobileChargesResponse; view: AccountCashView; onClose: () => void }) {
  const several = view.accounts.length > 1
  return (
    <Sheet
      title={several ? 'Cobranças das contas' : `Cobranças da conta · ${view.accounts[0]?.name ?? ''}`}
      lede={<>
        {answer.rangeLabel}. Cobranças que saem do banco de cada conta e o Opero não conta no lucro (apps, plano da Shopify, domínios, comissões).
        Saem da conta inteira, nunca de uma loja. O dia do banco é o de São Paulo: uma cobrança perto da meia-noite pode cair um dia antes ou depois no calendário de Tóquio.
      </>}
      onClose={onClose}
    >
      {several && (
        <div className={sh.group}>
          <div className={sh.groupTitle}>Todas as contas</div>
          <Summary figures={view.total} />
        </div>
      )}
      {view.accounts.map(a => <AccountSection key={a.userId} a={a} several={several} />)}
    </Sheet>
  )
}

function Summary({ figures }: { figures: AccountCashView['total'] }) {
  return (
    <div className={c.box}>
      <div className={c.sum}><span>Lucro</span><span className={c.sumVal}><Money value={figures.operatingProfit} /></span></div>
      <div className={c.sum}><span>− Reembolsos e chargebacks</span><span className={c.sumVal}><Money value={-figures.adjustments} /></span></div>
      <div className={c.sum}><span>− Cobranças da conta ({figures.chargeCount})</span><span className={c.sumVal}><Money value={-figures.charges} /></span></div>
      <div className={`${c.sum} ${c.sumTotal}`}><span>= Resultado da conta</span><span className={c.sumVal}><Money value={figures.result} /></span></div>
    </div>
  )
}

function AccountSection({ a, several }: { a: AccountCashAccount; several: boolean }) {
  return (
    <>
      <div className={sh.group}>
        <div className={sh.groupTitle}>{several ? a.name : 'Resultado'}</div>
        <Summary figures={a} />
        <p className={c.note}>
          {a.stores.length ? `Lucro de ${storesLine(a)}` : 'Nenhuma loja com custos nesta conta'}
          {a.excluded.length ? `; ${a.excluded.join(' e ')} fora (sem custos)` : ''}.
          {a.coverageNote ? ` Período incompleto: ${a.coverageNote}.` : ''}
        </p>
      </div>

      <div className={sh.group}>
        <div className={sh.groupTitle}>Cobranças{several ? ` · ${a.name}` : ''} · {chargesCount(a.chargeCount)}</div>
        <div className={c.box}>
          {a.items.length === 0 ? (
            <div className={c.empty}>Nenhuma cobrança no período</div>
          ) : (
            <ul className={c.list}>
              {a.items.map(i => (
                <li key={`${i.source}:${i.extId}`} className={c.row}>
                  <span className={c.rowName}>{i.counterparty || 'Sem nome'}</span>
                  <span className={c.rowVal}>{i.amount === null ? 'sem valor' : <Money value={-i.amount} />}</span>
                  <span className={c.rowSub}>{formatDate(i.date)} · {chargeMeta(i)}{i.by === 'regra' ? ' · por regra' : ''}</span>
                </li>
              ))}
              {a.items.length > 1 && (
                <li className={c.row}>
                  <span className={c.rowName}>Total</span>
                  <span className={c.rowVal}><Money value={-a.charges} /></span>
                </li>
              )}
            </ul>
          )}
        </div>
      </div>

      {a.checks.length > 0 && (
        <div className={sh.group}>
          <div className={sh.groupTitle}>A conferir{several ? ` · ${a.name}` : ''} · {checksLabel(a)}</div>
          <div className={c.box}>
            <ul className={c.list}>
              {a.checks.map(i => (
                <li key={`${i.source}:${i.extId}`} className={c.row}>
                  <span className={c.rowName}>{i.counterparty || 'Sem nome'}</span>
                  <span className={c.rowVal}>{i.amount === null ? 'sem valor' : <Money value={-i.amount} tone="mut" />}</span>
                  <span className={c.rowSub}>{formatDate(i.date)} · {chargeMeta(i)} · {i.reason}</span>
                </li>
              ))}
            </ul>
          </div>
          <p className={c.note}>Fora do total até serem conferidas.</p>
        </div>
      )}

      {a.out.length > 0 && (
        <div className={sh.group}>
          <div className={sh.groupTitle}>Fora desta lista{several ? ` · ${a.name}` : ''}</div>
          <div className={c.box}>
            {a.out.map(o => (
              <div key={o.reason} className={c.sum}>
                <span>{o.label} · {o.count}</span>
                <span className={c.sumVal}><Money value={o.total} tone="mut" /></span>
              </div>
            ))}
          </div>
        </div>
      )}
    </>
  )
}
