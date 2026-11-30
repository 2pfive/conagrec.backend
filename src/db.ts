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
  badge_token TEXT UNIQUE,
  validated_at TIMESTAMPTZ,
  validated_by INTEGER,
  rejected_at TIMESTAMPTZ,
  rejected_by INTEGER,
  rejection_reason TEXT NOT NULL DEFAULT '',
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
CREATE TABLE IF NOT EXISTS admins (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS admin_sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS admin_log (
  id SERIAL PRIMARY KEY,
  admin_id INTEGER NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  details TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`

export async function migrate(pool: Pool) {
  await pool.query(SCHEMA)
  // Colonnes ajoutées après la création des premières bases (paiement Mobile Money, validation par un admin).
  for (const column of [
    "payment_reference TEXT NOT NULL DEFAULT ''",
    'badge_token TEXT UNIQUE',
    'validated_at TIMESTAMPTZ',
    'validated_by INTEGER',
    'rejected_at TIMESTAMPTZ',
    'rejected_by INTEGER',
    "rejection_reason TEXT NOT NULL DEFAULT ''",
  ]) {
    await pool.query(`ALTER TABLE registrations ADD COLUMN IF NOT EXISTS ${column}`)
  }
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

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

export const REGISTRATION_STATUSES = ['pending', 'validated', 'rejected'] as const
export type RegistrationStatus = (typeof REGISTRATION_STATUSES)[number]

export interface RegistrationRow {
  id: number
  reference: string
  last_name: string
  first_name: string
  phone: string
  email: string
  organization: string
  role: string
  city: string
  category: string
  notes: string
  payment_reference: string
  status: RegistrationStatus
  badge_token: string | null
  validated_at: Date | null
  validated_by: number | null
  rejected_at: Date | null
  rejected_by: number | null
  rejection_reason: string
  created_at: Date
}

export interface AdminRow {
  id: number
  email: string
  name: string
  password_hash: string
  created_at: Date
}

export async function findAdminByEmail(pool: Pool, email: string): Promise<AdminRow | null> {
  const { rows } = await pool.query<AdminRow>('SELECT * FROM admins WHERE email = $1', [email])
  return rows[0] ?? null
}

export async function countAdmins(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ n: string | number }>('SELECT COUNT(*) AS n FROM admins')
  return Number(rows[0]?.n ?? 0)
}

export async function insertAdmin(pool: Pool, a: { email: string; name: string; passwordHash: string }): Promise<AdminRow> {
  const { rows } = await pool.query<AdminRow>(
    'INSERT INTO admins (email, name, password_hash) VALUES ($1,$2,$3) RETURNING *',
    [a.email, a.name, a.passwordHash],
  )
  return rows[0]!
}

export async function listAdmins(pool: Pool) {
  const { rows } = await pool.query<Pick<AdminRow, 'id' | 'email' | 'name' | 'created_at'>>(
    'SELECT id, email, name, created_at FROM admins ORDER BY id',
  )
  return rows
}

export const updateAdminPassword = (pool: Pool, id: number, passwordHash: string) =>
  pool.query('UPDATE admins SET password_hash = $1 WHERE id = $2', [passwordHash, id])

export const insertSession = (pool: Pool, tokenHash: string, adminId: number, expiresAt: Date) =>
  pool.query('INSERT INTO admin_sessions (token_hash, admin_id, expires_at) VALUES ($1,$2,$3)', [
    tokenHash, adminId, expiresAt.toISOString(),
  ])

export const removeSession = (pool: Pool, tokenHash: string) =>
  pool.query('DELETE FROM admin_sessions WHERE token_hash = $1', [tokenHash])

export const removeAdminSessions = (pool: Pool, adminId: number) =>
  pool.query('DELETE FROM admin_sessions WHERE admin_id = $1', [adminId])

export async function findSessionAdmin(pool: Pool, tokenHash: string): Promise<AdminRow | null> {
  const { rows } = await pool.query<{ admin_id: number; expires_at: Date }>(
    'SELECT admin_id, expires_at FROM admin_sessions WHERE token_hash = $1',
    [tokenHash],
  )
  const session = rows[0]
  if (!session) return null
  if (new Date(session.expires_at).getTime() <= Date.now()) {
    await removeSession(pool, tokenHash)
    return null
  }
  const admins = await pool.query<AdminRow>('SELECT * FROM admins WHERE id = $1', [session.admin_id])
  return admins.rows[0] ?? null
}

export const logAction = (pool: Pool, adminId: number, action: string, target = '', details = '') =>
  pool.query('INSERT INTO admin_log (admin_id, action, target, details) VALUES ($1,$2,$3,$4)', [
    adminId, action, target, details,
  ])

export async function listLog(pool: Pool) {
  const { rows } = await pool.query<{
    id: number
    admin_id: number
    action: string
    target: string
    details: string
    created_at: Date
  }>('SELECT * FROM admin_log ORDER BY id DESC LIMIT 300')
  return rows
}

export async function listRegistrations(pool: Pool, status?: RegistrationStatus): Promise<RegistrationRow[]> {
  const { rows } = status
    ? await pool.query<RegistrationRow>('SELECT * FROM registrations WHERE status = $1 ORDER BY id DESC LIMIT 5000', [status])
    : await pool.query<RegistrationRow>('SELECT * FROM registrations ORDER BY id DESC LIMIT 5000')
  return rows
}

export async function findRegistrationByBadge(pool: Pool, token: string): Promise<RegistrationRow | null> {
  const { rows } = await pool.query<RegistrationRow>(
    "SELECT * FROM registrations WHERE badge_token = $1 AND status = 'validated'",
    [token],
  )
  return rows[0] ?? null
}

/** Ne modifie qu'une inscription qui n'est pas déjà validée : deux admins ne la valident pas deux fois. */
export async function validateRegistration(pool: Pool, id: number, adminId: number, badgeToken: string) {
  const { rows } = await pool.query<RegistrationRow>(
    `UPDATE registrations
        SET status = 'validated', badge_token = $1, validated_at = $2, validated_by = $3,
            rejected_at = NULL, rejected_by = NULL, rejection_reason = ''
      WHERE id = $4 AND status <> 'validated'
      RETURNING *`,
    [badgeToken, new Date().toISOString(), adminId, id],
  )
  return rows[0] ?? null
}

/** Un refus annule aussi un badge déjà émis : son lien cesse de fonctionner. */
export async function rejectRegistration(pool: Pool, id: number, adminId: number, reason: string) {
  const { rows } = await pool.query<RegistrationRow>(
    `UPDATE registrations
        SET status = 'rejected', rejection_reason = $1, rejected_at = $2, rejected_by = $3,
            badge_token = NULL, validated_at = NULL, validated_by = NULL
      WHERE id = $4 AND status <> 'rejected'
      RETURNING *`,
    [reason, new Date().toISOString(), adminId, id],
  )
  return rows[0] ?? null
}

export async function findRegistration(pool: Pool, id: number): Promise<RegistrationRow | null> {
  const { rows } = await pool.query<RegistrationRow>('SELECT * FROM registrations WHERE id = $1', [id])
  return rows[0] ?? null
}

export async function listContacts(pool: Pool) {
  return (await pool.query('SELECT * FROM contact_messages ORDER BY id DESC LIMIT 2000')).rows
}

export async function listPartners(pool: Pool) {
  return (await pool.query('SELECT * FROM partner_requests ORDER BY id DESC LIMIT 2000')).rows
}
