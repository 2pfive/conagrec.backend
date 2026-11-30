import nodemailer from 'nodemailer'
import type { SmtpConfig } from './config.ts'

export interface Mail {
  to: string
  subject: string
  text: string
  replyTo?: string
}

export interface Mailer {
  send(mail: Mail): Promise<void>
}

/** Sans configuration SMTP, les e-mails sont ignorés (journalisés) : l'API reste utilisable. */
export function createMailer(smtp: SmtpConfig | null): Mailer {
  if (!smtp) {
    return {
      async send(mail) {
        console.warn(`[mail] SMTP non configuré, e-mail non envoyé : « ${mail.subject} »`)
      },
    }
  }
  const transport = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.port === 465, // 465 = SSL direct ; 587 = STARTTLS
    auth: { user: smtp.user, pass: smtp.pass },
  })
  return {
    async send(mail) {
      await transport.sendMail({ from: smtp.from, ...mail })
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
