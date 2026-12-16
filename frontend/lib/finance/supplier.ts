import { query } from '../db'
import type { FinanceInputError as FinanceInputErrorType } from './core'

/**
 * The supplier's statements, pasted by the owner from WhatsApp.
 *
 * Every day the supplier sends one message per store: the new orders, the
 * unpaid balance carried over and the total now due. Payments are never sent
 * as such; they show up as the balance dropping between two statements. So the
 * model keeps, per statement, the three numbers in one invariant:
 *
 *   previousDue + newOrders = totalDue
 *
 * where previousDue is what was still owed right before this statement's
 * charges (after any payment the message itself mentions) and newOrders is
 * every charge in it — orders, boxes, bags, cards, customization, minus
 * refunds. A store with credit has a negative previousDue; a total that would
 * be negative (credit left over) is stored as 0, so the invariant holds before
 * that clamp. Between two statements of a store:
 *
 *   paid = earlier.totalDue − later.previousDue
 *
 * except that after an earlier total of 0 (maybe a clamped credit of unknown
 * size) a negative later.previousDue is spending that credit, not a payment.
 *
 * The supplier writes free text and changes the phrasing every few weeks, so
 * the parser does not match sentences. It reads every money amount in a
 * message and gives it a role from the words around it (pending/previous →
 * balance carried, orders/cost/adding → charge, paid → payment, credit →
 * credit); the last amount is the total. The supplier's own total wins over
 * our sum, and a disagreement becomes a warning on the screen.
 *
 * This module does not import ./core at load: core imports it, and the tests
 * of the pure parser must not need the database or the other finance modules.
 */

// Same zone as core's FINANCE_TZ: the owner's phone (and so the export's clock) is in Brasília.
const SUPPLIER_TZ = 'America/Sao_Paulo'

// `|| 0` turns -0 into 0, so a payment note reads "new charges 0", not "-0"
const round2 = (n: number) => Math.round(n * 100) / 100 || 0

export interface SupplierDue {
  tenantId: string; label: string; totalDue: number; at: string; source: string; invoiceId: number; newOrders: number | null; previousDue: number | null
  /** Credit left with the supplier (money of the store's), 0 when there is none. */
  credit: number
  /** When the latest statement that billed orders came (new orders > 0; the
   *  latest statement when none says so): a later deduction, payment note or
   *  bare balance bills no orders, so the orders placed after this are the ones
   *  no statement has billed yet. */
  ordersAt: string
}

/**
 * The credit a statement leaves with the supplier. A total that would be
 * negative is stored as 0 due, with previous + new still adding up to the true
 * (negative) total, so the credit is recovered from them. It is the store's
 * money and counts in the total like any balance.
 */
export function supplierCredit(s: { totalDue: number; newOrders: number | null; previousDue: number | null }): number {
  if (s.totalDue !== 0 || s.previousDue === null || s.newOrders === null) return 0
  const trueTotal = round2(s.previousDue + s.newOrders)
  return trueTotal < 0 ? -trueTotal : 0
}

export interface ParsedInvoice {
  label: string
  tenantId: string | null
  /** The store as the supplier wrote it ("8jcp3a-vk store (Dumpling Squishy)", "MOKOO"). */
  store: string | null
  invoiceAt: string
  newOrders: number | null
  /** Negative when the store had credit with the supplier. */
  previousDue: number | null
  totalDue: number
  raw: string
  /** Why this reading deserves a look before saving (Portuguese, for the screen). */
  warning?: string
  /**
   * True when the message had no WhatsApp date prefix (plain pasted text), so
   * invoiceAt is only the paste time. The screen may send back a corrected
   * invoiceAt; saving treats a repeat of the same numbers within a week as the
   * same text pasted again.
   */
  undated?: boolean
}

export interface SupplierTenant { id: string; name: string; domain: string | null }

// ─── Money in free text ───────────────────────────────────────────────────────

const NUM = String.raw`\d[\d,]*(?:\.\d+)?`
/**
 * The supplier's money: "$1,234.50", "$ 765.4", "1500.2$", "USD 120.45",
 * "400.30 USD", "USD60.2$150.2" (two amounts glued), and bare numbers right
 * after "total amount of" ("a total amount of 420There is also…").
 * (Examples here and below are made-up amounts in the supplier's formats.)
 */
const MONEY = new RegExp(
  [
    String.raw`USD\s*(${NUM})(?:\s*\$(?!\s*\d))?`,
    String.raw`\$\s*(${NUM})`,
    String.raw`(${NUM})\s*USD\b`,
    String.raw`(${NUM})\s*\$(?!\s*\d)`,
    String.raw`(?<=(?:amount of|totaling|totalling|amounting to)\s{0,3})(${NUM})`,
  ].join('|'),
  'gi',
)

/** "1,234.50" → 1234.5, "1870,45" → 1870.45, "3,210" → 3210, "500," → 500. */
export function parseMoney(s: string): number | null {
  let t = s.trim().replace(/,+$/, '')
  if (!t) return null
  if (t.includes('.')) t = t.replace(/,/g, '')
  else if (/^\d{1,3}(,\d{3})+$/.test(t)) t = t.replace(/,/g, '')
  else t = t.replace(/,/g, '.')
  if (!/^\d+(\.\d+)?$/.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? round2(n) : null
}

interface Token { value: number; start: number; end: number }

function moneyTokens(text: string): Token[] {
  const out: Token[] = []
  for (const m of text.matchAll(MONEY)) {
    const raw = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]
    const value = raw === undefined ? null : parseMoney(raw)
    if (value === null || m.index === undefined) continue
    out.push({ value, start: m.index, end: m.index + m[0].length })
  }
  return out
}

/** WhatsApp leftovers and the supplier's typos ("$700.,04", "$1200..1", "。"). */
function cleanBody(s: string): string {
  return s
    .replace(/[‎‏​⁠﻿]/g, '')
    .replace(/<[^<>\n]{0,160}>/g, ' ')
    .replace(/。/g, '. ')
    .replace(/，/g, ', ')
    .replace(/(\d)(?:\.,|,\.|\.\.)(\d)/g, '$1.$2')
}

// ─── Messages ─────────────────────────────────────────────────────────────────

const IOS_PREFIX = /^\[(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\]\s+([^:\n]{1,60}):\s?/
const ANDROID_PREFIX = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4}),?\s+(\d{1,2}):(\d{2})\s+-\s+([^:\n]{1,60}):\s?/
/** A line that opens a new supplier message when there is no WhatsApp prefix. */
const GREETING = /^\s*(?:hi|hey|hello|dear|i my friend|my friends?)\b/i

/** Offset of a time zone at an instant, in ms (local − UTC). */
function tzOffset(utcMs: number, tz: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs))
  const get = (t: string) => Number(parts.find(p => p.type === t)?.value)
  return Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second')) - utcMs
}

/** A wall-clock time in a zone → ISO instant. */
export function zonedToIso(y: number, mo: number, d: number, h: number, mi: number, s: number, tz = SUPPLIER_TZ): string | null {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null
  const guess = Date.UTC(y, mo - 1, d, h, mi, s)
  let t = guess - tzOffset(guess, tz)
  t = guess - tzOffset(t, tz)
  const back = new Date(t + tzOffset(t, tz))
  if (back.getUTCDate() !== d) return null // 31/02 and friends
  return new Date(t).toISOString()
}

export interface SupplierMessage { at: string; sender: string | null; body: string; raw: string }

function prefixOf(line: string): { at: string; sender: string; rest: string } | null {
  const l = line.replace(/^[‎‏﻿]+/, '')
  const ios = l.match(IOS_PREFIX)
  const and = ios ? null : l.match(ANDROID_PREFIX)
  const m = ios ?? and
  if (!m) return null
  const [d, mo, yRaw, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number)
  const s = ios ? Number(m[6] ?? 0) : 0
  const y = yRaw < 100 ? 2000 + yRaw : yRaw
  const at = zonedToIso(y, mo, d, h, mi, s)
  if (!at) return null
  return { at, sender: (ios ? m[7] : m[6]).trim(), rest: l.slice(m[0].length) }
}

/**
 * One or many messages: WhatsApp export lines ("[08/09/2026, 00:37:34] Name: …",
 * the date is dd/mm/yyyy and the clock is Brasília's) or plain pasted text,
 * where a new message starts at a greeting ("Hi my friend", "My friend,").
 * Plain text gets `now` as its time.
 */
export function splitMessages(text: string, now: Date = new Date()): SupplierMessage[] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  const out: SupplierMessage[] = []
  let cur: { at: string; sender: string | null; lines: string[]; rawLines: string[] } | null = null
  let plain: string[] = []
  const flushPlain = () => {
    // plain text: a blank line alone does not split (the supplier writes paragraphs); a greeting does
    let buf: string[] = []
    const push = () => {
      const raw = buf.join('\n').trim()
      if (raw) out.push({ at: now.toISOString(), sender: null, body: cleanBody(raw), raw })
      buf = []
    }
    for (const l of plain) {
      if (GREETING.test(l) && buf.some(b => b.trim())) push()
      buf.push(l)
    }
    push()
    plain = []
  }
  const flush = () => {
    if (!cur) return
    const raw = cur.rawLines.join('\n').trim()
    const body = cleanBody(cur.lines.join('\n')).trim()
    if (body) out.push({ at: cur.at, sender: cur.sender, body, raw })
    cur = null
  }
  for (const line of lines) {
    const p = prefixOf(line)
    if (p) {
      flush()
      flushPlain()
      cur = { at: p.at, sender: p.sender, lines: [p.rest], rawLines: [line] }
    } else if (cur) {
      cur.lines.push(line)
      cur.rawLines.push(line)
    } else {
      plain.push(line)
    }
  }
  flush()
  flushPlain()
  return out
}

// ─── Stores ───────────────────────────────────────────────────────────────────

const norm = (s: string) => s.normalize('NFKD').replace(/[^\p{L}\p{N} ]/gu, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
const display = (s: string) => s.replace(/[^\p{L}\p{N}\s&'’-]/gu, '').replace(/\s+/g, ' ').trim()
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const domainPrefix = (d: string | null) => (d ?? '').toLowerCase().replace(/^https?:\/\//, '').split('.')[0]

interface Mention { key: string; label: string; tenantId: string | null; store: string; start: number; end: number }

interface StoreIndex {
  byDomain: Map<string, SupplierTenant>
  names: { re: RegExp; tenant: SupplierTenant }[]
  ambiguous: { re: RegExp; name: string }[]
}

function indexTenants(tenants: SupplierTenant[]): StoreIndex {
  const byDomain = new Map<string, SupplierTenant>()
  const byName = new Map<string, SupplierTenant[]>()
  for (const t of tenants) {
    const p = domainPrefix(t.domain)
    if (p) byDomain.set(p, t)
    const n = norm(t.name)
    if (n.length >= 3) byName.set(n, [...(byName.get(n) ?? []), t])
  }
  const re = (n: string) => new RegExp(`(?<![\\p{L}\\p{N}])${n.split(' ').map(escapeRe).join('\\s+')}(?![\\p{L}\\p{N}])`, 'giu')
  const names: StoreIndex['names'] = []
  const ambiguous: StoreIndex['ambiguous'] = []
  // longer names first, so "squishy world" is not eaten by a shorter one
  for (const [n, list] of [...byName].sort((a, b) => b[0].length - a[0].length)) {
    // two stores under one name (the two Dumpling Squishy): only the domain says which
    if (list.length === 1) names.push({ re: re(n), tenant: list[0] })
    else ambiguous.push({ re: re(n), name: display(list[0].name) })
  }
  return { byDomain, names, ambiguous }
}

const DOMAIN_TOKEN = /(?<![a-z0-9-])([a-z0-9]{6}-[a-z0-9]{2})(?![a-z0-9-])/gi
/** What may follow a store's domain: ".myshopify.com", " store", " (Dumpling Squishy)", ":". */
const DOMAIN_TAIL = /^(?:\.myshopify\.com)?(?:\s+store)?(?:\s*\([^()\n]{1,40}\))?/i

function findMentions(body: string, idx: StoreIndex): Mention[] {
  const out: Mention[] = []
  const taken: [number, number][] = []
  const free = (s: number, e: number) => !taken.some(([a, b]) => s < b && e > a)
  for (const m of body.matchAll(DOMAIN_TOKEN)) {
    const prefix = m[1].toLowerCase()
    const start = m.index ?? 0
    const after = body.slice(start + m[0].length)
    const tail = after.match(DOMAIN_TAIL)?.[0] ?? ''
    const tenant = idx.byDomain.get(prefix)
    // an unknown token only counts when it reads like a store, not like any hyphenated word
    if (!tenant && !/^(?:\.myshopify\.com|\s+store|\s*\(|\s*:)/i.test(after)) continue
    const end = start + m[0].length + tail.length
    out.push({
      key: tenant ? tenant.id : prefix, tenantId: tenant?.id ?? null,
      label: tenant ? `${display(tenant.name)} (${prefix})` : prefix,
      store: body.slice(start, end).trim(), start, end,
    })
    taken.push([start, end])
  }
  for (const { re, tenant } of idx.names) {
    for (const m of body.matchAll(re)) {
      const start = m.index ?? 0
      const end = start + m[0].length
      if (!free(start, end)) continue
      out.push({ key: tenant.id, tenantId: tenant.id, label: display(tenant.name), store: m[0], start, end })
      taken.push([start, end])
    }
  }
  // an ambiguous name next to a domain is just the domain's caption; alone, it is a store we cannot tell
  if (!out.length) {
    for (const { re, name } of idx.ambiguous) {
      for (const m of body.matchAll(re)) {
        const start = m.index ?? 0
        const end = start + m[0].length
        if (!free(start, end)) continue
        out.push({ key: `?${name.toLowerCase()}`, tenantId: null, label: name, store: m[0], start, end })
        taken.push([start, end])
      }
    }
  }
  if (!out.length) {
    // a store that is not one of ours ("orders from VANTA", "the squishies store")
    const unknown = [
      /orders? from (?:the )?([A-Za-z][\w&'’-]*(?: [A-Za-z][\w&'’-]*)?)(?=\s*(?:,|\.|\(|\bwith\b|\bstore\b|$))/i,
      /\b(?:for|of|from) (?:the|our) ([A-Za-z][\w&'’-]{1,24}(?: [A-Za-z][\w&'’-]{1,24})?) store\b/i,
      /\bthe ([A-Za-z][\w&'’-]{1,24}) store\b/i,
      /\b([A-Z][A-Z0-9]{3,})\b(?= (?:store|has|had|still|currently|needs|order))/,
    ]
    for (const re of unknown) {
      const m = body.match(re)
      if (!m || m.index === undefined) continue
      const name = m[1].trim().replace(/\s+/g, ' ')
      if (/^(?:usd|the|our|new|my|this|that|total)$/i.test(name)) continue
      const start = m.index + m[0].indexOf(m[1])
      out.push({ key: name.toLowerCase(), tenantId: null, label: name, store: name, start, end: start + m[1].length })
      break
    }
  }
  return out.sort((a, b) => a.start - b.start)
}

// ─── Roles of the amounts in a message ────────────────────────────────────────

type Role = 'ignore' | 'credit' | 'payment' | 'previous' | 'deduct' | 'add' | null

/** Clause boundary: end of sentence, new line, or a comma that is not inside a number. */
const BOUNDARY = /[.;!?\n]|(?<!\d),|,(?!\d)/g

const IGNORE_A = /^\s*(?:per\b|each\b|a piece\b|apiece\b|\/\s*(?:unit|piece|set|pcs?)\b)/
const IGNORE_B = /(?:×|\*|\bx)\s*$|\b(?:original|unit|wholesale) price\s*:?\s*$|\beach(?: \w+)? (?:is|costs?|at)\s*$/
const CREDIT_B = /credit|overpayment|\bhas an? (?:remaining |existing |available )*balance of\s*$|deducting the existing\s*$/
const CREDIT_A = /^\s*(?:balance remaining|remaining as credit|(?:in |of )?(?:available )?credit\b|balance,? which can)|^\s*(?:will be|can be|is) (?:kept|used|applied)|future orders|toward future/
const CREDIT_FINAL = /credit|overpayment|future orders|toward future|can be (?:directly )?used|kept for you|offset future|balance remaining|remaining as credit|available on my side/
const PAYMENT_B = /\b(?:paid|paying|pay|payment)\b/
const NOT_PAYMENT = /needs? to (?:pay|be paid)|to be paid|pending payment|payment due|to pay\b/
const PAYMENT_A = /^\s*(?:usd\s*)?(?:has|have) (?:already |now )?been paid|^\s*(?:usd\s*)?(?:paid|payment)\b/
const PREVIOUS_B = /previous|pending|unpaid|outstanding|original|owed|\bowes?\b|\bhad\b|needs? to (?:pay|be paid)|amount due|amount payable|total payable|payable amount|\bdue\b|balance/
const PREVIOUS_A = /^\s*(?:usd\s*)?(?:is |are )?(?:still )?(?:pending|unpaid|outstanding|due|owed)|^\s*s pending/
const DEDUCT = /refund|deduct|discount|cancel|overcharg|intercept|\bminus\b|reduc/
const ADD = /orders?\b|amount of|totaling|totalling|amounting|\bcosts?\b|purchase|procurement|adding|added|\badd\b|plus\b|manual|wholesale|packaging|shipping|price difference|additional|subtotal|charge|cards|boxes|bags|stickers|outfits|clothing|costumes/
/** A balance stated as a running total (it already holds the charges named before it). */
const RUNNING_TOTAL = /\btotal\b/
const PURE_PREVIOUS = /previous|original|pending|unpaid|also|addition|adding|plus|\bwas\b|\bhad\b/

/** near: the clause before the amount; far: its sentence; after: the clause after it; sentence: the rest of its sentence. */
interface Ctx { near: string; far: string; after: string; sentence: string }

function contexts(body: string, toks: Token[]): Ctx[] {
  return toks.map((t, i) => {
    const from = i > 0 ? toks[i - 1].end : 0
    const gapBefore = body.slice(from, t.start)
    // the far context runs from the last sentence end; a new line after ":" does not end it
    let farStart = 0
    for (const m of gapBefore.matchAll(/[.;!?]|\n/g)) {
      const idx = m.index ?? 0
      if (m[0] === '\n' && /:\s*$/.test(gapBefore.slice(0, idx))) continue
      farStart = idx + 1
    }
    const far = gapBefore.slice(farStart)
    let nearStart = 0
    for (const m of far.matchAll(BOUNDARY)) {
      const idx = m.index ?? 0
      if (m[0] === '\n' && /:\s*$/.test(far.slice(0, idx))) continue
      nearStart = idx + 1
    }
    const to = i + 1 < toks.length ? toks[i + 1].start : body.length
    const gapAfter = body.slice(t.end, to)
    const b = gapAfter.search(BOUNDARY)
    const e = gapAfter.search(/[.;!?\n]/)
    return {
      near: far.slice(nearStart).toLowerCase(), far: far.toLowerCase(),
      after: (b < 0 ? gapAfter : gapAfter.slice(0, b)).toLowerCase(), sentence: (e < 0 ? gapAfter : gapAfter.slice(0, e)).toLowerCase(),
    }
  })
}

function roleFrom(near: string, after: string, far: string): Role {
  if (IGNORE_A.test(after) || IGNORE_B.test(near)) return 'ignore'
  if (CREDIT_B.test(near)) return 'credit'
  if (PAYMENT_B.test(near) && !NOT_PAYMENT.test(near)) return 'payment'
  // "After deducting the $1,500 payment": the noun after the amount wins
  if (/^\s*(?:usd\s*)?payment\b/.test(after)) return 'payment'
  if (PREVIOUS_B.test(near)) return 'previous'
  if (DEDUCT.test(near)) return 'deduct'
  // "After deducting the canceled orders #1001 and #1002, totaling $30.5": a bare "totaling" takes the sentence's verb
  if (DEDUCT.test(far) && /^\s*(?:totaling|totalling|amounting to|of|is|which is)\s*$/.test(near)) return 'deduct'
  if (ADD.test(near)) return 'add'
  // nothing before the amount says what it is ("There is also $X pending payment"): look after it
  if (CREDIT_A.test(after)) return 'credit'
  if (PAYMENT_A.test(after)) return 'payment'
  if (PREVIOUS_A.test(after)) return 'previous'
  if (DEDUCT.test(after)) return 'deduct'
  // then the rest of the sentence ("After deducting the cost of order #1003, which is $20.40")
  if (CREDIT_B.test(far)) return 'credit'
  if (DEDUCT.test(far)) return 'deduct'
  if (PAYMENT_B.test(far) && !NOT_PAYMENT.test(far)) return 'payment'
  if (PREVIOUS_B.test(far)) return 'previous'
  if (ADD.test(far) || ADD.test(after)) return 'add'
  return null
}

const OPERATOR_GAP = /^\s*[-+−–×x*/]\s*$/
const EQUALS_GAP = /^\s*=\s*$/

/**
 * "$700.4 - $300.1 = $400.3": the operands repeat numbers already stated, so
 * they are dropped; the result keeps the words before the expression.
 */
function arithmetic(body: string, toks: Token[]): { operand: boolean[]; resultOf: (number | null)[] } {
  const operand = toks.map(() => false)
  const resultOf: (number | null)[] = toks.map(() => null)
  let chainStart: number | null = null
  for (let i = 0; i + 1 < toks.length; i++) {
    const gap = body.slice(toks[i].end, toks[i + 1].start)
    if (OPERATOR_GAP.test(gap)) {
      if (chainStart === null) chainStart = i
      operand[i] = true
      operand[i + 1] = true
    } else if (EQUALS_GAP.test(gap)) {
      operand[i] = true
      resultOf[i + 1] = chainStart ?? i
      operand[i + 1] = false
      chainStart = null
    } else {
      chainStart = null
    }
  }
  return { operand, resultOf }
}

const fmt = (n: number) => `$${n.toFixed(2)}`

type SingleResult = Omit<ParsedInvoice, 'label' | 'tenantId' | 'store' | 'invoiceAt' | 'raw'> | null

/** The numbers of a one-store message, or null when it has no total (a payment note, a refund alone). */
function readSingle(body: string): SingleResult {
  const toks = moneyTokens(body)
  if (!toks.length) return null
  const ctx = contexts(body, toks)
  const { operand, resultOf } = arithmetic(body, toks)
  const roles: Role[] = toks.map((_, i) => {
    if (operand[i]) return 'ignore'
    const c = resultOf[i] !== null ? { ...ctx[i], near: ctx[resultOf[i]!].near, far: ctx[resultOf[i]!].far } : ctx[i]
    return roleFrom(c.near, c.after, c.far)
  })
  const meaningful = toks.map((_, i) => i).filter(i => roles[i] !== 'ignore')
  if (!meaningful.length) return null
  const last = meaningful[meaningful.length - 1]
  const lc = resultOf[last] !== null ? { ...ctx[last], near: ctx[resultOf[last]!].near, far: ctx[resultOf[last]!].far } : ctx[last]

  // a lone amount: the day's orders (the balance before was settled) or a balance alone
  if (meaningful.length === 1) {
    const r = roles[last]
    const v = toks[last].value
    if (r === 'add' && !/\b(?:due|outstanding|balance|payable|pending|unpaid)\b/.test(lc.near + lc.after)) {
      return { newOrders: v, previousDue: null, totalDue: v, warning: 'só pedidos novos: total assumido igual aos pedidos (saldo anterior quitado)' }
    }
    // "Paid $X <store>" is the owner's own note, not a statement
    if (r === 'payment') return null
    if (r === 'credit' || CREDIT_FINAL.test(`${lc.near} ${lc.sentence}`)) {
      // "refunded $20 … credited for future orders" is one refund, not the store's balance: shown unread
      if (/refund|cancel|damag|compensat|reimburs|\breturn/.test(`${lc.near} ${lc.sentence} ${lc.after}`)) return null
      // previous −credit + no new orders: the credit stays recoverable and counts as the store's money
      return { newOrders: 0, previousDue: round2(-v), totalDue: 0, warning: `crédito de ${fmt(v)} com o fornecedor; conta como dinheiro da loja` }
    }
    // "The total for the Mokoo store is $1500.65", "The remaining balance for VANTA is $1000.4"
    if (r === null && /\btotal\b|balance|\bdue\b|payable|outstanding/.test(`${lc.far} ${lc.after}`)) return { newOrders: null, previousDue: null, totalDue: v }
    if (r === 'deduct' || r === null) return null
    return { newOrders: null, previousDue: null, totalDue: v }
  }

  // the last amount is the total, unless it is a payment or a deduction on its own
  const finalCredit = CREDIT_FINAL.test(`${lc.near} ${lc.sentence}`)
  if (!finalCredit && (roles[last] === 'payment' || roles[last] === 'deduct')
    && !/total|due|payable|outstanding|remaining|balance|leaving|still/.test(lc.near)) return null
  const finalTrue = finalCredit ? -toks[last].value : toks[last].value

  // walk the rest in order, as a ledger
  let startPrev: number | null = null
  let charges = 0
  let hasCharges = false
  let paid = 0
  let prevWasCredit = false
  const counted = new Set<string>()
  const repeated = (role: string, v: number) => {
    const k = `${role}:${v}`
    if (counted.has(k)) return true
    counted.add(k)
    return false
  }
  for (const i of meaningful) {
    if (i === last || resultOf[i] !== null) continue // a result in the middle repeats a balance
    const v = toks[i].value
    switch (roles[i]) {
      case 'previous':
      case 'credit': {
        const signed = roles[i] === 'credit' ? -v : v
        if (startPrev === null) {
          // "the total payable is $X" after the day's orders already holds them; "previous balance of $X" does not
          const running = roles[i] === 'previous' && RUNNING_TOTAL.test(ctx[i].near) && !PURE_PREVIOUS.test(ctx[i].near)
          startPrev = running ? signed - charges : signed
          prevWasCredit = roles[i] === 'credit'
        } else if (/\bplus\b|\band\b|adding/.test(ctx[i].near)) {
          startPrev += signed // "the $X paused, plus the $Y unpaid"
        }
        break
      }
      // the supplier repeats a figure ("has paid $1,500 … after deducting the $1,500 payment"): count it once
      case 'payment': if (!repeated('payment', v)) paid += v; break
      case 'deduct': if (!repeated('deduct', v)) { charges -= v; hasCharges = true } break
      case 'add':
        // "The total for these two orders is $40.20" restates the adds before it
        if (charges > 0 && Math.abs(v - charges) <= 0.01 && /\btotal\b/.test(ctx[i].near)) break
        if (!repeated('add', v)) { charges += v; hasCharges = true }
        break
      default: break
    }
  }
  charges = round2(charges)

  // a price list ("1,500 blind boxes: $250 … Total: $600") sums a purchase; it says nothing of the balance,
  // and reading its total as one would invent a payment the next day
  if (startPrev === null && paid === 0 && hasCharges && !finalCredit
    && !/\b(?:due|outstanding|balance|payable|pending|unpaid|owed|remaining|still)\b/.test(`${lc.far} ${lc.sentence}`)) return null

  // "remaining balance of $X" can be a debt or a credit; the supplier's arithmetic says which
  if (startPrev !== null && hasCharges && !prevWasCredit) {
    const asDebt = Math.abs(startPrev - paid + charges - finalTrue)
    const asCredit = Math.abs(-startPrev - paid + charges - finalTrue)
    if (asDebt > 0.5 && asCredit <= 0.5) startPrev = -startPrev
  }

  let newOrders: number | null
  const warnings: string[] = []
  if (startPrev !== null) {
    newOrders = round2(finalTrue - (startPrev - paid))
    if (hasCharges && Math.abs(newOrders - charges) > 0.5) {
      warnings.push(`os valores somam ${fmt(charges)}, mas o total do fornecedor subiu ${fmt(newOrders)}`)
    }
  } else if (hasCharges) {
    newOrders = charges
  } else if (paid > 0) {
    newOrders = 0 // a payment note adds no charge
  } else {
    newOrders = null
  }
  const totalDue = round2(Math.max(finalTrue, 0))
  if (finalTrue < 0) warnings.push(`crédito de ${fmt(-finalTrue)} com o fornecedor; conta como dinheiro da loja`)
  // previousDue is whatever makes previous + new = total, so the payment between two statements adds up.
  // It uses the true total: when the message leaves credit (stored as total 0), previousDue keeps that
  // credit as a negative balance, so a payment that overshoots into credit is counted in full
  const previousDue = newOrders === null ? null : round2(finalTrue - newOrders)
  return { newOrders, previousDue, totalDue, ...(warnings.length ? { warning: warnings.join('; ') } : {}) }
}

/**
 * Pure: messages → statements. Tenants come in, so tests need no database.
 * A message with money that cannot be read (no store, no total) goes to
 * unmatched, whole, so the screen can show it.
 */
export function parseSupplierMessages(text: string, tenants: SupplierTenant[], now: Date = new Date()): { invoices: ParsedInvoice[]; unmatched: string[] } {
  const idx = indexTenants(tenants)
  const invoices: ParsedInvoice[] = []
  const unmatched: string[] = []
  const miss = (m: SupplierMessage) => unmatched.push(m.raw.length > 1500 ? `${m.raw.slice(0, 1500)}…` : m.raw)

  for (const msg of splitMessages(text, now)) {
    const body = msg.body
    const toks = moneyTokens(body)
    if (!toks.length) continue // chat, not money
    const mentions = findMentions(body, idx)
    const keys = new Set(mentions.map(m => m.key))
    if (!mentions.length) { miss(msg); continue }

    // plain text has no date of its own: invoiceAt is the paste time
    const undated = msg.sender === null ? { undated: true as const } : {}

    if (keys.size >= 2) {
      // a summary of several stores: each store's own segment, up to the next store, is its statement
      const { operand } = arithmetic(body, toks)
      const seen = new Set<string>()
      let found = 0
      let unread = false
      mentions.forEach((m, k) => {
        if (seen.has(m.key)) return
        let until = k + 1 < mentions.length ? mentions[k + 1].start : body.length
        // the last store stops at the end of the line or sentence holding its first amount, so a closing
        // "total for both stores … you paid … remaining" is not read as this store's statement
        if (k + 1 === mentions.length) {
          const first = toks.find((t, i) => !operand[i] && t.start >= m.end)
          if (first) {
            const e = body.slice(first.end).search(/[.;!?](?!\d)|\n/)
            if (e >= 0) until = Math.min(until, first.end + e)
          }
        }
        const seg = toks.filter((t, i) => !operand[i] && t.start >= m.end && t.start < until)
        if (!seg.length) return
        let r: NonNullable<SingleResult> = { newOrders: null, previousDue: null, totalDue: round2(Math.max(seg[0].value, 0)) }
        if (seg.length === 1) {
          // one amount: its words say whether it is a total, the day's orders or a credit
          const read = readSingle(body.slice(m.end, until))
          if (read) r = read
        } else {
          const read = readSingle(body.slice(m.end, until))
          // several amounts but no readable total: show the message instead of guessing
          if (!read) { unread = true; return }
          r = read
        }
        seen.add(m.key)
        found++
        invoices.push({ label: m.label, tenantId: m.tenantId, store: m.store, invoiceAt: msg.at, ...r, raw: msg.raw, ...undated })
      })
      if (!found || unread) miss(msg)
      continue
    }

    const r = readSingle(body)
    if (!r) { miss(msg); continue }
    const m = mentions[0]
    invoices.push({ label: m.label, tenantId: m.tenantId, store: m.store, invoiceAt: msg.at, ...r, raw: msg.raw, ...undated })
  }
  return { invoices, unmatched }
}

export async function loadSupplierTenants(): Promise<SupplierTenant[]> {
  // archived stores too: an old statement still belongs to the store it names
  const rows = await query<{ id: string; shop_name: string | null; shopify_domain: string | null }>(
    `SELECT id, shop_name, shopify_domain FROM tenants`)
  return rows.map(r => ({ id: r.id, name: r.shop_name ?? '', domain: r.shopify_domain }))
}

export async function parseSupplierText(text: string, now: Date = new Date()): Promise<{ invoices: ParsedInvoice[]; unmatched: string[] }> {
  return parseSupplierMessages(text, await loadSupplierTenants(), now)
}

// ─── Saving ───────────────────────────────────────────────────────────────────

export interface InvoiceRow {
  label: string; tenantId: string | null; invoiceAt: string; newOrders: number | null; previousDue: number | null; totalDue: number; raw: string; source: 'paste' | 'manual'
  /** Pasted without a WhatsApp date: invoiceAt is the paste time (or the date the owner typed). */
  undated: boolean
}

/**
 * Pure validation of what the screen sends back. `fail` builds the error
 * (FinanceInputError in the app; any Error in tests).
 */
export function checkInvoices(v: unknown, now: Date, fail: (msg: string) => Error): InvoiceRow[] {
  if (!Array.isArray(v) || !v.length) throw fail('nenhuma cobrança')
  if (v.length > 200) throw fail('cobranças demais')
  const amount = (x: unknown, field: string, opts: { optional?: boolean; min?: number } = {}): number | null => {
    if (opts.optional && (x === undefined || x === null || x === '')) return null
    const n = typeof x === 'number' ? x : typeof x === 'string' && x.trim() !== '' ? Number(x) : NaN
    if (!Number.isFinite(n) || Math.abs(n) >= 1e11) throw fail(`${field} inválido`)
    if (opts.min !== undefined && n < opts.min) throw fail(`${field} inválido`)
    return round2(n)
  }
  return v.map((item, i) => {
    if (!item || typeof item !== 'object') throw fail(`cobrança ${i + 1} inválida`)
    const o = item as Record<string, unknown>
    const label = typeof o.label === 'string' ? o.label.trim() : ''
    if (!label) throw fail(`cobrança ${i + 1}: loja é obrigatória`)
    if (label.length > 120) throw fail(`cobrança ${i + 1}: loja longa demais`)
    if (typeof o.invoiceAt !== 'string' || Number.isNaN(Date.parse(o.invoiceAt))) throw fail(`cobrança ${i + 1}: horário inválido`)
    const at = Date.parse(o.invoiceAt)
    if (at > now.getTime() + 10 * 60_000) throw fail(`cobrança ${i + 1}: horário no futuro`)
    const tenantId = o.tenantId === undefined || o.tenantId === null || o.tenantId === '' ? null
      : typeof o.tenantId === 'string' && o.tenantId.length <= 80 ? o.tenantId : (() => { throw fail(`cobrança ${i + 1}: loja inválida`) })()
    const source = o.source === undefined || o.source === null ? 'paste' : o.source
    if (source !== 'paste' && source !== 'manual') throw fail(`cobrança ${i + 1}: origem inválida`)
    if (o.raw !== undefined && o.raw !== null && typeof o.raw !== 'string') throw fail(`cobrança ${i + 1}: texto inválido`)
    const raw = typeof o.raw === 'string' ? o.raw.slice(0, 20_000) : ''
    return {
      label, tenantId, invoiceAt: new Date(at).toISOString(),
      totalDue: amount(o.totalDue, `cobrança ${i + 1}: total devido`, { min: 0 })!,
      newOrders: amount(o.newOrders, `cobrança ${i + 1}: pedidos novos`, { optional: true }),
      // negative = the store had credit with the supplier
      previousDue: amount(o.previousDue, `cobrança ${i + 1}: saldo anterior`, { optional: true }),
      raw, source, undated: o.undated === true,
    }
  })
}

const DUPLICATE_WINDOW = 48 * 3600_000
/** An undated row (plain text stamped with the paste time) may be the same text pasted again days later. */
const UNDATED_DUPLICATE_INTERVAL = '7 days'

/**
 * Two statements of a store with the same three numbers within two days are
 * the same message pasted twice (plain pastes carry the paste time, so the
 * unique key alone misses them). Counting it twice would invent a payment
 * worth the day's orders.
 *
 * An orders-only statement ("$12.50 order today": no previous balance) can
 * repeat for real when a store sells the same thing two days running, so
 * matching numbers are not enough there: the text must be identical too.
 * Points without raw text (inferPayments) are then never the same.
 */
export function sameStatement(
  a: { at: string; totalDue: number; newOrders: number | null; previousDue: number | null; raw?: string },
  b: typeof a,
): boolean {
  if (!(a.totalDue === b.totalDue && a.newOrders === b.newOrders && a.previousDue === b.previousDue
    && Math.abs(Date.parse(a.at) - Date.parse(b.at)) < DUPLICATE_WINDOW)) return false
  if (a.previousDue === null && a.newOrders !== null) return a.raw !== undefined && a.raw === b.raw
  return true
}

export async function saveSupplierInvoices(invoices: unknown, now: Date = new Date()): Promise<{ saved: number; skipped: number }> {
  const { FinanceInputError } = await import('./core')
  const rows = checkInvoices(invoices, now, (msg: string): FinanceInputErrorType => new FinanceInputError(msg))
  const tenantIds = [...new Set(rows.map(r => r.tenantId).filter((t): t is string => !!t))]
  if (tenantIds.length) {
    const found = await query<{ id: string }>(`SELECT id FROM tenants WHERE id = ANY($1)`, [tenantIds])
    const ok = new Set(found.map(f => f.id))
    const bad = tenantIds.find(t => !ok.has(t))
    if (bad) throw new FinanceInputError('loja não encontrada')
  }
  let saved = 0
  let skipped = 0
  const batch: InvoiceRow[] = []
  for (const r of rows) {
    const asDue = { at: r.invoiceAt, totalDue: r.totalDue, newOrders: r.newOrders, previousDue: r.previousDue, raw: r.raw }
    if (batch.some(b => b.label === r.label && sameStatement({ at: b.invoiceAt, totalDue: b.totalDue, newOrders: b.newOrders, previousDue: b.previousDue, raw: b.raw }, asDue))) {
      skipped++
      continue
    }
    batch.push(r)
    // same numbers near in time = the same statement pasted again; an orders-only one also needs the same text
    // (see sameStatement), and an undated one is looked for over a week, not two days
    const near = await query<{ id: number }>(
      `SELECT id FROM finance_supplier_invoices
        WHERE label = $1 AND total_due = $2 AND new_orders IS NOT DISTINCT FROM $3::numeric AND previous_due IS NOT DISTINCT FROM $4::numeric
          AND invoice_at BETWEEN $5::timestamptz - $7::interval AND $5::timestamptz + $7::interval
          AND (previous_due IS NOT NULL OR new_orders IS NULL OR raw = $6)
        LIMIT 1`,
      [r.label, r.totalDue, r.newOrders, r.previousDue, r.invoiceAt, r.raw, r.undated ? UNDATED_DUPLICATE_INTERVAL : '48 hours'])
    if (near.length) { skipped++; continue }
    const ins = await query<{ id: number }>(
      `INSERT INTO finance_supplier_invoices (tenant_id, label, invoice_at, new_orders, previous_due, total_due, raw, source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (label, invoice_at, total_due) DO NOTHING RETURNING id`,
      [r.tenantId, r.label, r.invoiceAt, r.newOrders, r.previousDue, r.totalDue, r.raw, r.source])
    if (ins.length) saved++; else skipped++
  }
  return { saved, skipped }
}

// ─── Reading back ─────────────────────────────────────────────────────────────

interface InvoiceDbRow {
  id: number; tenant_id: string | null; label: string; invoice_at: Date
  new_orders: string | null; previous_due: string | null; total_due: string; source: string
}

const numOrNull = (v: string | null) => (v === null ? null : Number(v))

/**
 * When the latest statement that billed orders came, in time order. A statement
 * bills orders when it says so (new orders > 0) or when the balance it starts
 * from is above the one the statement before it ended at: the supplier billed
 * orders in a statement that never reached Opero (on 16/12/2026 only the
 * refund notes of Dumpling 8j were pasted, starting from $505.80 against $211.10
 * three days earlier; counting from the old statement added those days' orders
 * twice). A bare balance above the last ending counts the same way.
 *
 * Not seen: billing hidden by a payment in the same gap (the start comes out at
 * or below the last ending), and a non-order charge read as billing. Pasting
 * every statement avoids both. Null when no statement bills orders. Pure, for tests.
 */
export function lastBillingAt(points: StatementPoint[]): string | null {
  let at: string | null = null
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    if (p.newOrders !== null && p.newOrders > 0) { at = p.at; continue }
    if (i === 0) continue
    const earlier = points[i - 1]
    const credit = supplierCredit(earlier)
    const ended = credit > 0 ? -credit : earlier.totalDue
    // a bare balance (no previous, no new orders) above the last ending also holds billed orders
    const start = p.previousDue ?? (p.newOrders === null ? p.totalDue : null)
    if (start !== null && start > ended + 0.5) at = p.at
  }
  return at
}

export async function latestDueByTenant(): Promise<Map<string, SupplierDue>> {
  const rows = await query<InvoiceDbRow>(
    `SELECT DISTINCT ON (tenant_id) id, tenant_id, label, invoice_at, new_orders::text, previous_due::text, total_due::text, source
       FROM finance_supplier_invoices WHERE tenant_id IS NOT NULL
      ORDER BY tenant_id, invoice_at DESC, id DESC`)
  const history = await query<InvoiceDbRow>(
    `SELECT id, tenant_id, label, invoice_at, new_orders::text, previous_due::text, total_due::text, source
       FROM finance_supplier_invoices WHERE tenant_id IS NOT NULL
      ORDER BY tenant_id, invoice_at, id`)
  const points = new Map<string, StatementPoint[]>()
  for (const r of history) {
    const list = points.get(r.tenant_id!) ?? []
    list.push({ at: r.invoice_at.toISOString(), totalDue: Number(r.total_due), newOrders: numOrNull(r.new_orders), previousDue: numOrNull(r.previous_due) })
    points.set(r.tenant_id!, list)
  }
  const billed = new Map<string, string>()
  for (const [t, list] of points) { const at = lastBillingAt(list); if (at) billed.set(t, at) }
  const out = new Map<string, SupplierDue>()
  for (const r of rows) {
    out.set(r.tenant_id!, {
      tenantId: r.tenant_id!, label: r.label, totalDue: Number(r.total_due), at: r.invoice_at.toISOString(), source: r.source,
      ordersAt: billed.get(r.tenant_id!) ?? r.invoice_at.toISOString(),
      invoiceId: r.id, newOrders: numOrNull(r.new_orders), previousDue: numOrNull(r.previous_due),
      credit: supplierCredit({ totalDue: Number(r.total_due), newOrders: numOrNull(r.new_orders), previousDue: numOrNull(r.previous_due) }),
    })
  }
  return out
}

/** A payment implied between two statements: made at some moment in (from, at]. */
export interface SupplierPayment { at: string; from: string; amount: number }

export interface StatementPoint { at: string; totalDue: number; newOrders: number | null; previousDue: number | null }

/**
 * Pure: payments implied by consecutive statements (sorted by time), keeping
 * only those whose later statement is after `sinceIso`. Each carries the
 * earlier statement's time as `from`: the money left somewhere in (from, at].
 *   later.previousDue known → paid = earlier.totalDue − later.previousDue
 *   else later.newOrders known → paid = earlier.totalDue + later.newOrders − later.totalDue
 *   (after an earlier total ≤ 0, the later previous balance counts as at least 0)
 *   else unknown (a bare balance): skipped
 */
export function inferPayments(points: StatementPoint[], sinceIso: string): SupplierPayment[] {
  const since = Date.parse(sinceIso)
  const out: SupplierPayment[] = []
  for (let i = 1; i < points.length; i++) {
    const earlier = points[i - 1]
    const later = points[i]
    if (!(Date.parse(later.at) > since)) continue
    if (sameStatement(earlier, later)) continue
    // what was owed right before the later statement's charges, stated or implied by its new orders
    let prev: number | null = later.previousDue !== null ? later.previousDue
      : later.newOrders !== null ? later.totalDue - later.newOrders
      : null
    if (prev === null) continue
    // a credit of known size (previous + new kept it) is the earlier true total, so a payment made
    // while in credit is still seen; it already counts as money in the supplier line
    const credit = supplierCredit(earlier)
    // a total of 0 whose credit size is unknown (older rows): the later statement spending that
    // credit is not a payment
    if (credit === 0 && earlier.totalDue <= 0) prev = Math.max(prev, 0)
    const paid = (credit > 0 ? -credit : earlier.totalDue) - prev
    if (paid > 0.5) out.push({ at: later.at, from: earlier.at, amount: round2(paid) })
  }
  return out
}

function assertInstant(v: string, field: string): string {
  // a bare day is a Brasília day
  const d = v.match(/^(\d{4})-(\d{2})-(\d{2})$/)
  const iso = d ? zonedToIso(Number(d[1]), Number(d[2]), Number(d[3]), 0, 0, 0) : Number.isNaN(Date.parse(v)) ? null : new Date(Date.parse(v)).toISOString()
  if (!iso) throw new Error(`${field} inválido: ${v}`)
  return iso
}

export async function supplierPaymentsSince(tenantId: string, sinceIso: string): Promise<SupplierPayment[]> {
  const since = assertInstant(sinceIso, 'início')
  // the last statement at or before the start is the "earlier" of the first pair
  const rows = await query<InvoiceDbRow>(
    `(SELECT id, tenant_id, label, invoice_at, new_orders::text, previous_due::text, total_due::text, source
        FROM finance_supplier_invoices WHERE tenant_id = $1 AND invoice_at <= $2
       ORDER BY invoice_at DESC, id DESC LIMIT 1)
     UNION ALL
     (SELECT id, tenant_id, label, invoice_at, new_orders::text, previous_due::text, total_due::text, source
        FROM finance_supplier_invoices WHERE tenant_id = $1 AND invoice_at > $2)
     ORDER BY invoice_at, id`, [tenantId, since])
  return inferPayments(rows.map(r => ({
    at: r.invoice_at.toISOString(), totalDue: Number(r.total_due), newOrders: numOrNull(r.new_orders), previousDue: numOrNull(r.previous_due),
  })), since)
}

/** What the supplier billed a store in [from, to): Σ new charges of its statements. */
export async function supplierBilled(tenantId: string, fromIso: string, toIso: string): Promise<{ newOrders: number; invoices: number; missingNewOrders: number }> {
  const from = assertInstant(fromIso, 'início')
  const to = assertInstant(toIso, 'fim')
  const rows = await query<{ total: string | null; n: string; missing: string }>(
    `SELECT sum(new_orders)::text AS total, count(*)::text AS n, count(*) FILTER (WHERE new_orders IS NULL)::text AS missing
       FROM finance_supplier_invoices WHERE tenant_id = $1 AND invoice_at >= $2 AND invoice_at < $3`, [tenantId, from, to])
  const r = rows[0]
  return { newOrders: round2(Number(r?.total ?? 0)), invoices: Number(r?.n ?? 0), missingNewOrders: Number(r?.missing ?? 0) }
}
