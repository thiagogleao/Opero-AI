/**
 * The phone's partner decisions (_lib/phoneViewer): what a partner link never
 * sees (and so never asks the server for), the owner-only wording it reads in
 * its own words, and the saved view of a phone that held another viewer's
 * store. All names and ids are fake.
 */
import { describe, expect, it } from 'vitest'
import { viewerStores } from '@/lib/period'
import { ALL, openApp, readSaved } from '@/lib/period/phone'
import {
  alertsBlockedText, alertsEntryLabel, alertsLede, devicesText, disputesHedge, headerAccount, OWNER_PHONE,
  opensFinance, phoneCan, pushStatusText, reconnectHint, type PhoneViewer,
} from '../phoneViewer'

const PARTNER: PhoneViewer = { kind: 'partner', accountName: 'Conta Teste' }
const UNNAMED: PhoneViewer = { kind: 'partner', accountName: 'Sua conta' }

describe('phoneCan', () => {
  it('the owner keeps everything', () => {
    expect(phoneCan(OWNER_PHONE)).toEqual({ finance: true, accountCash: true, alertSettings: true, pushTest: true })
  })
  it('a partner: no Finanças, no account result, no alert settings, no push test', () => {
    expect(phoneCan(PARTNER)).toEqual({ finance: false, accountCash: false, alertSettings: false, pushTest: false })
  })
})

describe('opensFinance', () => {
  it('opens on #financas for the owner only', () => {
    expect(opensFinance(OWNER_PHONE, '#financas')).toBe(true)
    expect(opensFinance(OWNER_PHONE, '')).toBe(false)
    // A bookmark or a forwarded owner link never opens it on a partner phone.
    expect(opensFinance(PARTNER, '#financas')).toBe(false)
  })
})

describe('header', () => {
  it('names the account for a partner, nothing for the owner', () => {
    expect(headerAccount(OWNER_PHONE)).toBeNull()
    expect(headerAccount(PARTNER)).toBe('Conta Teste')
  })
})

describe('notifications wording', () => {
  const owner = 'Este aparelho recebe as vendas, os alertas e o resumo do dia.'
  it('the owner keeps the sheet text', () => {
    expect(pushStatusText(OWNER_PHONE, 'inscrito', owner)).toBe(owner)
  })
  it('a partner reads whose stores arrive', () => {
    expect(pushStatusText(PARTNER, 'inscrito', owner)).toBe('Este aparelho recebe as vendas, os alertas e o resumo do dia das lojas de Conta Teste.')
    expect(pushStatusText(PARTNER, 'nao_inscrito', owner)).toContain('das lojas de Conta Teste não chegam aqui')
    expect(pushStatusText(UNNAMED, 'inscrito', owner)).toContain('das lojas desta conta')
    // Device states (blocked, iPhone install, no key) are the same for both.
    expect(pushStatusText(PARTNER, 'bloqueado', 'B')).toBe('B')
  })
  it("the device count: the owner's own phones for the owner, the account's for a partner", () => {
    expect(devicesText(OWNER_PHONE, 3)).toBe('3 aparelhos seus inscritos.')
    expect(devicesText(OWNER_PHONE, 1)).toBe('1 aparelho seu inscrito.')
    expect(devicesText(OWNER_PHONE, 0)).toBe('Nenhum aparelho seu inscrito: nada chega a você.')
    expect(devicesText(PARTNER, 1)).toBe('1 aparelho inscrito nesta conta.')
    expect(devicesText(PARTNER, 0)).toBe('Nenhum aparelho desta conta inscrito.')
    for (const n of [0, 1, 2]) expect(devicesText(PARTNER, n)).not.toContain('total')
  })
})

describe('alerts wording', () => {
  it('the entry and the lede', () => {
    expect(alertsEntryLabel(OWNER_PHONE)).toBe('Limites e resumo do dia')
    expect(alertsEntryLabel(PARTNER)).toBe('Alertas recentes')
    expect(alertsLede(OWNER_PHONE)).toContain('todas as lojas ativas')
    expect(alertsLede(PARTNER)).not.toMatch(/todas as lojas/i)
    expect(alertsLede(PARTNER)).toContain('das lojas de Conta Teste')
  })
  it('the blocked line', () => {
    expect(alertsBlockedText(OWNER_PHONE, { pushKeys: true, devices: 0 })).toContain('Nenhum aparelho inscrito')
    expect(alertsBlockedText(PARTNER, { pushKeys: true, devices: 0 })).toContain('desta conta')
    expect(alertsBlockedText(PARTNER, { pushKeys: true, devices: 2 })).toBeNull()
    expect(alertsBlockedText(PARTNER, { pushKeys: false, devices: 2 })).toContain('VAPID')
  })
})

describe('chargebacks wording', () => {
  it('only the owner is sent to Ajustes on the computer', () => {
    expect(reconnectHint(OWNER_PHONE)).toContain('Ajustes, no computador')
    expect(reconnectHint(PARTNER)).not.toContain('Ajustes')
    expect(disputesHedge(OWNER_PHONE)).toContain('Ajustes')
    expect(disputesHedge(PARTNER)).not.toContain('Ajustes')
  })
})

describe('a saved view naming a store the viewer does not have', () => {
  const facts = (ids: string[]) => viewerStores(ids.map(id => ({ id, name: `Nome ${id}`, timezone: 'America/Sao_Paulo', archived: false, archivedAt: null })))
  const partnerFacts = facts(['loja-a1', 'loja-a2'])
  const saved = JSON.stringify({ v: 3, loja: 'loja-b1', period: { kind: 'preset', preset: 'today' }, aba: null })

  it('falls back to Todas with a note that does not name the other store', () => {
    const r = readSaved(saved, null, partnerFacts)
    expect(r.saved.loja).toBe(ALL)
    expect(r.notes).toHaveLength(1)
    expect(r.notes[0].code).toBe('saved_store_gone')
    expect(JSON.stringify(r)).not.toContain('loja-b1')
    expect(JSON.stringify(r)).not.toContain('Nome loja-b1')
  })

  it('a link to that store opens nothing of it', () => {
    const r = readSaved(saved, null, partnerFacts)
    const opened = openApp({
      url: '/m?loja=loja-b1', navType: 'navigate', fromSwMessage: false, session: null, saved: r.saved,
      viewer: partnerFacts, now: new Date('2026-12-10T15:00:00Z'), newId: () => 'x', strip: null,
    })
    expect(opened.state.visit?.url ?? '/m').not.toContain('loja-b1')
    expect(JSON.stringify(opened.state.saved)).not.toContain('loja-b1')
  })

  it('the viewer\'s own store is kept', () => {
    const own = JSON.stringify({ v: 3, loja: 'loja-a2', period: { kind: 'preset', preset: 'today' }, aba: null })
    expect(readSaved(own, null, partnerFacts).saved.loja).toBe('loja-a2')
  })
})
