// Serveur de développement SANS PostgreSQL : base simulée en mémoire (pg-mem).
// Les données disparaissent à l'arrêt. Ne jamais utiliser en production.
//
// Même configuration que src/index.ts (variables d'environnement, via loadConfig) ;
// seules des valeurs par défaut de développement local s'appliquent quand une
// variable n'est pas définie. DATABASE_URL est ignorée : la base est en mémoire.
import { newDb } from 'pg-mem'
import { ensureBootstrapAdmin } from './admin.ts'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { migrate } from './db.ts'

const config = loadConfig({
  CORS_ORIGINS: 'http://localhost:5173,http://localhost:5174',
  SITE_URL: 'http://localhost:5174',
  // Compte de développement local uniquement (base en mémoire, effacée à l'arrêt).
  ADMIN_EMAIL: 'admin@conagrec.local',
  ADMIN_NAME: 'Admin local',
  ADMIN_PASSWORD: 'admin-local-dev',
  ...process.env,
  DATABASE_URL: 'memory',
})

const { Pool } = newDb().adapters.createPg()
const pool = new Pool()
await migrate(pool)
await ensureBootstrapAdmin(pool, config)

createApp(pool, config).listen(config.port, () => {
  console.log(`API CONAGREC 1 (base en mémoire) sur http://localhost:${config.port}`)
  console.log(`CORS autorisé pour : ${config.corsOrigins.join(', ') || '(aucune origine)'}`)
})
