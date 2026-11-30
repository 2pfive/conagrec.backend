import { z } from 'zod'
import { momoFields } from './payments.ts'

// Mêmes règles que src/utils/validators.ts côté site : le serveur revalide toujours.
const NAME = /^\p{L}[\p{L}\p{M}'’. -]*$/u
const PHONE = /^\+?[0-9\s().-]+$/

const text = (max: number) => z.string().trim().max(max)
const name = z.string().trim().min(2).max(80).regex(NAME)
const email = z.string().trim().max(160).regex(/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/).transform((v) => v.toLowerCase())
const phone = z.string().trim().max(30).regex(PHONE).refine((v) => {
  const digits = v.replace(/\D/g, '').length
  return digits >= 8 && digits <= 15
})
const consent = z.literal('true')

export const categories = [
  'pasteur', 'responsable', 'diacre', 'protocole', 'securite', 'assureur', 'expert', 'autorite', 'ong', 'autre',
] as const

export const partnershipTypes = ['stand', 'prise-de-parole', 'visibilite', 'soutien-institutionnel', 'autre'] as const

const registrationBase = {
  lastName: name,
  firstName: name,
  phone,
  email,
  organization: z.string().trim().min(1).max(160),
  role: z.string().trim().min(1).max(120),
  city: text(80).default('').refine((v) => v === '' || NAME.test(v)),
  category: z.enum(categories),
  notes: text(1000).default(''),
  consent,
}

/** Paiement manuel : le participant a déjà envoyé l'argent et saisit l'identifiant de transaction. */
export const registrationSchema = z.object({
  ...registrationBase,
  paymentReference: z.string().trim().min(6).max(60).regex(/^[\p{L}\p{N}._\- ]+$/u),
})

/** Paiement en ligne (YabetooPay) : opérateur et numéro Mobile Money à débiter. */
export const onlineRegistrationSchema = z.object({ ...registrationBase, ...momoFields })

export const partnerSchema = z.object({
  organization: z.string().trim().min(1).max(160),
  contactName: name,
  email,
  phone: phone.or(z.literal('')).default(''),
  partnershipType: z.enum(partnershipTypes),
  message: text(2000).default(''),
  consent,
})

export const contactSchema = z.object({
  name,
  email,
  // Facultatif sur le site : l'objet peut être vide.
  subject: text(160).default(''),
  message: z.string().trim().min(1).max(3000),
  consent,
})
