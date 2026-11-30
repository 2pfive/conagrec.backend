import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>

export const MIN_PASSWORD_LENGTH = 12
export const SESSION_HOURS = 12

/** Hachage scrypt (crypto de Node, sans dépendance) : « scrypt$<sel>$<empreinte> » en base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt, 64)
  return `scrypt$${salt.toString('base64url')}$${hash.toString('base64url')}`
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, salt, hash] = stored.split('$')
  if (scheme !== 'scrypt' || !salt || !hash) return false
  const expected = Buffer.from(hash, 'base64url')
  const actual = await scrypt(password, Buffer.from(salt, 'base64url'), expected.length)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/** Empreinte factice : vérifiée quand l'e-mail est inconnu, pour ne pas révéler son existence par le temps de réponse. */
export const DUMMY_HASH = `scrypt$${'A'.repeat(22)}$${'A'.repeat(86)}`

/** Jeton aléatoire (sessions admin, liens de badge). Pour les sessions, seule l'empreinte SHA-256 est stockée. */
export const newToken = () => randomBytes(32).toString('base64url')
export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
