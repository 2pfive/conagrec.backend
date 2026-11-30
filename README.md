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

Après chaque enregistrement en base (jamais avant, et sans bloquer la réponse : une panne SMTP ne fait perdre aucune inscription) :

* **Inscription** : notification à `MAIL_TO` (réponse directe au participant) et e-mail de confirmation au participant avec sa référence.
* **Partenariat / contact** : notification à `MAIL_TO`, en « Répondre à » l'expéditeur.

Configuration (voir `.env.example`) : boîte LWS `contact@conagrec.com`, `SMTP_HOST=mail98.lwspanel.com`, port 465. **Ne pas utiliser `mail.conagrec.com`** : le certificat SSL de LWS ne couvre que `*.lwspanel.com`. Sans `SMTP_HOST`, les e-mails sont simplement journalisés.

Hébergeur : vérifier que les ports SMTP sortants (465/587) sont ouverts. Certaines offres gratuites, dont Render, les bloquent.

## Pas encore fait

Validation des paiements dans une interface d'administration, détection des doublons, suppression et export des données personnelles, déploiement.
