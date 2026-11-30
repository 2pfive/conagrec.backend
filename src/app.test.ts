import assert from 'node:assert/strict'
import type { Server } from 'node:http'
import { after, before, test } from 'node:test'
import { newDb } from 'pg-mem'
import { ensureBootstrapAdmin } from './admin.ts'
import { createApp } from './app.ts'
import type { Config } from './config.ts'
import { createBrevoMailer, type Mail } from './mailer.ts'
import { migrate } from './db.ts'

let server: Server
let base = ''
const ADMIN = { email: 'admin@conagrec.test', name: 'Admin Test', password: 'mot-de-passe-test-1' }
const config: Config = {
  port: 0, databaseUrl: 'x', corsOrigins: ['http://localhost:5173'], trustProxy: false,
  siteUrl: 'https://conagrec.test', bootstrapAdmin: ADMIN,
  brevo: null, smtp: null, mailInbox: 'contact@conagrec.com', feeLabel: '10.000 FCFA', feeAmount: 10000, yabetoo: null,
}
const sent: Mail[] = []
const fakeMailer = { send: async (mail: Mail) => { sent.push(mail) } }

before(async () => {
  const { Pool } = newDb().adapters.createPg()
  const pool = new Pool()
  await migrate(pool)
  await ensureBootstrapAdmin(pool, config)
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

// --- Administration -------------------------------------------------------

async function login(email = ADMIN.email, password = ADMIN.password) {
  const res = await post('/admin/login', { email, password })
  return { res, body: (await res.json()) as { token?: string; admin?: { name: string } } }
}

const authed = (token: string) => ({
  get: (path: string) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } }),
  post: (path: string, body: unknown = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    }),
})

interface AdminRegistration {
  id: number
  reference: string
  email: string
  status: string
  badgeUrl: string | null
  validatedBy: string | null
}

const flush = () => new Promise((r) => setTimeout(r, 20))

test('admin : sans session, 401 ; mauvais mot de passe, 401', async () => {
  assert.equal((await fetch(`${base}/admin/registrations`)).status, 401)
  assert.equal((await fetch(`${base}/admin/registrations`, { headers: { Authorization: 'Bearer faux' } })).status, 401)
  assert.equal((await login(ADMIN.email, 'mauvais-mot-de-passe')).res.status, 401)
  assert.equal((await login('inconnu@conagrec.test', ADMIN.password)).res.status, 401)
})

test('admin : connexion, liste des inscriptions (e-mail normalisé)', async () => {
  const { res, body } = await login()
  assert.equal(res.status, 200)
  assert.equal(body.admin?.name, ADMIN.name)
  const list = await authed(body.token!).get('/admin/registrations')
  const rows = (await list.json()) as AdminRegistration[]
  assert.equal(list.status, 200)
  assert.ok(rows.some((r) => r.email === 'jean@example.com' && r.status === 'pending' && r.badgeUrl === null))
})

test("inscription : pas de badge avant validation, l'e-mail l'annonce", async () => {
  sent.length = 0
  await post('/registrations', { ...registration, email: 'avant@example.com' })
  await flush()
  const toParticipant = sent.find((m) => m.to === 'avant@example.com')
  assert.ok(toParticipant?.text.includes('Dès que votre inscription sera validée'))
  assert.ok(sent.find((m) => m.to === 'contact@conagrec.com')?.text.includes('https://conagrec.test/admin'))
})

test('validation : badge émis, e-mail avec le lien, page badge accessible, journal', async () => {
  const { body } = await login()
  const api = authed(body.token!)
  const res = await post('/registrations', { ...registration, email: 'valide@example.com' })
  const { reference } = (await res.json()) as { reference: string }
  const rows = (await (await api.get('/admin/registrations?status=pending')).json()) as AdminRegistration[]
  const target = rows.find((r) => r.reference === reference)!

  sent.length = 0
  const validated = await api.post(`/admin/registrations/${target.id}/validate`)
  const updated = (await validated.json()) as AdminRegistration
  assert.equal(validated.status, 200)
  assert.equal(updated.status, 'validated')
  assert.equal(updated.validatedBy, ADMIN.name)
  assert.match(updated.badgeUrl ?? '', /^https:\/\/conagrec\.test\/badge\/[A-Za-z0-9_-]{43}$/)

  await flush()
  const mail = sent.find((m) => m.to === 'valide@example.com')
  assert.ok(mail?.text.includes(updated.badgeUrl!))

  const token = updated.badgeUrl!.split('/').pop()!
  const badge = await fetch(`${base}/badges/${token}`)
  assert.equal(badge.status, 200)
  assert.equal(((await badge.json()) as { reference: string }).reference, reference)

  assert.equal((await api.post(`/admin/registrations/${target.id}/validate`)).status, 409)

  const log = (await (await api.get('/admin/log')).json()) as { action: string; target: string; admin: string }[]
  assert.ok(log.some((l) => l.action === 'registration_validated' && l.target === reference && l.admin === ADMIN.name))
})

test('refus : motif obligatoire, e-mail envoyé, badge révoqué', async () => {
  const { body } = await login()
  const api = authed(body.token!)
  const rows = (await (await api.get('/admin/registrations?status=validated')).json()) as AdminRegistration[]
  const target = rows[0]!
  const token = target.badgeUrl!.split('/').pop()!

  assert.equal((await api.post(`/admin/registrations/${target.id}/reject`, { reason: '' })).status, 422)
  sent.length = 0
  const rejected = await api.post(`/admin/registrations/${target.id}/reject`, { reason: 'Transaction introuvable' })
  assert.equal(rejected.status, 200)
  assert.equal(((await rejected.json()) as AdminRegistration).status, 'rejected')
  await flush()
  assert.ok(sent.find((m) => m.to === target.email)?.text.includes('Transaction introuvable'))
  assert.equal((await fetch(`${base}/badges/${token}`)).status, 404)
})

test('badge : jeton inconnu ou malformé, 404', async () => {
  assert.equal((await fetch(`${base}/badges/${'x'.repeat(43)}`)).status, 404)
  assert.equal((await fetch(`${base}/badges/court`)).status, 404)
})

test('comptes : création, doublon refusé, changement de mot de passe', async () => {
  const { body } = await login()
  const api = authed(body.token!)
  const created = await api.post('/admin/admins', { email: 'Second@Conagrec.test', name: 'Second Admin', password: 'second-mot-de-passe' })
  assert.equal(created.status, 201)
  assert.equal((await api.post('/admin/admins', { email: 'second@conagrec.test', name: 'Doublon', password: 'second-mot-de-passe' })).status, 409)
  assert.equal((await api.post('/admin/admins', { email: 'court@conagrec.test', name: 'Court', password: 'court' })).status, 422)

  const second = await login('second@conagrec.test', 'second-mot-de-passe')
  const secondApi = authed(second.body.token!)
  assert.equal((await secondApi.post('/admin/me/password', { currentPassword: 'faux', newPassword: 'nouveau-mot-de-passe' })).status, 401)
  const changed = await secondApi.post('/admin/me/password', { currentPassword: 'second-mot-de-passe', newPassword: 'nouveau-mot-de-passe' })
  assert.equal(changed.status, 200)
  // L'ancienne session est fermée, la nouvelle fonctionne.
  assert.equal((await secondApi.get('/admin/me')).status, 401)
  const { token } = (await changed.json()) as { token: string }
  assert.equal((await authed(token).get('/admin/me')).status, 200)
  assert.equal((await login('second@conagrec.test', 'nouveau-mot-de-passe')).res.status, 200)
})

test('déconnexion : la session ne fonctionne plus', async () => {
  const { body } = await login()
  const api = authed(body.token!)
  assert.equal((await api.post('/admin/logout')).status, 200)
  assert.equal((await api.get('/admin/me')).status, 401)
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
