import { createHmac, timingSafeEqual } from 'node:crypto'
import type { YabetooConfig } from './config.ts'

/**
 * Client minimal de l'API « payment intents » de YabetooPay (Mobile Money MTN / Airtel, Congo).
 * Documentation : https://docs.yabetoopay.com/fr/api-reference/payment-intent/create
 * Appels HTTP directs (pas de SDK) : le nom du paquet npm officiel n'est pas cohérent dans la documentation.
 */

export type Operator = 'mtn' | 'airtel'
export type IntentOutcome = 'succeeded' | 'failed' | 'processing'

export interface IntentState {
  outcome: IntentOutcome
  /** Statut brut renvoyé par YabetooPay, conservé pour le diagnostic. */
  rawStatus: string
  amount: number | null
  currency: string | null
  /** Identifiant de la transaction chez l'opérateur, quand il est connu. */
  transactionId: string | null
  failureMessage: string | null
}

export interface PaymentGateway {
  createIntent(input: { amount: number; description: string; reference: string }): Promise<{ id: string; clientSecret: string }>
  confirmIntent(input: {
    id: string
    clientSecret: string
    firstName: string
    lastName: string
    email: string
    msisdn: string
    operator: Operator
  }): Promise<IntentState>
  getIntent(id: string): Promise<IntentState>
}

export class GatewayError extends Error {}

const SUCCEEDED = new Set(['succeeded', 'success', 'successful', 'completed', 'paid'])
const FAILED = new Set(['failed', 'expired', 'canceled', 'cancelled', 'rejected'])

/** Les statuts varient selon les pages de la documentation : on les ramène à trois issues. */
export function toState(body: Record<string, unknown>): IntentState {
  const rawStatus = String(body.status ?? '').toLowerCase()
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null)
  return {
    outcome: SUCCEEDED.has(rawStatus) ? 'succeeded' : FAILED.has(rawStatus) ? 'failed' : 'processing',
    rawStatus,
    amount: typeof body.amount === 'number' ? body.amount : body.amount ? Number(body.amount) : null,
    currency: str(body.currency)?.toLowerCase() ?? null,
    transactionId: str(body.financialTransactionId) ?? str(body.transactionId) ?? null,
    failureMessage: str(body.failureMessage) ?? str(body.failureCode) ?? null,
  }
}

export function createYabetooGateway(config: YabetooConfig, fetchImpl: typeof fetch = fetch): PaymentGateway {
  const base = config.secretKey.startsWith('sk_live_') ? 'https://pay.api.yabetoopay.com' : 'https://pay.sandbox.yabetoopay.com'

  async function call(method: 'GET' | 'POST', path: string, body?: unknown, timeoutMs = 20_000) {
    const response = await fetchImpl(`${base}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.secretKey}`,
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await response.text()
    let data: Record<string, unknown> = {}
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    } catch {
      // Réponse non JSON (ex. « Unauthorized ») : traitée comme une erreur ci-dessous.
    }
    if (!response.ok) throw new GatewayError(`YabetooPay ${method} ${path} → ${response.status} ${text.slice(0, 300)}`)
    return data
  }

  return {
    async createIntent({ amount, description, reference }) {
      const data = await call('POST', '/v1/payment-intents', {
        amount,
        currency: 'xaf',
        description,
        metadata: { reference },
      })
      const id = typeof data.id === 'string' ? data.id : ''
      const clientSecret = typeof data.clientSecret === 'string' ? data.clientSecret : ''
      if (!id || !clientSecret) throw new GatewayError('YabetooPay : réponse de création sans id ou clientSecret.')
      return { id, clientSecret }
    },

    async confirmIntent({ id, clientSecret, firstName, lastName, email, msisdn, operator }) {
      // La confirmation attend que le client valide sur son téléphone (environ 90 s maximum).
      const data = await call(
        'POST',
        `/v1/payment-intents/${encodeURIComponent(id)}/confirm`,
        {
          client_secret: clientSecret,
          first_name: firstName,
          last_name: lastName,
          receipt_email: email,
          payment_method_data: { type: 'momo', momo: { country: 'cg', msisdn, operator_name: operator } },
        },
        150_000,
      )
      return toState(data)
    },

    async getIntent(id) {
      return toState(await call('GET', `/v1/payment-intents/${encodeURIComponent(id)}`))
    },
  }
}

/**
 * Vérifie la signature d'un webhook : HMAC-SHA256 de « {timestamp}.{corps brut} » avec le secret.
 * L'en-tête peut valoir « t=…,v1=… » ou « v1=… » (les deux formes figurent dans la documentation).
 */
export function verifyWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string,
  timestampHeader: string,
  secret: string,
  now = Date.now(),
  toleranceSeconds = 600,
): boolean {
  const parts = Object.fromEntries(
    signatureHeader.split(',').map((part) => {
      const [key, ...rest] = part.trim().split('=')
      return [key ?? '', rest.join('=')]
    }),
  )
  const timestamp = parts.t || timestampHeader
  const provided = parts.v1 || (signatureHeader.includes('=') ? '' : signatureHeader.trim())
  if (!timestamp || !provided || !/^\d+$/.test(timestamp)) return false
  if (Math.abs(now / 1000 - Number(timestamp)) > toleranceSeconds) return false

  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex')
  const a = Buffer.from(expected, 'hex')
  const b = Buffer.from(provided, 'hex')
  return a.length === b.length && timingSafeEqual(a, b)
}

/** « 06 687 33 20 », « 242066873320 », « +242 06… » → « +242066873320 ». Null si ce n'est pas un numéro du Congo. */
export function toCongoMsisdn(input: string): string | null {
  let digits = input.replace(/\D/g, '')
  if (digits.startsWith('00')) digits = digits.slice(2)
  if (digits.startsWith('242')) digits = digits.slice(3)
  if (digits.length === 8) digits = `0${digits}`
  return /^0\d{8}$/.test(digits) ? `+242${digits}` : null
}

/** Opérateur probable d'après le préfixe : 06 = MTN, 05 et 04 = Airtel. */
export function guessOperator(msisdn: string): Operator | null {
  const local = msisdn.replace(/^\+242/, '')
  if (local.startsWith('06')) return 'mtn'
  if (local.startsWith('05') || local.startsWith('04')) return 'airtel'
  return null
}
