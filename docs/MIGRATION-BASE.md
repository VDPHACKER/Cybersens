# Migrer la base de données (Neon → Supabase, ou toute autre base PostgreSQL)

La commande `npm run db:migrate-data` copie **toutes** les données d'une base PostgreSQL vers une autre.

Garanties :

- **La source n'est jamais modifiée ni supprimée.** Elle est lue dans une transaction en lecture seule.
- **La cible doit être vide.** Si elle contient déjà des données, la copie est refusée et rien n'est écrasé.
- **Tout ou rien.** La copie se fait dans une seule transaction, annulée en cas d'erreur ou d'écart de comptage.
- Les identifiants sont conservés et les séquences repartent après le plus grand : aucun doublon au prochain inscrit.

## 1. Préparer la nouvelle base

Créez une base PostgreSQL **vide** (par exemple un projet Supabase) et récupérez son adresse de connexion :

- **Supabase** : _Project Settings → Database → Connection string_. Prenez la connexion **directe** ou le **« Session pooler »** (port 5432). Évitez le mode « Transaction pooler » (port 6543).
- **Mot de passe** : si l'adresse contient `[YOUR-PASSWORD]`, remplacez-le par le mot de passe de la base (les caractères spéciaux doivent être encodés dans l'URL).

## 2. Récupérer l'adresse de la base actuelle (Neon)

Dans la console Neon : _Connection Details_, adresse **directe** (sans `-pooler` dans le nom d'hôte).

> Si votre quota Neon est dépassé, la base est suspendue et la connexion échouera. Attendez le renouvellement du quota ou
> repassez temporairement sur une offre payante : **les données ne sont pas supprimées par la pause**.

## 3. Renseigner les deux adresses

Créez à la racine du projet un fichier **`.env.migration.local`** (ignoré par Git et par Docker) :

```
SOURCE_DATABASE_URL=postgresql://…neon…
TARGET_DATABASE_URL=postgresql://…supabase…
TARGET_DATABASE_CA_CERT_FILE=server/certs/supabase-prod-ca-2021.crt
```

La dernière ligne indique le certificat de l'autorité de Supabase (fourni dans le projet) : sans lui, Node refuse la connexion
(`SELF_SIGNED_CERT_IN_CHAIN`). La vérification du chiffrement n'est jamais désactivée. N'ajoutez pas `sslmode` à l'adresse.

La commande le lit automatiquement : les mots de passe ne passent ni par l'historique du terminal ni par une conversation.
Supprimez ce fichier une fois la migration terminée. (Vous pouvez aussi définir les deux variables dans le terminal.)

## 4. Vérifier d'abord (lecture seule, rien n'est écrit)

```bash
npm run db:migrate-data -- --check
```

Vous obtenez le nombre de lignes par table dans chaque base. La cible doit être vide ou sans table.

## 5. Copier

```bash
npm run db:migrate-data
```

La commande crée le schéma de l'application dans la cible, copie les données, compare les comptages et affiche le total.
En cas d'échec, la cible est laissée vide et la source n'a pas été touchée : vous pouvez corriger puis relancer.

## 6. Contrôler puis basculer

1. Relancez la commande `--check` et comparez les nombres de lignes des deux bases (`users`, `certificates`, `posts`, `quiz_results`).
2. Sur l'hébergeur, remplacez `DATABASE_URL` par l'adresse de la **cible**, ajoutez `DATABASE_CA_CERT_FILE=server/certs/supabase-prod-ca-2021.crt` et **gardez le même `CERT_SECRET`** : sinon les certificats déjà délivrés ne seront plus reconnus comme valides.
3. Redéployez et vérifiez : connexion avec un compte existant, certificats, classement.
4. **Conservez l'ancienne base quelques jours** avant de la supprimer, comme filet de sécurité.

## Si la nouvelle base contient déjà des données : fusionner

La copie ci-dessus refuse d'écrire dans une base non vide. Si le site tourne déjà sur la nouvelle base et que des membres s'y
sont inscrits, utilisez la **fusion** : `npm run db:merge-data`.

- **Aucune perte :** tout le contenu de l'ancienne base est repris, et tous les comptes de la nouvelle base sont conservés.
- **Comptes en double (même e-mail) :** un seul compte reste. Il garde l'identité et les réglages de la nouvelle base (mot de
  passe, nom, réglages) ; points, leçons, quiz, défis et certificats des deux comptes se cumulent. **Exception de sécurité :** si le
  compte de la nouvelle base n'est pas confirmé alors que l'ancien l'est, l'ancien garde ses identifiants (sinon une inscription
  avec l'adresse d'autrui prendrait le compte) ; ses sessions ne sont pas reprises.
- **Nouveaux comptes :** conservés avec un nouvel identifiant après le plus grand de l'ancienne base ; sessions, certificats,
  quiz, etc. suivent. Un certificat dont le propriétaire change est resigné : il faut `CERT_SECRET` (celui de l'hébergeur) dans
  `.env.migration.local`. Il est vérifié contre les certificats existants avant toute écriture.
- **Notifications :** les clés d'envoi de l'ancienne base sont reprises (ses abonnements restent valides) ; les abonnements de la
  nouvelle base, liés à d'autres clés, sont écartés : ces appareils devront réactiver les notifications.
- **Tout ou rien :** une seule transaction ; au moindre écart, la nouvelle base reste exactement comme avant.

Étapes :

1. **Suspendez le service** sur l'hébergeur (Render : menu du service → _Suspend_) : les tables de la nouvelle base sont verrouillées pendant la fusion.
2. `npm run db:merge-data` : **plan seul**, ne modifie rien (comptes fusionnés, nouveaux identifiants, certificats à resigner).
3. `npm run db:merge-data -- --apply` : sauvegarde la nouvelle base dans `backups/avant-fusion/`, puis fusionne.
4. Relancez le service. `DATABASE_URL` ne change pas : le site reste sur la nouvelle base.

## Précautions

- Les adresses de connexion contiennent des mots de passe : ne les écrivez dans aucun fichier du dépôt et ne les partagez pas. Les variables ci-dessus n'existent que le temps de la commande.
- La commande n'affiche jamais le mot de passe, seulement le nom d'hôte.
- Les sessions ouvertes sont copiées : les membres restent connectés après la bascule.
