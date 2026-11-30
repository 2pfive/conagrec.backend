import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { after, before, test } from 'node:test'
import { newDb } from 'pg-mem'
import { createApp } from './app.ts'
import { createBrevoMailer, type Mail } from './mailer.ts'
import { SCHEMA } from './db.ts'

let server: Server
let base = ''
const config = {
  port: 0, databaseUrl: 'x', corsOrigins: ['http://localhost:5173'], adminToken: 'a'.repeat(24), trustProxy: false,
  brevo: null, smtp: null, mailInbox: 'contact@conagrec.com', feeLabel: '10.000 FCFA',
}
const sent: Mail[] = []
const fakeMailer = { send: async (mail: Mail) => { sent.push(mail) } }

before(async () => {
  const { Pool } = newDb().adapters.createPg()
  const pool = new Pool()
  await pool.query(SCHEMA)
  server = createApp(pool, config, fakeMailer).listen(0)
  base = `http://localhost:${(server.address() as { port: number }).port}`
})
after(() => server.close())

const post = (path: string, body: unknown) =>
  fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

const registration = {
  lastName: 'Mouaya', firstName: 'Jean', phone: '+242 06 927 99 72', email: 'Jean@Example.com',
  organization: 'HMI-MP', role: 'Pasteur', paymentReference: 'TXN89230492834', city: 'Brazzaville', category: 'pasteur', notes: '', consent: 'true',
}

test('inscription valide : référence générée côté serveur', async () => {
  const res = await post('/registrations', registration)
  assert.equal(res.status, 201)
  assert.match(((await res.json()) as { reference: string }).reference, /^CONAGREC-[A-Z2-9]{6}$/)
})

test('inscription sans identifiant de transaction : 422', async () => {
  const { paymentReference: _omit, ...rest } = registration
  assert.equal((await post('/registrations', rest)).status, 422)
})

test('inscription invalide : 422', async () => {
  const res = await post('/registrations', { ...registration, category: 'inconnue', consent: 'false' })
  assert.equal(res.status, 422)
})

test('partenariat et contact', async () => {
  const p = await post('/partner-requests', { organization: 'ACME', contactName: 'Paul Dupont', email: 'p@acme.cg', partnershipType: 'stand', consent: 'true' })
  assert.equal(p.status, 201)
  const c = await post('/contact-messages', { name: 'Paul Dupont', email: 'p@acme.cg', subject: 'Question', message: 'Bonjour', consent: 'true' })
  assert.equal(c.status, 201)
})

test('admin : jeton requis, e-mail normalisé', async () => {
  assert.equal((await fetch(`${base}/admin/registrations`)).status, 401)
  const res = await fetch(`${base}/admin/registrations`, { headers: { Authorization: `Bearer ${config.adminToken}` } })
  const rows = (await res.json()) as { email: string }[]
  assert.equal(res.status, 200)
  assert.equal(rows[0]?.email, 'jean@example.com')
})

test("e-mails : notification à l'organisation et confirmation au participant", async () => {
  sent.length = 0
  const res = await post('/registrations', registration)
  const { reference } = (await res.json()) as { reference: string }
  await new Promise((r) => setTimeout(r, 20))
  const toInbox = sent.find((m) => m.to === 'contact@conagrec.com')
  const toParticipant = sent.find((m) => m.to === 'jean@example.com')
  assert.ok(toInbox?.subject.includes(reference))
  assert.equal(toInbox?.replyTo, 'jean@example.com')
  assert.ok(toParticipant?.text.includes(reference))
})

test("e-mails : pas d'injection d'en-tête dans l'objet", async () => {
  sent.length = 0
  await post('/contact-messages', { name: 'Paul Dupont', email: 'p@acme.cg', subject: 'Salut\r\nBcc: x@y.z', message: 'Bonjour', consent: 'true' })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(sent.length, 1)
  assert.ok(!/[\r\n]/.test(sent[0]!.subject))
})

test('contact sans objet : accepté, objet de l’e-mail par défaut', async () => {
  sent.length = 0
  const res = await post('/contact-messages', { name: 'Paul Dupont', email: 'p@acme.cg', message: 'Bonjour, une question.', consent: 'true' })
  assert.equal(res.status, 201)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(sent[0]?.subject, 'Contact site — message de Paul Dupont')
  assert.equal(sent[0]?.replyTo, 'p@acme.cg')
})

test('Brevo : requête HTTPS attendue par l’API', async () => {
  const calls: { url: string; init: RequestInit }[] = []
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return new Response('{"messageId":"x"}', { status: 201 })
  }) as unknown as typeof fetch
  const mailer = createBrevoMailer({ apiKey: 'cle', fromName: 'CONAGREC 1', fromEmail: 'contact@conagrec.com' }, fakeFetch)
  await mailer.send({ to: 'jean@example.com', replyTo: 'contact@conagrec.com', subject: 'Objet', text: 'Corps' })
  assert.equal(calls[0]?.url, 'https://api.brevo.com/v3/smtp/email')
  assert.equal((calls[0]?.init.headers as Record<string, string>)['api-key'], 'cle')
  assert.deepEqual(JSON.parse(calls[0]?.init.body as string), {
    sender: { name: 'CONAGREC 1', email: 'contact@conagrec.com' },
    to: [{ email: 'jean@example.com' }],
    replyTo: { email: 'contact@conagrec.com' },
    subject: 'Objet',
    textContent: 'Corps',
  })
})

test('Brevo : une réponse en erreur lève une exception', async () => {
  const fakeFetch = (async () => new Response('{"message":"Key not found"}', { status: 401 })) as unknown as typeof fetch
  const mailer = createBrevoMailer({ apiKey: 'mauvaise', fromName: 'CONAGREC 1', fromEmail: 'contact@conagrec.com' }, fakeFetch)
  await assert.rejects(mailer.send({ to: 'a@b.cg', subject: 'x', text: 'y' }), /401/)
})
