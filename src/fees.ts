import type { Pool } from 'pg'
import type { Config } from './config.ts'
import { getSetting, setSetting } from './db.ts'

/** Bornes de sécurité du montant du ticket (FCFA) : évite une faute de frappe à 0 ou 1 000 000. */
export const MIN_FEE = 100
export const MAX_FEE = 500_000

/** 10000 → « 10.000 FCFA » (séparateur des milliers en point, comme sur le site). */
export const formatFee = (amount: number) => `${String(Math.round(amount)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} FCFA`

/**
 * Montant du ticket en vigueur : réglé dans l'administration (table settings),
 * sinon REGISTRATION_FEE_AMOUNT. Chaque inscription garde le montant du jour où elle a été faite.
 */
export async function currentFee(pool: Pool, config: Config): Promise<number> {
  const stored = Number(await getSetting(pool, 'fee_amount'))
  return Number.isInteger(stored) && stored >= MIN_FEE ? stored : config.feeAmount
}

export const saveFee = (pool: Pool, amount: number) => setSetting(pool, 'fee_amount', String(amount))

/** Montant dû par une inscription (0 pour les inscriptions antérieures à ce réglage : montant par défaut). */
export const feeOf = (r: { fee_amount: number | null }, config: Config) => (r.fee_amount && r.fee_amount > 0 ? r.fee_amount : config.feeAmount)
