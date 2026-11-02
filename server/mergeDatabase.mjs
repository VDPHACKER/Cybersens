// Fusion de la base d'origine (Neon) dans la base déjà utilisée en production (Supabase), sans perte.
// Voir docs/MIGRATION-BASE.md et server/mergeData.mjs pour les règles de fusion.
//
//   npm run db:merge-data              plan : montre ce qui serait fait, n'écrit RIEN (par défaut)
//   npm run db:merge-data -- --apply   sauvegarde la cible dans backups/, puis fusionne (tout ou rien)
//
// Lit .env.migration.local : SOURCE_DATABASE_URL (Neon, lecture seule), TARGET_DATABASE_URL (Supabase),
// TARGET_DATABASE_CA_CERT_FILE, et CERT_SECRET (celui de Render) pour resigner les certificats qui changent de propriétaire.
// À lancer pendant que le service est suspendu : les tables de la cible sont verrouillées pendant la fusion.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTables } from './migrateData.mjs';
import { mergeData, planMerge } from './mergeData.mjs';
import { loadCa, pgConnectionConfig } from './dbSsl.mjs';
import { backupKey, encryptBackup } from './backupCrypto.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apply = process.argv.includes('--apply');
const source = process.env.SOURCE_DATABASE_URL;
const target = process.env.TARGET_DATABASE_URL;
const certSecret = (process.env.CERT_SECRET || '').trim() || undefined;

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (!source || !target)
  fail(
    'Définissez SOURCE_DATABASE_URL (Neon) et TARGET_DATABASE_URL (Supabase) dans .env.migration.local.',
  );
if (source === target) fail('La source et la cible sont identiques : refus.');
for (const [name, value] of [
  ['SOURCE_DATABASE_URL', source],
  ['TARGET_DATABASE_URL', target],
]) {
  let valid = !/\[[^\]]*\]/.test(value);
  try {
    new URL(value);
  } catch {
    valid = false;
  }
  if (!valid)
    fail(`${name} est incomplète : remplacez l'emplacement entre crochets par la vraie adresse.`);
}
if (certSecret && /\[[^\]]*\]/.test(certSecret))
  fail(
    "CERT_SECRET contient encore l'emplacement entre crochets : collez le secret de Render, ou supprimez la ligne.",
  );

const hostOf = (url) => new URL(url).host; // jamais le mot de passe dans les messages
const { default: pg } = await import('pg');
const connect = async (url, prefix, label) => {
  const client = new pg.Client({
    ...pgConnectionConfig(url, loadCa(process.env, prefix)),
    connectionTimeoutMillis: 30_000,
  });
  try {
    await client.connect();
  } catch (err) {
    fail(
      `Connexion impossible à la ${label} (${hostOf(url)}) : ${String(err.message).replace(/postgres(ql)?:\/\/\S+/g, '[adresse masquée]')}`,
    );
  }
  return client;
};

const counts = async (client) => {
  const out = {};
  for (const t of await listTables(client))
    out[t] = Number((await client.query(`SELECT COUNT(*) AS n FROM "${t}"`)).rows[0].n);
  return out;
};

console.log(`Origine (lecture seule) : ${hostOf(source)}`);
console.log(`Cible (conservée)       : ${hostOf(target)}`);
const neon = await connect(source, 'SOURCE_DATABASE', 'source');
const supa = await connect(target, 'TARGET_DATABASE', 'cible');

try {
  const plan = await planMerge(neon, supa);
  console.log('\nContenu actuel :');
  const a = await counts(neon);
  const b = await counts(supa);
  console.table(
    Object.fromEntries(
      Object.keys({ ...a, ...b })
        .sort()
        .map((t) => [t, { origine: a[t] ?? '-', cible: b[t] ?? '-' }]),
    ),
  );
  console.log(`Comptes d'origine : ${plan.neonUsers}`);
  console.log(
    `Comptes de la cible fusionnés avec un compte d'origine (même e-mail) : ${plan.duplicates.length}`,
  );
  for (const d of plan.duplicates)
    console.log(
      `  cible #${d.supabaseId} → origine #${d.neonId} : identité ${d.identity === 'supabase' ? 'de la cible' : "de l'origine (inscription non confirmée face à un compte confirmé)"}`,
    );
  console.log(`Comptes de la cible conservés avec un nouvel identifiant : ${plan.added.length}`);
  console.log(
    `Certificats à resigner (CERT_SECRET requis) : ${plan.needsCertSecret ? 'oui' : 'non'}`,
  );
  console.log(`CERT_SECRET fourni : ${certSecret ? 'oui' : 'non'}`);

  if (!apply) {
    console.log(
      '\nPlan seulement : rien n’a été écrit. Pour fusionner : npm run db:merge-data -- --apply',
    );
    process.exit(0);
  }

  // Sauvegarde de la cible juste avant la fusion (non chiffrée sauf si BACKUP_ENCRYPTION_KEY est défini)
  const dump = { exportedAt: new Date().toISOString(), tables: {} };
  for (const t of await listTables(supa))
    dump.tables[t] = (await supa.query(`SELECT * FROM "${t}"`)).rows;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const dir = path.join(ROOT, 'backups', 'avant-fusion');
  fs.mkdirSync(dir, { recursive: true });
  const key = backupKey();
  const file = path.join(dir, `cible-${stamp}.json${key ? '.enc' : ''}`);
  const json = JSON.stringify(dump);
  fs.writeFileSync(file, key ? encryptBackup(json, key) : json, { mode: 0o600 });
  console.log(`\nSauvegarde de la cible : ${file}`);

  console.log('\nFusion en cours (tout ou rien)…');
  const report = await mergeData(neon, supa, { certSecret });
  console.log(
    `\nTerminé. Comptes fusionnés : ${report.merged.length}, comptes conservés avec un nouvel identifiant : ${report.added.length}.`,
  );
  for (const m of report.merged)
    console.log(
      `  fusionné : cible #${m.supabaseId} → #${m.neonId} (identité : ${m.identity === 'supabase' ? 'cible' : 'origine'})`,
    );
  for (const m of report.added)
    console.log(`  conservé : cible #${m.supabaseId} → nouvel identifiant #${m.newId}`);
  console.log(`Certificats resignés : ${report.resignedCertificates}`);
  console.log(
    `Abonnements aux notifications de la cible écartés (clés d'envoi d'origine reprises) : ${report.droppedPushSubscriptions}`,
  );
  console.log('La base d’origine n’a pas été modifiée.');
} catch (err) {
  console.error(`\nÉchec : ${err.message}`);
  console.error(
    'La cible est restée telle quelle (fusion annulée) et la base d’origine n’a pas été touchée.',
  );
  process.exitCode = 1;
} finally {
  await neon.end().catch(() => {});
  await supa.end().catch(() => {});
}
