import admin from 'firebase-admin'
import { createClient } from '@supabase/supabase-js'

function firebaseApp() {
  if (admin.apps.length) return admin.app()
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT
  if (!raw) return null
  return admin.initializeApp({
    credential: admin.credential.cert(JSON.parse(raw)),
  })
}

export async function sendPushToAccount(
  accountId: string,
  p: { title: string; body: string; url: string }
) {
  try {
    const app = firebaseApp()
    if (!app) return

    const db = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
    const { data } = await db
      .from('device_tokens')
      .select('token')
      .eq('account_id', accountId)
    const tokens = (data ?? []).map((r: { token: string }) => r.token)
    if (tokens.length === 0) return

    const res = await app.messaging().sendEachForMulticast({
      tokens,
      notification: { title: p.title, body: p.body.slice(0, 180) },
      data: { url: p.url },
      android: { priority: 'high' },
    })

    const dead: string[] = []
    res.responses.forEach((r, i) => {
      const code = r.error?.code
      if (
        code === 'messaging/registration-token-not-registered' ||
        code === 'messaging/invalid-registration-token'
      ) {
        dead.push(tokens[i])
      }
    })
    if (dead.length) await db.from('device_tokens').delete().in('token', dead)
  } catch (e) {
    console.error('[push] send failed:', e)
  }
}