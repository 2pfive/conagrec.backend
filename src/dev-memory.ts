// Serveur de développement SANS PostgreSQL : base simulée en mémoire (pg-mem).
// Les données disparaissent à l'arrêt. Ne jamais utiliser en production.
//
// Même configuration que src/index.ts (variables d'environnement, via loadConfig) ;
// seules des valeurs par défaut de développement local s'appliquent quand une
// variable n'est pas définie. DATABASE_URL est ignorée : la base est en mémoire.
//
// Paiement : avec YABETOO_SECRET_KEY (sk_test_…), le vrai sandbox YabetooPay est utilisé.
// Sans clé, un faux YabetooPay local simule le paiement Mobile Money (FAKE_PAYMENTS=0 pour le désactiver) :
// numéro finissant par 4 → solde insuffisant, par 5 → refusé, sinon réussi après 6 secondes.
import { newDb } from 'pg-mem'
import { ensureBootstrapAdmin } from './admin.ts'
import { createApp } from './app.ts'
import { loadConfig } from './config.ts'
import { migrate } from './db.ts'
import type { IntentState, PaymentGateway } from './yabetoo.ts'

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

let fakeGateway: PaymentGateway | undefined
if (!config.yabetoo && process.env.FAKE_PAYMENTS !== '0') {
  config.yabetoo = { secretKey: 'sk_test_simulation_locale', webhookSecret: '' }
  const intents = new Map<string, IntentState>()
  let n = 0
  fakeGateway = {
    async createIntent() {
      n++
      return { id: `pi_local_${n}`, clientSecret: `secret_${n}` }
    },
    async confirmIntent({ id, msisdn }) {
      intents.set(id, { outcome: 'processing', rawStatus: 'processing', amount: 10000, currency: 'xaf', transactionId: null, failureMessage: null })
      await new Promise((r) => setTimeout(r, 6000)) // le temps de « valider sur le téléphone »
      const last = msisdn.at(-1)
      const state: IntentState =
        last === '4'
          ? { outcome: 'failed', rawStatus: 'failed', amount: 10000, currency: 'xaf', transactionId: null, failureMessage: 'LOW_BALANCE' }
          : last === '5'
            ? { outcome: 'failed', rawStatus: 'failed', amount: 10000, currency: 'xaf', transactionId: null, failureMessage: 'APPROVAL_REJECTED' }
            : { outcome: 'succeeded', rawStatus: 'succeeded', amount: 10000, currency: 'xaf', transactionId: `LOCAL-TX-${n}`, failureMessage: null }
      intents.set(id, state)
      return state
    },
    async getIntent(id) {
      const state = intents.get(id)
      if (!state) throw new Error('intention inconnue')
      return state
    },
  }
  console.log('[paiement] YabetooPay SIMULÉ (aucune clé) : aucun vrai paiement ne sera effectué.')
}

const { Pool } = newDb().adapters.createPg()
const pool = new Pool()
await migrate(pool)
await ensureBootstrapAdmin(pool, config)

createApp(pool, config, undefined, fakeGateway).listen(config.port, () => {
  console.log(`API CONAGREC 1 (base en mémoire) sur http://localhost:${config.port}`)
  console.log(`CORS autorisé pour : ${config.corsOrigins.join(', ') || '(aucune origine)'}`)
})
