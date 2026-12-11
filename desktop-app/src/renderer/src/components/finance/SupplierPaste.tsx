import { useState } from 'react'
import type { ParsedInvoice, ParsedSupplier } from '../../../../preload'
import { money, dayTime, errText, isRecord, num } from './format'
import { card, input, th, td, tdNum, thNum, Button, Banner } from './ui'
import type { Act } from './OperationCard'

// ─── São Paulo wall time of an undated statement ─────────────────────────────

const spFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
function spWall(ms: number): string {
  const parts = spFormat.formatToParts(new Date(ms))
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === t)?.value ?? '00'
  return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`
}
/** ISO instant → datetime-local value in São Paulo time ('' when unreadable). */
const toSpInput = (iso: string) => { const ms = Date.parse(iso); return Number.isFinite(ms) ? spWall(ms) : '' }
/** datetime-local value read as São Paulo time → ISO instant; null when empty or malformed. */
function fromSpInput(local: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(local.trim())
  if (!m) return null
  const asUtc = Date.parse(`${m[1]}:00Z`)
  if (!Number.isFinite(asUtc)) return null
  let ms = asUtc
  for (let i = 0; i < 2; i++) ms = asUtc - (Date.parse(`${spWall(ms)}:00Z`) - ms)
  return new Date(ms).toISOString()
}

/**
 * The supplier's daily message, pasted as it came. The server reads it and
 * answers with what it understood, saving nothing; only the confirm button
 * stores the statements. A line it could not match to a store is shown, never
 * dropped in silence.
 */
export default function SupplierPaste({ act, busy }: { act: Act; busy: boolean }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')
  const [parsing, setParsing] = useState(false)
  const [parsed, setParsed] = useState<ParsedSupplier | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  // Rows to save: every recognised store, except the ones the reader doubts
  const [chosen, setChosen] = useState<Set<number>>(new Set())
  // Undated rows (no WhatsApp prefix) carry the paste time; the owner sets the real one
  const [dates, setDates] = useState<Record<number, string>>({})

  const reset = () => { setText(''); setParsed(null); setError(null); setChosen(new Set()); setDates({}) }

  const parse = async () => {
    setParsing(true); setError(null); setDone(null)
    try {
      const p = await window.api.parseSupplier(text)
      setParsed(p)
      setChosen(new Set(p.invoices.flatMap((inv, i) => (inv.tenantId && !inv.warning ? [i] : []))))
      setDates(Object.fromEntries(p.invoices.flatMap((inv, i) => (inv.undated ? [[i, toSpInput(inv.invoiceAt)]] : []))))
    } catch (err) {
      setError(`Não consegui ler: ${errText(err)}`)
    } finally {
      setParsing(false)
    }
  }

  const orphan = parsed ? parsed.invoices.filter(i => !i.tenantId) : []
  /** The instant to save: the chosen one for an undated row (null if its input is invalid). */
  const atOf = (inv: ParsedInvoice, i: number): string | null => (inv.undated ? fromSpInput(dates[i] ?? '') : inv.invoiceAt)
  const picked = parsed ? parsed.invoices.flatMap((inv, i) => (inv.tenantId && chosen.has(i) ? [{ inv, i }] : [])) : []
  const badDate = picked.some(({ inv, i }) => atOf(inv, i) === null)
  const toggle = (i: number) => setChosen(prev => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n })

  const confirm = async () => {
    if (!picked.length || badDate) return
    const invoices = picked.map(({ inv, i }) => ({ ...inv, invoiceAt: atOf(inv, i)! }))
    const answer = await act({ action: 'addSupplierInvoices', invoices })
    if (!answer) return
    const r = isRecord(answer.result) ? answer.result : {}
    const saved = num(r.saved) ?? invoices.length, skipped = num(r.skipped) ?? 0
    setDone(`${saved} cobrança${saved === 1 ? '' : 's'} salva${saved === 1 ? '' : 's'}${skipped ? ` · ${skipped} já existia${skipped === 1 ? '' : 'm'}` : ''}.`)
    reset()
    setOpen(false)
  }

  if (!open) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <Button onClick={() => { setOpen(true); setDone(null) }}>📋 Colar cobrança do fornecedor</Button>
        {done && <span style={{ color: '#22c55e', fontSize: 12 }}>✓ {done}</span>}
      </div>
    )
  }

  return (
    <div style={{ ...card }}>
      <div style={{ fontSize: 13, color: '#ccc', fontWeight: 600, marginBottom: 8 }}>Cobrança do fornecedor</div>
      <textarea
        value={text} onChange={e => { setText(e.target.value); setParsed(null) }}
        placeholder="Cole aqui a mensagem do fornecedor, como veio (uma ou várias lojas)."
        rows={7}
        style={{ ...input, width: '100%', fontFamily: 'inherit', resize: 'vertical' }}
      />
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <Button onClick={parse} disabled={parsing || !text.trim()}>{parsing ? 'Lendo…' : 'Ler mensagem'}</Button>
        <Button onClick={() => { reset(); setOpen(false) }}>Cancelar</Button>
      </div>
      {error && <Banner color="#ef4444" style={{ marginTop: 10, marginBottom: 0 }}>{error}</Banner>}

      {parsed && (
        <div style={{ marginTop: 14 }}>
          {parsed.invoices.length === 0
            ? <Banner color="#eab308" style={{ marginBottom: 0 }}>Não achei nenhuma cobrança nessa mensagem.</Banner>
            : (
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #1e1e2a' }}>
                    <th style={{ ...th, width: 28 }} />
                    <th style={th}>Loja</th>
                    <th style={thNum}>Total devido</th>
                    <th style={thNum}>Pedidos novos</th>
                    <th style={thNum}>Anterior</th>
                    <th style={th}>Data</th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.invoices.map((inv, i) => {
                    const dateBad = inv.undated && fromSpInput(dates[i] ?? '') === null
                    return (
                    <tr key={i} style={{ borderBottom: '1px solid #0e0e18', opacity: inv.tenantId ? 1 : 0.6 }} title={inv.raw}>
                      <td style={td}>
                        <input type="checkbox" checked={!!inv.tenantId && chosen.has(i)} disabled={!inv.tenantId} onChange={() => toggle(i)}
                          aria-label={`Salvar cobrança de ${inv.store ?? inv.label}`} />
                      </td>
                      <td style={td}>
                        {inv.store ?? inv.label}
                        {!inv.tenantId && <span style={{ color: '#eab308', fontSize: 11 }}> · loja não reconhecida, não será salva</span>}
                        {inv.warning && <div style={{ color: '#eab308', fontSize: 11 }}>Confira: {inv.warning}</div>}
                      </td>
                      <td style={{ ...tdNum, color: '#f97316', fontWeight: 600 }}>{money(inv.totalDue)}</td>
                      <td style={tdNum}>{inv.newOrders === null ? '—' : money(inv.newOrders)}</td>
                      <td style={tdNum}>{inv.previousDue === null ? '—' : money(inv.previousDue)}</td>
                      <td style={td}>
                        {inv.undated ? (
                          <>
                            <input type="datetime-local" value={dates[i] ?? ''} max={toSpInput(new Date().toISOString())}
                              onChange={e => { const v = e.target.value; setDates(prev => ({ ...prev, [i]: v })) }}
                              title="A mensagem veio sem data: começa com a hora em que foi colada. Ajuste para quando o fornecedor mandou (horário de Brasília)."
                              style={{ ...input, width: 190, borderColor: dateBad ? '#ef4444' : undefined }} />
                            <div style={{ fontSize: 11, color: dateBad ? '#ef4444' : '#eab308' }}>
                              {dateBad ? 'informe data e hora' : 'sem data na mensagem · horário de Brasília'}
                            </div>
                          </>
                        ) : dayTime(inv.invoiceAt)}
                      </td>
                    </tr>
                    )
                  })}
                </tbody>
              </table>
            )}

          {parsed.unmatched.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <div style={{ fontSize: 11, color: '#eab308', marginBottom: 4 }}>Linhas que não entendi ({parsed.unmatched.length}):</div>
              <pre style={{ margin: 0, fontSize: 11, color: '#777', whiteSpace: 'pre-wrap', background: '#0e0e16', borderRadius: 6, padding: '6px 10px' }}>
                {parsed.unmatched.join('\n')}
              </pre>
            </div>
          )}

          {parsed.invoices.some(i => i.tenantId) && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12 }}>
              <Button tone="green" onClick={confirm} disabled={busy || !picked.length || badDate}>
                {picked.length ? `Confirmar ${picked.length} cobrança${picked.length === 1 ? '' : 's'}` : 'Nada marcado'}
              </Button>
              {orphan.length > 0 && <span style={{ fontSize: 11, color: '#666' }}>{orphan.length} sem loja ficam de fora.</span>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
