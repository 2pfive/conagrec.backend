# conagrec.backend

API d'inscription de **CONAGREC 1** (Brazzaville, 16-20 décembre 2026). Front-end : [conagrec.frontend](https://github.com/2pfive/conagrec.frontend).

**Stack** : Node.js 22.18+ (TypeScript exécuté nativement), Express 5, PostgreSQL (`pg`), e-mails `nodemailer` (SMTP), validation `zod`, `helmet`, CORS restreint, limitation de débit (20 requêtes / 10 min / IP).

## Démarrer

```bash
npm install
cp .env.example .env               # renseigner DATABASE_URL, CORS_ORIGINS, SITE_URL, ADMIN_EMAIL/ADMIN_PASSWORD
node --env-file=.env src/index.ts  # crée les tables au démarrage
npm run dev:memory                 # sans PostgreSQL : base en mémoire (perdue à l'arrêt), admin local admin@conagrec.local / admin-local-dev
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
| `GET` | `/badges/:jeton` | Badge d'une inscription **validée** (sinon `404`) |
| `GET` | `/payments-config` | `{ online, amount, feeLabel }` |
| `GET` · `POST` | `/payments/:jeton` · `/payments/:jeton/retry` | Suivi et nouvel essai du paiement en ligne |
| `POST` | `/webhooks/yabetoo` | Notifications signées de YabetooPay |

Erreurs : `422` (validation), `429` (trop de requêtes), `400` (JSON invalide). Les règles de `src/schemas.ts` doivent rester alignées sur `src/utils/validators.ts` et `src/data/forms.ts` du front.

Paiement manuel (sans clé YabetooPay) : l'inscription exige `paymentReference`, l'identifiant de la transaction Mobile Money, vérifié par un administrateur. Paiement en ligne : voir ci-dessous.

## Paiement en ligne (YabetooPay)

Avec `YABETOO_SECRET_KEY`, l'inscription se paie en ligne par Mobile Money (MTN ou Airtel, Congo) :

1. `POST /registrations` (avec `momoOperator` = `mtn` | `airtel` et `momoNumber`, sans `paymentReference`) enregistre l'inscription et renvoie `{ reference, paymentToken }`.
2. L'API crée un *payment intent* YabetooPay au montant en vigueur, puis le confirme : le participant reçoit la demande de paiement sur son téléphone et la valide avec son code secret.
3. Le site suit le paiement avec `GET /payments/:paymentToken` (`processing` → `succeeded` | `failed`). En cas d'échec : `POST /payments/:paymentToken/retry` (autre numéro ou opérateur possible).
4. Paiement confirmé (réponse de confirmation, suivi ou webhook) : le statut est **relu auprès de YabetooPay** et le montant revérifié, puis l'inscription est **validée automatiquement** et le badge envoyé, une seule fois (écriture idempotente).

Webhook : déclarer `<URL de l'API>/webhooks/yabetoo` dans le tableau de bord YabetooPay (événement `intent.completed`) et renseigner `YABETOO_WEBHOOK_SECRET`. La signature HMAC-SHA256 (`X-Yabetoo-Webhook-Signature`, horodatage ±10 min) est vérifiée sur le corps brut. Un paiement « en cours » sans réponse depuis 4 minutes passe en échec (un webhook ultérieur peut encore le valider).

Sans clé, le paiement reste manuel (identifiant de transaction saisi, validation par un administrateur). En développement, `npm run dev:memory` **simule** YabetooPay si aucune clé n'est définie (numéro finissant par 4 : solde insuffisant ; par 5 : refusé ; sinon réussi après 6 s).

Points de la documentation YabetooPay à confirmer en sandbox avant la production : format exact de l'en-tête de signature (deux formes acceptées) et nom du champ portant l'identifiant de l'intention dans le webhook (`intentId`, `paymentIntentId`… : tous acceptés).

**Montant du ticket** : `REGISTRATION_FEE_AMOUNT` par défaut, puis modifiable par un administrateur (`GET`/`POST /admin/settings`, de 100 à 500 000 FCFA, tracé dans le journal). Chaque inscription garde le montant en vigueur au moment où elle a été faite. `GET /payments-config` donne au site le mode de paiement et le montant courant.

## Administration et validation des inscriptions

1. Une inscription arrive en **attente** (`pending`). Le participant reçoit un e-mail de confirmation, sans badge ; l'organisation reçoit une notification avec le lien `SITE_URL/admin`.
2. Un administrateur vérifie la transaction Mobile Money, puis **valide** : un jeton aléatoire est créé et le participant reçoit par e-mail le lien privé de son badge, `SITE_URL/badge/<jeton>`. Le code QR du badge renvoie à cette page, qui affiche « Inscription validée » quand on le scanne à l'accueil.
3. Ou il **refuse**, avec un motif envoyé au participant. Un refus révoque un badge déjà émis.

**Comptes** : un compte par membre de l'équipe (mot de passe haché avec scrypt, 12 caractères minimum). Le premier compte est créé au démarrage depuis `ADMIN_EMAIL` / `ADMIN_PASSWORD` si la base n'en contient aucun ; les suivants depuis l'écran « Comptes ». Sessions par jeton porteur (`Authorization: Bearer`), valables 12 h, révoquées à la déconnexion et au changement de mot de passe. Connexion limitée à 10 échecs / 15 min / IP. Toutes les actions sont tracées dans le journal.

| Méthode | Route (toutes sauf `login` exigent une session) |
|---|---|
| `POST` | `/admin/login` · `/admin/logout` · `/admin/me/password` |
| `GET` | `/admin/me` · `/admin/registrations[?status=pending\|validated\|rejected]` · `/admin/contact-messages` · `/admin/partner-requests` · `/admin/log` · `/admin/admins` · `/admin/settings` |
| `POST` | `/admin/registrations/:id/validate` · `/admin/registrations/:id/reject` (`{ reason }`) · `/admin/registrations/:id/resend-badge` · `/admin/admins` (`{ email, name, password }`) · `/admin/settings` (`{ feeAmount }`) |

## E-mails

Après chaque enregistrement en base (jamais avant, et sans bloquer la réponse : une panne d'envoi ne fait perdre aucune inscription) :

* **Inscription** : notification à `MAIL_TO` (réponse directe au participant) et e-mail de confirmation au participant avec sa référence.
* **Partenariat / contact** : notification à `MAIL_TO`, en « Répondre à » l'expéditeur.

Deux modes d'envoi (voir `.env.example`), testables avec `npm run mail:test` :

* **Brevo (production sur Render)** : API HTTPS, `BREVO_API_KEY` + `MAIL_FROM_EMAIL=contact@conagrec.com`. Nécessaire parce que l'offre gratuite de Render bloque les ports SMTP sortants (constaté : `Connection timeout` vers LWS). Le domaine `conagrec.com` doit être authentifié dans Brevo (enregistrements SPF/DKIM/DMARC à ajouter dans la zone DNS chez LWS), sinon les e-mails partent en spam ou sont refusés. Offre gratuite : 300 e-mails par jour.
* **SMTP LWS** : `SMTP_HOST=mail98.lwspanel.com`, port 465 (pas `mail.conagrec.com` : le certificat SSL ne couvre que `*.lwspanel.com`). Utilisable sur un hébergeur qui ouvre les ports SMTP.

Si `BREVO_API_KEY` est défini, il est prioritaire. Sans aucun des deux, les e-mails sont seulement journalisés.

## Pas encore fait

Rôles différenciés (tous les admins ont les mêmes droits), réinitialisation de mot de passe par e-mail, détection des doublons, suppression et export des données personnelles, déploiement.
