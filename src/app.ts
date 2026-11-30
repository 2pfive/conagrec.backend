import { timingSafeEqual } from 'node:crypto'
import cors from 'cors'
import express, { type NextFunction, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import type { Pool } from 'pg'
import type { ZodType } from 'zod'
import type { Config } from './config.ts'
import { insertContact, insertPartner, insertRegistration } from './db.ts'
import { contactMail, createMailer, partnerMail, registrationMails, type Mail, type Mailer } from './mailer.ts'
import { contactSchema, partnerSchema, registrationSchema } from './schemas.ts'

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function createApp(pool: Pool, config: Config, mailer: Mailer = createMailer(config)) {
  const app = express()

  // Envoyé après l'enregistrement en base et sans bloquer la réponse :
  // une panne SMTP ne doit jamais faire perdre une inscription.
  const notify = (mails: Mail[]) => {
    for (const mail of mails) {
      if (mail.to === '') {
        console.warn(`[mail] aucun destinataire (définir MAIL_TO), e-mail non envoyé : « ${mail.subject} »`)
        continue
      }
      mailer
        .send(mail)
        .then((id) => console.log(`[mail] accepté « ${mail.subject} » → ${mail.to}${id ? ` (${id})` : ''}`))
        .catch((error: Error) => console.error(`[mail] échec « ${mail.subject} » : ${error.message}`))
    }
  }
  app.disable('x-powered-by')
  if (config.trustProxy) app.set('trust proxy', 1)

  app.use(helmet())
  app.use(cors({ origin: config.corsOrigins, methods: ['GET', 'POST'] }))
  app.use(express.json({ limit: '20kb' }))

  // Données personnelles : jamais de mise en cache.
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })

  const limiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 20,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ error: 'too_many_requests' })
    },
  })

  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })

  const validated = <T>(schema: ZodType<T>) => (req: Request, res: Response, next: NextFunction) => {
    const parsed = schema.safeParse(req.body)
    if (!parsed.success) {
      res.status(422).json({ error: 'validation_failed', fields: parsed.error.issues.map((i) => i.path.join('.')) })
      return
    }
    res.locals.data = parsed.data
    next()
  }

  app.post('/registrations', limiter, validated(registrationSchema), async (_req, res) => {
    const reference = await insertRegistration(pool, res.locals.data)
    res.status(201).json({ reference })
    notify(registrationMails(res.locals.data, reference, config.mailInbox, config.feeLabel))
  })

  app.post('/partner-requests', limiter, validated(partnerSchema), async (_req, res) => {
    await insertPartner(pool, res.locals.data)
    res.status(201).json({ ok: true })
    notify([partnerMail(res.locals.data, config.mailInbox)])
  })

  app.post('/contact-messages', limiter, validated(contactSchema), async (_req, res) => {
    await insertContact(pool, res.locals.data)
    res.status(201).json({ ok: true })
    notify([contactMail(res.locals.data, config.mailInbox)])
  })

  // Lecture seule, protégée par un jeton. Désactivée si ADMIN_TOKEN est vide.
  const admin = (req: Request, res: Response, next: NextFunction) => {
    const token = (req.get('authorization') ?? '').replace(/^Bearer /, '')
    if (config.adminToken === '' || !safeEqual(token, config.adminToken)) {
      res.status(401).json({ error: 'unauthorized' })
      return
    }
    next()
  }
  const tables = { registrations: 'registrations', 'partner-requests': 'partner_requests', 'contact-messages': 'contact_messages' }
  for (const [path, table] of Object.entries(tables)) {
    app.get(`/admin/${path}`, admin, async (_req, res) => {
      const { rows } = await pool.query(`SELECT * FROM ${table} ORDER BY id DESC LIMIT 1000`)
      res.json(rows)
    })
  }

  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' })
  })

  app.use((error: Error & { type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
      res.status(400).json({ error: 'bad_request' })
      return
    }
    console.error(error)
    res.status(500).json({ error: 'server_error' })
  })

  return app
}
