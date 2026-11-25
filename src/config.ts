export interface Config {
  port: number
  databaseUrl: string
  corsOrigins: string[]
  adminToken: string
  trustProxy: boolean
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL ?? ''
  if (databaseUrl === '') throw new Error('DATABASE_URL est obligatoire.')
  const adminToken = env.ADMIN_TOKEN ?? ''
  if (adminToken !== '' && adminToken.length < 24) throw new Error('ADMIN_TOKEN doit faire au moins 24 caractères.')
  return {
    port: Number(env.PORT ?? 3000),
    databaseUrl,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((o) => o.trim()).filter(Boolean),
    adminToken,
    trustProxy: env.TRUST_PROXY === '1',
  }
}
