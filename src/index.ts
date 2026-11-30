import pg from 'pg'
import { ensureBootstrapAdmin } from './admin.ts'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { migrate } from './db.ts'

const config = loadConfig()
const pool = new pg.Pool({ connectionString: config.databaseUrl })
await migrate(pool)
await ensureBootstrapAdmin(pool, config)

createApp(pool, config).listen(config.port, () => {
  console.log(`API CONAGREC 1 sur le port ${config.port}`)
})
