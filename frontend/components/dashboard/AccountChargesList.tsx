/**
 * AccountChargesList — /cobrancas: one Block per Opero account with the bank
 * charges that leave its result (date, who, category, bank and card, amount,
 * a total row), the rows still "a conferir" with their reason, and what stayed
 * out of the list, counted by reason, in a native disclosure.
 *
 * Server component, plain props: the view comes from
 * lib/views/accountCash (the strip above reads the same cached value).
 *
 * Partner split: the formula line is the account's result and is halved; each
 * bank row is a fact (what the bank charged) and stays whole, as the disputed
 * amounts do in RefundsBlock.
 */

import type { PageContext } from '@/lib/views/page'
import type { AccountCashAccount, AccountCashView } from '@/lib/views/accountCash'
import { formatDate, formatMoney, plural } from '@/lib/format'
import { Badge, Block, Callout, DataTable, EmptyState, Money } from '@/components/ui'
import { AccountCashInfo, FormulaLine, storeList } from './AccountCashStrip'
import s from './accountCash.module.css'

type Ctx = Pick<PageContext, 'part' | 'split' | 'rangeLabel' | 'today'>

/** Bank rows are exact: $649,60, not $650. */
const CENTS = { cents: 'always' } as const

const bankText = (i: { bankLabel: string; cardLast4: string | null }) =>
  i.cardLast4 ? `${i.bankLabel} · cartão ${i.cardLast4}` : i.bankLabel

function AccountBlock({ ctx, a }: { ctx: Ctx; a: AccountCashAccount }) {
  const day = (d: string) => formatDate(d, ctx.today)
  const names = storeList(a)
  const outCount = a.out.reduce((n, g) => n + g.count, 0)
  const outTotal = a.out.reduce((n, g) => n + g.total, 0)
  return (
    <Block
      title={`Cobranças da conta · ${a.name}`}
      howTo={`O que saiu do banco da conta em ${ctx.rangeLabel} e o Opero não conta em outro lugar. Sai do resultado da conta, não do lucro.`}
      info={<AccountCashInfo excluded={a.excluded} />}
      actions={<span className={s.total}>{formatMoney(a.charges, CENTS)}</span>}
    >
      <div className={s.blockBody}>
        <div>
          <FormulaLine t={a} part={ctx.part} />
          <div className={s.note}>
            {names ? <>Lojas na soma: {names}</> : 'Nenhuma loja com custos na soma'}
            {a.excluded.length > 0 && <> · {a.excluded.map(n => `${n} fora (sem custos)`).join(' · ')}</>}
            {ctx.split && <> · resultado na sua parte; as cobranças abaixo estão inteiras, como o banco cobrou</>}
          </div>
        </div>

        {a.coverageNote && (
          <Callout tone="info" title={a.coverageNote.replace(/^b/, 'B')}>
            O banco desta conta não foi lido no período inteiro: cobranças podem faltar nesta lista e no resultado.
          </Callout>
        )}

        <DataTable
          caption={`Cobranças da conta ${a.name} em ${ctx.rangeLabel}`}
          dense
          columns={[
            { key: 'date', label: 'Data', sortable: true },
            { key: 'who', label: 'Quem' },
            { key: 'cat', label: 'Categoria' },
            { key: 'bank', label: 'Banco' },
            { key: 'amount', label: 'Valor', numeric: true, sortable: true },
          ]}
          rows={a.items.map(i => ({
            key: `${i.source}:${i.extId}`,
            cells: {
              date: <span className={s.date}>{day(i.date)}</span>,
              who: (
                <span className={s.who}>
                  <span className={s.whoName} title={i.counterparty}>{i.counterparty}</span>
                  {i.by === 'regra' && <Badge tone="info" title={i.ruleKey ? `Regra: ${i.ruleKey}` : undefined}>regra</Badge>}
                </span>
              ),
              cat: <span className={s.cat}>{i.category || '—'}</span>,
              bank: <span className={s.bank}>{bankText(i)}</span>,
              amount: <Money value={i.amount} tone="none" cents="always" />,
            },
            sort: { date: i.date, amount: i.amount },
          }))}
          initialSort={{ key: 'date', dir: 'asc' }}
          footer={a.items.length ? {
            date: 'Total',
            who: plural(a.chargeCount, 'cobrança', 'cobranças'),
            amount: <Money value={a.charges} tone="none" cents="always" />,
          } : undefined}
          empty={<EmptyState compact icon="ring" title="Nenhuma cobrança no período">Nada saiu do banco desta conta que entre no resultado.</EmptyState>}
        />

        {a.checks.length > 0 && (
          <Callout tone="warn" title={`A conferir · ${plural(a.checkCount, 'linha', 'linhas')} (${formatMoney(a.checkTotal, CENTS)})`}>
            Não entram no total nem no resultado até serem conferidas.
            <div className={s.checks}>
              {a.checks.map(c => (
                <div key={`${c.source}:${c.extId}`} className={s.checkRow}>
                  <span className={s.date}>{day(c.date)}</span>
                  <span className={s.checkWho} title={c.counterparty}>{c.counterparty} · <span className="mut">{bankText(c)}</span></span>
                  <span className={s.num}>{formatMoney(c.amount, CENTS)}</span>
                  <span className={s.checkWhy}>{c.reason}</span>
                </div>
              ))}
            </div>
          </Callout>
        )}

        {a.out.length > 0 && (
          <details className={s.out}>
            <summary>Fora desta lista · {plural(outCount, 'linha', 'linhas')}, {formatMoney(outTotal)}</summary>
            <div className={s.outRows}>
              {a.out.map(g => (
                <div key={g.reason} className={s.outRow}>
                  <span>{g.label}</span>
                  <span className={s.outCount}>{plural(g.count, 'linha', 'linhas')}</span>
                  <span className={s.num}>{formatMoney(g.total)}</span>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </Block>
  )
}

export function AccountChargesList({ ctx, view }: { ctx: Ctx; view: AccountCashView }) {
  return (
    <>
      {view.accounts.map(a => <AccountBlock key={a.userId} ctx={ctx} a={a} />)}
    </>
  )
}
