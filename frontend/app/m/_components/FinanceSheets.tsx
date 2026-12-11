'use client'

/**
 * The two Finanças sheets that change something:
 *  - ValueSheet: type a line's value (manual lines, and the fallbacks the
 *    server accepts: pushed, Airwallex and the Balance anchor);
 *  - SupplierSheet: paste the supplier's WhatsApp message, see what was read,
 *    then save. Reading saves nothing (parseSupplier); only "Salvar" does.
 */

import { useState } from 'react'
import type { FinanceLine } from '@/lib/finance/core'
import { Button } from '@/components/ui'
import { formatDdMm, formatMoney, plural } from '@/lib/format'
import { ageBadge, fromSaoPauloInput, KIND_LABEL, parseAmount, toSaoPauloInput } from '../_lib/financeView'
import { errorMessage, type ParsedInvoice, type ParsedSupplier } from '../_lib/useFinance'
import { Sheet } from './Sheet'
import sh from '../sheet.module.css'
import s from '../m.module.css'

// ─── Type a value ─────────────────────────────────────────────────────────────

const VALUE_HELP: Partial<Record<FinanceLine['kind'], string>> = {
  manual: 'O valor de hoje. Fica até você digitar outro.',
  pushed: 'Normalmente vem do PC. Digite só se o envio parou; a próxima leitura do PC substitui.',
  airwallex: 'Normalmente é lido sozinho. Digite só se a leitura falhou; a próxima leitura substitui.',
  balance_estimate: 'O saldo do Shopify Balance agora, como aparece no app. Os payouts pagos, o que for pago ao fornecedor e o que o Meta cobrar depois disso entram sozinhos.',
}

export function ValueSheet({ line, opName, now, onSave, onClose }: {
  line: FinanceLine
  opName: string
  now: Date
  onSave: (amount: number) => Promise<void>
  onClose: () => void
}) {
  const [raw, setRaw] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const amount = raw.trim() ? parseAmount(raw) : null
  const invalid = raw.trim() !== '' && amount === null
  const badge = ageBadge(line, now)

  const save = async () => {
    if (amount === null || busy) return
    setBusy(true); setErr(null)
    try { await onSave(amount); onClose() } catch (e) { setErr(errorMessage(e)); setBusy(false) }
  }

  return (
    <Sheet title={line.name} lede={`${opName} · ${KIND_LABEL[line.kind]}. ${VALUE_HELP[line.kind] ?? ''}`} onClose={onClose}>
      <div className={sh.box}>
        <div className={sh.field}>
          <span className={sh.fieldLabel}>Valor atual</span>
          <span className={s.finMono}>{line.value === null ? '—' : formatMoney(line.value, { cents: 'always' })}</span>
          <span className={sh.fieldHelp}>{badge.label}{line.error ? ` · última leitura falhou: ${line.error}` : ''}</span>
        </div>
        <form className={sh.field} onSubmit={e => { e.preventDefault(); void save() }}>
          <label className={sh.fieldLabel} htmlFor="fin-value">Novo valor (US$)</label>
          <input
            id="fin-value" className={`${sh.input} ${s.finInput}`} inputMode="decimal" autoComplete="off" enterKeyHint="done"
            placeholder="0,00" value={raw} aria-invalid={invalid || undefined}
            onChange={e => { setRaw(e.target.value); setErr(null) }}
          />
          {invalid && <span className={sh.fieldErr}>Não entendi esse valor. Use, por exemplo, 12.345,67.</span>}
          {amount !== null && <span className={sh.fieldHelp}>Vai gravar {formatMoney(amount, { cents: 'always' })}{line.sign < 0 ? ' (entra subtraindo)' : ''}.</span>}
          {err && <span className={sh.fieldErr}>{err}</span>}
        </form>
      </div>
      <div className={s.finSheetActions}>
        <Button variant="primary" onClick={() => void save()} disabled={amount === null} pending={busy}>Salvar</Button>
        <Button variant="ghost" onClick={onClose}>Cancelar</Button>
      </div>
    </Sheet>
  )
}

// ─── Paste the supplier's message ─────────────────────────────────────────────

export function SupplierSheet({ parse, save, onClose }: {
  parse: (text: string) => Promise<ParsedSupplier>
  /** Saves the chosen invoices; answers the server's { saved, skipped }. */
  save: (invoices: ParsedInvoice[]) => Promise<unknown>
  onClose: () => void
}) {
  const [text, setText] = useState('')
  const [parsed, setParsed] = useState<ParsedSupplier | null>(null)
  // A statement whose store was not recognised cannot be saved against a box.
  const [chosen, setChosen] = useState<Set<number>>(new Set())
  // Undated statements (no WhatsApp prefix) carry the paste time: the owner
  // sets the real one here, as São Paulo wall time, per row.
  const [dates, setDates] = useState<Record<number, string>>({})
  const [busy, setBusy] = useState<'parse' | 'save' | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  const read = async () => {
    if (!text.trim() || busy) return
    setBusy('parse'); setErr(null)
    try {
      const p = await parse(text)
      setParsed(p)
      // a statement the reader doubts starts unticked: the owner looks before saving it
      setChosen(new Set(p.invoices.map((inv, i) => (inv.tenantId && !inv.warning ? i : -1)).filter(i => i >= 0)))
      setDates(Object.fromEntries(p.invoices.flatMap((inv, i) => (inv.undated ? [[i, toSaoPauloInput(inv.invoiceAt)]] : []))))
    } catch (e) { setErr(errorMessage(e)) } finally { setBusy(null) }
  }

  /** The chosen instant of an undated row; null when its input is empty or malformed. */
  const atOf = (inv: ParsedInvoice, i: number): string | null => (inv.undated ? fromSaoPauloInput(dates[i] ?? '') : inv.invoiceAt)
  const badDate = !!parsed && [...chosen].some(i => parsed.invoices[i] && atOf(parsed.invoices[i], i) === null)

  const confirm = async () => {
    if (!parsed || !chosen.size || busy || badDate) return
    setBusy('save'); setErr(null)
    try {
      const picked = parsed.invoices.flatMap((inv, i) => (chosen.has(i) ? [{ ...inv, invoiceAt: atOf(inv, i)! }] : []))
      const r = await save(picked) as { saved?: number; skipped?: number } | null
      const saved = r?.saved ?? chosen.size, skipped = r?.skipped ?? 0
      setDone(`${plural(saved, 'cobrança salva', 'cobranças salvas')}${skipped ? ` · ${plural(skipped, 'já estava', 'já estavam')} salva${skipped === 1 ? '' : 's'}` : ''}.`)
    } catch (e) { setErr(errorMessage(e)) } finally { setBusy(null) }
  }

  if (done) {
    return (
      <Sheet title="Cobrança do fornecedor" onClose={onClose}>
        <p className={`${sh.msg} ${sh.msgOk}`} role="status">{done}</p>
        <div className={s.finSheetActions}><Button variant="primary" onClick={onClose}>Fechar</Button></div>
      </Sheet>
    )
  }

  return (
    <Sheet title="Cobrança do fornecedor" lede="Cole a mensagem inteira do fornecedor. Primeiro mostramos o que foi lido; nada é salvo antes de você confirmar." onClose={onClose}>
      {!parsed ? (
        <>
          <textarea
            className={s.finTextarea} rows={9} value={text} placeholder="Cole aqui a mensagem do WhatsApp"
            aria-label="Mensagem do fornecedor" onChange={e => { setText(e.target.value); setErr(null) }}
          />
          {err && <p className={`${sh.msg} ${sh.msgErr}`} role="alert">{err}</p>}
          <div className={s.finSheetActions}>
            <Button variant="primary" onClick={() => void read()} disabled={!text.trim()} pending={busy === 'parse'}>Ler mensagem</Button>
            <Button variant="ghost" onClick={onClose}>Cancelar</Button>
          </div>
        </>
      ) : (
        <>
          {parsed.invoices.length === 0 ? (
            <p className={`${sh.msg} ${sh.msgErr}`}>Nenhuma cobrança reconhecida nessa mensagem.</p>
          ) : (
            <ul className={`${sh.box} ${s.list}`}>
              {parsed.invoices.map((inv, i) => {
                const on = chosen.has(i)
                const dateBad = inv.undated && fromSaoPauloInput(dates[i] ?? '') === null
                return (
                  <li key={`${inv.label}-${i}`}>
                    <label className={s.finPick}>
                      <input type="checkbox" checked={on} disabled={!inv.tenantId}
                        onChange={() => setChosen(prev => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n })} />
                      <span className={s.finPickText}>
                        <b>{inv.store ?? inv.label}</b>
                        <small>
                          {inv.undated ? 'sem data na mensagem' : inv.invoiceAt ? formatDdMm(inv.invoiceAt.slice(0, 10)) : 'sem data'}
                          {inv.newOrders !== null ? ` · pedidos novos ${formatMoney(inv.newOrders)}` : ''}
                          {inv.previousDue !== null ? ` · anterior ${formatMoney(inv.previousDue)}` : ''}
                        </small>
                        {!inv.tenantId && <small className={s.finWarnText}>Loja não reconhecida: não será salva.</small>}
                        {inv.warning && <small className={s.finWarnText}>Confira: {inv.warning}</small>}
                      </span>
                      <span className={s.finMono}>{formatMoney(inv.totalDue, { cents: 'always' })}</span>
                    </label>
                    {inv.undated && (
                      <div className={sh.field}>
                        <label className={sh.fieldLabel} htmlFor={`fin-inv-at-${i}`}>Data e hora da cobrança (horário de Brasília)</label>
                        <input
                          id={`fin-inv-at-${i}`} type="datetime-local" className={sh.input}
                          value={dates[i] ?? ''} max={toSaoPauloInput(new Date().toISOString())} /* clock-ok: no supplier statement dated in the future */ aria-invalid={dateBad || undefined}
                          onChange={e => { const v = e.target.value; setDates(prev => ({ ...prev, [i]: v })); setErr(null) }}
                        />
                        <span className={dateBad ? sh.fieldErr : sh.fieldHelp}>
                          {dateBad ? 'Informe a data e a hora.' : 'A mensagem veio sem data: começa com a hora em que foi colada. Ajuste para quando o fornecedor mandou.'}
                        </span>
                      </div>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {parsed.unmatched.length > 0 && (
            <details className={s.finUnmatched}>
              <summary>{plural(parsed.unmatched.length, 'trecho não lido', 'trechos não lidos')}</summary>
              <ul>{parsed.unmatched.map((u, i) => <li key={i}>{u}</li>)}</ul>
            </details>
          )}
          {err && <p className={`${sh.msg} ${sh.msgErr}`} role="alert">{err}</p>}
          <div className={s.finSheetActions}>
            <Button variant="primary" onClick={() => void confirm()} disabled={!chosen.size || badDate} pending={busy === 'save'}>
              {chosen.size ? `Salvar ${plural(chosen.size, 'cobrança', 'cobranças')}` : 'Nada para salvar'}
            </Button>
            <Button variant="ghost" onClick={() => { setParsed(null); setErr(null) }}>Voltar ao texto</Button>
          </div>
        </>
      )}
    </Sheet>
  )
}
