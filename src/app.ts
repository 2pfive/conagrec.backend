import cors from 'cors'
import express, { type NextFunction, type Request, type Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import helmet from 'helmet'
import type { Pool } from 'pg'
import type { ZodType } from 'zod'
import { registerAdminRoutes } from './admin.ts'
import type { Config } from './config.ts'
import { findRegistrationByReference, insertContact, insertOnlineRegistration, insertPartner, insertRegistration } from './db.ts'
import { newToken } from './auth.ts'
import { createPayments } from './payments.ts'
import { currentFee, formatFee } from './fees.ts'
import { createYabetooGateway, type PaymentGateway } from './yabetoo.ts'
import { contactMail, createMailer, partnerMail, registrationMails, type Mail, type Mailer } from './mailer.ts'
import { contactSchema, onlineRegistrationSchema, partnerSchema, registrationSchema } from './schemas.ts'

/** Sans clé YabetooPay, une passerelle qui refuse tout appel (le paiement en ligne est alors désactivé). */
const noGateway: PaymentGateway = {
  createIntent: () => Promise.reject(new Error('YabetooPay non configuré')),
  confirmIntent: () => Promise.reject(new Error('YabetooPay non configuré')),
  getIntent: () => Promise.reject(new Error('YabetooPay non configuré')),
}

export function createApp(
  pool: Pool,
  config: Config,
  mailer: Mailer = createMailer(config),
  gateway: PaymentGateway = config.yabetoo ? createYabetooGateway(config.yabetoo) : noGateway,
) {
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
  // Le corps brut est conservé : la signature des webhooks YabetooPay se calcule dessus.
  app.use(
    express.json({
      limit: '20kb',
      verify: (req, _res, buf) => {
        ;(req as Request & { rawBody?: Buffer }).rawBody = Buffer.from(buf)
      },
    }),
  )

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

  const payments = createPayments({ pool, config, gateway, notify })
  payments.register(app)

  if (config.yabetoo) {
    // Paiement en ligne : l'inscription est créée, puis la demande de paiement part sur le téléphone.
    // Le badge est envoyé automatiquement dès que YabetooPay confirme le paiement.
    app.post('/registrations', limiter, validated(onlineRegistrationSchema), async (_req, res) => {
      const data = res.locals.data
      const token = newToken()
      const reference = await insertOnlineRegistration(pool, data, {
        token,
        operator: data.momoOperator,
        msisdn: data.momoNumber,
        feeAmount: await currentFee(pool, config),
      })
      res.status(201).json({ reference, paymentToken: token })
      const created = await findRegistrationByReference(pool, reference)
      if (created) payments.startInBackground(created)
    })
  } else {
    // Paiement manuel : identifiant de transaction saisi, vérifié puis validé par un administrateur.
    app.post('/registrations', limiter, validated(registrationSchema), async (_req, res) => {
      const fee = await currentFee(pool, config)
      const reference = await insertRegistration(pool, res.locals.data, fee)
      res.status(201).json({ reference })
      notify(registrationMails(res.locals.data, reference, config.mailInbox, formatFee(fee), config.siteUrl))
    })
  }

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

  registerAdminRoutes(app, { pool, config, notify })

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
