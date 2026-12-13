import { useRef, useState } from 'react'
import type { FinanceActionAnswer, FinanceLine, FinanceOperation } from '../../../../preload'
import {
  money, signedMoney, ago, dayTime, dayMonth, FRESH_COLOR, FRESH_LABEL, worstFreshness, sourceBadge, BADGE_COLOR,
  TYPEABLE, shareLabel, parseAmount, isRecord, num, str, upDownColor,
} from './format'
import { card, th, td, tdNum, thNum, Button, Tag, Chevron, input } from './ui'

/**
 * One box: a place where the owner's money sits (EPOCH, Relay, Airwallex…),
 * its gross and his part, and on demand every line that makes it up, where
 * each value came from and how old it is. Typeable lines take a value here.
 */

/** A POST to the server; the new state is applied by the page. null when it failed (the page says why). */
export type Act = (body: Record<string, unknown>) => Promise<FinanceActionAnswer | null>

export default function OperationCard({ op, color, totalMine, act, busy }: {
  op: FinanceOperation; color: string; totalMine: number; act: Act; busy: boolean
}) {
  const [open, setOpen] = useState(false)
  const worst = worstFreshness(op.lines.map(l => l.freshness))
  const errors = op.lines.filter(l => l.error).length
  const pct = Math.abs(totalMine) > 0.005 ? (op.mine / totalMine) * 100 : null
  const partial = op.share < 1

  return (
    <div style={{ ...card, padding: 0, borderTop: `3px solid ${color}`, overflow: 'hidden' }}>
      <div onClick={() => setOpen(v => !v)} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '14px 18px', cursor: 'pointer' }}>
        <Chevron open={open} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: '#ddd' }}>{op.name}</span>
            {partial && <Tag color="#888" title={`Sua parte: ${Math.round(op.share * 100)}%`}>{shareLabel(op.share)}</Tag>}
            <span title={`Linha mais atrasada: ${FRESH_LABEL[worst]}`} style={{ width: 7, height: 7, borderRadius: 4, background: FRESH_COLOR[worst], display: 'inline-block' }} />
            {errors > 0 && <Tag color="#ef4444">{errors} com erro</Tag>}
          </div>
          <div style={{ fontSize: 11, color: '#444', marginTop: 3 }}>
            {op.lines.length} {op.lines.length === 1 ? 'linha' : 'linhas'}
            {pct !== null && ` · ${pct.toFixed(0)}% do total`}
            {op.note && ` · ${op.note}`}
          </div>
        </div>
        <div style={{ textAlign: 'right' }}>
          <div style={{ fontSize: 20, fontWeight: 800, color: op.mine >= 0 ? '#22c55e' : '#ef4444', fontVariantNumeric: 'tabular-nums' }}>{money(op.mine)}</div>
          <div style={{ fontSize: 11, color: '#555', marginTop: 2 }}>{partial ? `bruto ${money(op.gross)} · sua parte` : 'sua parte'}</div>
        </div>
      </div>

      {open && (
        <div style={{ borderTop: '1px solid #1e1e2a' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid #1e1e2a' }}>
                <th style={th}>Linha</th>
                <th style={thNum}>Valor</th>
                <th style={thNum}>Com sinal</th>
                {partial && <th style={thNum}>Sua parte</th>}
                <th style={th}>Fonte</th>
                <th style={th}>Idade</th>
                <th style={th} />
              </tr>
            </thead>
            <tbody>
              {op.lines.map(l => <LineRow key={l.id} line={l} partial={partial} act={act} busy={busy} />)}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}

// ─── A line ───────────────────────────────────────────────────────────────────

function LineRow({ line, partial, act, busy }: { line: FinanceLine; partial: boolean; act: Act; busy: boolean }) {
  const [showDetail, setShowDetail] = useState(false)
  const [editing, setEditing] = useState(false)
  const [raw, setRaw] = useState('')
  const [bad, setBad] = useState(false)
  const ref = useRef<HTMLInputElement>(null)
  const badge = sourceBadge(line)
  const typeable = TYPEABLE.includes(line.kind)
  const hasDetail = detailWorthShowing(line)
  const cols = partial ? 7 : 6

  const start = () => {
    setRaw(line.value === null || line.kind === 'balance_estimate' ? '' : String(line.value))
    setBad(false)
    setEditing(true)
    setTimeout(() => ref.current?.select(), 0)
  }
  const save = async () => {
    const n = parseAmount(raw)
    if (n === null) { setBad(true); return }
    if (await act({ action: 'setValue', lineKey: line.key, amount: n })) setEditing(false)
  }

  return (
    <>
      <tr style={{ borderBottom: showDetail || editing || line.error ? 'none' : '1px solid #0e0e18' }}>
        <td style={{ ...td, cursor: hasDetail ? 'pointer' : 'default' }} onClick={() => hasDetail && setShowDetail(v => !v)}>
          {hasDetail && <Chevron open={showDetail} />} {line.name}
        </td>
        <td style={{ ...tdNum, color: line.value === null ? '#555' : '#ddd' }}>{line.value === null ? '—' : money(line.value)}</td>
        <td style={{ ...tdNum, color: line.value === null ? '#555' : upDownColor(line.signed) }}>{line.value === null ? '—' : signedMoney(line.signed)}</td>
        {partial && <td style={{ ...tdNum, color: line.value === null ? '#555' : upDownColor(line.mine) }}>{line.value === null ? '—' : signedMoney(line.mine)}</td>}
        <td style={td}>{badge ? <Tag color={BADGE_COLOR[badge]}>{badge}</Tag> : <span style={{ color: '#444' }}>—</span>}</td>
        <td style={{ ...td, color: FRESH_COLOR[line.freshness], whiteSpace: 'nowrap' }} title={`${FRESH_LABEL[line.freshness]} · ${dayTime(line.at)}`}>
          {line.at ? ago(line.at) : 'sem leitura'}
        </td>
        <td style={{ ...td, textAlign: 'right' }}>
          {typeable && !editing && (
            <Button onClick={start} disabled={busy} title={line.kind === 'balance_estimate' ? 'Digite o saldo real do Balance' : 'Digitar o valor'}>
              {line.kind === 'balance_estimate' ? 'Digitar saldo' : 'Digitar'}
            </Button>
          )}
        </td>
      </tr>
      {line.error && (
        <tr style={{ borderBottom: showDetail || editing ? 'none' : '1px solid #0e0e18' }}>
          <td colSpan={cols} style={{ ...td, paddingTop: 0, color: '#ef4444', fontSize: 11 }}>⚠ {line.error}</td>
        </tr>
      )}
      {editing && (
        <tr style={{ borderBottom: showDetail ? 'none' : '1px solid #0e0e18', background: '#0f0f18' }}>
          <td colSpan={cols} style={{ ...td }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input
                ref={ref} value={raw} placeholder="0,00"
                onChange={e => { setRaw(e.target.value); setBad(false) }}
                onKeyDown={e => { if (e.key === 'Enter') save(); if (e.key === 'Escape') setEditing(false) }}
                style={{ ...input, width: 160, textAlign: 'right', borderColor: bad ? '#ef4444' : '#22c55e' }}
              />
              <Button tone="green" onClick={save} disabled={busy}>Salvar</Button>
              <Button onClick={() => setEditing(false)}>Cancelar</Button>
              {bad && <span style={{ color: '#ef4444', fontSize: 12 }}>Não é um número.</span>}
            </div>
            <div style={{ fontSize: 11, color: '#666', marginTop: 6 }}>
              {line.kind === 'balance_estimate'
                ? 'O saldo real do Balance; vira o novo ponto de partida. Os payouts, os pagamentos ao fornecedor e as cobranças do Meta passam a contar a partir de agora.'
                : line.kind === 'manual'
                  ? 'Valor em dólar, antes do sinal.'
                  : 'Valor digitado no lugar da leitura automática, até a próxima leitura chegar.'}
            </div>
          </td>
        </tr>
      )}
      {showDetail && (
        <tr style={{ borderBottom: '1px solid #0e0e18', background: '#0f0f18' }}>
          <td colSpan={cols} style={{ ...td, paddingLeft: 30 }}>
            <LineDetail line={line} act={act} busy={busy} />
          </td>
        </tr>
      )}
    </>
  )
}

// ─── Line details, per kind ───────────────────────────────────────────────────

function detailWorthShowing(line: FinanceLine): boolean {
  const d = line.detail
  if (!isRecord(d)) return false
  if (line.kind === 'meta') return Array.isArray(d.accounts) && (d.accounts.length > 0 || (Array.isArray(d.unread) && d.unread.length > 0))
  if (line.kind === 'in_transit') return Array.isArray(d.items) && d.items.length > 0
  if (line.kind === 'manual' || line.kind === 'pushed') return Object.values(d).some(v => v !== null && v !== undefined && v !== '')
  return true
}

const small = { fontSize: 12, color: '#999', lineHeight: 1.7 } as const
const mini = { padding: '2px 10px 2px 0', fontSize: 12, color: '#999', whiteSpace: 'nowrap' } as const
const miniNum = { ...mini, textAlign: 'right', fontVariantNumeric: 'tabular-nums' } as const

function LineDetail({ line, act, busy }: { line: FinanceLine; act: Act; busy: boolean }) {
  const d = line.detail
  if (!isRecord(d)) return null

  if (line.kind === 'shopify_payments') {
    const payouts = (Array.isArray(d.payouts) ? d.payouts : []).filter(isRecord)
    const notPaid = payouts.filter(p => str(p.status) !== 'PAID')
    const recentPaid = payouts.filter(p => str(p.status) === 'PAID').slice(0, 4)
    return (
      <div style={small}>
        <div>
          Saldo {money(num(d.balance) ?? 0)} · Reserva {money(num(d.reserve) ?? 0)}
          {d.reserveAt ? ` (lida ${ago(str(d.reserveAt))})` : ''} · Agendado {money(num(d.scheduled) ?? 0)} · A caminho do banco {money(num(d.inTransit) ?? 0)}
          {(num(d.paidNotLandedSum) ?? 0) > 0 && ` · Pago, ainda não caiu no banco ${money(num(d.paidNotLandedSum) ?? 0)}`}
        </div>
        {typeof d.landingNote === 'string' && <div style={{ color: '#a78b4a' }}>{d.landingNote}</div>}
        {payouts.length > 0 && (
          <table style={{ borderCollapse: 'collapse', marginTop: 4 }}>
            <tbody>
              {[...notPaid, ...recentPaid].map(p => (
                <tr key={str(p.id)}>
                  <td style={mini}>{str(p.date) ? dayMonth(str(p.date)) : '—'}</td>
                  <td style={mini}>{payoutStatus(str(p.status))}</td>
                  <td style={miniNum}>{money(num(p.amount) ?? 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    )
  }

  if (line.kind === 'balance_estimate') {
    const anchor = isRecord(d.anchor) ? d.anchor : null
    const added = (Array.isArray(d.added) ? d.added : []).filter(isRecord)
    const paid = (Array.isArray(d.paid) ? d.paid : []).filter(isRecord)
    const charged = (Array.isArray(d.charged) ? d.charged : []).filter(isRecord)
    if (!anchor) return null
    return (
      <div style={small}>
        <table style={{ borderCollapse: 'collapse' }}>
          <tbody>
            <tr>
              <td style={mini}>Último saldo digitado ({dayTime(str(anchor.at))})</td>
              <td style={miniNum}>{money(num(anchor.amount) ?? 0)}</td>
            </tr>
            {added.map(p => (
              <tr key={`a${str(p.id)}`}>
                <td style={mini}>+ payout de {str(p.date) ? dayMonth(str(p.date)) : '—'}</td>
                <td style={{ ...miniNum, color: '#22c55e' }}>+{money(num(p.amount) ?? 0)}</td>
              </tr>
            ))}
            {paid.map((p, i) => (
              <tr key={`p${i}`}>
                <td style={mini}>− pago ao fornecedor em {dayTime(str(p.at))}</td>
                <td style={{ ...miniNum, color: '#ef4444' }}>-{money(num(p.amount) ?? 0)}</td>
              </tr>
            ))}
            {charged.map((c, i) => (
              <tr key={`m${str(c.id) || i}`}>
                <td style={mini}>− cobrado pelo Meta em {dayTime(str(c.at))}</td>
                <td style={{ ...miniNum, color: '#ef4444' }}>-{money(num(c.amountUsd) ?? 0)}</td>
              </tr>
            ))}
            <tr style={{ borderTop: '1px solid #222' }}>
              <td style={{ ...mini, color: '#ddd', fontWeight: 600 }}>= estimativa do Balance</td>
              <td style={{ ...miniNum, color: '#ddd', fontWeight: 600 }}>{line.value === null ? '—' : money(line.value)}</td>
            </tr>
          </tbody>
        </table>
        {str(d.note) && <div style={{ fontSize: 11, color: '#eab308', marginTop: 4 }}>{str(d.note)}</div>}
        <div style={{ fontSize: 11, color: '#555', marginTop: 4 }}>
          Aproximação. Um payout do mesmo dia do saldo digitado pode já estar dentro dele: confira a lista. Digite o saldo real de vez em quando para zerar o erro.
        </div>
      </div>
    )
  }

  if (line.kind === 'supplier') {
    const invoiceId = num(d.invoiceId)
    const remove = async () => {
      if (invoiceId === null) return
      if (!window.confirm(`Apagar a cobrança de ${dayTime(str(d.at))} (${money(num(d.totalDue) ?? 0)})? A anterior volta a valer.`)) return
      await act({ action: 'removeSupplierInvoice', invoiceId })
    }
    return (
      <div style={{ ...small, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span>
          Cobrança de {dayTime(str(d.at))}
          {num(d.previousDue) !== null && ` · anterior ${money(num(d.previousDue) ?? 0)}`}
          {num(d.newOrders) !== null && ` · pedidos novos ${money(num(d.newOrders) ?? 0)}`}
          {` · total devido ${money(num(d.totalDue) ?? 0)}`}
          {(num(d.credit) ?? 0) > 0 && ` · crédito com o fornecedor ${money(num(d.credit) ?? 0)} (conta como dinheiro)`}
          {(num(d.accruedSum) ?? 0) > 0 && ` · mais ${money(num(d.accruedSum) ?? 0)} de ${num(d.accruedOrders) ?? 0} pedido(s) depois da cobrança (custo calculado, até a próxima cobrança)`}
          {(num(d.paidPendingSum) ?? 0) > 0 && ` · menos ${money(num(d.paidPendingSum) ?? 0)} já pagos pelo banco, que a cobrança ainda não mostra`}
        </span>
        {invoiceId !== null && <Button onClick={remove} disabled={busy} tone="red" style={{ padding: '2px 8px', fontSize: 11 }}>Apagar esta cobrança</Button>}
      </div>
    )
  }

  if (line.kind === 'meta') {
    const accounts = (Array.isArray(d.accounts) ? d.accounts : []).filter(isRecord)
    const unread = (Array.isArray(d.unread) ? d.unread : []).filter(isRecord)
    const unlanded = (Array.isArray(d.unlanded) ? d.unlanded : []).filter(isRecord)
    return (
      <div style={small}>
        <table style={{ borderCollapse: 'collapse' }}>
          <tbody>
            {accounts.map(a => (
              <tr key={str(a.accountId)}>
                <td style={mini}>{str(a.name) || str(a.accountId)}</td>
                <td style={{ ...mini, color: '#555' }}>{str(a.accountId)}{num(a.status) !== null && num(a.status) !== 1 ? ' · desativada' : ''}</td>
                <td style={miniNum}>{money(num(a.owedUsd) ?? 0)}</td>
              </tr>
            ))}
            {unlanded.map((c, i) => (
              <tr key={`u${str(c.id) || i}`}>
                <td style={mini}>+ cobrado em {dayTime(str(c.at))}</td>
                <td style={{ ...mini, color: '#555' }}>ainda não saiu do banco</td>
                <td style={miniNum}>{money(num(c.amountUsd) ?? 0)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {unread.map(u => (
          <div key={str(u.accountId)} style={{ color: '#eab308', fontSize: 11 }}>Sem leitura: {str(u.accountId)} — {str(u.reason)}</div>
        ))}
        <div style={{ fontSize: 11, color: '#555', marginTop: 2 }}>
          Gasto que o Meta ainda vai cobrar no cartão{unlanded.length > 0 ? ', mais o que ele já cobrou e o banco ainda não mostra (cobrança pendente ou depois do último envio do PC)' : ''}.
        </div>
      </div>
    )
  }

  if (line.kind === 'in_transit') {
    const items = (Array.isArray(d.items) ? d.items : []).filter(isRecord)
    return (
      <table style={{ borderCollapse: 'collapse' }}>
        <tbody>
          {items.map(i => (
            <tr key={`${str(i.source)}${str(i.extId)}`}>
              <td style={mini}>{dayTime(str(i.occurredAt))}</td>
              <td style={mini}>{str(i.counterparty) || str(i.description)}</td>
              <td style={{ ...mini, color: '#555' }}>{str(i.fromOperation)} → {str(i.toOperation)}</td>
              <td style={miniNum}>{money(num(i.amountUsd) ?? 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    )
  }

  // Readers' breakdowns (Airwallex cash + yield, Wise balances…) and typed notes.
  const entries = Object.entries(d).filter(([, v]) => v !== null && v !== undefined && v !== '' && (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean'))
  if (!entries.length) return null
  return (
    <div style={small}>
      {entries.slice(0, 10).map(([k, v]) => (
        <span key={k} style={{ marginRight: 14 }}>
          {k === 'note' ? 'nota' : k}: <span style={{ color: '#ccc' }}>{typeof v === 'number' ? money(v) : String(v)}</span>
        </span>
      ))}
    </div>
  )
}

const payoutStatus = (s: string) =>
  s === 'PAID' ? 'pago' : s === 'SCHEDULED' ? 'agendado' : s === 'IN_TRANSIT' ? 'a caminho' : s === 'FAILED' ? 'falhou' : s === 'CANCELED' ? 'cancelado' : s.toLowerCase()
