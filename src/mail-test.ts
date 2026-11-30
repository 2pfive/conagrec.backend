// Teste l'envoi d'e-mails avec la configuration courante (Brevo ou SMTP) :
// envoie un e-mail de test à MAIL_TO. Usage : npm run mail:test (lit server/.env)
import { loadConfig } from './config.ts'
import { createMailer } from './mailer.ts'

const config = loadConfig({ DATABASE_URL: 'non-utilisee', ...process.env })
if (!config.brevo && !config.smtp) {
  console.error("Aucun envoi configuré : définir BREVO_API_KEY (ou SMTP_HOST).")
  process.exit(1)
}
if (config.mailInbox === '') {
  console.error('Aucun destinataire : définir MAIL_TO.')
  process.exit(1)
}

const mode = config.brevo ? 'API Brevo' : `SMTP ${config.smtp?.host}:${config.smtp?.port}`
try {
  await createMailer(config).send({
    to: config.mailInbox,
    subject: 'CONAGREC 1 — e-mail de test',
    text: `Si vous lisez ce message, l'envoi d'e-mails de l'API fonctionne (${mode}).`,
  })
  console.log(`✔ E-mail de test envoyé à ${config.mailInbox} via ${mode}`)
} catch (error) {
  console.error(`✖ Échec via ${mode} : ${(error as Error).message}`)
  process.exit(1)
}
