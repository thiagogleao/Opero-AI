/**
 * Cobranças da conta (/cobrancas) — the bank charges behind "Resultado da
 * conta": one block per Opero account of the selection (one store shows its
 * whole account; Todas shows every account), with the result strip on top.
 * Same period and scope as the other pages (getPageContext, scope 'either').
 *
 * Owner-only while ACCOUNT_CHARGES_PARTNER_VISIBLE is false: a partner gets a
 * 404 before anything is read, and generateMetadata 404s too, so the tab reads
 * the not-found title. Data: lib/views/accountCash loadAccountCashForPage,
 * shared with the strip in the same request.
 */

import { notFound } from 'next/navigation'
import { getPageContext, pageMetadata, type SearchParams } from '@/lib/views/page'
import { getViewer } from '@/lib/access'
import { ACCOUNT_CHARGES_PARTNER_VISIBLE, loadAccountCashForPage, type AccountCashView } from '@/lib/views/accountCash'
import { AppShell, PageHeader } from '@/components/shell'
import { ButtonLink, Card, EmptyState, ErrorState } from '@/components/ui'
import { AccountCashStrip } from '@/components/dashboard/AccountCashStrip'
import { AccountChargesList } from '@/components/dashboard/AccountChargesList'
import s from '@/components/dashboard/accountCash.module.css'

/** A partner (Clerk login) does not see bank rows until the owner decides. */
async function hiddenFromViewer(): Promise<boolean> {
  const viewer = await getViewer()
  return !!viewer && viewer.kind === 'partner' && !ACCOUNT_CHARGES_PARTNER_VISIBLE
}

export const generateMetadata = pageMetadata('Cobranças da conta', { exists: async () => !(await hiddenFromViewer()) })
export const dynamic = 'force-dynamic'

export default async function CobrancasPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  if (await hiddenFromViewer()) notFound()
  const ctx = await getPageContext(searchParams, { path: '/cobrancas' })
  if (!ctx.isOwner && !ACCOUNT_CHARGES_PARTNER_VISIBLE) notFound()
  const header = <PageHeader ctx={ctx} title="Cobranças da conta" code={null} periodInfo />

  if (!ctx.selected.length) {
    return (
      <AppShell ctx={ctx}>
        {header}
        <Card><EmptyState icon="store" title="Nenhuma loja para mostrar" /></Card>
      </AppShell>
    )
  }

  let view: AccountCashView | null
  try {
    view = await loadAccountCashForPage(ctx)
  } catch (err) {
    console.error('[cobrancas]', err)
    return (
      <AppShell ctx={ctx}>
        {header}
        <Card>
          <ErrorState title="As cobranças não carregaram"
            action={<ButtonLink href={ctx.hrefWith('/cobrancas')} icon="refresh">Tentar de novo</ButtonLink>}>
            Nada foi alterado. Costuma ser uma falha passageira na leitura do banco.
          </ErrorState>
        </Card>
      </AppShell>
    )
  }

  return (
    <AppShell ctx={ctx}>
      <div className={s.page}>
        {header}
        {view ? (
          <>
            <AccountCashStrip ctx={ctx} link={false} />
            <AccountChargesList ctx={ctx} view={view} />
          </>
        ) : (
          // The owner, with no account set up yet for these stores (or the
          // tables not migrated): said plainly instead of a 404.
          <Card>
            <EmptyState icon="card" title="Nenhuma conta com banco configurada">
              As lojas escolhidas ainda não têm uma conta do Opero ligada a um banco. O lucro das outras páginas não muda.
            </EmptyState>
          </Card>
        )}
      </div>
    </AppShell>
  )
}
