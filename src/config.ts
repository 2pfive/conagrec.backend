export interface SmtpConfig {
  host: string
  port: number
  user: string
  pass: string
  /** Expéditeur affiché, ex. « CONAGREC 1 <contact@conagrec.com> ». */
  from: string
}

export interface Config {
  port: number
  databaseUrl: string
  corsOrigins: string[]
  adminToken: string
  trustProxy: boolean
  /** null : envoi d'e-mails désactivé. */
  smtp: SmtpConfig | null
  /** Boîte qui reçoit les notifications (inscriptions, partenariats, contacts). */
  mailInbox: string
  feeLabel: string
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL ?? ''
  if (databaseUrl === '') throw new Error('DATABASE_URL est obligatoire.')
  const adminToken = env.ADMIN_TOKEN ?? ''
  if (adminToken !== '' && adminToken.length < 24) throw new Error('ADMIN_TOKEN doit faire au moins 24 caractères.')
  const smtp = loadSmtp(env)
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    adminToken,
    trustProxy: env.TRUST_PROXY === '1',
    smtp,
    mailInbox: env.MAIL_TO || smtp?.user || '',
    feeLabel: env.REGISTRATION_FEE_LABEL || '10.000 FCFA',
  }
}
