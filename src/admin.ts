import type { Express, NextFunction, Request, Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  DUMMY_HASH,
  MIN_PASSWORD_LENGTH,
  SESSION_HOURS,
  hashPassword,
  newToken,
  sha256,
  verifyPassword,
} from './auth.ts'
import type { Config } from './config.ts'
import { MAX_FEE, MIN_FEE, currentFee, feeOf, formatFee, saveFee } from './fees.ts'
import {
  REGISTRATION_STATUSES,
  countAdmins,
  findAdminByEmail,
  findRegistration,
  findRegistrationByBadge,
  findSessionAdmin,
  insertAdmin,
  insertSession,
  listAdmins,
  listContacts,
  listLog,
  listPartners,
  listRegistrations,
  logAction,
  rejectRegistration,
  removeAdminSessions,
  removeSession,
  updateAdminPassword,
  validateRegistration,
  type AdminRow,
  type RegistrationRow,
} from './db.ts'
import { rejectionMail, validationMail, type Mail } from './mailer.ts'

const email = z.string().trim().max(160).regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/).transform((v) => v.toLowerCase())
const password = z.string().min(MIN_PASSWORD_LENGTH).max(200)

const loginSchema = z.object({ email, password: z.string().min(1).max(200) })
const newAdminSchema = z.object({ email, name: z.string().trim().min(2).max(80), password })
const passwordChangeSchema = z.object({ currentPassword: z.string().min(1).max(200), newPassword: password })
const rejectSchema = z.object({ reason: z.string().trim().min(3).max(500) })
const settingsSchema = z.object({ feeAmount: z.number().int().min(MIN_FEE).max(MAX_FEE) })

/** Crée le premier administrateur (ADMIN_EMAIL / ADMIN_PASSWORD) si la base n'en contient aucun. */
export async function ensureBootstrapAdmin(pool: Pool, config: Config) {
  if (!config.bootstrapAdmin || (await countAdmins(pool)) > 0) return
  const { email, name, password } = config.bootstrapAdmin
  await insertAdmin(pool, { email, name, passwordHash: await hashPassword(password) })
  console.log(`[admin] premier compte administrateur créé : ${email}`)
}

const isoOrNull = (value: Date | null) => (value ? new Date(value).toISOString() : null)

export function registerAdminRoutes(
  app: Express,
  { pool, config, notify }: { pool: Pool; config: Config; notify: (mails: Mail[]) => void },
) {
  const badgeUrl = (token: string) => `${config.siteUrl}/badge/${token}`

  const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    skipSuccessfulRequests: true,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'too_many_requests' })
    },
  })

  const parse = <T>(schema: z.ZodType<T>, body: unknown, res: Response): T | null => {
    const parsed = schema.safeParse(body)
    if (parsed.success) return parsed.data
    res.status(422).json({ error: 'validation_failed', fields: parsed.error.issues.map((i) => i.path.join('.')) })
    return null
  }

  const bearer = (req: Request) => (req.get('authorization') ?? '').replace(/^Bearer\s+/i, '')

  const requireAdmin = async (req: Request, res: Response, next: NextFunction) => {
    const token = bearer(req)
    const admin = token ? await findSessionAdmin(pool, sha256(token)) : null
    if (!admin) {
      res.status(401).json({ error: 'unauthorized' })
      return
    }
    res.locals.admin = admin
    next()
  }

  const currentAdmin = (res: Response) => res.locals.admin as AdminRow
  const publicAdmin = (a: Pick<AdminRow, 'id' | 'email' | 'name'>) => ({ id: a.id, email: a.email, name: a.name })

  async function adminNames() {
    const names = new Map((await listAdmins(pool)).map((a) => [a.id, a.name]))
    names.set(0, 'Paiement en ligne') // actions automatiques (SYSTEM_ADMIN_ID)
    return names
  }

  function toRegistration(r: RegistrationRow, names: Map<number, string>) {
    return {
      id: r.id,
      reference: r.reference,
      lastName: r.last_name,
      firstName: r.first_name,
      phone: r.phone,
      email: r.email,
      organization: r.organization,
      role: r.role,
      city: r.city,
      category: r.category,
      notes: r.notes,
      paymentReference: r.payment_reference,
      status: r.status,
      createdAt: isoOrNull(r.created_at),
      validatedAt: isoOrNull(r.validated_at),
      validatedBy: r.validated_by ? (names.get(r.validated_by) ?? null) : null,
      rejectedAt: isoOrNull(r.rejected_at),
      rejectedBy: r.rejected_by ? (names.get(r.rejected_by) ?? null) : null,
      rejectionReason: r.rejection_reason,
      badgeUrl: r.status === 'validated' && r.badge_token && config.siteUrl ? badgeUrl(r.badge_token) : null,
      feeAmount: feeOf(r, config),
      paymentMethod: r.payment_method,
      paymentStatus: r.payment_status,
      paymentOperator: r.payment_operator,
      paymentMsisdn: r.payment_msisdn,
      paymentFailure: r.payment_failure,
      paidAt: isoOrNull(r.paid_at),
    }
  }

  const registrationId = (req: Request, res: Response) => {
    const id = Number(req.params.id)
    if (!Number.isInteger(id) || id <= 0) {
      res.status(404).json({ error: 'not_found' })
      return null
    }
    return id
  }

  // --- Badge public (lien envoyé au participant, ouvert aussi par le scan du QR code à l'accueil) ---
  app.get('/badges/:token', async (req, res) => {
    const token = String(req.params.token)
    const r = /^[A-Za-z0-9_-]{20,100}$/.test(token) ? await findRegistrationByBadge(pool, token) : null
    if (!r) {
      res.status(404).json({ error: 'not_found' })
      return
    }
    res.json({
      reference: r.reference,
      firstName: r.first_name,
      lastName: r.last_name,
      organization: r.organization,
      status: r.status,
      validatedAt: isoOrNull(r.validated_at),
    })
  })

  // --- Session ---
  app.post('/admin/login', loginLimiter, async (req, res) => {
    const data = parse(loginSchema, req.body, res)
    if (!data) return
    const admin = await findAdminByEmail(pool, data.email)
    // Le mot de passe est toujours vérifié, même pour un e-mail inconnu : même temps de réponse.
    const ok = await verifyPassword(data.password, admin?.password_hash ?? DUMMY_HASH)
    if (!admin || !ok) {
      res.status(401).json({ error: 'invalid_credentials' })
      return
    }
    const token = newToken()
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000)
    await insertSession(pool, sha256(token), admin.id, expiresAt)
    await logAction(pool, admin.id, 'login')
    res.json({ token, expiresAt: expiresAt.toISOString(), admin: publicAdmin(admin) })
  })

  app.post('/admin/logout', requireAdmin, async (req, res) => {
    await removeSession(pool, sha256(bearer(req)))
    res.json({ ok: true })
  })

  app.get('/admin/me', requireAdmin, (_req, res) => {
    res.json(publicAdmin(currentAdmin(res)))
  })

  app.post('/admin/me/password', requireAdmin, async (req, res) => {
    const data = parse(passwordChangeSchema, req.body, res)
    if (!data) return
    const admin = currentAdmin(res)
    if (!(await verifyPassword(data.currentPassword, admin.password_hash))) {
      res.status(401).json({ error: 'invalid_credentials' })
      return
    }
    await updateAdminPassword(pool, admin.id, await hashPassword(data.newPassword))
    // Déconnecte les autres sessions de ce compte, puis en ouvre une nouvelle pour l'appareil courant.
    await removeAdminSessions(pool, admin.id)
    const token = newToken()
    const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600 * 1000)
    await insertSession(pool, sha256(token), admin.id, expiresAt)
    await logAction(pool, admin.id, 'password_changed')
    res.json({ token, expiresAt: expiresAt.toISOString(), admin: publicAdmin(admin) })
  })

  // --- Comptes administrateurs ---
  app.get('/admin/admins', requireAdmin, async (_req, res) => {
    res.json((await listAdmins(pool)).map((a) => ({ ...publicAdmin(a), createdAt: isoOrNull(a.created_at) })))
  })

  app.post('/admin/admins', requireAdmin, async (req, res) => {
    const data = parse(newAdminSchema, req.body, res)
    if (!data) return
    if (await findAdminByEmail(pool, data.email)) {
      res.status(409).json({ error: 'email_taken' })
      return
    }
    const created = await insertAdmin(pool, { email: data.email, name: data.name, passwordHash: await hashPassword(data.password) })
    await logAction(pool, currentAdmin(res).id, 'admin_created', data.email)
    res.status(201).json(publicAdmin(created))
  })

  // --- Inscriptions ---
  app.get('/admin/registrations', requireAdmin, async (req, res) => {
    const status = String(req.query.status ?? '')
    const filter = (REGISTRATION_STATUSES as readonly string[]).includes(status)
      ? (status as RegistrationRow['status'])
      : undefined
    const names = await adminNames()
    res.json((await listRegistrations(pool, filter)).map((r) => toRegistration(r, names)))
  })

  app.post('/admin/registrations/:id/validate', requireAdmin, async (req, res) => {
    const id = registrationId(req, res)
    if (id === null) return
    if (!config.siteUrl) {
      res.status(503).json({ error: 'site_url_missing' })
      return
    }
    const admin = currentAdmin(res)
    const updated = await validateRegistration(pool, id, admin.id, newToken())
    if (!updated) {
      const exists = await findRegistration(pool, id)
      res.status(exists ? 409 : 404).json({ error: exists ? 'already_validated' : 'not_found' })
      return
    }
    await logAction(pool, admin.id, 'registration_validated', updated.reference)
    notify([validationMail(updated, badgeUrl(updated.badge_token!), config.mailInbox)])
    res.json(toRegistration(updated, await adminNames()))
  })

  app.post('/admin/registrations/:id/reject', requireAdmin, async (req, res) => {
    const id = registrationId(req, res)
    if (id === null) return
    const data = parse(rejectSchema, req.body, res)
    if (!data) return
    const admin = currentAdmin(res)
    const updated = await rejectRegistration(pool, id, admin.id, data.reason)
    if (!updated) {
      const exists = await findRegistration(pool, id)
      res.status(exists ? 409 : 404).json({ error: exists ? 'already_rejected' : 'not_found' })
      return
    }
    await logAction(pool, admin.id, 'registration_rejected', updated.reference, data.reason)
    notify([rejectionMail(updated, data.reason, config.mailInbox)])
    res.json(toRegistration(updated, await adminNames()))
  })

  /** Renvoie l'e-mail du badge (participant qui ne le retrouve plus). */
  app.post('/admin/registrations/:id/resend-badge', requireAdmin, async (req, res) => {
    const id = registrationId(req, res)
    if (id === null) return
    const r = await findRegistration(pool, id)
    if (!r || r.status !== 'validated' || !r.badge_token || !config.siteUrl) {
      res.status(409).json({ error: 'not_validated' })
      return
    }
    await logAction(pool, currentAdmin(res).id, 'badge_resent', r.reference)
    notify([validationMail(r, badgeUrl(r.badge_token), config.mailInbox)])
    res.json({ ok: true })
  })

  // --- Réglages ---
  app.get('/admin/settings', requireAdmin, async (_req, res) => {
    const feeAmount = await currentFee(pool, config)
    res.json({ feeAmount, feeLabel: formatFee(feeAmount), minFee: MIN_FEE, maxFee: MAX_FEE, onlinePayment: config.yabetoo !== null })
  })

  app.post('/admin/settings', requireAdmin, async (req, res) => {
    const data = parse(settingsSchema, req.body, res)
    if (!data) return
    const previous = await currentFee(pool, config)
    await saveFee(pool, data.feeAmount)
    await logAction(pool, currentAdmin(res).id, 'fee_changed', formatFee(data.feeAmount), `ancien montant : ${formatFee(previous)}`)
    res.json({ feeAmount: data.feeAmount, feeLabel: formatFee(data.feeAmount), minFee: MIN_FEE, maxFee: MAX_FEE, onlinePayment: config.yabetoo !== null })
  })

  // --- Messages et journal ---
  app.get('/admin/contact-messages', requireAdmin, async (_req, res) => {
    res.json(await listContacts(pool))
  })

  app.get('/admin/partner-requests', requireAdmin, async (_req, res) => {
    res.json(await listPartners(pool))
  })

  app.get('/admin/log', requireAdmin, async (_req, res) => {
    const names = await adminNames()
    res.json(
      (await listLog(pool)).map((l) => ({
        id: l.id,
        admin: names.get(l.admin_id) ?? `#${l.admin_id}`,
        action: l.action,
        target: l.target,
        details: l.details,
        createdAt: isoOrNull(l.created_at),
      })),
    )
  })
}
