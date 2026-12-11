import type { ShopifyPaymentsDetail } from '../core'

/**
 * The server-side readers of Finanças: Airwallex, Wise and each store's
 * Shopify Payments, read on a schedule and stored as readings (core.ts
 * recordReading), plus the Wise and Airwallex movements for the expense view.
 *
 * Every reader runs on its own, under its own clock: one bank down never
 * stops the others, and a failure is stored as a reading with a short reason,
 * so the screen keeps the last good value and says why it is old.
 *
 * Error strings end up on the owner's screen and in the database. They are
 * written here, never copied from a response body: Airwallex and Shopify echo
 * request headers back in some errors, and those carry the keys.
 *
 * The reader modules import the helpers below and this file loads them with
 * import() at run time, so there is no import cycle.
 */

// ─── Shared helpers ───────────────────────────────────────────────────────────

/** A failure whose message is safe to store and show (short, Portuguese, no secrets). */
export class ReaderError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message)
    this.name = 'ReaderError'
  }
}

export const FETCH_TIMEOUT_MS = 20_000

/**
 * GET/POST and parse JSON. Never throws with the body in the message: the
 * caller decides what a status means and gets the parsed body to inspect.
 */
export async function fetchJson(url: string, init: RequestInit = {}, service = 'serviço'): Promise<{ status: number; ok: boolean; json: unknown }> {
  let res: Response
  try {
    res = await fetch(url, { cache: 'no-store', ...init, signal: init.signal ?? AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (err) {
    const name = (err as Error)?.name
    if (name === 'TimeoutError' || name === 'AbortError') throw new ReaderError(`${service} não respondeu a tempo`)
    throw new ReaderError(`sem conexão com ${service}`)
  }
  const json = await res.json().catch(() => null)
  return { status: res.status, ok: res.ok, json }
}

/** Rejects after `ms` with a safe message, so a hung reader cannot hold the run. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const clock = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReaderError(`${what}: tempo esgotado`)), ms)
  })
  return Promise.race([p, clock]).finally(() => clearTimeout(timer))
}

const SECRETISH = /(shpat_|shpca_|shpss_)[A-Za-z0-9]+|Bearer\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9._-]{20,}/g

/** What to store for a failure: our own message, or a generic one (the raw one goes to the log, scrubbed). */
export function safeError(err: unknown, where: string): string {
  if (err instanceof ReaderError) return err.message.slice(0, 200)
  const raw = err instanceof Error ? err.message : String(err)
  console.error(`[finance] ${where}:`, raw.replace(SECRETISH, '<redigido>').slice(0, 300))
  return 'falha inesperada na leitura'
}

/** USD per unit of a currency (1 for USD); null when no rate is known. */
export type RateFn = (currency: string) => Promise<number | null>

/** Rates for today in Brasília, fetched from Frankfurter when the table lacks one. Memoized per run. */
export async function defaultRates(): Promise<RateFn> {
  const [{ usdRate }, { financeToday }] = await Promise.all([import('../../sync/fx'), import('../core')])
  const day = financeToday()
  const memo = new Map<string, Promise<number | null>>()
  return (currency: string) => {
    const cur = currency.toUpperCase()
    if (!memo.has(cur)) memo.set(cur, usdRate(cur, day, { fetchMissing: true }))
    return memo.get(cur)!
  }
}

export const round2 = (n: number) => Math.round(n * 100) / 100

export interface MoneyItem { currency: string; amount: number; label?: string }
export interface ConvertedItem { currency: string; amount: number; usd: number; rate: number; label?: string }

/**
 * Σ in USD. A non-zero amount in a currency with no known rate fails the
 * whole sum: a total that silently drops a currency looks right and is not.
 */
export async function sumInUsd(items: MoneyItem[], rate: RateFn): Promise<{ usd: number; items: ConvertedItem[] }> {
  const out: ConvertedItem[] = []
  for (const it of items) {
    if (!Number.isFinite(it.amount)) throw new ReaderError(`valor inválido em ${it.currency}`)
    if (it.amount === 0) continue
    const cur = (it.currency || 'USD').toUpperCase()
    const r = cur === 'USD' ? 1 : await rate(cur)
    if (r === null || !Number.isFinite(r) || r <= 0) throw new ReaderError(`sem cotação de ${cur} para converter`)
    out.push({ currency: cur, amount: it.amount, usd: round2(it.amount * r), rate: r, ...(it.label ? { label: it.label } : {}) })
  }
  return { usd: round2(out.reduce((s, x) => s + x.amount * x.rate, 0)), items: out }
}

/** A read value, ready for recordReading. */
export interface ReaderResult { valueUsd: number; detail: unknown }

// ─── The run ──────────────────────────────────────────────────────────────────

const READER_KINDS = ['airwallex', 'wise', 'shopify_payments'] as const
type ReaderKind = typeof READER_KINDS[number]

export interface ReaderLine {
  id: number
  key: string
  kind: ReaderKind
  tenantId: string | null
  config: Record<string, unknown>
}

/** Per-reader clock. The Shopify one is longer: a reserve walk is a few pages per store. */
const TIMEOUT_MS: Record<ReaderKind, number> = { airwallex: 45_000, wise: 30_000, shopify_payments: 120_000 }

async function loadReaderLines(only?: string[]): Promise<ReaderLine[]> {
  const { query } = await import('../../db')
  const rows = await query<{ id: number; key: string; kind: ReaderKind; tenant_id: string | null; config: Record<string, unknown> | null }>(
    `SELECT l.id, l.key, l.kind, l.tenant_id, l.config
       FROM finance_lines l JOIN finance_operations o ON o.id = l.operation_id
      WHERE l.archived_at IS NULL AND o.archived_at IS NULL AND l.kind = ANY($1)
      ORDER BY l.position, l.id`, [READER_KINDS as unknown as string[]])
  // config.source = 'pc': the owner's PC reads this line (e.g. Airwallex locks
  // its key to his home IP), so the server leaves it alone.
  const lines = rows.filter(r => r.config?.source !== 'pc')
    .map(r => ({ id: r.id, key: r.key, kind: r.kind, tenantId: r.tenant_id, config: r.config ?? {} }))
  // `only` names line keys or whole kinds ('wise', 'shopify_payments')
  return only?.length ? lines.filter(l => only.includes(l.key) || only.includes(l.kind)) : lines
}

/** Latest good Shopify reading per line: the reserve is reused from it while fresh. */
async function previousPayments(lineIds: number[]): Promise<Map<number, ShopifyPaymentsDetail>> {
  const out = new Map<number, ShopifyPaymentsDetail>()
  if (!lineIds.length) return out
  const { query } = await import('../../db')
  const rows = await query<{ line_id: number; detail: ShopifyPaymentsDetail | null }>(
    `SELECT DISTINCT ON (line_id) line_id, detail FROM finance_readings
      WHERE line_id = ANY($1) AND error IS NULL AND amount IS NOT NULL
      ORDER BY line_id, read_at DESC, id DESC`, [lineIds])
  for (const r of rows) if (r.detail) out.set(r.line_id, r.detail)
  return out
}

/**
 * Read every active Airwallex, Wise and Shopify Payments line and store one
 * reading per line (a value, or an error). Never throws for a single line.
 */
export async function runFinanceReaders(opts: { only?: string[] } = {}): Promise<{ line: string; ok: boolean; error?: string }[]> {
  const [{ recordReading }, lines] = await Promise.all([import('../core'), loadReaderLines(opts.only)])
  if (!lines.length) return []
  const rates = await defaultRates()

  const shopifyLines = lines.filter(l => l.kind === 'shopify_payments')
  const [airwallex, wise, shopify, previous] = await Promise.all([
    lines.some(l => l.kind === 'airwallex') ? import('./airwallex') : null,
    lines.some(l => l.kind === 'wise') ? import('./wise') : null,
    shopifyLines.length ? import('./shopifyPayments') : null,
    previousPayments(shopifyLines.map(l => l.id)).catch(() => new Map<number, ShopifyPaymentsDetail>()),
  ])
  // A failed tenants read fails only the Shopify lines (with a reason), not the whole run.
  let tenantsError: string | null = null
  const tenants = shopify
    ? await shopify.loadTenantAuth(shopifyLines.map(l => l.tenantId).filter((t): t is string => !!t)).catch(err => {
      tenantsError = `lojas não lidas do banco (${safeError(err, 'tenants')})`
      return new Map()
    })
    : new Map()

  // One Airwallex read serves every Airwallex line (there is one account).
  let airwallexRead: Promise<ReaderResult> | null = null
  const readOne = (line: ReaderLine): Promise<ReaderResult> => {
    if (line.kind === 'airwallex') return (airwallexRead ??= airwallex!.readAirwallex({ rate: rates }))
    if (line.kind === 'wise') return wise!.readWise(line.config, { rate: rates })
    if (tenantsError) return Promise.reject(new ReaderError(tenantsError))
    return shopify!.readShopifyPayments(line, tenants.get(line.tenantId ?? ''), { rate: rates, previous: previous.get(line.id) })
  }

  return Promise.all(lines.map(async line => {
    let result: ReaderResult | null = null
    let error: string | null = null
    try {
      result = await withTimeout(readOne(line), TIMEOUT_MS[line.kind], line.key)
    } catch (err) {
      error = safeError(err, line.key)
    }
    try {
      if (result) await recordReading(line.id, result.valueUsd, 'auto', { detail: result.detail })
      else await recordReading(line.id, null, 'auto', { error })
    } catch (err) {
      return { line: line.key, ok: false, error: `leitura não gravada (${safeError(err, `${line.key} gravar`)})` }
    }
    return result ? { line: line.key, ok: true } : { line: line.key, ok: false, error: error ?? 'falha' }
  }))
}

/**
 * Pull the last `days` of Wise and Airwallex movements (bank and card) into
 * finance_transactions. Each source is independent; duplicates are dropped
 * downstream by (source, ext_id).
 */
export async function ingestServerTransactions(days = 10): Promise<{ source: string; ok: boolean; count: number; error?: string }[]> {
  const span = Math.max(1, Math.min(120, Math.floor(days)))
  const lines = await loadReaderLines()
  const [{ ingestTransactions }, airwallex, wise] = await Promise.all([import('../transactions'), import('./airwallex'), import('./wise')])
  const to = new Date()
  const from = new Date(to.getTime() - span * 86_400_000)

  const jobs: { source: string; run: () => Promise<unknown[]> }[] = []
  const wiseLines = lines.filter(l => l.kind === 'wise')
  if (wiseLines.length) jobs.push({ source: 'wise', run: () => wise.wiseStatementTransactions(wiseLines, from, to) })
  const awLine = lines.find(l => l.kind === 'airwallex')
  if (awLine) {
    jobs.push({ source: 'airwallex', run: () => airwallex.airwallexFinancialTransactions(awLine.key, from, to) })
    jobs.push({ source: 'airwallex_card', run: () => airwallex.airwallexCardTransactions(awLine.key, from, to) })
  }

  return Promise.all(jobs.map(async job => {
    try {
      const list = await withTimeout(job.run(), 90_000, job.source)
      const count = list.length ? await ingestTransactions(list, 'server') : 0
      return { source: job.source, ok: true, count }
    } catch (err) {
      return { source: job.source, ok: false, count: 0, error: safeError(err, `movimentos ${job.source}`) }
    }
  }))
}
