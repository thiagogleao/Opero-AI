/**
 * AccountCashStrip — "Resultado da conta", one row right under the band: the
 * account's lucro real, minus refunds and chargebacks, minus the bank charges
 * the engine never sees (apps, subscriptions, domains, affiliate payouts), in
 * a smaller number than the lucro above it. The lucro does not change.
 *
 * Charges belong to an Opero account (a login), never to a store: on a
 * one-store Resumo the strip shows the whole account and names its stores;
 * on Todas it sums the accounts and gives one chip per account.
 *
 * Data: lib/views/accountCash loadAccountCashForPage (React cache: the
 * /cobrancas list reads the same value in the same request). Null (a partner
 * viewer, no account, tables not migrated) renders nothing. Async server
 * component: stream it in <Suspense> (AccountCashStripSkeleton).
 *
 * Partner split (?parte=50): every term of the formula is a money result and
 * is halved; the "a conferir" total is a bank fact and stays whole. No ▲▼:
 * the spec (§6.5) leaves adjustments out of comparisons.
 */

import Link from 'next/link'
import type { PageContext } from '@/lib/views/page'
import { ACCOUNT_CHARGES_PARTNER_VISIBLE, accountCashReady, loadAccountCashForPage, type AccountCashAccount, type AccountCashView } from '@/lib/views/accountCash'
import { formatMoney, plural } from '@/lib/format'
import { Card, Chip, EmptyState, ErrorState, Icon, InfoTip, Money, Skeleton } from '@/components/ui'
import s from './accountCash.module.css'

type Ctx = Pick<PageContext, 'viewer' | 'selected' | 'range' | 'now' | 'part' | 'split' | 'scope' | 'hrefWith'>

/** Whether the strip (and the "Cobranças" nav item) is for this viewer: the
 *  owner, and partners only once the owner turns the flag on. Partners get no
 *  skeleton that then vanishes. */
export const accountCashShown = (ctx: Pick<PageContext, 'isOwner'>) => ctx.isOwner || ACCOUNT_CHARGES_PARTNER_VISIBLE

/** Whether a page streams the strip: shown to this viewer, and the tables are
 *  migrated and seeded (one small cached read), so the skeleton never shows
 *  for a strip that would render nothing. */
export async function accountCashStreams(ctx: Pick<PageContext, 'isOwner'>): Promise<boolean> {
  return accountCashShown(ctx) && await accountCashReady()
}

/** Stores of the account in words: "Hibikura + Dumpling Squishy". */
export const storeList = (a: Pick<AccountCashAccount, 'stores'>) => a.stores.map(st => st.name).join(' + ')

/** "Glooty fora (sem custos)", once per name. */
export function excludedLabels(accounts: Pick<AccountCashAccount, 'excluded'>[]): string[] {
  return [...new Set(accounts.flatMap(a => a.excluded))].map(n => `${n} fora (sem custos)`)
}

/** The ⓘ: what the number is, what stays out, and the bank clock. */
export function AccountCashInfo({ excluded }: { excluded: string[] }) {
  return (
    <>
      <div>
        Lucro real das lojas da conta, menos reembolsos e chargebacks, menos as cobranças que saem do banco da conta e
        o Opero não conta em outro lugar: apps, assinaturas, domínios, comissões. O lucro acima não muda.
      </div>
      <div style={{ marginTop: 8 }}>
        Ficam fora: Meta (já está no lucro), fornecedor (já está no custo do produto), transferências entre contas e
        o que o banco devolveu. As cobranças são da conta inteira, nunca de uma loja.
      </div>
      <div style={{ marginTop: 8 }}>
        O dia de cada cobrança é contado no horário de São Paulo. Numa loja com outro fuso, como Tóquio, uma cobrança
        perto da meia-noite pode cair no dia vizinho.
      </div>
      {excluded.length > 0 && (
        <div style={{ marginTop: 8 }}>
          Fora da soma do lucro, por não ter custos configurados: {excluded.join(', ')}. As cobranças do banco continuam contando.
        </div>
      )}
    </>
  )
}

/** "lucro $A − reembolsos e chargebacks $B − cobranças da conta $C (N) = $R" (already halved by `part`). */
export function FormulaLine({ t, part }: {
  t: { operatingProfit: number; adjustments: number; charges: number; chargeCount: number; result: number }
  part: (v: number) => number
}) {
  return (
    <span className={s.formula}>
      lucro <b>{formatMoney(part(t.operatingProfit))}</b>
      {' − '}reembolsos e chargebacks <b>{formatMoney(part(t.adjustments))}</b>
      {' − '}cobranças da conta <b>{formatMoney(part(t.charges))}</b> ({t.chargeCount})
      {' = '}<b>{formatMoney(part(t.result))}</b>
    </span>
  )
}

export function AccountCashStripSkeleton() {
  return (
    <Card className={s.skel} aria-busy="true" aria-label="Carregando o resultado da conta">
      <Skeleton width={200} height={12} />
      <Skeleton width={140} height={26} />
      <Skeleton width="55%" height={11} />
    </Card>
  )
}

export async function AccountCashStrip({ ctx, link = true }: {
  ctx: Ctx
  /** "ver cobranças →" (off on /cobrancas itself). */
  link?: boolean
}) {
  let view: AccountCashView | null
  try {
    view = await loadAccountCashForPage(ctx)
  } catch (err) {
    console.error('[resultado da conta]', err)
    return (
      <Card className={s.strip} as="section" aria-label="Resultado da conta">
        <div className={s.empty}><ErrorState compact title="O resultado da conta não carregou">Nada foi alterado. O lucro acima não depende dele.</ErrorState></div>
      </Card>
    )
  }
  if (!view || !view.accounts.length) return null

  const many = view.accounts.length > 1
  const one = view.accounts[0]
  const t = many ? view.total : one
  const sua = ctx.split ? ' (sua parte)' : ''
  const label = many ? `Resultado das contas${sua}` : `Resultado da conta ${one.name}${sua}`
  const excluded = excludedLabels(view.accounts)
  const coverage = [...new Set(view.accounts.map(a => a.coverageNote).filter((n): n is string => !!n))]
  // Nothing to sum: no store with costs and no bank row in the window.
  const nothing = view.accounts.every(a => !a.stores.length && !a.chargeCount && !a.checkCount)
  // One store on screen: the charges are the account's, so its stores are named.
  const onStore = ctx.scope === 'store' && !many
  const names = storeList(one)

  return (
    <Card className={s.strip} as="section" aria-label={label}>
      <div className={s.main}>
        <div className={s.head}>
          <span className={s.label}>{label}</span>
          <InfoTip label="Sobre: Resultado da conta"><AccountCashInfo excluded={view.accounts.flatMap(a => a.excluded)} /></InfoTip>
        </div>
        {nothing ? (
          <EmptyState compact icon="ring" title="—">Nenhuma loja com custos e nenhuma cobrança do banco no período.</EmptyState>
        ) : (
          <div className={s.line}>
            <Money value={ctx.part(t.result)} tone="auto" className={s.value} />
            <FormulaLine t={t} part={ctx.part} />
          </div>
        )}
        {onStore && one.stores.length > 1 && (
          <span className={s.subline}>Soma a conta inteira: <b>{names}</b></span>
        )}
        {(many || t.checkCount > 0 || excluded.length > 0 || coverage.length > 0) && (
          <div className={s.chips}>
            {many && view.accounts.map(a => (
              <Chip key={a.userId} tone={a.result < 0 ? 'neg' : 'neu'} size="sm" title={storeList(a) || undefined}>
                {a.name} <span className={s.num}>{formatMoney(ctx.part(a.result))}</span>
              </Chip>
            ))}
            {t.checkCount > 0 && (
              <Chip tone="warn" icon="alert" size="sm" title="Linhas do banco que não entram no total até serem conferidas.">
                {plural(t.checkCount, 'a conferir', 'a conferir')} ({formatMoney(t.checkTotal)})
              </Chip>
            )}
            {excluded.map(x => <Chip key={x} tone="cfg" icon="sliders" size="sm">{x}</Chip>)}
            {coverage.map(c => (
              <Chip key={c} tone="info" icon="info" size="sm" title="O banco desta conta não foi lido no período inteiro: cobranças podem faltar no resultado.">{c}</Chip>
            ))}
          </div>
        )}
      </div>
      {link && (
        <div className={s.side}>
          <Link className={s.link} href={ctx.hrefWith('/cobrancas')}>ver cobranças <Icon name="arrowRight" size={12} /></Link>
        </div>
      )}
    </Card>
  )
}
