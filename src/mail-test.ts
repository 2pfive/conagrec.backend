// Teste la configuration SMTP : connexion, authentification, puis envoi d'un e-mail à MAIL_TO.
// Usage : node --env-file=.env src/mail-test.ts
import nodemailer from 'nodemailer'
import { loadConfig } from './config.ts'

const config = loadConfig({ DATABASE_URL: 'non-utilisee', ...process.env })
if (!config.smtp) {
  console.error('SMTP_HOST est vide : rien à tester.')
  process.exit(1)
}

const { host, port, user, pass, from } = config.smtp
const transport = nodemailer.createTransport({ host, port, secure: port === 465, auth: { user, pass } })

try {
  await transport.verify()
  console.log(`✔ Connexion et authentification réussies (${host}:${port}, ${user})`)
  const info = await transport.sendMail({
    from,
    to: config.mailInbox,
    subject: 'CONAGREC 1 — e-mail de test',
    text: "Si vous lisez ce message, l'envoi d'e-mails de l'API fonctionne.",
  })
  console.log(`✔ E-mail de test envoyé à ${config.mailInbox} (${info.response})`)
} catch (error) {
  console.error(`✖ Échec : ${(error as Error).message}`)
  process.exit(1)
}
