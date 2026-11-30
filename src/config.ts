export interface SmtpConfig {
  host: string
  port: number
  user: string
  pass: string
  /** Expéditeur affiché, ex. « CONAGREC 1 <contact@conagrec.com> ». */
  from: string
}

export interface BrevoConfig {
  apiKey: string
  fromName: string
  fromEmail: string
}

export interface YabetooConfig {
  /** sk_test_… (sandbox) ou sk_live_… (production) : l'environnement est déduit du préfixe. */
  secretKey: string
  /** Secret de signature des webhooks (tableau de bord YabetooPay, Développeurs > Webhooks). Vide : webhooks refusés. */
  webhookSecret: string
}

export interface Config {
  port: number
  databaseUrl: string
  corsOrigins: string[]
  trustProxy: boolean
  /** URL publique du site, sans slash final : liens des badges et de l'administration dans les e-mails. */
  siteUrl: string
  /** Premier compte administrateur, créé au démarrage si aucun n'existe encore. */
  bootstrapAdmin: { email: string; name: string; password: string } | null
  /** Envoi par l'API HTTPS de Brevo (prioritaire sur le SMTP quand BREVO_API_KEY est défini). */
  brevo: BrevoConfig | null
  /** null : pas d'envoi SMTP. */
  smtp: SmtpConfig | null
  /** Boîte qui reçoit les notifications (inscriptions, partenariats, contacts). */
  mailInbox: string
  feeLabel: string
  /** Montant de l'inscription en FCFA (XAF), envoyé tel quel à YabetooPay. */
  feeAmount: number
  /** Paiement en ligne Mobile Money ; null : paiement manuel (identifiant de transaction saisi). */
  yabetoo: YabetooConfig | null
}

function loadSmtp(env: NodeJS.ProcessEnv): SmtpConfig | null {
  const host = env.SMTP_HOST ?? ''
  if (host === '') return null
  const user = env.SMTP_USER ?? ''
  const pass = env.SMTP_PASS ?? ''
  if (user === '' || pass === '') throw new Error('SMTP_HOST est défini : SMTP_USER et SMTP_PASS sont obligatoires.')
  return {
    host,
    port: Number(env.SMTP_PORT ?? 465),
    user,
    pass,
    from: env.MAIL_FROM || `CONAGREC 1 <${user}>`,
  }
}

function loadBrevo(env: NodeJS.ProcessEnv): BrevoConfig | null {
  const apiKey = env.BREVO_API_KEY ?? ''
  if (apiKey === '') return null
  const fromEmail = env.MAIL_FROM_EMAIL ?? ''
  if (fromEmail === '') throw new Error("BREVO_API_KEY est défini : MAIL_FROM_EMAIL (adresse d'expédition) est obligatoire.")
  return { apiKey, fromEmail, fromName: env.MAIL_FROM_NAME || 'CONAGREC 1' }
}

function loadYabetoo(env: NodeJS.ProcessEnv): YabetooConfig | null {
  const secretKey = env.YABETOO_SECRET_KEY ?? ''
  if (secretKey === '') return null
  if (!/^sk_(test|live)_/.test(secretKey)) throw new Error('YABETOO_SECRET_KEY doit commencer par sk_test_ ou sk_live_.')
  return { secretKey, webhookSecret: env.YABETOO_WEBHOOK_SECRET ?? '' }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL ?? ''
  if (databaseUrl === '') throw new Error('DATABASE_URL est obligatoire.')
  const adminEmail = (env.ADMIN_EMAIL ?? '').trim().toLowerCase()
  const adminPassword = env.ADMIN_PASSWORD ?? ''
  if (adminEmail !== '' && adminPassword.length < 12) {
    throw new Error('ADMIN_EMAIL est défini : ADMIN_PASSWORD doit faire au moins 12 caractères.')
  }
  const brevo = loadBrevo(env)
  const smtp = brevo ? null : loadSmtp(env)
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    trustProxy: env.TRUST_PROXY === '1',
    siteUrl: (env.SITE_URL ?? '').replace(/\/+$/, ''),
    bootstrapAdmin: adminEmail ? { email: adminEmail, name: env.ADMIN_NAME || 'Administrateur', password: adminPassword } : null,
    brevo,
    smtp,
    mailInbox: env.MAIL_TO || brevo?.fromEmail || smtp?.user || '',
    feeLabel: env.REGISTRATION_FEE_LABEL || '10.000 FCFA',
    feeAmount: Number(env.REGISTRATION_FEE_AMOUNT || 10000),
    yabetoo: loadYabetoo(env),
  }
}
