import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { Server } from 'node:http'
import { after, before, test } from 'node:test'
import { newDb } from 'pg-mem'
import { ensureBootstrapAdmin } from './admin.ts'
import { createApp } from './app.ts'
import type { Config } from './config.ts'
import { migrate } from './db.ts'
import type { Mail } from './mailer.ts'
import { toCongoMsisdn, verifyWebhookSignature, type IntentState, type PaymentGateway } from './yabetoo.ts'

const WEBHOOK_SECRET = 'whsec_test_secret'
const config: Config = {
  port: 0, databaseUrl: 'x', corsOrigins: [], trustProxy: false,
  siteUrl: 'https://conagrec.test', bootstrapAdmin: { email: 'admin@conagrec.test', name: 'Admin', password: 'mot-de-passe-test-1' },
  brevo: null, smtp: null, mailInbox: 'contact@conagrec.com', feeAmount: 10000,
  yabetoo: { secretKey: 'sk_test_fake', webhookSecret: WEBHOOK_SECRET },
}

/** Faux YabetooPay : le résultat de la confirmation dépend du dernier chiffre du numéro (comme leur sandbox). */
let intentCount = 0
const intentAmounts: number[] = []
const intents = new Map<string, IntentState & { msisdn: string }>()
const confirmCalls: { msisdn: string; operator: string }[] = []
const ok = (amount = 10000): IntentState => ({ outcome: 'succeeded', rawStatus: 'succeeded', amount, currency: 'xaf', transactionId: `TX${intentCount}`, failureMessage: null })
const gateway: PaymentGateway = {
  async createIntent({ amount }) {
    intentAmounts.push(amount)
    intentCount++
    return { id: `pi_test_${intentCount}`, clientSecret: `cs_secret_${intentCount}` }
  },
  async confirmIntent({ id, msisdn, operator }) {
    confirmCalls.push({ msisdn, operator })
    const last = msisdn.at(-1)
    const state: IntentState =
      last === '4'
        ? { outcome: 'failed', rawStatus: 'failed', amount: 10000, currency: 'xaf', transactionId: null, failureMessage: 'LOW_BALANCE' }
        : last === '3'
          ? { outcome: 'processing', rawStatus: 'processing', amount: 10000, currency: 'xaf', transactionId: null, failureMessage: null }
          : last === '7'
            ? ok(500) // montant falsifié
            : ok()
    intents.set(id, { ...state, msisdn })
    return state
  },
  async getIntent(id) {
    const state = intents.get(id)
    if (!state) throw new Error('inconnu')
    return state
  },
}

let server: Server
let base = ''
const sent: Mail[] = []
before(async () => {
  const { Pool } = newDb().adapters.createPg()
  const pool = new Pool()
  await migrate(pool)
  await ensureBootstrapAdmin(pool, config)
  server = createApp(pool, config, { send: async (m: Mail) => void sent.push(m) }, gateway).listen(0)
  base = `http://localhost:${(server.address() as { port: number }).port}`
})
after(() => server.close())

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) })
const flush = () => new Promise((r) => setTimeout(r, 40))

const participant = (momoNumber: string, email = 'jean@example.com') => ({
  lastName: 'Mouaya', firstName: 'Jean', phone: '+242 06 927 99 72', email, organization: 'HMI-MP', role: 'Pasteur',
  city: 'Brazzaville', category: 'pasteur', notes: '', consent: 'true', momoOperator: 'mtn', momoNumber,
})

interface PaymentStatus { status: string; failure: string | null; badgeUrl: string | null; reference: string }
const status = async (token: string) => (await (await fetch(`${base}/payments/${token}`)).json()) as PaymentStatus

test('numéros Mobile Money : normalisation au format +242', () => {
  assert.equal(toCongoMsisdn('06 687 33 20'), '+242066873320')
  assert.equal(toCongoMsisdn('+242 05 671 22 11'), '+242056712211')
  assert.equal(toCongoMsisdn('00242066873320'), '+242066873320')
  assert.equal(toCongoMsisdn('66873320'), '+242066873320')
  assert.equal(toCongoMsisdn('12345'), null)
})

test('configuration publique : paiement en ligne actif', async () => {
  const res = await fetch(`${base}/payments-config`)
  assert.deepEqual(await res.json(), { online: true, amount: 10000, feeLabel: '10.000 FCFA' })
})

test('paiement réussi : inscription validée automatiquement, badge envoyé', async () => {
  sent.length = 0
  const res = await post('/registrations', participant('06 687 33 20'))
  assert.equal(res.status, 201)
  const { reference, paymentToken } = (await res.json()) as { reference: string; paymentToken: string }
  await flush()
  assert.deepEqual(confirmCalls.at(-1), { msisdn: '+242066873320', operator: 'mtn' })

  const s = await status(paymentToken)
  assert.equal(s.status, 'succeeded')
  assert.equal(s.reference, reference)
  assert.match(s.badgeUrl ?? '', /^https:\/\/conagrec\.test\/badge\//)
  assert.ok(sent.find((m) => m.to === 'jean@example.com')?.text.includes(s.badgeUrl!))
  const orgMail = sent.find((m) => m.to === 'contact@conagrec.com')
  assert.ok(orgMail?.subject.startsWith('Inscription payée en ligne'))
  assert.ok(orgMail?.text.includes(s.badgeUrl!), "la notification à l'organisation contient le lien du badge")

  const token = s.badgeUrl!.split('/').pop()
  assert.equal((await fetch(`${base}/badges/${token}`)).status, 200)
})

test('paiement refusé : statut « failed » avec motif lisible, puis nouvel essai réussi', async () => {
  sent.length = 0
  const res = await post('/registrations', participant('06 000 00 04', 'solde@example.com'))
  const { paymentToken } = (await res.json()) as { paymentToken: string }
  await flush()
  const failed = await status(paymentToken)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.failure, 'Solde Mobile Money insuffisant.')
  assert.equal(failed.badgeUrl, null)
  assert.equal(sent.filter((m) => m.to === 'solde@example.com').length, 0)

  const retry = await post(`/payments/${paymentToken}/retry`, { momoOperator: 'airtel', momoNumber: '05 671 22 11' })
  assert.equal(retry.status, 200)
  await flush()
  assert.deepEqual(confirmCalls.at(-1), { msisdn: '+242056712211', operator: 'airtel' })
  assert.equal((await status(paymentToken)).status, 'succeeded')
  // Un paiement réussi ne peut plus être relancé.
  assert.equal((await post(`/payments/${paymentToken}/retry`, { momoOperator: 'mtn', momoNumber: '06 687 33 20' })).status, 409)
})

test('paiement en attente : confirmé plus tard par un webhook signé', async () => {
  const res = await post('/registrations', participant('06 000 00 03', 'attente@example.com'))
  const { paymentToken } = (await res.json()) as { paymentToken: string }
  await flush()
  assert.equal((await status(paymentToken)).status, 'processing')

  const intentId = `pi_test_${intentCount}`
  intents.set(intentId, { ...ok(), msisdn: '+242060000003' })
  const body = JSON.stringify({ id: 'evt_1', type: 'intent.completed', data: { intentId } })
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = createHmac('sha256', WEBHOOK_SECRET).update(`${timestamp}.${body}`).digest('hex')

  const bad = await fetch(`${base}/webhooks/yabetoo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Yabetoo-Webhook-Signature': `t=${timestamp},v1=${'0'.repeat(64)}`, 'X-Yabetoo-Webhook-Timestamp': timestamp },
    body,
  })
  assert.equal(bad.status, 401)

  const good = await fetch(`${base}/webhooks/yabetoo`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Yabetoo-Webhook-Signature': `t=${timestamp},v1=${signature}`, 'X-Yabetoo-Webhook-Timestamp': timestamp },
    body,
  })
  assert.equal(good.status, 200)
  assert.equal((await status(paymentToken)).status, 'succeeded')
})

test('montant inférieur aux frais : jamais validé', async () => {
  const res = await post('/registrations', participant('06 000 00 07', 'fraude@example.com'))
  const { paymentToken } = (await res.json()) as { paymentToken: string }
  await flush()
  const s = await status(paymentToken)
  assert.equal(s.status, 'failed')
  assert.equal(s.badgeUrl, null)
})

test('inscription en ligne : numéro invalide ou opérateur manquant, 422', async () => {
  assert.equal((await post('/registrations', participant('123'))).status, 422)
  const { momoOperator: _omit, ...rest } = participant('06 687 33 20')
  assert.equal((await post('/registrations', rest)).status, 422)
})

test('signature de webhook : formats « t=…,v1=… » et « v1=… », horodatage trop ancien refusé', () => {
  const body = Buffer.from('{"a":1}')
  const now = Date.now()
  const t = String(Math.floor(now / 1000))
  const sig = createHmac('sha256', 's').update(`${t}.`).update(body).digest('hex')
  assert.ok(verifyWebhookSignature(body, `t=${t},v1=${sig}`, '', 's', now))
  assert.ok(verifyWebhookSignature(body, `v1=${sig}`, t, 's', now))
  assert.ok(!verifyWebhookSignature(body, `v1=${sig}`, t, 'autre', now))
  assert.ok(!verifyWebhookSignature(body, `v1=${sig}`, t, 's', now + 3600 * 1000))
})

test('montant du ticket : modifiable par un admin, appliqué aux nouvelles inscriptions seulement', async () => {
  const login = await post('/admin/login', { email: 'admin@conagrec.test', password: 'mot-de-passe-test-1' })
  const { token } = (await login.json()) as { token: string }
  const auth = { Authorization: `Bearer ${token}` }

  assert.equal((await post('/admin/settings', { feeAmount: 15000 })).status, 401)
  assert.equal((await post('/admin/settings', { feeAmount: 0 }, auth)).status, 422)
  assert.equal((await post('/admin/settings', { feeAmount: 10000.5 }, auth)).status, 422)
  const saved = await post('/admin/settings', { feeAmount: 15000 }, auth)
  assert.equal(saved.status, 200)
  assert.equal(((await saved.json()) as { feeLabel: string }).feeLabel, '15.000 FCFA')

  assert.deepEqual(await (await fetch(`${base}/payments-config`)).json(), { online: true, amount: 15000, feeLabel: '15.000 FCFA' })

  const res = await post('/registrations', participant('06 111 11 11', 'nouveau-tarif@example.com'))
  const { paymentToken } = (await res.json()) as { paymentToken: string }
  await flush()
  assert.equal(intentAmounts.at(-1), 15000)
  // Le faux YabetooPay confirme 10 000 : inférieur au nouveau montant, donc refusé.
  assert.equal((await status(paymentToken)).status, 'failed')

  const list = (await (await fetch(`${base}/admin/registrations`, { headers: auth })).json()) as { email: string; feeAmount: number }[]
  assert.equal(list.find((r) => r.email === 'nouveau-tarif@example.com')?.feeAmount, 15000)
  assert.equal(list.find((r) => r.email === 'jean@example.com')?.feeAmount, 10000)

  const log = (await (await fetch(`${base}/admin/log`, { headers: auth })).json()) as { action: string; target: string }[]
  assert.ok(log.some((l) => l.action === 'fee_changed' && l.target === '15.000 FCFA'))
})
