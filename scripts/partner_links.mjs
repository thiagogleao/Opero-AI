#!/usr/bin/env node
/**
 * Partner phone links: one link per person, opening /m with the stores of ONE
 * Opero account (opero_accounts.name → user_id = tenants.user_id).
 *
 *   node scripts/partner_links.mjs create --account "<conta>" --label "<quem>" [--base <url>] [--dry]
 *   node scripts/partner_links.mjs list
 *   node scripts/partner_links.mjs revoke --id N [--dry]
 *
 * create: makes a 32-byte token (base64url), stores ONLY its sha256 in
 *   mobile_partner_links, and appends the full link to D:/adanalyzer/links-socios.md
 *   (gitignored). The terminal shows the id, account, label and the token's
 *   first 4 characters, never the link.
 * list:   id, account, label, created, last used, revoked. Never a token.
 * revoke: sets revoked_at (the phone loses access within a minute) and deletes
 *         the push subscriptions made under that link (no more notifications).
 * --dry:  says what would happen and writes nothing (database or file).
 *
 * DATABASE_URL comes from D:/adanalyzer/.env (never printed).
 */

import fs from 'node:fs'
import crypto from 'node:crypto'

const ROOT = 'D:/adanalyzer'
const ENV_FILE = `${ROOT}/.env`
const LINKS_FILE = `${ROOT}/links-socios.md`
const DEFAULT_BASE = 'https://opero-ai-production.up.railway.app'
const PG = `file:///${ROOT}/frontend/node_modules/pg/lib/index.js`

function fail(msg) {
  console.error(`erro: ${msg}`)
  process.exit(1)
}

function parseArgs(argv) {
  const [cmd, ...rest] = argv
  const opts = { dry: false }
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]
    if (a === '--dry') opts.dry = true
    else if (a === '--account' || a === '--label' || a === '--id' || a === '--base') {
      const v = rest[++i]
      if (v === undefined || v.startsWith('--')) fail(`${a} precisa de um valor`)
      opts[a.slice(2)] = v
    } else fail(`argumento desconhecido: ${a}`)
  }
  return { cmd, opts }
}

function databaseUrl() {
  let text = ''
  try { text = fs.readFileSync(ENV_FILE, 'utf8') } catch { /* fall through */ }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*DATABASE_URL\s*=\s*(.*)\s*$/.exec(line)
    if (m) return m[1].replace(/^['"]|['"]$/g, '')
  }
  return process.env.DATABASE_URL || null
}

async function connect() {
  const url = databaseUrl()
  if (!url) fail(`DATABASE_URL ausente em ${ENV_FILE}`)
  const pg = (await import(PG)).default
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10_000 })
  await client.connect()
  return client
}

const day = v => (v ? new Date(v).toISOString().replace('T', ' ').slice(0, 16) : '—')

async function create(db, { account, label, base, dry }) {
  if (!account) fail('--account "<nome da conta>" é obrigatório')
  if (!label || !label.trim()) fail('--label "<quem recebe>" é obrigatório')
  const accounts = await db.query('SELECT user_id, name FROM opero_accounts ORDER BY position, name')
  const hit = accounts.rows.filter(r => r.name.trim().toLowerCase() === account.trim().toLowerCase())
  if (hit.length !== 1) {
    fail(`conta desconhecida: "${account}". Contas: ${accounts.rows.map(r => r.name).join(', ') || '(nenhuma)'}`)
  }
  const acc = hit[0]
  const stores = await db.query(
    `SELECT count(*)::int AS n FROM tenants t
      WHERE (t.user_id = $1 OR (t.user_id IS NULL AND t.id = $1)) AND t.archived_at IS NULL`, [acc.user_id])

  const origin = (base || DEFAULT_BASE).replace(/\/+$/, '')
  if (!/^https?:\/\//.test(origin)) fail('--base deve começar com http:// ou https://')

  const token = crypto.randomBytes(32).toString('base64url')
  const hash = crypto.createHash('sha256').update(token, 'utf8').digest('hex')
  const link = `${origin}/api/mobile/unlock?p=${token}`

  if (dry) {
    console.log(`[dry] criaria um link para ${acc.name} (${stores.rows[0].n} loja(s) ativa(s)), rótulo "${label.trim()}"; nada gravado.`)
    return
  }

  const ins = await db.query(
    `INSERT INTO mobile_partner_links (user_id, label, token_hash) VALUES ($1, $2, $3) RETURNING id, created_at`,
    [acc.user_id, label.trim(), hash])
  const { id, created_at } = ins.rows[0]

  const header = fs.existsSync(LINKS_FILE) ? '' : '# Links de sócio (celular)\n\nCada link abre o app do celular com as lojas de UMA conta. Não compartilhe além da pessoa indicada; revogue com `node scripts/partner_links.mjs revoke --id N`.\n'
  fs.appendFileSync(LINKS_FILE, `${header}\n## #${id} · ${acc.name} · ${label.trim()} · ${day(created_at)}\n\n${link}\n`, 'utf8')

  console.log(`link #${id} criado: conta ${acc.name}, rótulo "${label.trim()}", token ${token.slice(0, 4)}…`)
  console.log(`${stores.rows[0].n} loja(s) ativa(s) nessa conta. O link foi gravado em ${LINKS_FILE}.`)
}

async function list(db) {
  const r = await db.query(
    `SELECT l.id, COALESCE(a.name, '(conta sem nome)') AS account, l.label, l.created_at, l.last_used_at, l.revoked_at
       FROM mobile_partner_links l
       LEFT JOIN opero_accounts a ON a.user_id = l.user_id
      ORDER BY l.id`)
  if (!r.rows.length) { console.log('nenhum link'); return }
  for (const x of r.rows) {
    console.log([`#${x.id}`, x.account, x.label, `criado ${day(x.created_at)}`, `último uso ${day(x.last_used_at)}`,
      x.revoked_at ? `REVOGADO ${day(x.revoked_at)}` : 'ativo'].join(' · '))
  }
}

async function revoke(db, { id, dry }) {
  const n = Number(id)
  if (!Number.isInteger(n) || n <= 0) fail('--id N é obrigatório')
  const r = await db.query(
    `SELECT l.id, COALESCE(a.name, '(conta sem nome)') AS account, l.label, l.revoked_at
       FROM mobile_partner_links l LEFT JOIN opero_accounts a ON a.user_id = l.user_id WHERE l.id = $1`, [n])
  const x = r.rows[0]
  if (!x) fail(`link #${n} não existe`)
  if (x.revoked_at) { console.log(`link #${n} (${x.account} · ${x.label}) já estava revogado em ${day(x.revoked_at)}`); return }
  if (dry) { console.log(`[dry] revogaria o link #${n} (${x.account} · ${x.label}); nada gravado.`); return }
  await db.query('UPDATE mobile_partner_links SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [n])
  // The phones that subscribed under this link stop getting notifications now
  // (the app already skips a revoked link's phones; this removes them). Other
  // links of the same account keep theirs.
  let phones = 0
  try {
    phones = (await db.query('DELETE FROM push_subscriptions WHERE partner_link_id = $1', [n])).rowCount ?? 0
  } catch (err) {
    if (err?.code !== '42703') throw err // before the migration no phone is bound to a link
  }
  console.log(`link #${n} (${x.account} · ${x.label}) revogado. O aparelho perde o acesso em até 1 minuto e deixa de receber notificações agora (${phones} inscrição(ões) de notificação removida(s)).`)
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2))
  if (!['create', 'list', 'revoke'].includes(cmd)) {
    fail('uso: partner_links.mjs create --account "<conta>" --label "<quem>" [--base URL] [--dry] | list | revoke --id N [--dry]')
  }
  const db = await connect()
  try {
    if (cmd === 'create') await create(db, opts)
    else if (cmd === 'list') await list(db)
    else await revoke(db, opts)
  } finally {
    await db.end()
  }
}

main().catch(err => {
  // The message only: a connection error can carry the connection string.
  console.error('erro:', String(err?.message ?? err).replace(/postgres(ql)?:\/\/\S+/g, '<DATABASE_URL>'))
  process.exit(1)
})
