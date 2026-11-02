// Connexion TLS à PostgreSQL avec un certificat d'autorité personnalisé (ex. Supabase, dont les serveurs sont signés
// par une autorité propre que Node ne connaît pas). La vérification du certificat reste TOUJOURS active : on ajoute
// une autorité de confiance, on ne désactive jamais le contrôle.
//
//   DATABASE_CA_CERT_FILE=server/certs/supabase-prod-ca-2021.crt   (chemin, relatif à la racine du projet)
//   DATABASE_CA_CERT="-----BEGIN CERTIFICATE-----\n…"               (ou le contenu PEM, « \n » acceptés)
//
// Pour la migration entre deux bases : SOURCE_DATABASE_CA_CERT[_FILE] et TARGET_DATABASE_CA_CERT[_FILE].
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PEM_CERT = /-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----/;

/** Certificat d'autorité configuré (texte PEM), ou null. Une configuration invalide lève une erreur claire. */
export const loadCa = (env = process.env, prefix = 'DATABASE') => {
  const file = env[`${prefix}_CA_CERT_FILE`];
  const inline = env[`${prefix}_CA_CERT`];
  let pem;
  if (file) {
    try {
      pem = fs.readFileSync(path.resolve(ROOT, file), 'utf8');
    } catch {
      throw new Error(`Certificat de la base introuvable ou illisible : ${file}`);
    }
  } else if (inline) {
    pem = inline.replaceAll('\\n', '\n');
  } else {
    return null;
  }
  if (!PEM_CERT.test(pem))
    throw new Error(`${prefix}_CA_CERT : ce n'est pas un certificat au format PEM.`);
  return pem;
};

/**
 * Réglages du pilote `pg`. Avec un certificat, TLS est activé et vérifié avec lui ; un `sslmode` présent dans l'adresse
 * est retiré, car il prendrait le pas sur ces réglages et ferait échouer la vérification.
 */
export const pgConnectionConfig = (connectionString, ca) => {
  if (!ca) return { connectionString };
  const url = new URL(connectionString);
  for (const param of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat'])
    url.searchParams.delete(param);
  return { connectionString: url.toString(), ssl: { ca } };
};

/**
 * Explique en français pourquoi une adresse DATABASE_URL est inutilisable (typiquement un mauvais copier-coller sur
 * l'hébergeur), ou retourne null si elle est valide ou absente. Le message ne cite JAMAIS le contenu de l'adresse :
 * elle contient le mot de passe de la base et les journaux de l'hébergeur sont lisibles par d'autres personnes.
 */
export const describeDatabaseUrlProblem = (value) => {
  if (value == null || String(value).trim() === '') return null;
  const v = String(value).trim();
  if (/[\r\n]/.test(v))
    return "l'adresse contient plusieurs lignes (retour à la ligne) : collez une seule ligne, sans texte autour.";
  if (/^["'`]|["'`]$/.test(v)) return "l'adresse est entourée de guillemets : retirez-les.";
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(v))
    return "l'adresse commence par le nom de la variable (« DATABASE_URL= ») : collez seulement l'adresse, qui commence par postgresql://";
  if (/\[[^\]]*\]/.test(v))
    return "l'adresse contient encore un emplacement entre crochets (par exemple [YOUR-PASSWORD]) : remplacez-le par le vrai mot de passe de la base.";
  if (!/^postgres(ql)?:\/\//i.test(v)) {
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(v);
    return scheme
      ? `ce n'est pas une adresse PostgreSQL (elle commence par ${scheme[1]}://) : elle doit commencer par postgresql://`
      : "ce n'est pas une adresse de base de données : elle doit commencer par postgresql://";
  }
  try {
    new URL(v);
  } catch {
    return "l'adresse est illisible (espace ou caractère spécial non encodé, souvent dans le mot de passe : @ / # : ? doivent être encodés, ou choisissez un mot de passe en lettres et chiffres).";
  }
  return null;
};
