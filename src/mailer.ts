import nodemailer from 'nodemailer'
import type { BrevoConfig, Config, SmtpConfig } from './config.ts'

export interface Mail {
  to: string
  subject: string
  text: string
  replyTo?: string
}

export interface Mailer {
  /** Renvoie l'identifiant du message chez le fournisseur, quand il est connu. */
  send(mail: Mail): Promise<string | void>
}

/** Choisit le mode d'envoi : Brevo (API HTTPS), sinon SMTP, sinon aucun (e-mails journalisés). */
export function createMailer(config: Pick<Config, 'brevo' | 'smtp'>): Mailer {
  if (config.brevo) return createBrevoMailer(config.brevo)
  if (config.smtp) return createSmtpMailer(config.smtp)
  return {
    async send(mail) {
      console.warn(`[mail] envoi non configuré (BREVO_API_KEY ou SMTP_HOST), e-mail non envoyé : « ${mail.subject} »`)
    },
  }
}

/**
 * Envoi par l'API transactionnelle de Brevo, en HTTPS (port 443). Sert quand l'hébergeur
 * bloque les ports SMTP sortants, comme l'offre gratuite de Render.
 */
export function createBrevoMailer(brevo: BrevoConfig, fetchImpl: typeof fetch = fetch): Mailer {
  return {
    async send(mail) {
      const response = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': brevo.apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { name: brevo.fromName, email: brevo.fromEmail },
          to: [{ email: mail.to }],
          ...(mail.replyTo ? { replyTo: { email: mail.replyTo } } : {}),
          subject: mail.subject,
          textContent: mail.text,
        }),
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(`Brevo a répondu ${response.status} ${detail.slice(0, 300)}`)
      }
      const body = (await response.json().catch(() => null)) as { messageId?: string } | null
      return body?.messageId
    },
  }
}

function createSmtpMailer(smtp: SmtpConfig): Mailer {
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465, // 465 = SSL direct ; 587 = STARTTLS
    auth: { user: smtp.user, pass: smtp.pass },
  })
  return {
    async send(mail) {
      const info = await transport.sendMail({ from: smtp.from, ...mail })
      return info.messageId
    },
  }
}

/** Empêche l'injection d'en-têtes : un objet d'e-mail tient sur une seule ligne. */
export const oneLine = (value: string) => value.replace(/[\r\n]+/g, ' ').trim()

const lines = (rows: [string, string][]) =>
  rows
    .filter(([, value]) => value !== '')
    .map(([label, value]) => `${label} : ${value}`)
    .join('\n')

type Data = Record<string, string>

export function registrationMails(d: Data, reference: string, inbox: string, feeLabel: string): Mail[] {
  const name = oneLine(`${d.firstName} ${d.lastName}`)
  return [
    {
      to: inbox,
      replyTo: d.email,
      subject: `Nouvelle inscription ${reference} — ${name}`,
      text: lines([
        ['Référence', reference],
        ['Nom', d.lastName],
        ['Prénom(s)', d.firstName],
        ['E-mail', d.email],
        ['Téléphone', d.phone],
        ['Église', d.organization],
        ['Fonction', d.role],
        ['Ville', d.city],
        ['Catégorie', d.category],
        ['Transaction Mobile Money', d.paymentReference],
        ['Informations complémentaires', d.notes],
      ]) + `\n\nPaiement de ${feeLabel} à vérifier.`,
    },
    {
      to: d.email,
      replyTo: inbox,
      subject: `CONAGREC 1 — inscription reçue (${reference})`,
      text: [
        `Bonjour ${oneLine(d.firstName)},`,
        '',
        'Nous avons bien reçu votre inscription à CONAGREC 1, du 16 au 20 décembre 2026 à Brazzaville.',
        '',
        `Référence : ${reference}`,
        `Transaction Mobile Money : ${d.paymentReference} (${feeLabel})`,
        '',
        "Votre inscription sera validée après vérification de votre paiement par l'organisation.",
        "Conservez votre badge (code QR) : il vous sera demandé à l'accueil.",
        '',
        'Une question ? Répondez simplement à cet e-mail.',
        '',
        "L'équipe CONAGREC 1",
      ].join('\n'),
    },
  ]
}

export const partnerMail = (d: Data, inbox: string): Mail => ({
  to: inbox,
  replyTo: d.email,
  subject: `Demande de partenariat — ${oneLine(d.organization)}`,
  text: lines([
    ['Organisation', d.organization],
    ['Contact', d.contactName],
    ['E-mail', d.email],
    ['Téléphone', d.phone],
    ['Type de partenariat', d.partnershipType],
    ['Message', d.message],
  ]),
})

export const contactMail = (d: Data, inbox: string): Mail => ({
  to: inbox,
  replyTo: d.email,
  subject: `Contact site — ${oneLine(d.subject) || `message de ${oneLine(d.name)}`}`,
  text: lines([
    ['Nom', d.name],
    ['E-mail', d.email],
    ['Objet', d.subject],
  ]) + `\n\n${d.message}`,
})
