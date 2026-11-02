// Fusion de la base d'origine (Neon) dans la base déjà utilisée en production (Supabase), sans aucune perte :
// les comptes créés entre-temps sont conservés, les doublons fusionnés. Deux PGlite en mémoire, schéma réel.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cybersens-merge-'));
process.env.DB_PATH = path.join(tmpDir, 'pglite');
const { MIGRATIONS, closeDb } = await import('../server/db.mjs');
const { mergeData } = await import('../server/mergeData.mjs');

after(async () => {
  await closeDb();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const SECRET = 'secret-de-certificats-de-test';
const sign = (number, userId, course, score, issuedAt, secret = SECRET) =>
  crypto
    .createHmac('sha256', secret)
    .update(`${number}|${userId}|${course}|${score}|${issuedAt}`)
    .digest('hex');

const adapt = (lite, log) => ({
  query: async (sql, params) => {
    log?.push(sql);
    return lite.query(sql, params);
  },
});

const newDatabase = async () => {
  const lite = new PGlite();
  await lite.waitReady;
  for (const migration of MIGRATIONS) await lite.exec(migration);
  return lite;
};

const addUser = (lite, { id, email, password, verified, points = 0, settings = '{}', created }) =>
  lite.query(
    `INSERT INTO users (id, email, name, role, password_hash, points, settings, created_at, email_verified_at)
     OVERRIDING SYSTEM VALUE VALUES ($1, $2, $3, 'Étudiant', $4, $5, $6, $7, $8)`,
    [id, email, `Nom ${id}`, password, points, settings, created, verified ? created : null],
  );

/** Neon : 4 comptes (1, 5, 9, 42) avec leur historique. */
const buildNeon = async () => {
  const neon = await newDatabase();
  await addUser(neon, {
    id: 1,
    email: 'a@test.bf',
    password: 'N1',
    verified: true,
    created: '2026-10-01 08:00:00',
  });
  await addUser(neon, {
    id: 5,
    email: 'b@test.bf',
    password: 'N5',
    verified: true,
    points: 100,
    created: '2026-10-02 08:00:00',
  });
  await addUser(neon, {
    id: 9,
    email: 'c@test.bf',
    password: 'N9',
    verified: true,
    points: 50,
    created: '2026-10-03 08:00:00',
  });
  await addUser(neon, {
    id: 42,
    email: 'd@test.bf',
    password: 'N42',
    verified: false,
    points: 10,
    created: '2026-10-04 08:00:00',
  });
  await neon.query(
    "INSERT INTO lesson_progress (user_id, course_id, lesson_id) VALUES (5,'c1','l1'),(5,'c1','l2'),(9,'c2','l1')",
  );
  const n1 = 'CS-2026-C1-AAAA';
  await neon.query(
    `INSERT INTO certificates (user_id, course_id, course_title, score, certificate_number, verification_hash, issued_at)
     VALUES (5, 'c1', 'Cours 1', 90, $1, $2, '2026-10-05 09:00:00')`,
    [n1, sign(n1, 5, 'c1', 90, '2026-10-05 09:00:00')],
  );
  await neon.query("INSERT INTO points_by_source (user_id, source, total) VALUES (5, 'game', 60)");
  await neon.query("INSERT INTO points_daily (user_id, day, total) VALUES (5, '2026-10-05', 60)");
  await neon.query(
    "INSERT INTO ctf_solves (user_id, challenge_id, points, mode) VALUES (5, 'X', 10, 'solo')",
  );
  await neon.query(
    "INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (5, 'https://fcm.googleapis.com/n', 'k', 'a')",
  );
  await neon.query(
    "INSERT INTO posts (id, user_id, body) OVERRIDING SYSTEM VALUE VALUES (7, 5, 'Message d''origine')",
  );
  await neon.query(
    "INSERT INTO meta (key, value) VALUES ('admin_password_hash','H'),('vapid_public','NEON-PUB'),('vapid_private','NEON-PRIV')",
  );
  await neon.query(
    "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ('neon-s5', 5, '2099-01-01T00:00:00.000Z')",
  );
  return neon;
};

/** Supabase : 4 comptes créés depuis la mise en ligne (ids 1 à 4 qui n'ont rien à voir avec ceux de Neon). */
const buildSupabase = async () => {
  const supa = await newDatabase();
  await addUser(supa, {
    id: 1,
    email: 'b@test.bf',
    password: 'S1',
    verified: true,
    points: 30,
    settings: '{"theme":"dark"}',
    created: '2026-10-26 10:00:00',
  });
  await addUser(supa, {
    id: 2,
    email: 'c@test.bf',
    password: 'S2-douteux',
    verified: false,
    points: 5,
    created: '2026-10-27 10:00:00',
  });
  await addUser(supa, {
    id: 3,
    email: 'e@test.bf',
    password: 'S3',
    verified: false,
    points: 20,
    created: '2026-10-28 10:00:00',
  });
  await addUser(supa, {
    id: 4,
    email: 'd@test.bf',
    password: 'S4',
    verified: false,
    points: 7,
    created: '2026-10-29 10:00:00',
  });
  await supa.query(
    "INSERT INTO lesson_progress (user_id, course_id, lesson_id) VALUES (1,'c1','l2'),(1,'c1','l3'),(2,'c9','l1'),(3,'c3','l1'),(4,'c4','l1')",
  );
  const n3 = 'CS-2026-C3-BBBB';
  await supa.query(
    `INSERT INTO certificates (user_id, course_id, course_title, score, certificate_number, verification_hash, issued_at)
     VALUES (3, 'c3', 'Cours 3', 80, $1, $2, '2026-10-29 19:02:51')`,
    [n3, sign(n3, 3, 'c3', 80, '2026-10-29 19:02:51')],
  );
  await supa.query(
    "INSERT INTO quiz_results (user_id, score, total, mode) VALUES (3, 7, 10, 'solo')",
  );
  await supa.query("INSERT INTO points_by_source (user_id, source, total) VALUES (1, 'game', 30)");
  await supa.query("INSERT INTO points_daily (user_id, day, total) VALUES (1, '2026-10-05', 30)");
  await supa.query(
    "INSERT INTO ctf_solves (user_id, challenge_id, points, mode) VALUES (1, 'X', 10, 'solo'), (1, 'Y', 20, 'solo')",
  );
  await supa.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES
       ('s1', 1, '2099-01-01T00:00:00.000Z'), ('s2', 2, '2099-01-01T00:00:00.000Z'),
       ('s3', 3, '2099-01-01T00:00:00.000Z'), ('s4', 4, '2099-01-01T00:00:00.000Z')`,
  );
  await supa.query(
    "INSERT INTO email_verifications (token_hash, user_id, expires_at) VALUES ('v2', 2, '2099-01-01T00:00:00.000Z'), ('v3', 3, '2099-01-01T00:00:00.000Z')",
  );
  await supa.query(
    "INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (1, 'https://fcm.googleapis.com/s1', 'k', 'a'), (3, 'https://fcm.googleapis.com/s3', 'k', 'a')",
  );
  await supa.query(
    "INSERT INTO meta (key, value) VALUES ('vapid_public','SUPA-PUB'),('vapid_private','SUPA-PRIV')",
  );
  await supa.query(
    "INSERT INTO security_log (user_id, event, ip) VALUES (3, 'register', '1.1.1.1')",
  );
  return supa;
};

const rows = async (lite, sql, params) => (await lite.query(sql, params)).rows;
const one = async (lite, sql, params) => (await rows(lite, sql, params))[0];
const userByEmail = (lite, email) => one(lite, 'SELECT * FROM users WHERE email = $1', [email]);
const options = { log: () => {}, certSecret: SECRET };

test('comptes en double : le compte Supabase garde son identité, les points et la progression se cumulent', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const report = await mergeData(adapt(neon), adapt(supa), options);
  assert.equal(report.ok, true);

  // b@ : confirmé sur Supabase → mot de passe et réglages de Supabase, identifiant de Neon conservé
  const b = await userByEmail(supa, 'b@test.bf');
  assert.equal(Number(b.id), 5);
  assert.equal(b.password_hash, 'S1');
  assert.equal(b.settings, '{"theme":"dark"}');
  assert.equal(Number(b.points), 130);
  assert.equal(b.created_at, '2026-10-02 08:00:00', 'ancienneté de Neon conservée');

  // d@ : non confirmé des deux côtés → Supabase (le plus récent) garde la main
  const d = await userByEmail(supa, 'd@test.bf');
  assert.equal(Number(d.id), 42);
  assert.equal(d.password_hash, 'S4');
  assert.equal(Number(d.points), 17);

  const lessons = await rows(
    supa,
    'SELECT lesson_id FROM lesson_progress WHERE user_id = 5 ORDER BY lesson_id',
  );
  assert.deepEqual(
    lessons.map((r) => r.lesson_id),
    ['l1', 'l2', 'l3'],
    'union sans doublon',
  );
  const game = await one(
    supa,
    "SELECT total FROM points_by_source WHERE user_id = 5 AND source = 'game'",
  );
  assert.equal(Number(game.total), 90);
  const day = await one(
    supa,
    "SELECT total FROM points_daily WHERE user_id = 5 AND day = '2026-10-05'",
  );
  assert.equal(Number(day.total), 90);
  const ctf = await rows(
    supa,
    'SELECT challenge_id FROM ctf_solves WHERE user_id = 5 ORDER BY challenge_id',
  );
  assert.deepEqual(
    ctf.map((r) => r.challenge_id),
    ['X', 'Y'],
    'défi déjà résolu non dupliqué',
  );
});

test('compte non confirmé sur Supabase face à un compte confirmé sur Neon : les identifiants de Neon restent', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  await mergeData(adapt(neon), adapt(supa), options);

  const c = await userByEmail(supa, 'c@test.bf');
  assert.equal(Number(c.id), 9);
  assert.equal(
    c.password_hash,
    'N9',
    'le mot de passe de Neon n’est pas écrasé par une inscription non vérifiée',
  );
  assert.equal(Number(c.points), 55, 'la progression de l’autre compte est tout de même ajoutée');
  const lessons = await rows(
    supa,
    'SELECT course_id FROM lesson_progress WHERE user_id = 9 ORDER BY course_id',
  );
  assert.deepEqual(
    lessons.map((r) => r.course_id),
    ['c2', 'c9'],
  );
  assert.equal(
    await one(supa, "SELECT 1 AS x FROM sessions WHERE token_hash = 's2'"),
    undefined,
    'aucune session reprise',
  );
  assert.equal(
    await one(supa, "SELECT 1 AS x FROM email_verifications WHERE token_hash = 'v2'"),
    undefined,
  );
});

test('nouveau compte : nouvel identifiant après le plus grand de Neon, tout son contenu le suit', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const report = await mergeData(adapt(neon), adapt(supa), options);

  const e = await userByEmail(supa, 'e@test.bf');
  assert.ok(Number(e.id) > 42, `identifiant ${e.id}`);
  assert.equal(e.password_hash, 'S3');
  const id = Number(e.id);
  assert.equal(
    Number((await one(supa, "SELECT user_id FROM sessions WHERE token_hash = 's3'")).user_id),
    id,
  );
  assert.equal(
    Number(
      (await one(supa, "SELECT user_id FROM email_verifications WHERE token_hash = 'v3'")).user_id,
    ),
    id,
  );
  assert.equal(Number((await one(supa, 'SELECT user_id FROM quiz_results')).user_id), id);
  assert.equal(
    Number((await one(supa, "SELECT user_id FROM lesson_progress WHERE course_id = 'c3'")).user_id),
    id,
  );
  assert.equal(
    Number((await one(supa, "SELECT user_id FROM security_log WHERE event = 'register'")).user_id),
    id,
  );
  assert.deepEqual(
    report.added.map((a) => Number(a.newId)),
    [id],
  );

  // Les sessions de comptes fusionnés sont rattachées au bon compte
  assert.equal(
    Number((await one(supa, "SELECT user_id FROM sessions WHERE token_hash = 's1'")).user_id),
    5,
  );
  assert.equal(
    Number((await one(supa, "SELECT user_id FROM sessions WHERE token_hash = 's4'")).user_id),
    42,
  );

  // Le compteur d'identifiants repart après : aucun doublon au prochain inscrit
  const next = await one(
    supa,
    "INSERT INTO users (email, name, role, password_hash) VALUES ('nouveau@test.bf','N','Étudiant','x') RETURNING id",
  );
  assert.ok(Number(next.id) > id);
});

test('certificat d’un compte dont l’identifiant change : resigné, et reconnu valide', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const report = await mergeData(adapt(neon), adapt(supa), options);

  const e = await userByEmail(supa, 'e@test.bf');
  const cert = await one(supa, "SELECT * FROM certificates WHERE course_id = 'c3'");
  assert.equal(Number(cert.user_id), Number(e.id));
  assert.equal(
    cert.verification_hash,
    sign(cert.certificate_number, Number(e.id), 'c3', 80, '2026-10-29 19:02:51'),
  );
  assert.equal(report.resignedCertificates, 1);
  // Le certificat de Neon n'a pas bougé
  const old = await one(supa, "SELECT * FROM certificates WHERE course_id = 'c1'");
  assert.equal(old.verification_hash, sign('CS-2026-C1-AAAA', 5, 'c1', 90, '2026-10-05 09:00:00'));
});

test('secret de certificats absent ou faux : refus avant toute écriture', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const before = await rows(supa, 'SELECT * FROM users ORDER BY id');

  await assert.rejects(() => mergeData(adapt(neon), adapt(supa), { log: () => {} }), /CERT_SECRET/);
  await assert.rejects(
    () => mergeData(adapt(neon), adapt(supa), { log: () => {}, certSecret: 'mauvais-secret' }),
    /CERT_SECRET.*(incorrect|ne correspond)/i,
  );
  assert.deepEqual(
    await rows(supa, 'SELECT * FROM users ORDER BY id'),
    before,
    'Supabase inchangé',
  );
});

test('notifications : les clés et abonnements de Neon sont conservés, ceux de Supabase écartés', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const report = await mergeData(adapt(neon), adapt(supa), options);

  const meta = await rows(supa, 'SELECT key, value FROM meta ORDER BY key');
  assert.deepEqual(meta, [
    { key: 'admin_password_hash', value: 'H' },
    { key: 'vapid_private', value: 'NEON-PRIV' },
    { key: 'vapid_public', value: 'NEON-PUB' },
  ]);
  const subs = await rows(supa, 'SELECT endpoint FROM push_subscriptions');
  assert.deepEqual(
    subs.map((s) => s.endpoint),
    ['https://fcm.googleapis.com/n'],
  );
  assert.equal(report.droppedPushSubscriptions, 2);
});

test('rien de Neon n’est perdu ni modifié : tous ses comptes, publications et sessions sont présents', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const sent = [];
  const usersBefore = await rows(neon, 'SELECT * FROM users ORDER BY id');
  await mergeData(adapt(neon, sent), adapt(supa), options);

  const ids = (await rows(supa, 'SELECT id FROM users ORDER BY id')).map((r) => Number(r.id));
  for (const u of usersBefore) assert.ok(ids.includes(Number(u.id)), `compte ${u.id} présent`);
  assert.equal(ids.length, 5, '4 comptes de Neon + 1 compte nouveau');
  assert.equal((await one(supa, 'SELECT body FROM posts WHERE id = 7')).body, "Message d'origine");
  assert.ok(await one(supa, "SELECT 1 AS x FROM sessions WHERE token_hash = 'neon-s5'"));

  // Neon n'a reçu que des lectures
  const writes = sent.filter((s) =>
    /^\s*(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE|LOCK|GRANT|REVOKE|SELECT\s+setval)/i.test(
      s,
    ),
  );
  assert.deepEqual(writes, []);
  assert.deepEqual(await rows(neon, 'SELECT * FROM users ORDER BY id'), usersBefore);
});

test('tout ou rien : une erreur en cours de route laisse Supabase exactement comme avant', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  const snapshot = async () => ({
    users: await rows(supa, 'SELECT * FROM users ORDER BY id'),
    progress: await rows(
      supa,
      'SELECT * FROM lesson_progress ORDER BY user_id, course_id, lesson_id',
    ),
    sessions: await rows(supa, 'SELECT * FROM sessions ORDER BY token_hash'),
    meta: await rows(supa, 'SELECT * FROM meta ORDER BY key'),
  });
  const before = await snapshot();

  const failing = {
    query: async (sql, params) => {
      if (/INSERT INTO "?lesson_progress"?/i.test(sql) && /ON CONFLICT/i.test(sql))
        throw new Error('panne simulée pendant la fusion');
      return supa.query(sql, params);
    },
  };
  await assert.rejects(() => mergeData(adapt(neon), failing, options), /panne simulée/);
  assert.deepEqual(await snapshot(), before);
});

test('table inconnue contenant des données : refus avant toute écriture (rien ne doit être perdu en silence)', async () => {
  const neon = await buildNeon();
  const supa = await buildSupabase();
  await supa.exec('CREATE TABLE notes_secretes (id INT PRIMARY KEY, texte TEXT)');
  await supa.query("INSERT INTO notes_secretes VALUES (1, 'important')");
  await assert.rejects(() => mergeData(adapt(neon), adapt(supa), options), /notes_secretes/);
  assert.equal(Number((await one(supa, 'SELECT COUNT(*) AS n FROM users')).n), 4);
});
