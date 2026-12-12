import { sendPush } from '@/lib/push'
import { mobileAuthOk, unauthorized } from '@/lib/mobileAuth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** Fire a test notification to the owner's devices and say how many it
 *  reached (`sent`), so "enviado" never means "sent to nobody".
 *
 *  Owner only (mobileAuthOk, never a partner link: a partner gets the plain
 *  404), and only to the owner's own phones: a test must not buzz a
 *  partner's phone. */
export async function POST(req: Request) {
  if (!(await mobileAuthOk(req))) return unauthorized()

  const result = await sendPush({ kind: 'owner' }, {
    title: '🎉 Opero AI',
    body: 'Notificações ativadas neste aparelho.',
    kind: 'test',
    url: '/m',
    tag: 'test',
  })

  return Response.json(result)
}
