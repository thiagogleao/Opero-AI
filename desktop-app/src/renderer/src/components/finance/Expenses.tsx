import { useCallback, useEffect, useRef, useState } from 'react'
import type { ExpensesReport } from '../../../../preload'
import { money, monthLabel, shiftMonth, dayTime, errText } from './format'
import { card, input, th, td, tdNum, thNum, SectionTitle, Banner, Button, Segmented, Chevron, Loading, Tag } from './ui'
import type { Act } from './OperationCard'

/**
 * Gastos: where the month's money went, by category, each one opening to who
 * was paid ("este mês os gastos pessoais foram X: restaurantes Y, farmácia Z;
 * a empresa gastou X em plataformas de IA, Y no Higgsfield"). Movements no
 * rule recognised wait at the bottom for a category.
 */

/** Answers kept while the app is open, per month and view: switching tabs does not ask again. */
const cache = new Map<string, ExpensesReport>()
const cacheKey = (month: string, mine: boolean) => `${month}|${mine ? 1 : 0}`

const KIND_LABEL: Record<string, string> = {
  personal: 'Pessoais', pessoal: 'Pessoais', business: 'Empresa', empresa: 'Empresa', company: 'Empresa',
  ads: 'Anúncios', anuncios: 'Anúncios', supplier: 'Fornecedor', fornecedor: 'Fornecedor',
  transfer: 'Transferências', withdrawal: 'Retiradas', fees: 'Tarifas', tax: 'Impostos', other: 'Outros',
  // the kinds transactions.ts actually writes (categories.ts TX_KINDS)
  expense: 'Gastos', income: 'Entradas', internal: 'Entre suas contas', reimbursement: 'Reembolsos',
  third_party_ads: 'Anúncios para terceiros', payout: 'Payouts', fx: 'Câmbio e taxas',
}
const kindLabel = (k: string) => KIND_LABEL[k] ?? (k ? k[0].toUpperCase() + k.slice(1) : 'Sem tipo')

export default function Expenses({ today, act, busy }: { today: string; act: Act; busy: boolean }) {
  const [month, setMonth] = useState(today.slice(0, 7))
  const [mine, setMine] = useState(true)
  const [data, setData] = useState<ExpensesReport | null>(() => cache.get(cacheKey(today.slice(0, 7), true)) ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  /** The month and view on screen: a slow answer for another one is cached, not shown. */
  const want = useRef('')
  const load = useCallback(async (m: string, mn: boolean, force = false) => {
    const k = cacheKey(m, mn)
    want.current = k
    const hit = cache.get(k)
    setData(hit ?? null)
    setError(null)
    // a cache hit (or a refused period) must also clear the spinner left by a
    // slower request for another month/range, whose answer no longer resets it
    if (hit && !force) { setLoading(false); return }
    setLoading(true)
    try {
      const r = await window.api.getFinanceExpenses(m, mn)
      cache.set(k, r)
      if (want.current === k) setData(r)
    } catch (err) {
      if (want.current === k) setError(errText(err))
    } finally {
      if (want.current === k) setLoading(false)
    }
  }, [])

  useEffect(() => { load(month, mine) }, [month, mine, load])

  const afterCategorize = () => {
    // both views of the month changed
    cache.delete(cacheKey(month, true)); cache.delete(cacheKey(month, false))
    load(month, mine, true)
  }

  const kinds = data ? [...new Set(data.groups.map(g => g.kind))] : []
  const categories = data ? data.groups.map(g => ({ kind: g.kind, category: g.category })) : []

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 16, flexWrap: 'wrap' }}>
        <Button onClick={() => setMonth(m => shiftMonth(m, -1))}>‹</Button>
        <input type="month" value={month} max={today.slice(0, 7)} onChange={e => e.target.value && setMonth(e.target.value)} style={{ ...input, width: 150 }} />
        <Button onClick={() => setMonth(m => shiftMonth(m, 1))} disabled={month >= today.slice(0, 7)}>›</Button>
        <span style={{ color: '#ddd', fontSize: 15, fontWeight: 700, marginLeft: 6 }}>{monthLabel(month)}</span>
        <div style={{ flex: 1 }} />
        <Segmented value={mine ? 'mine' : 'all'} onChange={v => setMine(v === 'mine')}
          options={[{ id: 'mine', label: 'Sua parte' }, { id: 'all', label: 'Total' }]} />
        <Button onClick={() => load(month, mine, true)} disabled={loading}>{loading ? 'Buscando…' : 'Atualizar'}</Button>
      </div>

      {error && <Banner color="#ef4444">Não consegui buscar os gastos: {error}</Banner>}
      {!data && loading && <Loading text="Somando os gastos do mês…" />}
      {data && (
        <>
          <Summary data={data} />
          {SIDES.map(k => <KindSection key={k} side={k} data={data} />)}
          {data.groups.length === 0 && <div style={{ ...card, color: '#555', fontSize: 13, marginBottom: 20 }}>Nenhum gasto categorizado neste mês.</div>}
          <Uncategorized data={data} kinds={kinds} categories={categories} act={act} busy={busy} onDone={afterCategorize} />
          <Income data={data} />
        </>
      )}
    </div>
  )
}

/** Personal first, then the company: the split the owner asked for. */
const SIDES = ['Pessoal', 'Empresa'] as const
const sideOf = (g: ExpensesReport['groups'][number]) => g.group ?? 'Empresa'

/** The owner's sentence, one per side: "Pessoal: $X — Restaurantes $Y, Farmácia $Z". */
function Summary({ data }: { data: ExpensesReport }) {
  const kinds = SIDES.filter(k => data.groups.some(g => sideOf(g) === k))
  return (
    <div style={{ ...card, marginBottom: 20 }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, marginBottom: kinds.length ? 10 : 0 }}>
        <span style={{ fontSize: 28, fontWeight: 900, color: '#f97316', fontVariantNumeric: 'tabular-nums' }}>{money(data.total)}</span>
        <span style={{ fontSize: 12, color: '#555' }}>gastos em {monthLabel(data.month)}{data.mine ? ' · sua parte' : ' · total das operações'}</span>
      </div>
      {kinds.map(k => {
        const groups = data.groups.filter(g => sideOf(g) === k).sort((a, b) => b.total - a.total)
        const total = groups.reduce((t, g) => t + g.total, 0)
        const top = groups.slice(0, 4).map(g => `${g.category} ${money(g.total)}`).join(', ')
        return (
          <div key={k} style={{ fontSize: 13, color: '#aaa', lineHeight: 1.8 }}>
            <span style={{ color: '#ddd', fontWeight: 600 }}>{k}: {money(total)}</span>
            {top && <span> — {top}{groups.length > 4 ? ', …' : ''}</span>}
          </div>
        )
      })}
      {(data.thirdPartyAds?.spent || data.thirdPartyAds?.received) ? (
        <div style={{ fontSize: 12, color: '#777', marginTop: 8 }}>Anúncios para terceiros: gastou {money(data.thirdPartyAds.spent)}, recebeu {money(data.thirdPartyAds.received)} (diferença {money(data.thirdPartyAds.net)}).</div>
      ) : null}
      {data.withdrawals?.items.length ? (
        <div style={{ fontSize: 12, color: '#777', marginTop: 4 }}>Retiradas de sócios (não entram como gasto): {money(data.withdrawals.total)} em {data.withdrawals.items.length} {data.withdrawals.items.length === 1 ? 'movimento' : 'movimentos'}.</div>
      ) : null}
    </div>
  )
}

function KindSection({ side, data }: { side: string; data: ExpensesReport }) {
  const groups = data.groups.filter(g => sideOf(g) === side).sort((a, b) => b.total - a.total)
  if (!groups.length) return null
  const total = groups.reduce((t, g) => t + g.total, 0)
  return (
    <div style={{ marginBottom: 20 }}>
      <SectionTitle right={<span style={{ fontSize: 13, color: '#ddd', fontWeight: 700 }}>{money(total)}</span>}>{side}</SectionTitle>
      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <tbody>
            {groups.map(g => <GroupRow key={`${g.kind}|${g.category}`} g={g} kindTotal={total} />)}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function GroupRow({ g, kindTotal }: { g: ExpensesReport['groups'][number]; kindTotal: number }) {
  const [open, setOpen] = useState(false)
  const pct = kindTotal > 0 ? (g.total / kindTotal) * 100 : 0
  return (
    <>
      <tr onClick={() => setOpen(v => !v)} style={{ borderBottom: '1px solid #0e0e18', cursor: 'pointer' }}>
        <td style={{ ...td, width: '40%' }}><Chevron open={open} /> {g.category}</td>
        <td style={{ ...td, color: '#555', fontSize: 12 }}>{g.count} {g.count === 1 ? 'movimento' : 'movimentos'}</td>
        <td style={{ ...td, width: '25%' }}>
          <div style={{ height: 6, background: '#1e1e2a', borderRadius: 3, overflow: 'hidden', marginTop: 6 }}>
            <div style={{ height: '100%', width: `${pct}%`, background: '#f9731699' }} />
          </div>
        </td>
        <td style={{ ...tdNum, color: '#ddd', fontWeight: 600 }}>{money(g.total)}</td>
      </tr>
      {open && g.items.slice().sort((a, b) => b.total - a.total).map(i => (
        <tr key={i.counterparty} style={{ borderBottom: '1px solid #0e0e18', background: '#0f0f18' }}>
          <td style={{ ...td, paddingLeft: 36, color: '#999', fontSize: 12 }}>{i.counterparty || '(sem nome)'}</td>
          <td style={{ ...td, color: '#555', fontSize: 12 }}>{i.count}×</td>
          <td style={td} />
          <td style={{ ...tdNum, color: '#999', fontSize: 12 }}>{money(i.total)}</td>
        </tr>
      ))}
    </>
  )
}

// ─── Waiting for a category ───────────────────────────────────────────────────

function Uncategorized({ data, kinds, categories, act, busy, onDone }: {
  data: ExpensesReport; kinds: string[]; categories: { kind: string; category: string }[]; act: Act; busy: boolean; onDone: () => void
}) {
  if (!data.uncategorized.length) return null
  const total = data.uncategorized.reduce((t, u) => t + u.amountUsd, 0)
  return (
    <div style={{ marginBottom: 20 }}>
      <SectionTitle right={<span style={{ fontSize: 13, color: '#eab308', fontWeight: 700 }}>{money(total)}</span>}>
        Sem categoria ({data.uncategorized.length})
      </SectionTitle>
      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <thead>
            <tr style={{ borderBottom: '1px solid #1e1e2a' }}>
              <th style={th}>Quando</th><th style={th}>Para quem</th><th style={th}>Origem</th><th style={thNum}>Valor</th><th style={th}>Categoria</th>
            </tr>
          </thead>
          <tbody>
            {data.uncategorized.map(u => (
              <tr key={u.id} style={{ borderBottom: '1px solid #0e0e18' }}>
                <td style={{ ...td, color: '#888', whiteSpace: 'nowrap', fontSize: 12 }}>{dayTime(u.occurredAt)}</td>
                <td style={td}>
                  <div style={{ color: '#ddd' }}>{u.counterparty || '(sem nome)'}</div>
                  {u.description && u.description !== u.counterparty && <div style={{ color: '#555', fontSize: 11 }}>{u.description}</div>}
                </td>
                <td style={td}>
                  <Tag color="#3b82f6">{u.source}</Tag>
                  {u.operation && <span style={{ color: '#555', fontSize: 11, marginLeft: 6 }}>{u.operation}</span>}
                </td>
                <td style={{ ...tdNum, color: '#ddd' }}>{money(u.amountUsd)}</td>
                <td style={td}><CategoryPicker id={u.id} named={!!u.counterparty.trim()} kinds={kinds} categories={categories} act={act} busy={busy} onDone={onDone} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

const NEW = '__new'

function CategoryPicker({ id, named, kinds, categories, act, busy, onDone }: {
  id: number; named: boolean; kinds: string[]; categories: { kind: string; category: string }[]; act: Act; busy: boolean; onDone: () => void
}) {
  const [choice, setChoice] = useState('')
  const [custom, setCustom] = useState('')
  const [customKind, setCustomKind] = useState('')
  // The server refuses to remember a movement without a name ("sem nome para
  // lembrar") after it already saved the category, which reads as a failure.
  const [remember, setRemember] = useState(named)

  const save = async () => {
    let category: string, kind: string | undefined
    if (choice === NEW) {
      category = custom.trim()
      kind = customKind || undefined
    } else {
      const [k, ...rest] = choice.split('::')
      category = rest.join('::'); kind = k || undefined
    }
    if (!category) return
    const ok = await act({ action: 'categorize', transactionId: id, category, ...(kind ? { kind } : {}), remember })
    if (ok) onDone()
  }

  const ready = choice === NEW ? !!custom.trim() : !!choice
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
      <select value={choice} onChange={e => setChoice(e.target.value)} style={{ ...input, padding: '4px 8px', fontSize: 12, maxWidth: 200 }}>
        <option value="">Escolher…</option>
        {kinds.map(k => (
          <optgroup key={k} label={kindLabel(k)}>
            {categories.filter(c => c.kind === k).map(c => <option key={`${k}::${c.category}`} value={`${k}::${c.category}`}>{c.category}</option>)}
          </optgroup>
        ))}
        <option value={NEW}>Outra…</option>
      </select>
      {choice === NEW && (
        <>
          <input value={custom} onChange={e => setCustom(e.target.value)} placeholder="nova categoria" style={{ ...input, padding: '4px 8px', fontSize: 12, width: 130 }} />
          {kinds.length > 0 && (
            <select value={customKind} onChange={e => setCustomKind(e.target.value)} style={{ ...input, padding: '4px 8px', fontSize: 12 }}>
              <option value="">tipo…</option>
              {kinds.map(k => <option key={k} value={k}>{kindLabel(k)}</option>)}
            </select>
          )}
        </>
      )}
      <label title="Aplicar a mesma categoria aos próximos movimentos deste destinatário" style={{ fontSize: 11, color: '#777', display: 'inline-flex', alignItems: 'center', gap: 3, cursor: 'pointer' }}>
        <input type="checkbox" checked={remember} onChange={e => setRemember(e.target.checked)} /> lembrar
      </label>
      <Button tone="green" onClick={save} disabled={busy || !ready} style={{ padding: '3px 10px' }}>OK</Button>
    </div>
  )
}

function Income({ data }: { data: ExpensesReport }) {
  if (!data.income.length) return null
  const total = data.income.reduce((t, i) => t + i.total, 0)
  return (
    <div style={{ marginBottom: 20 }}>
      <SectionTitle right={<span style={{ fontSize: 13, color: '#22c55e', fontWeight: 700 }}>{money(total)}</span>}>
        Entradas — anúncios para terceiros e outras
      </SectionTitle>
      <div style={{ ...card, padding: 0, overflow: 'hidden' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse' }}>
          <tbody>
            {data.income.slice().sort((a, b) => b.total - a.total).map(i => (
              <tr key={i.category} style={{ borderBottom: '1px solid #0e0e18' }}>
                <td style={td}>{i.category}</td>
                <td style={{ ...tdNum, color: '#22c55e' }}>{money(i.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
