#!/usr/bin/env node
// Finanças push, run by the Claude scheduled task on the owner's PC.
//
// Two sources can only be read from that PC:
//   - Relay has no API: only Claude's Relay connector reads it, so the task
//     reads it first and hands this script a JSON file (--relay, format in
//     finance_push_task.md).
//   - Revolut only answers from the owner's home IP, so this script reads it
//     itself, signing each request with the Ed25519 key.
// Everything goes to the server in one POST {action:'push'} to
// /api/mobile/finance, with the same owner token the desktop app uses.
//
// Usage:
//   node scripts/finance_push.mjs [--relay <file.json>] [--dry] [--json] [--server <url>]
//
//   --dry     print what would be sent (amounts yes, keys/tokens never) and stop
//   --json    end with one JSON line instead of the "Finanças:" line (the
//             desktop app's Atualizar runs it this way; amounts and errors, no secrets)
//   --relay-only  send only the --relay file, without reading Revolut and
//             Airwallex (the app's Atualizar already sent those a moment before)
//   --server  API base; default: OPERO_API_URL, then OPERO_SERVER_URL in
//             bancos.env, then the desktop app's default
//
// Credentials: never printed. Only presence, length and prefix.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const BANCOS_ENV = 'D:/adanalyzer/bancos.env'
const REVOLUT_KEY_FILE = 'D:/adanalyzer/revolut_private_key.env'
// Same default as desktop-app/src/main/db.ts (DEFAULT_BASE).
const DEFAULT_SERVER = 'https://opero-ai-production.up.railway.app'
const REVOLUT_BASE = 'https://b2b.revolut.com'
const REVOLUT_DAYS = 10
// A Relay file older than this is a leftover from a run that failed before
// rewriting it: pushing it again would re-record stale balances.
const RELAY_MAX_AGE_H = 3
// The Relay account keys come from RELAY_KEYS in bancos.env (comma-separated):
// they name the owner's accounts and stay out of the repo.
//
// Terminal statuses (Revolut declined/failed/reverted, Relay canceled/returned)
// are sent, not dropped: the server's upsert flips a row stored as pending and
// countable() stops counting it. Dropping them left that row pending forever.
// A Relay card hold ("authorization#…") is the only thing skipped: the posted
// row with its own id is the charge, and the server ignores stored holds too.
const RELAY_HOLD_ID = /^authori[sz]ation#/i

// ─── Args and config ──────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { relay: null, dry: false, json: false, relayOnly: false, server: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry') out.dry = true
    else if (a === '--json') out.json = true
    else if (a === '--relay-only') out.relayOnly = true
    else if (a === '--relay') out.relay = argv[++i] ?? null
    else if (a === '--server') out.server = argv[++i] ?? null
    else if (a === '--help' || a === '-h') {
      console.log('uso: node finance_push.mjs [--relay <arquivo.json>] [--relay-only] [--dry] [--json] [--server <url>]')
      process.exit(0)
    } else throw new Error(`argumento desconhecido: ${a}`)
  }
  if (out.relay === '') out.relay = null
  return out
}

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {}
  return Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
    .filter(l => l.includes('=') && !l.trim().startsWith('#'))
    .map(l => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]))
}

const describeSecret = s => (s ? `presente, ${s.length} caracteres, prefixo ${s.slice(0, 4)}…` : 'ausente')

/**
 * The owner token, looked up where the desktop app keeps it
 * (desktop-app/src/main/db.ts: OPERO_TOKEN, else userData/opero-finance/state.json
 * → apiToken), then MOBILE_ACCESS_TOKEN in bancos.env.
 */
function ownerToken(bancos) {
  const env = process.env.OPERO_TOKEN?.trim()
  if (env) return { token: env, from: 'OPERO_TOKEN' }
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  // Electron's userData is %APPDATA%/<app name>: "opero-finance" in dev (package.json
  // name), "Opero Finance" when built with electron-builder's productName.
  for (const appDir of ['opero-finance', 'Opero Finance']) {
    const file = path.join(appData, appDir, 'opero-finance', 'state.json')
    try {
      if (!fs.existsSync(file)) continue
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
      const t = typeof raw.apiToken === 'string' ? raw.apiToken.trim() : ''
      if (t) return { token: t, from: file }
    } catch { /* unreadable state file: try the next place */ }
  }
  const b = bancos.MOBILE_ACCESS_TOKEN?.trim()
  if (b) return { token: b, from: 'bancos.env' }
  return { token: null, from: null }
}

function serverBase(arg, bancos) {
  const s = arg || process.env.OPERO_API_URL || bancos.OPERO_SERVER_URL || DEFAULT_SERVER
  return s.replace(/\/+$/, '')
}

const cents = n => Math.round(Number(n) * 100) / 100
const usd = n => `US$ ${cents(n).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

// ─── Revolut ──────────────────────────────────────────────────────────────────

class RevolutError extends Error {}

/** Signed GET, exactly like scratchpad/revolut_test.mjs. Never returns the raw body on error. */
async function revolutGet(apiKey, pk, apiPath, query = '') {
  const ts = String(Date.now())
  const sig = crypto.sign(null, Buffer.from(ts + 'GET' + apiPath + query), pk).toString('base64')
  let r
  try {
    r = await fetch(REVOLUT_BASE + apiPath + (query ? '?' + query : ''), {
      headers: { Authorization: 'Bearer ' + apiKey, 'Revolut-Api-Timestamp': ts, 'Revolut-Api-Signature': sig },
      signal: AbortSignal.timeout(30_000),
    })
  } catch (err) {
    throw new RevolutError(`Revolut fora do ar (${err?.name ?? 'rede'})`)
  }
  // the body may echo request details: keep only the status
  if (r.status === 401 || r.status === 403) throw new RevolutError('Revolut recusou: IP de casa mudou?')
  if (!r.ok) throw new RevolutError(`Revolut respondeu HTTP ${r.status}`)
  try { return await r.json() } catch { throw new RevolutError('Revolut devolveu algo que não é JSON') }
}

/** Strip the direction words Revolut puts in front of the other side's name. */
function revolutCounterparty(t, leg) {
  if (t.merchant?.name) return String(t.merchant.name)
  const d = String(leg.description ?? '').trim()
  const m = d.match(/^(?:To|From|Payment from|Money added from|Transfer to|Transfer from)\s+(.+)$/i)
  return m ? m[1].trim() : d
}

/** Balance (Σ USD accounts) and the last REVOLUT_DAYS days of movements. */
async function readRevolut(bancos, now) {
  const apiKey = bancos.REVOLUT_API_KEY?.trim()
  if (!apiKey) throw new RevolutError('REVOLUT_API_KEY ausente em bancos.env')
  if (!fs.existsSync(REVOLUT_KEY_FILE)) throw new RevolutError('chave privada do Revolut ausente')
  let pk
  try { pk = crypto.createPrivateKey(fs.readFileSync(REVOLUT_KEY_FILE)) } catch { throw new RevolutError('chave privada do Revolut ilegível') }

  const accounts = await revolutGet(apiKey, pk, '/api/1.0/accounts')
  if (!Array.isArray(accounts)) throw new RevolutError('Revolut: lista de contas inesperada')
  const active = accounts.filter(a => a.state === 'active')
  const usdAccounts = active.filter(a => a.currency === 'USD')
  const balance = cents(usdAccounts.reduce((s, a) => s + Number(a.balance || 0), 0))
  // The key only has Accounts + Transactions: no exchange rate to convert with.
  // A non-USD balance is reported, left out of the total, and named in the note.
  const foreign = active.filter(a => a.currency !== 'USD' && Number(a.balance) !== 0)
  const detail = {
    accounts: active.map(a => ({ name: String(a.name ?? ''), currency: a.currency, balance: cents(a.balance) })),
    leftOut: foreign.map(a => ({ name: String(a.name ?? ''), currency: a.currency, balance: cents(a.balance) })),
    note: foreign.length
      ? `fora do total (sem taxa de câmbio na chave): ${foreign.map(a => `${a.currency} ${cents(a.balance)}`).join(', ')}`
      : undefined,
  }

  const accountCurrency = new Map(accounts.map(a => [a.id, a.currency]))
  const from = new Date(now.getTime() - REVOLUT_DAYS * 86400_000).toISOString().slice(0, 10)
  // how far back the movements go: the server uses it to tell which PAID Shopify payouts have landed
  detail.txFrom = from
  const txs = []
  // Newest first, at most 1000 per page; walk back with `to` until a short page.
  let to = null
  for (let page = 0; page < 20; page++) {
    const q = `from=${from}&count=1000${to ? `&to=${encodeURIComponent(to)}` : ''}`
    const list = await revolutGet(apiKey, pk, '/api/1.0/transactions', q)
    if (!Array.isArray(list)) throw new RevolutError('Revolut: lista de transações inesperada')
    txs.push(...list)
    if (list.length < 1000) break
    const oldest = list[list.length - 1]?.created_at
    if (!oldest || oldest === to) break
    to = oldest
  }

  const seen = new Set()
  const transactions = []
  for (const t of txs) {
    // One malformed movement must not throw away the balance and every other movement.
    // Money out leaves the balance when the movement is created (a pending debit is already out of
    // it), money in when it completes. Dating a debit by its completion moved a pending $3,000
    // payment to the supplier hours past the statement that showed it (16/12/2026).
    const createdMs = Date.parse(t.created_at), completedMs = Date.parse(t.completed_at)
    const whenMs = Number.isNaN(completedMs) ? createdMs : completedMs
    if (Number.isNaN(whenMs)) continue
    for (const leg of t.legs ?? []) {
      const extId = `${t.id}:${leg.leg_id ?? leg.account_id ?? '0'}`
      if (seen.has(extId)) continue
      seen.add(extId)
      // leg.amount is signed; a fee is charged on top of it and leaves the balance too
      const amount = cents(Number(leg.amount || 0) - Math.abs(Number(leg.fee || 0)))
      if (!amount) continue
      // a scheduled transfer leaves when it runs, not when it was set up
      const leftMs = Math.max(createdMs, Date.parse(t.scheduled_for) || 0)
      const at = amount < 0 && !Number.isNaN(createdMs) ? leftMs : whenMs
      transactions.push({
        source: 'revolut',
        extId,
        accountKey: 'epoch.revolut',
        occurredAt: new Date(at).toISOString(),
        amount,
        currency: leg.currency || accountCurrency.get(leg.account_id) || 'USD',
        counterparty: revolutCounterparty(t, leg),
        description: String(t.reference || leg.description || ''),
        mcc: t.merchant?.category_code ?? null,
        rawCategory: t.type ?? null,
        status: t.state ?? null,
        raw: { type: t.type, state: t.state, legDescription: leg.description ?? null, fee: leg.fee ?? null, merchant: t.merchant ?? null },
      })
    }
  }
  return { reading: { key: 'epoch.revolut', amount: balance, readAt: now.toISOString(), detail }, transactions, usdAccounts: usdAccounts.length, foreign }
}

// ─── Relay (file written by the task) ─────────────────────────────────────────

/**
 * The Relay card that paid a movement (an opaque id, not a credential), or null.
 * The task copies it by hand: anything not shaped like a Relay cardId is
 * dropped, and an id the card table does not know shows up as "a conferir".
 */
export function validCardId(v) {
  return typeof v === 'string' && /^[A-Za-z0-9_-]{15,30}$/.test(v.trim()) ? v.trim() : null
}

// The server replaces a row's raw whole on every push, and the same Relay rows
// are pushed again (10-day task window, the app's 3-day Atualizar). One
// transcription without the card would wipe a card already captured and send
// the row back to "a conferir", so the cards pushed are remembered here, on
// the PC (gitignored: ext_id → cardId, opaque ids, no amounts or names).
const CARD_MEMORY_FILE = 'D:/adanalyzer/relay_card_ids.json'
const CARD_MEMORY_MAX = 5000

/**
 * Fill a Relay row's missing cardId from the cards remembered for its ext_id,
 * and remember the cards this push carries. Pure: returns new transactions,
 * the new memory, how many were carried and how many card rows still have none.
 */
export function carryCardIds(transactions, memory = {}) {
  const next = { ...memory }
  let carried = 0, missing = 0
  const out = transactions.map(t => {
    if (t?.source !== 'relay' || !t.raw) return t
    if (t.raw.cardId) { delete next[t.extId]; next[t.extId] = t.raw.cardId; return t }
    const known = validCardId(memory[t.extId])
    if (known) { carried++; return { ...t, raw: { ...t.raw, cardId: known } } }
    if (String(t.raw.type ?? '').toLowerCase() === 'card') missing++
    return t
  })
  // newest last; keep the most recent entries only
  const keys = Object.keys(next)
  for (const k of keys.slice(0, Math.max(0, keys.length - CARD_MEMORY_MAX))) delete next[k]
  return { transactions: out, memory: next, carried, missing }
}

function readCardMemory() {
  try {
    const j = JSON.parse(fs.readFileSync(CARD_MEMORY_FILE, 'utf8'))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {}
  } catch { return {} }
}

function writeCardMemory(memory) {
  try {
    const tmp = CARD_MEMORY_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(memory))
    fs.renameSync(tmp, CARD_MEMORY_FILE)
  } catch { console.error('[finance_push] não consegui gravar a memória de cartões do Relay') }
}

/** Validate the task's JSON and turn it into readings + TxInput. Throws in Portuguese. */
export function relayToPush(json, relayKeys, now = new Date()) {
  if (!Array.isArray(relayKeys) || !relayKeys.length) throw new Error('RELAY_KEYS ausente em bancos.env (contas do Relay, separadas por vírgula)')
  if (!json || typeof json !== 'object') throw new Error('arquivo do Relay não é um objeto JSON')
  const readAtMs = Date.parse(json.readAt)
  if (Number.isNaN(readAtMs)) throw new Error('arquivo do Relay sem readAt válido')
  if (readAtMs > now.getTime() + 10 * 60_000) throw new Error('readAt do Relay no futuro')
  if (now.getTime() - readAtMs > RELAY_MAX_AGE_H * 3600_000) {
    throw new Error(`arquivo do Relay tem mais de ${RELAY_MAX_AGE_H} h (sobra de uma rodada que falhou?)`)
  }
  const readAt = new Date(readAtMs).toISOString()
  if (!Array.isArray(json.accounts)) throw new Error('arquivo do Relay sem accounts')

  // the occurredAfter day the task used for every account's movements (optional; without it the
  // server cannot tell which PAID Shopify payouts already reached these accounts)
  const txFrom = typeof json.transactionsFrom === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(json.transactionsFrom) && Array.isArray(json.transactions)
    ? json.transactionsFrom : null
  if (txFrom && Date.parse(`${txFrom}T00:00:00Z`) > readAtMs) throw new Error('transactionsFrom do Relay depois do readAt')
  // An account gets the window when it has movements in the file, or when the task marked its
  // listing as read to the end ("transactionsRead": true): a quiet account (no movement in the
  // window) has an empty list that is still complete. An empty list without the mark gets no
  // window: the server then checks nothing against it.
  const withTx = new Set((Array.isArray(json.transactions) ? json.transactions : []).map(t => t?.accountKey))
  for (const a of json.accounts) if (a && !a.error && a.transactionsRead === true) withTx.add(a.key)
  const readings = []
  // A balance without its movements is held back: the server matches PAID payouts and Meta card
  // charges against the movements pushed with each balance, and a balance newer than them (a
  // deposit or a settled charge in it, with no row for it) makes it drop payouts or count charges
  // twice. Without it the server keeps the last complete reading and bridges the time since.
  const withheld = []
  for (const a of json.accounts) {
    if (!relayKeys.includes(a?.key)) throw new Error(`conta do Relay desconhecida: ${String(a?.key)}`)
    if (readings.some(r => r.key === a.key)) throw new Error(`conta do Relay repetida: ${a.key}`)
    if (a.error) { readings.push({ key: a.key, amount: null, readAt, error: String(a.error).slice(0, 300) }); continue }
    const current = Number(a.current), available = Number(a.available)
    const vals = [current, available].filter(Number.isFinite)
    if (!vals.length) throw new Error(`saldo inválido em ${a.key}`)
    if (!txFrom || !withTx.has(a.key)) { withheld.push(a.key); continue }
    // owner's rule: Relay always counts by the larger of current and available
    readings.push({ key: a.key, amount: cents(Math.max(...vals)), readAt, detail: { current: Number.isFinite(current) ? cents(current) : null, available: Number.isFinite(available) ? cents(available) : null, ...(txFrom && withTx.has(a.key) ? { txFrom } : {}) } })
  }
  const missing = relayKeys.filter(k => !readings.some(r => r.key === k) && !withheld.includes(k))

  const transactions = []
  for (const t of Array.isArray(json.transactions) ? json.transactions : []) {
    if (!t?.id || !relayKeys.includes(t.accountKey)) throw new Error(`movimento do Relay inválido (${String(t?.id)})`)
    if (RELAY_HOLD_ID.test(String(t.id))) continue
    const c = Number(t.amountCents)
    if (!Number.isFinite(c) || !Number.isInteger(c)) throw new Error(`valor inválido no movimento ${t.id}`)
    if (t.direction !== 'debit' && t.direction !== 'credit') throw new Error(`direção inválida no movimento ${t.id}`)
    if (Number.isNaN(Date.parse(t.occurredAt))) throw new Error(`data inválida no movimento ${t.id}`)
    const amount = (t.direction === 'debit' ? -1 : 1) * Math.abs(c) / 100
    transactions.push({
      source: 'relay',
      extId: String(t.id),
      accountKey: t.accountKey,
      occurredAt: new Date(t.occurredAt).toISOString(),
      amount,
      currency: t.currency || 'USD',
      counterparty: t.counterpartyName ?? '',
      description: t.description ?? '',
      mcc: null,
      rawCategory: t.counterpartyCategory ?? null,
      status: t.status ?? null,
      raw: { type: t.type ?? null, direction: t.direction, cardId: validCardId(t.cardId) },
    })
  }
  return { readings, transactions, missing, withheld }
}

// ─── Server ───────────────────────────────────────────────────────────────────

async function postPush(base, token, body) {
  const url = base + '/api/mobile/finance'
  const send = () => fetch(url, {
    method: 'POST',
    headers: { 'x-mobile-token': token, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })
  let res
  try { res = await send() } catch (first) {
    // one retry on a network error; an HTTP answer is final
    await new Promise(r => setTimeout(r, 5000))
    try { res = await send() } catch (second) {
      throw new Error(`servidor inalcançável (${second?.name ?? first?.name ?? 'rede'})`)
    }
  }
  // mobileAuth answers 404 to a wrong token, so it leaks nothing
  if (res.status === 404) throw new Error('servidor respondeu 404: token recusado (ou rota de Finanças não publicada)')
  const j = await res.json().catch(() => null)
  if (!res.ok) throw new Error(j?.error ? `servidor recusou: ${String(j.error).slice(0, 200)}` : `servidor respondeu HTTP ${res.status}`)
  return j?.result ?? null
}

// ─── Main ─────────────────────────────────────────────────────────────────────

// ─── Airwallex (only when the server cannot reach it) ────────────────────────

const AIRWALLEX_KEY = 'airwallex.main'
const AIRWALLEX_DAYS = 10
const FRONTEND = 'D:/adanalyzer/frontend'
// The reader's own messages are short Portuguese text written by us; anything else is generic.
const airwallexText = err => (err && err.name === 'ReaderError' && typeof err.message === 'string' ? err.message.slice(0, 200) : 'Airwallex: erro inesperado')

async function readAirwallexOnPc(bancos, now) {
  if (!bancos.AIRWALLEX_CLIENT_ID || !bancos.AIRWALLEX_API_KEY) throw Object.assign(new Error('Airwallex: chaves ausentes em bancos.env'), { name: 'ReaderError' })
  // only inside this process, never printed
  process.env.AIRWALLEX_CLIENT_ID = bancos.AIRWALLEX_CLIENT_ID
  process.env.AIRWALLEX_API_KEY = bancos.AIRWALLEX_API_KEY
  const { createJiti } = await import(`file:///${FRONTEND}/node_modules/jiti/lib/jiti.mjs`)
  const jiti = createJiti(import.meta.url, { alias: { '@': FRONTEND } })
  const aw = await jiti.import(`${FRONTEND}/lib/finance/readers/airwallex.ts`)
  const rates = new Map([['USD', 1]])
  const rate = async cur => {
    const c = String(cur).toUpperCase()
    if (!rates.has(c)) {
      const j = await fetch(`https://api.frankfurter.app/latest?from=${encodeURIComponent(c)}&to=USD`).then(r => r.json()).catch(() => null)
      rates.set(c, Number(j?.rates?.USD) || null)
    }
    return rates.get(c)
  }
  const r = await aw.readAirwallex({ rate })
  const reading = { key: AIRWALLEX_KEY, amount: cents(r.valueUsd), readAt: now.toISOString(), detail: r.detail }
  const from = new Date(now.getTime() - AIRWALLEX_DAYS * 86_400_000)
  let txs = []
  let txError = null
  try {
    const [bank, card] = await Promise.all([
      aw.airwallexFinancialTransactions(AIRWALLEX_KEY, from, now),
      aw.airwallexCardTransactions(AIRWALLEX_KEY, from, now),
    ])
    txs = [...bank, ...card]
  } catch (err) {
    txError = `movimentos da Airwallex não lidos (${airwallexText(err)})`
  }
  return { reading, transactions: txs, txError }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.relayOnly && !args.relay) throw new Error('--relay-only sem --relay: nada para enviar')
  const now = new Date()
  const bancos = readEnvFile(BANCOS_ENV)
  const readings = []
  const transactions = []
  const notes = []
  let cardMemory = null

  if (args.relay) {
    const relayKeys = String(bancos.RELAY_KEYS ?? '').split(',').map(k => k.trim()).filter(Boolean)
    if (!relayKeys.length) throw new Error('--relay dado mas RELAY_KEYS ausente em bancos.env (contas do Relay, separadas por vírgula)')
    let json
    try { json = JSON.parse(fs.readFileSync(args.relay, 'utf8').replace(/^\uFEFF/, '')) } catch {
      throw new Error(`não consegui ler o JSON do Relay em ${args.relay}`)
    }
    const relay = relayToPush(json, relayKeys, now)
    const cards = carryCardIds(relay.transactions, readCardMemory())
    cardMemory = cards.memory
    readings.push(...relay.readings)
    transactions.push(...cards.transactions)
    if (relay.missing.length) notes.push(`Relay sem: ${relay.missing.join(', ')}`)
    if (relay.withheld.length) notes.push(`Relay: saldo NÃO enviado de ${relay.withheld.join(', ')} — faltaram os movimentos (transactionsFrom e a lista completa de cada conta); refaça os Passos 2 a 4`)
    if (cards.missing) notes.push(`Relay: ${cards.missing} movimento(s) de cartão sem cardId (ficam "a conferir")`)
  } else notes.push('sem arquivo do Relay')

  let revolutOk = args.relayOnly
  if (!args.relayOnly) try {
    const rv = await readRevolut(bancos, now)
    readings.push(rv.reading)
    transactions.push(...rv.transactions)
    revolutOk = true
    if (rv.foreign.length) notes.push(rv.reading.detail.note)
  } catch (err) {
    // Relay still goes; the Revolut line shows why it is old
    const msg = err instanceof RevolutError ? err.message : 'Revolut: erro inesperado'
    if (!(err instanceof RevolutError)) console.error('[finance_push] Revolut:', err?.name ?? 'erro')
    readings.push({ key: 'epoch.revolut', amount: null, readAt: now.toISOString(), error: msg })
  }

  // Airwallex refuses the server's IP, so the PC reads it when bancos.env has
  // AIRWALLEX_ON_PC=1 (the server then skips the line: config.source = 'pc').
  if (!args.relayOnly && bancos.AIRWALLEX_ON_PC === '1') {
    try {
      const aw = await readAirwallexOnPc(bancos, now)
      readings.push(aw.reading)
      transactions.push(...aw.transactions)
      if (aw.txError) notes.push(aw.txError)
    } catch (err) {
      readings.push({ key: AIRWALLEX_KEY, amount: null, readAt: now.toISOString(), error: airwallexText(err) })
    }
  }

  const body = { action: 'push', readings, transactions }
  const readingText = readings.map(r => (r.error ? `${r.key} ERRO (${r.error})` : `${r.key} ${usd(r.amount)}`)).join(' · ')
  const bySource = transactions.reduce((m, t) => ((m[t.source] = (m[t.source] ?? 0) + 1), m), {})
  const txText = Object.entries(bySource).map(([s, n]) => `${n} ${s}`).join(', ') || 'nenhum'

  const base = serverBase(args.server, bancos)
  const { token, from } = ownerToken(bancos)

  if (args.dry) {
    console.log(`[seco] servidor: ${base}/api/mobile/finance`)
    console.log(`[seco] token do dono: ${describeSecret(token)}${from ? ` (de ${from.includes('state.json') ? 'state.json do app' : from})` : ''}`)
    console.log(`[seco] leituras: ${readingText}`)
    console.log(`[seco] movimentos: ${txText}`)
    for (const t of transactions.slice(0, 8)) {
      console.log(`[seco]   ${t.occurredAt.slice(0, 16)} ${t.accountKey.padEnd(16)} ${String(cents(t.amount)).padStart(11)} ${t.currency} ${String(t.status ?? '').padEnd(9)} ${String(t.counterparty).slice(0, 30)}`)
    }
    if (transactions.length > 8) console.log(`[seco]   … e mais ${transactions.length - 8}`)
    if (notes.length) console.log(`[seco] notas: ${notes.join(' | ')}`)
    console.log(`[seco] corpo: ${JSON.stringify(body).length} bytes; nada foi enviado`)
    return revolutOk || args.relay ? 0 : 1
  }

  if (!token) throw new Error('token do dono não encontrado (OPERO_TOKEN, state.json do app ou MOBILE_ACCESS_TOKEN em bancos.env)')
  if (!readings.length) throw new Error('nada para enviar')
  const result = await postPush(base, token, body)
  if (cardMemory) writeCardMemory(cardMemory)
  const accepted = Array.isArray(result?.accepted) ? result.accepted.length : '?'
  const saved = typeof result?.transactions === 'number' ? result.transactions : '?'
  const code = revolutOk ? 0 : 2
  if (args.json) {
    console.log(JSON.stringify({
      ok: true, code, accepted, saved, sent: transactions.length,
      readings: readings.map(r => ({ key: r.key, amount: r.error ? null : r.amount, error: r.error ?? null })),
      notes,
    }))
  } else console.log(`Finanças: ${accepted} leituras aceitas, ${saved} movimentos novos de ${transactions.length} enviados — ${readingText}${notes.length ? ` | ${notes.join(' | ')}` : ''}`)
  return code
}

// Run only as a script (tests may import relayToPush).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => process.exit(code), err => {
    const msg = err instanceof Error ? err.message : 'erro inesperado'
    if (process.argv.includes('--json')) console.log(JSON.stringify({ ok: false, code: 1, error: msg }))
    else console.error(`Finanças: FALHOU — ${msg}`)
    process.exit(1)
  })
}
