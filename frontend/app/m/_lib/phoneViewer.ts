/**
 * Who the phone app is open for, as page.tsx hands it to the client
 * (lib/mobileViewer resolves it on the server):
 *  - the owner: every store, Finanças, alert settings, account result;
 *  - a partner link: the stores of one Opero account, named here for the
 *    header. No user or store id of the account is ever sent.
 *
 * The rest of this file is the phone's partner decisions as pure functions
 * (no React, no fetch), so they are tested apart from the screens: what a
 * partner never sees (and so never asks the server for: an owner-only route
 * answers a partner the plain 404, which would read "Sessão expirada"), and
 * the owner-only wording a partner reads in other words.
 */

import { pushBlockedText } from './labels'

export type PhoneViewer =
  | { kind: 'owner' }
  | { kind: 'partner'; accountName: string }

export const OWNER_PHONE: PhoneViewer = { kind: 'owner' }

/** What this viewer's phone shows; each false is also a route never called. */
export interface PhoneCan {
  /** Finanças: the entry, the footer link and the #financas screen (/api/mobile/finance). */
  finance: boolean
  /** "Resultado da conta" and its charges sheet (/api/mobile/charges). */
  accountCash: boolean
  /** Alert limits, the daily summary switch and "Testar agora" (POST /api/mobile/alerts). */
  alertSettings: boolean
  /** "Enviar teste" in Ajustes (POST /api/push/test). */
  pushTest: boolean
}

const OWNER_CAN: PhoneCan = { finance: true, accountCash: true, alertSettings: true, pushTest: true }
// Owner decisions: a partner never sees Finanças, the account result or the
// alert settings (the server refuses them too). It keeps the notifications
// switch of its own phone and the recent alerts of its stores.
const PARTNER_CAN: PhoneCan = { finance: false, accountCash: false, alertSettings: false, pushTest: false }

export function phoneCan(viewer: PhoneViewer): PhoneCan {
  return viewer.kind === 'owner' ? OWNER_CAN : PARTNER_CAN
}

/** Whether the address opens Finanças: never for a partner, even on a #financas link. */
export function opensFinance(viewer: PhoneViewer, hash: string): boolean {
  return phoneCan(viewer).finance && hash === '#financas'
}

/** The account name beside "Opero" in the header; nothing for the owner. */
export function headerAccount(viewer: PhoneViewer): string | null {
  return viewer.kind === 'partner' ? viewer.accountName : null
}

/** "das lojas de EPOCH": what a partner's phone covers ('Sua conta' is the server's fallback name). */
function partnerStores(accountName: string): string {
  return accountName === 'Sua conta' ? 'das lojas desta conta' : `das lojas de ${accountName}`
}

/**
 * The notifications line of Ajustes. A partner's phone receives only its
 * account's stores, so the two lines that say what arrives say whose.
 */
export function pushStatusText(viewer: PhoneViewer, status: string, ownerText: string): string {
  if (viewer.kind === 'owner') return ownerText
  const of = partnerStores(viewer.accountName)
  if (status === 'inscrito') return `Este aparelho recebe as vendas, os alertas e o resumo do dia ${of}.`
  if (status === 'nao_inscrito') return `Este aparelho não está inscrito: vendas, alertas e o resumo do dia ${of} não chegam aqui.`
  return ownerText
}

/**
 * The device count after the notifications line. The server counts the
 * caller's own audience: the owner's own phones for the owner (a partner's
 * phone does not mean the owner can be told), the account's devices for a
 * partner.
 */
export function devicesText(viewer: PhoneViewer, devices: number): string {
  if (viewer.kind === 'owner') {
    return devices === 0
      ? 'Nenhum aparelho seu inscrito: nada chega a você.'
      : `${devices} ${devices === 1 ? 'aparelho seu inscrito' : 'aparelhos seus inscritos'}.`
  }
  return devices === 0
    ? 'Nenhum aparelho desta conta inscrito.'
    : `${devices} ${devices === 1 ? 'aparelho inscrito' : 'aparelhos inscritos'} nesta conta.`
}

/** The Ajustes button that opens the alerts sheet. */
export function alertsEntryLabel(viewer: PhoneViewer): string {
  return phoneCan(viewer).alertSettings ? 'Limites e resumo do dia' : 'Alertas recentes'
}

/** The alerts sheet's lede: the owner's limits cover every store; a partner only reads. */
export function alertsLede(viewer: PhoneViewer): string {
  return viewer.kind === 'owner'
    ? 'Salvos no servidor: valem para todas as lojas ativas, mesmo com o app fechado.'
    : `Os alertas ${partnerStores(viewer.accountName)}. Os limites não são ajustados neste aparelho.`
}

/** The red line over the alerts: for a partner, about its account's devices. */
export function alertsBlockedText(viewer: PhoneViewer, info: { pushKeys?: boolean; devices: number }): string | null {
  if (viewer.kind === 'owner' || info.pushKeys === false) return pushBlockedText(info)
  return info.devices === 0
    ? 'Nenhum aparelho desta conta inscrito: os alertas não chegam aqui. Ative as notificações em Ajustes deste aparelho.'
    : null
}

/** Where to give the app the disputes permission: the owner reconnects in Ajustes; a partner asks. */
export function reconnectHint(viewer: PhoneViewer): string {
  return viewer.kind === 'owner'
    ? 'Reconecte a loja em Ajustes, no computador, para dar a permissão.'
    : 'Quem administra o Opero precisa reconectar a loja para dar a permissão.'
}

/** No dispute ever read: the hedge, with the place to check only for the owner. */
export function disputesHedge(viewer: PhoneViewer): string {
  return viewer.kind === 'owner'
    ? 'O Opero só vê as disputas que o app da Shopify tem permissão para ler. Se em Ajustes (no computador) faltar a permissão de chargebacks, zero aqui não quer dizer que não houve nenhuma.'
    : 'O Opero só vê as disputas que o app da Shopify tem permissão para ler. Se faltar a permissão de chargebacks, zero aqui não quer dizer que não houve nenhuma.'
}
