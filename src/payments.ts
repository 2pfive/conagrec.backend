import type { Express, Request, Response } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Pool } from 'pg'
import { z } from 'zod'
import { newToken } from './auth.ts'
import { currentFee, feeOf, formatFee } from './fees.ts'
import type { Config } from './config.ts'
import {
  findRegistrationByIntent,
  findRegistrationByPaymentToken,
  logAction,
  markPaidAndValidate,
  markPaymentFailed,
  restartPayment,
  setPaymentIntent,
  type RegistrationRow,
} from './db.ts'
import { onlinePaymentMail, validationMail, type Mail } from './mailer.ts'
import { guessOperator, toCongoMsisdn, verifyWebhookSignature, type IntentState, type PaymentGateway } from './yabetoo.ts'

/** Identifiant « administrateur » des actions automatiques dans le journal. */
export const SYSTEM_ADMIN_ID = 0

/** Au-delà, un paiement resté « en cours » sans réponse de l'opérateur est considéré comme échoué. */
const PAYMENT_TIMEOUT_MS = 4 * 60 * 1000

export const momoFields = {
  momoOperator: z.enum(['mtn', 'airtel']),
  momoNumber: z
    .string()
    .trim()
    .max(30)
    .transform((v, ctx) => {
      const msisdn = toCongoMsisdn(v)
      if (!msisdn) ctx.addIssue({ code: 'custom', message: 'Numéro Mobile Money du Congo invalide' })
      return msisdn ?? ''
    }),
}
const retrySchema = z.object(momoFields)

const FAILURE_LABELS: Record<string, string> = {
  APPROVAL_REJECTED: 'Paiement refusé sur le téléphone.',
  EXPIRED: "Le paiement n'a pas été validé à temps sur le téléphone.",
  TIMEOUT: "Le paiement n'a pas été validé à temps sur le téléphone.",
  LOW_BALANCE: 'Solde Mobile Money insuffisant.',
  LOW_BALANCE_OR_PAYEE_LIMIT_REACHED_OR_NOT_ALLOWED: 'Solde insuffisant ou plafond atteint.',
  PAYEE_NOT_FOUND: 'Numéro Mobile Money introuvable chez cet opérateur.',
  NOT_ALLOWED: "Ce compte Mobile Money n'est pas autorisé à payer.",
}

export const describeFailure = (raw: string | null) =>
  (raw && FAILURE_LABELS[raw.toUpperCase()]) || raw || "Le paiement n'a pas abouti."

export function createPayments({
  pool,
  config,
  gateway,
  notify,
}: {
  pool: Pool
  config: Config
  gateway: PaymentGateway
  notify: (mails: Mail[]) => void
}) {
  const badgeUrl = (token: string) => `${config.siteUrl}/badge/${token}`

  /** Applique le résultat d'un paiement, d'où qu'il vienne (confirmation, interrogation, webhook). */
  async function applyState(r: RegistrationRow, state: IntentState, intentId: string) {
    if (state.outcome === 'processing') return
    if (state.outcome === 'failed') {
      await markPaymentFailed(pool, r.id, describeFailure(state.failureMessage ?? state.rawStatus))
      return
    }
    // Montant et devise revérifiés : on ne valide jamais un paiement inférieur aux frais.
    if ((state.amount !== null && state.amount < feeOf(r, config)) || (state.currency !== null && state.currency !== 'xaf')) {
      console.error(`[paiement] montant inattendu pour ${r.reference} : ${state.amount} ${state.currency}`)
      await markPaymentFailed(pool, r.id, 'Montant reçu incorrect : contactez l’organisation.')
      return
    }
    const paid = await markPaidAndValidate(pool, r.id, state.transactionId ?? intentId, newToken())
    if (!paid) return // déjà traité par un autre canal
    await logAction(pool, SYSTEM_ADMIN_ID, 'payment_succeeded', paid.reference, state.transactionId ?? intentId)
    const link = config.siteUrl && paid.badge_token ? badgeUrl(paid.badge_token) : null
    // La notification à l'organisation dit si le badge est vraiment parti (et en donne le lien).
    const mails: Mail[] = [onlinePaymentMail(paid, config.mailInbox, formatFee(feeOf(paid, config)), link)]
    if (link) mails.push(validationMail(paid, link, config.mailInbox))
    else console.error('[paiement] SITE_URL manquant : badge non envoyé pour', paid.reference)
    notify(mails)
  }

  /** Crée l'intention de paiement puis la confirme : le participant reçoit la demande sur son téléphone. */
  async function start(r: RegistrationRow) {
    let intent: { id: string; clientSecret: string }
    try {
      intent = await gateway.createIntent({
        amount: feeOf(r, config),
        description: `Inscription CONAGREC 1 — ${r.reference}`,
        reference: r.reference,
      })
      await setPaymentIntent(pool, r.id, intent.id)
    } catch (error) {
      console.error(`[paiement] création impossible pour ${r.reference} : ${(error as Error).message}`)
      await markPaymentFailed(pool, r.id, 'Le paiement n’a pas pu être lancé. Réessayez dans un instant.')
      return
    }
    try {
      const state = await gateway.confirmIntent({
        id: intent.id,
        clientSecret: intent.clientSecret,
        firstName: r.first_name,
        lastName: r.last_name,
        email: r.email,
        msisdn: r.payment_msisdn,
        operator: r.payment_operator as 'mtn' | 'airtel',
      })
      await applyState(r, state, intent.id)
    } catch (error) {
      // Délai ou coupure réseau : le paiement peut encore aboutir ; le statut sera relu (suivi, webhook).
      console.warn(`[paiement] confirmation sans réponse pour ${r.reference} : ${(error as Error).message}`)
    }
  }

  /** Lancé sans bloquer la requête : la validation sur le téléphone peut prendre jusqu'à 90 s. */
  const startInBackground = (r: RegistrationRow) => {
    start(r).catch((error: Error) => console.error(`[paiement] ${r.reference} : ${error.message}`))
  }

  /** Relit le statut chez YabetooPay pour un paiement resté « en cours ». */
  async function refresh(r: RegistrationRow): Promise<RegistrationRow> {
    if (r.payment_status !== 'processing') return r
    const startedAt = r.payment_started_at ? new Date(r.payment_started_at).getTime() : 0
    if (r.payment_intent_id) {
      try {
        await applyState(r, await gateway.getIntent(r.payment_intent_id), r.payment_intent_id)
      } catch (error) {
        console.warn(`[paiement] statut illisible pour ${r.reference} : ${(error as Error).message}`)
      }
    }
    const current = (await findRegistrationByPaymentToken(pool, r.payment_token!)) ?? r
    if (current.payment_status === 'processing' && Date.now() - startedAt > PAYMENT_TIMEOUT_MS) {
      await markPaymentFailed(pool, r.id, "Le paiement n'a pas été validé à temps sur le téléphone.")
      return (await findRegistrationByPaymentToken(pool, r.payment_token!)) ?? current
    }
    return current
  }

  function publicStatus(r: RegistrationRow) {
    return {
      reference: r.reference,
      amount: feeOf(r, config),
      feeLabel: formatFee(feeOf(r, config)),
      status: r.payment_status === 'none' ? 'processing' : r.payment_status,
      operator: r.payment_operator,
      msisdn: r.payment_msisdn,
      failure: r.payment_status === 'failed' ? r.payment_failure : null,
      badgeUrl: r.payment_status === 'succeeded' && r.badge_token && config.siteUrl ? badgeUrl(r.badge_token) : null,
    }
  }

  function register(app: Express) {
    const statusLimiter = rateLimit({
      windowMs: 10 * 60 * 1000,
      limit: 300,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, res) => {
        res.status(429).json({ error: 'too_many_requests' })
      },
    })
    const retryLimiter = rateLimit({
      windowMs: 10 * 60 * 1000,
      limit: 10,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      handler: (_req, res) => {
        res.status(429).json({ error: 'too_many_requests' })
      },
    })

    const findByToken = async (req: Request, res: Response) => {
      const token = String(req.params.token)
      const r = /^[A-Za-z0-9_-]{20,100}$/.test(token) ? await findRegistrationByPaymentToken(pool, token) : null
      if (!r) res.status(404).json({ error: 'not_found' })
      return r
    }

    /** Suivi du paiement par la page de confirmation (jeton connu du seul navigateur qui a payé). */
    app.get('/payments/:token', statusLimiter, async (req, res) => {
      const r = await findByToken(req, res)
      if (!r) return
      res.json(publicStatus(await refresh(r)))
    })

    /** Nouvel essai après un échec, éventuellement avec un autre numéro ou opérateur. */
    app.post('/payments/:token/retry', retryLimiter, async (req, res) => {
      const r = await findByToken(req, res)
      if (!r) return
      const parsed = retrySchema.safeParse(req.body)
      if (!parsed.success) {
        res.status(422).json({ error: 'validation_failed', fields: parsed.error.issues.map((i) => i.path.join('.')) })
        return
      }
      const restarted = await restartPayment(pool, r.id, parsed.data.momoOperator, parsed.data.momoNumber)
      if (!restarted) {
        res.status(409).json({ error: 'payment_not_retryable', ...publicStatus(r) })
        return
      }
      startInBackground(restarted)
      res.json(publicStatus(restarted))
    })

    /**
     * Webhook YabetooPay. La signature est vérifiée sur le corps brut ; le statut est ensuite relu
     * auprès de l'API (on ne se fie jamais au seul contenu de la notification).
     */
    app.post('/webhooks/yabetoo', async (req, res) => {
      const secret = config.yabetoo?.webhookSecret ?? ''
      if (!secret) {
        res.status(503).json({ error: 'webhook_not_configured' })
        return
      }
      const raw = (req as Request & { rawBody?: Buffer }).rawBody ?? Buffer.from('')
      const ok = verifyWebhookSignature(
        raw,
        req.get('x-yabetoo-webhook-signature') ?? '',
        req.get('x-yabetoo-webhook-timestamp') ?? '',
        secret,
      )
      if (!ok) {
        console.warn('[webhook] signature invalide, notification ignorée')
        res.status(401).json({ error: 'invalid_signature' })
        return
      }
      const event = req.body as { type?: string; data?: Record<string, unknown> }
      const data = event.data ?? {}
      const intentId = [data.intentId, data.paymentIntentId, data.payment_intent_id, data.id].find(
        (v): v is string => typeof v === 'string' && v.startsWith('pi_'),
      )
      console.log(`[webhook] ${event.type ?? 'inconnu'}${intentId ? ` ${intentId}` : ''}`)
      if (intentId) {
        const r = await findRegistrationByIntent(pool, intentId)
        if (r) await applyState(r, await gateway.getIntent(intentId), intentId)
      }
      res.json({ received: true })
    })

    /** Configuration publique du paiement : mode et montant en vigueur (affichés par le site). */
    app.get('/payments-config', async (_req, res) => {
      const amount = await currentFee(pool, config)
      res.json({ online: config.yabetoo !== null, amount, feeLabel: formatFee(amount) })
    })
  }

  return { register, startInBackground, guessOperator }
}
