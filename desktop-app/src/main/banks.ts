import { spawn } from 'child_process'
import { existsSync } from 'fs'
import type { BankPushResult } from '../preload'

/**
 * Atualizar on the Finanças screen reads the banks that only answer from this
 * PC (Revolut: home IP; Airwallex: refuses the server) and sends them to the
 * server before the screen re-reads it. It runs the same script as the
 * scheduled task. Relay has no API: relay.ts reads it through Claude's
 * connector and sends it with this same script (--relay … --relay-only).
 *
 * The script prints amounts and errors, never keys or tokens.
 */
export const REPO = 'D:/adanalyzer'
export const PUSH_SCRIPT = `${REPO}/scripts/finance_push.mjs`
const TIMEOUT_MS = 120_000

/** The script's last JSON line. Pure, for tests. */
export function parsePushOutput(stdout: string, exitCode: number | null): Omit<BankPushResult, 'at'> {
  const lines = stdout.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('{'))
  for (let i = lines.length - 1; i >= 0; i--) {
    let j: unknown
    try { j = JSON.parse(lines[i]) } catch { continue }
    if (!j || typeof j !== 'object' || Array.isArray(j)) continue
    const o = j as Record<string, unknown>
    const readings = (Array.isArray(o.readings) ? o.readings : [])
      .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object' && typeof (r as Record<string, unknown>).key === 'string')
      .map(r => ({
        key: r.key as string,
        amount: typeof r.amount === 'number' && Number.isFinite(r.amount) ? r.amount : null,
        error: typeof r.error === 'string' && r.error ? r.error : null,
      }))
    return {
      ok: o.ok === true,
      code: typeof o.code === 'number' ? o.code : exitCode ?? 1,
      readings,
      notes: (Array.isArray(o.notes) ? o.notes : []).filter((n): n is string => typeof n === 'string'),
      error: o.ok === true ? null : typeof o.error === 'string' && o.error ? o.error : 'falhou sem dizer por quê',
    }
  }
  return { ok: false, code: exitCode ?? 1, readings: [], notes: [], error: exitCode === null ? 'o script não terminou' : `o script saiu sem resposta (código ${exitCode})` }
}

export interface RunResult { stdout: string; code: number | null; spawnError: NodeJS.ErrnoException | null; timedOut: boolean }

/**
 * Run a program with a time limit; stdout kept (capped), stderr dropped.
 *
 * Settles when the program exits, not when its pipes close: a grandchild that
 * inherited stdout (a server the CLI started) could hold them open forever and
 * leave every later click joined to a run that never ends. On timeout the whole
 * process tree is killed (taskkill /T on Windows: kill() alone ends only the top
 * process).
 */
export function runProgram(cmd: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; stdin?: string; onData?: (text: string) => void }): Promise<RunResult> {
  return new Promise(resolve => {
    let stdout = ''
    let timedOut = false
    let settled = false
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, windowsHide: true, stdio: [opts.stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'ignore'] })
    const killTree = () => {
      if (process.platform === 'win32' && child.pid) {
        try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { child.kill() }
      } else child.kill('SIGKILL')
    }
    const timer = setTimeout(() => { timedOut = true; killTree(); setTimeout(() => done({ code: null, spawnError: null }), 5_000) }, opts.timeoutMs)
    const done = (r: { code: number | null; spawnError: NodeJS.ErrnoException | null }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ stdout, timedOut, ...r })
    }
    // as text, so a character split between two chunks is not mangled
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (t: string) => {
      if (stdout.length < 2_000_000) stdout += t
      opts.onData?.(t)
    })
    child.on('error', err => done({ code: null, spawnError: err as NodeJS.ErrnoException }))
    // 'close' normally follows 'exit' at once, with the last of stdout; give it a moment, then settle anyway
    child.on('exit', code => setTimeout(() => done({ code, spawnError: null }), 1_500))
    child.on('close', code => done({ code, spawnError: null }))
    if (opts.stdin !== undefined) {
      child.stdin?.on('error', () => { /* the child died before reading it: its exit says why */ })
      child.stdin?.end(opts.stdin)
    }
  })
}

/** This process's environment without Electron's Node switch (it would leak into children). */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  return env
}

/** finance_push.mjs with these extra args, under the PC's Node (else this app's runtime in Node mode). */
export async function runPushScript(extra: string[]): Promise<BankPushResult> {
  const at = new Date().toISOString()
  const fail = (error: string): BankPushResult => ({ ok: false, code: 1, readings: [], notes: [], error, at })
  if (!existsSync(PUSH_SCRIPT)) return fail('script dos bancos não encontrado neste PC')
  const args = [PUSH_SCRIPT, '--json', ...extra]
  const base = childEnv()
  let r = await runProgram('node', args, { cwd: REPO, env: base, timeoutMs: TIMEOUT_MS })
  if (r.spawnError?.code === 'ENOENT') r = await runProgram(process.execPath, args, { cwd: REPO, env: { ...base, ELECTRON_RUN_AS_NODE: '1' }, timeoutMs: TIMEOUT_MS })
  if (r.spawnError) return fail(`não consegui rodar o script (${r.spawnError.code ?? 'erro'})`)
  if (r.timedOut) return fail('os bancos não responderam em 2 minutos')
  return { ...parsePushOutput(r.stdout, r.code), at }
}

let running: Promise<BankPushResult> | null = null

/** Revolut and Airwallex, read and sent. One run at a time: a second click joins the first. */
export function pushBanks(): Promise<BankPushResult> {
  if (!running) running = runPushScript([]).finally(() => { running = null })
  return running
}
