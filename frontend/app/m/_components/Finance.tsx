'use client'

/**
 * Finanças on the phone (lib/finance/core.ts is the model): how much money is
 * in the owner's name right now, box by box.
 *
 *   total            Σ of each box's "sua parte" (gross × share)
 *   garantido        total + entries marked Certo
 *   projeção         total + every entry
 *
 * Each box opens to its lines, each with the age of its value in words (the
 * server's freshness is the tone), and a "Digitar" for the lines the server
 * accepts typed. Under the boxes: the supplier message paste and the month's
 * spending. The numbers are the server's; nothing is added up here except
 * what the screen needs to say (counts of lines needing a look).
 */

import { useEffect, useMemo, useState } from 'react'
import type { FinanceLine, FinanceOperation, FinanceState } from '@/lib/finance/core'
import { Badge, Button, Chip, ErrorState, Icon, Skeleton } from '@/components/ui'
import { formatDate, formatMoney, formatPct, formatRelativeTime, formatSignedMoney, plural } from '@/lib/format'
import {
  ageBadge, boxSeries, detailSummary, projectionSeries, isTypeable, KIND_LABEL, linesNeedingLook, monthOf, seriesChange, transitRows,
} from '../_lib/financeView'
import { useFinance, type FinanceLoad, type ParsedInvoice } from '../_lib/useFinance'
import { MiniTiles } from './MiniTiles'
import { FinanceSpark } from './FinanceSpark'
import { FinanceExpenses } from './FinanceExpenses'
import { SupplierSheet, ValueSheet } from './FinanceSheets'
import { Strip } from './Top'
import s from '../m.module.css'

type FinSheet = { kind: 'value'; line: FinanceLine; opName: string } | { kind: 'supplier' } | null

export function FinanceView({ onClose }: { onClose: () => void }) {
  const fin = useFinance()
  const [sheet, setSheet] = useState<FinSheet>(null)
  // The age badges follow the minute.
  const [now, setNow] = useState(() => new Date()) // clock-ok: age badges of balance readings, not a period
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 60_000) // clock-ok: age badges tick each minute
    return () => clearInterval(t)
  }, [])

  if (fin.error?.kind === 'session') {
    return (
      <div className={s.gate} role="alert">
        <p>Sessão expirada neste aparelho</p>
        <p>Abra o link de acesso de novo para ver as finanças.</p>
      </div>
    )
  }

  const data = fin.data
  return (
    <>
      <header className={s.header}>
        <button type="button" className={s.finBack} onClick={onClose} aria-label="Voltar às lojas">
          <Icon name="chevRight" size={16} className={s.finBackIcon} /> Lojas
        </button>
        <span className={s.brandName}>Finanças</span>
        <div className={s.headRight}>
          {fin.fetchedAt && <span className={s.fresh}>{formatRelativeTime(new Date(fin.fetchedAt), now)}</span>}
          <button type="button" className={s.iconBtn} onClick={() => fin.load(true)} disabled={fin.loading}
            aria-label={fin.loading ? 'Lendo de novo' : 'Ler de novo (inclui o Meta)'}>
            {fin.loading ? <span className={s.spin} aria-hidden="true" /> : <Icon name="refresh" size={17} />}
          </button>
        </div>
      </header>

      {fin.error && data && (
        <Strip tone="warn" icon="alert">
          Não atualizou: {fin.error.message}.{' '}
          <button type="button" className={s.linkBtn} onClick={() => fin.load()}>Tentar de novo</button>
        </Strip>
      )}

      {!data ? (
        fin.error ? (
          <div className={s.content}>
            <ErrorState title="Finanças indisponível" action={<Button icon="refresh" onClick={() => fin.load()}>Tentar de novo</Button>}>
              {fin.error.message}
            </ErrorState>
          </div>
        ) : <FinanceSkeleton />
      ) : data.operations.length === 0 ? (
        <div className={s.content}>
          <p className={s.note}>Nenhuma operação cadastrada ainda.</p>
        </div>
      ) : (
        <FinanceBody data={data} now={now} fin={fin} onType={(line, opName) => setSheet({ kind: 'value', line, opName })}
          onSupplier={() => setSheet({ kind: 'supplier' })} />
      )}

      {sheet?.kind === 'value' && (
        <ValueSheet line={sheet.line} opName={sheet.opName} now={now} onClose={() => setSheet(null)}
          onSave={async amount => { await fin.act({ action: 'setValue', lineKey: sheet.line.key, amount }) }} />
      )}
      {sheet?.kind === 'supplier' && (
        <SupplierSheet parse={fin.parseSupplier} onClose={() => setSheet(null)}
          save={(invoices: ParsedInvoice[]) => fin.act({ action: 'addSupplierInvoices', invoices })} />
      )}
    </>
  )
}

function FinanceBody({ data, now, fin, onType, onSupplier }: {
  data: FinanceState
  now: Date
  fin: FinanceLoad
  onType: (line: FinanceLine, opName: string) => void
  onSupplier: () => void
}) {
  const t = data.totals
  const totalSeries = useMemo(() => boxSeries(data.history, null, data.today), [data.history, data.today])
  const totalChange = seriesChange(totalSeries)
  const projSeries = useMemo(() => projectionSeries(data.history, data.today), [data.history, data.today])
  const certain = data.entries.filter(e => e.certainty === 'Certo')
  const unread = data.metaUnread

  return (
    <div className={s.content}>
      <section className={s.finCard} aria-label="Seu dinheiro agora">
        <div className={s.finTotalLabel}>Seu dinheiro agora</div>
        <div className={s.finTotal}>{formatMoney(t.total)}</div>
        <MiniTiles label="Garantido e projeção" tiles={[
          { label: 'Garantido', value: formatMoney(t.guaranteed), sub: certain.length ? `+ ${plural(certain.length, 'entrada certa', 'entradas certas')}` : 'sem entradas certas', info: 'O total mais as entradas marcadas como Certo.' },
          { label: 'Projeção', value: formatMoney(t.projection), sub: `+ ${plural(data.entries.length, 'entrada', 'entradas')}`, info: 'O total mais todas as entradas, certas ou não.' },
        ]} />
        <p className={s.note}>{data.metaError ? 'Meta a cobrar: sem leitura agora.' : <>Já descontado: <b>{formatMoney(t.metaMine)}</b> do Meta que ainda não saiu do banco: o que ele vai cobrar e o que já cobrou e o banco ainda não mostra (sua parte).</>}</p>
        <FinanceSpark points={totalSeries} label="Total e projeção nos últimos 30 dias"
          second={{ points: projSeries, name: 'Projeção', mainName: 'Total' }}
          idle={totalChange ? <span>30 dias: <b>{formatSignedMoney(totalChange.change)}</b> desde {formatDate(totalChange.from.date, data.today)}</span> : <span>Histórico de 30 dias</span>} />
      </section>

      {data.metaError && <Strip tone="warn" icon="alert">{data.metaError}: o total está sem o que o Meta vai cobrar.</Strip>}
      {unread.length > 0 && (
        <Strip tone="warn" icon="alert">
          {plural(unread.length, 'conta de anúncio sem leitura', 'contas de anúncio sem leitura')}: {[...new Set(unread.map(u => u.store))].join(', ')}. O que elas devem ao Meta não está no total.
        </Strip>
      )}
      {data.metaUnassigned.length > 0 && (
        <Strip tone="info" icon="info">
          Meta a cobrar de lojas fora de qualquer caixa: {data.metaUnassigned.map(m => `${m.store} ${formatMoney(m.owedUsd)}`).join(', ')}.
        </Strip>
      )}

      <div className={s.secLabel}>Caixas <span>sua parte</span></div>
      {data.operations.map(op => (
        <OperationCard key={op.key} op={op} data={data} now={now} onType={line => onType(line, op.name)} />
      ))}

      {data.entries.length > 0 && <EntriesCard data={data} />}

      <Button icon="sum" onClick={onSupplier} className={s.finWide}>Colar cobrança do fornecedor</Button>
      {fin.loading && <p className={s.note} aria-live="polite">Lendo de novo…</p>}

      <div className={s.secLabel}>Gastos</div>
      <FinanceExpenses thisMonth={monthOf(data.today)} />
    </div>
  )
}

function OperationCard({ op, data, now, onType }: { op: FinanceOperation; data: FinanceState; now: Date; onType: (line: FinanceLine) => void }) {
  const [open, setOpen] = useState(false)
  const series = useMemo(() => boxSeries(data.history, op.key, data.today), [data.history, op.key, data.today])
  const change = seriesChange(series)
  const look = linesNeedingLook(op.lines)
  const partial = op.share < 1

  return (
    <section className={s.finCard} aria-label={op.name}>
      <button type="button" className={s.finOpHead} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={s.finOpName}>
          {op.name}
          <span className={s.rowTags}>
            {partial && <Chip tone="neu" size="sm">{formatPct(op.share * 100, { digits: 0 })} sua</Chip>}
            {look > 0 && <Chip tone="warn" size="sm" icon="alert">{plural(look, 'linha para olhar', 'linhas para olhar')}</Chip>}
          </span>
        </span>
        <span className={s.rowVal}>
          <b className={op.mine < 0 ? s.finNeg : undefined}>{formatMoney(op.mine)}</b>
          {partial && <small>bruto {formatMoney(op.gross)}</small>}
        </span>
        <Icon name={open ? 'chevUp' : 'chev'} size={16} className={s.finChev} />
      </button>
      <FinanceSpark points={series} label={`${op.name}, sua parte nos últimos 30 dias`}
        idle={change ? <span>30 dias: <b>{formatSignedMoney(change.change)}</b></span> : null} />
      {open && (
        <ul className={s.finLines}>
          {op.lines.map(l => <LineRow key={l.key} line={l} partial={partial} now={now} onType={() => onType(l)} />)}
          {op.note && <li className={s.note}>{op.note}</li>}
        </ul>
      )}
    </section>
  )
}

function LineRow({ line, partial, now, onType }: { line: FinanceLine; partial: boolean; now: Date; onType: () => void }) {
  const badge = ageBadge(line, now)
  const summary = detailSummary(line)
  const transit = line.kind === 'in_transit' ? transitRows(line.detail).slice(0, 5) : []
  return (
    <li className={s.finLine}>
      <div className={s.finLineMain}>
        <span className={s.finLineName}>{line.name}</span>
        <span className={s.rowTags}>
          <Badge tone={badge.tone} title={badge.title}>{badge.label}</Badge>
          <span className={s.finKind}>{KIND_LABEL[line.kind]}</span>
        </span>
        {summary && <span className={s.rowSub}>{summary}</span>}
        {transit.length > 0 && (
          <ul className={s.finTransit}>
            {transit.map((r, i) => <li key={i}><span>{r.date ? formatDate(r.date) : ''} {r.who}</span><span className={s.finMono}>{formatMoney(r.amount)}</span></li>)}
          </ul>
        )}
        {line.error && <span className={s.finWarnText}>{line.error}</span>}
      </div>
      <div className={s.rowVal}>
        <b className={line.value === null ? s.mutedVal : line.signed < 0 ? s.finNeg : undefined}>
          {line.value === null ? '—' : formatMoney(line.signed)}
        </b>
        {partial && line.value !== null && <small>sua {formatMoney(line.mine)}</small>}
        {isTypeable(line.kind) && <Button size="sm" variant="ghost" onClick={onType}>Digitar</Button>}
      </div>
    </li>
  )
}

function EntriesCard({ data }: { data: FinanceState }) {
  const [open, setOpen] = useState(false)
  const sum = data.entries.reduce((t, e) => t + e.amount, 0)
  return (
    <section className={s.finCard} aria-label="Entradas previstas">
      <button type="button" className={s.finOpHead} aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className={s.finOpName}>Entradas previstas<small className={s.finKind}>{plural(data.entries.length, 'entrada', 'entradas')}</small></span>
        <span className={s.rowVal}><b>{formatSignedMoney(sum)}</b></span>
        <Icon name={open ? 'chevUp' : 'chev'} size={16} className={s.finChev} />
      </button>
      {open && (
        <ul className={s.finLines}>
          {data.entries.map(e => (
            <li key={e.id} className={s.finLine}>
              <div className={s.finLineMain}>
                <span className={s.finLineName}>{e.description}</span>
                <span className={s.rowTags}>
                  <Chip tone={e.certainty === 'Certo' ? 'pos' : e.certainty === 'Provável' ? 'neu' : 'mut'} size="sm">{e.certainty}</Chip>
                  {e.date && <span className={s.finKind}>{formatDate(e.date, data.today)}</span>}
                </span>
                {e.note && <span className={s.rowSub}>{e.note}</span>}
              </div>
              <div className={s.rowVal}><b>{formatSignedMoney(e.amount)}</b></div>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function FinanceSkeleton() {
  return (
    <div className={s.content} aria-busy="true" aria-label="Carregando finanças">
      <div className={s.finCard}>
        <Skeleton width={140} height={14} />
        <Skeleton width={200} height={36} style={{ marginTop: 8 }} />
        <Skeleton height={56} radius={12} style={{ marginTop: 12 }} />
      </div>
      {[0, 1, 2].map(i => (
        <div key={i} className={s.finCard}><Skeleton width="60%" height={18} /><Skeleton height={30} style={{ marginTop: 10 }} /></div>
      ))}
    </div>
  )
}
