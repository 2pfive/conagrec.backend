// Serveur de développement SANS PostgreSQL : base simulée en mémoire (pg-mem).
// Les données disparaissent à l'arrêt. Ne jamais utiliser en production.
import { newDb } from 'pg-mem'
import { createApp } from './app.ts'
import { migrate } from './db.ts'

const { Pool } = newDb().adapters.createPg()
const pool = new Pool()
await migrate(pool)

const port = Number(process.env.PORT ?? 3000)
createApp(pool, {
  port,
  databaseUrl: 'memory',
  corsOrigins: ['http://localhost:5173', 'http://localhost:5174'],
  adminToken: process.env.ADMIN_TOKEN ?? 'dev-admin-token-0123456789abcdef',
  trustProxy: false,
}).listen(port, () => {
  console.log(`API CONAGREC 1 (base en mémoire) sur http://localhost:${port}`)
})
