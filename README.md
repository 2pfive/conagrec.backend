# conagrec.backend

API d'inscription de **CONAGREC 1** (Brazzaville, 16-20 décembre 2026). Front-end : [conagrec.frontend](https://github.com/2pfive/conagrec.frontend).

**Stack** : Node.js 22.18+ (TypeScript exécuté nativement), Express 5, PostgreSQL (`pg`), e-mails `nodemailer` (SMTP), validation `zod`, `helmet`, CORS restreint, limitation de débit (20 requêtes / 10 min / IP).

## Démarrer

```bash
npm install
cp .env.example .env               # renseigner DATABASE_URL, CORS_ORIGINS, ADMIN_TOKEN
node --env-file=.env src/index.ts  # crée les tables au démarrage
npm run dev:memory                 # sans PostgreSQL : base simulée en mémoire (données perdues à l'arrêt)
npm test                           # tests
npm run typecheck
```

Côté site, définir `VITE_API_URL` (ex. `http://localhost:3000`).

## Endpoints

| Méthode | Route | Réponse |
|---|---|---|
| `POST` | `/registrations` | `201` + `{ "reference": "CONAGREC-XXXXXX" }` (référence générée ici) |
| `POST` | `/partner-requests` | `201` |
| `POST` | `/contact-messages` | `201` |
| `GET` | `/health` | `{ "ok": true }` |
| `GET` | `/admin/registrations`, `/admin/partner-requests`, `/admin/contact-messages` | Lecture seule, `Authorization: Bearer <ADMIN_TOKEN>` |

Erreurs : `422` (validation), `429` (trop de requêtes), `400` (JSON invalide). Les règles de `src/schemas.ts` doivent rester alignées sur `src/utils/validators.ts` et `src/data/forms.ts` du front.

L'inscription exige `paymentReference`, l'identifiant de la transaction Mobile Money (10.000 FCFA). Le paiement est vérifié manuellement par l'organisation.

## E-mails

Après chaque enregistrement en base (jamais avant, et sans bloquer la réponse : une panne d'envoi ne fait perdre aucune inscription) :

* **Inscription** : notification à `MAIL_TO` (réponse directe au participant) et e-mail de confirmation au participant avec sa référence.
* **Partenariat / contact** : notification à `MAIL_TO`, en « Répondre à » l'expéditeur.

Deux modes d'envoi (voir `.env.example`), testables avec `npm run mail:test` :

* **Brevo (production sur Render)** : API HTTPS, `BREVO_API_KEY` + `MAIL_FROM_EMAIL=contact@conagrec.com`. Nécessaire parce que l'offre gratuite de Render bloque les ports SMTP sortants (constaté : `Connection timeout` vers LWS). Le domaine `conagrec.com` doit être authentifié dans Brevo (enregistrements SPF/DKIM/DMARC à ajouter dans la zone DNS chez LWS), sinon les e-mails partent en spam ou sont refusés. Offre gratuite : 300 e-mails par jour.
* **SMTP LWS** : `SMTP_HOST=mail98.lwspanel.com`, port 465 (pas `mail.conagrec.com` : le certificat SSL ne couvre que `*.lwspanel.com`). Utilisable sur un hébergeur qui ouvre les ports SMTP.

Si `BREVO_API_KEY` est défini, il est prioritaire. Sans aucun des deux, les e-mails sont seulement journalisés.

## Pas encore fait

Validation des paiements dans une interface d'administration, détection des doublons, suppression et export des données personnelles, déploiement.
