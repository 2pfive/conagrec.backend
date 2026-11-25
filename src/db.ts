import { randomInt } from 'node:crypto'
import type { Pool } from 'pg'

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS registrations (
  id SERIAL PRIMARY KEY,
  reference TEXT NOT NULL UNIQUE,
  last_name TEXT NOT NULL,
  first_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  email TEXT NOT NULL,
  organization TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  payment_reference TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS partner_requests (
  id SERIAL PRIMARY KEY,
  organization TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT NOT NULL DEFAULT '',
  partnership_type TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS contact_messages (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`

export async function migrate(pool: Pool) {
  await pool.query(SCHEMA)
  // Bases créées avant l'ajout du paiement Mobile Money.
  await pool.query("ALTER TABLE registrations ADD COLUMN IF NOT EXISTS payment_reference TEXT NOT NULL DEFAULT ''")
}

// Alphabet sans caractères ambigus (0/O, 1/I).
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'

function newReference(): string {
  let code = ''
  for (let i = 0; i < 6; i++) code += ALPHABET[randomInt(ALPHABET.length)]
  return `CONAGREC-${code}`
}

/** Insère une inscription et renvoie sa référence (générée ici, jamais par le navigateur). */
export async function insertRegistration(pool: Pool, r: Record<string, string>): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const reference = newReference()
    try {
      await pool.query(
        `INSERT INTO registrations (reference, last_name, first_name, phone, email, organization, role, city, category, notes, payment_reference)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [reference, r.lastName, r.firstName, r.phone, r.email, r.organization, r.role, r.city, r.category, r.notes, r.paymentReference],
      )
      return reference
    } catch (error) {
      if ((error as { code?: string }).code !== '23505') throw error // 23505 = référence déjà prise
    }
  }
  throw new Error('Impossible de générer une référence unique.')
}

export const insertPartner = (pool: Pool, p: Record<string, string>) =>
  pool.query(
    `INSERT INTO partner_requests (organization, contact_name, email, phone, partnership_type, message)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [p.organization, p.contactName, p.email, p.phone, p.partnershipType, p.message],
  )

export const insertContact = (pool: Pool, c: Record<string, string>) =>
  pool.query(`INSERT INTO contact_messages (name, email, subject, message) VALUES ($1,$2,$3,$4)`, [
    c.name, c.email, c.subject, c.message,
  ])
