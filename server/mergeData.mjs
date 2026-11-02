// Fusion de la base d'origine (`neon`, lecture seule) dans la base déjà utilisée en production (`supa`), SANS PERTE :
//  - toutes les données de `neon` sont copiées, identifiants conservés ;
//  - les comptes créés entre-temps dans `supa` sont conservés (nouveaux identifiants si besoin) ;
//  - un compte présent des deux côtés (même e-mail) devient un seul compte : l'identité et les réglages de `supa`
//    (mot de passe, nom, réglages…) l'emportent, SAUF si le compte de `supa` n'est pas confirmé alors que celui de
//    `neon` l'est (risque de prise de compte par inscription avec l'adresse d'autrui) ; points et progression se cumulent ;
//  - tout ou rien : une seule transaction, les tables sont verrouillées, tout est annulé en cas d'erreur ou d'écart.
// `neon` et `supa` sont des connexions uniques exposant `query(sql, params)` (client `pg` ou PGlite).
import crypto from 'node:crypto';
import {
  quote,
  EXCLUDED_TABLES,
  listTables,
  listColumns,
  countRows,
  sortByDependencies,
  copyTable,
} from './migrateData.mjs';

// Tables que la fusion sait traiter. Une autre table qui contiendrait des données de `supa` bloque la fusion
// plutôt que de les perdre en silence.
const KNOWN_TABLES = new Set([
  'users',
  'lesson_progress',
  'certificates',
  'quiz_results',
  'ctf_solves',
  'points_by_source',
  'points_daily',
  'points_daily_source',
  'posts',
  'post_comments',
  'post_likes',
  'post_reports',
  'reviews',
  'sessions',
  'email_verifications',
  'password_resets',
  'security_log',
  // volontairement écartées : voir plus bas
  'push_subscriptions',
  'login_attempts',
  'meta',
]);

const sk = (v) => String(v);
const certHash = (secret, c, userId) =>
  crypto
    .createHmac('sha256', secret)
    .update(`${c.certificate_number}|${userId}|${c.course_id}|${c.score}|${c.issued_at}`)
    .digest('hex');

/** Qui garde l'identité du compte quand l'e-mail existe des deux côtés. */
const supabaseKeepsIdentity = (s, n) =>
  !(s.email_verified_at == null && n.email_verified_at != null);

/** Plan (lecture seule) : doublons, nouveaux comptes, besoin du secret des certificats. */
export const planMerge = async (neon, supa) => {
  const neonUsers = (await neon.query('SELECT id, email, email_verified_at FROM users')).rows;
  const supaUsers = (await supa.query('SELECT id, email, email_verified_at FROM users ORDER BY id'))
    .rows;
  const byEmail = new Map(neonUsers.map((u) => [u.email.toLowerCase(), u]));
  const duplicates = [];
  const added = [];
  for (const s of supaUsers) {
    const n = byEmail.get(s.email.toLowerCase());
    if (n)
      duplicates.push({
        supabaseId: s.id,
        neonId: n.id,
        identity: supabaseKeepsIdentity(s, n) ? 'supabase' : 'neon',
        supabaseVerified: s.email_verified_at != null,
        neonVerified: n.email_verified_at != null,
      });
    else added.push({ supabaseId: s.id });
  }
  const stay = new Set(
    duplicates.filter((d) => sk(d.supabaseId) === sk(d.neonId)).map((d) => sk(d.supabaseId)),
  );
  const certs = (await supa.query('SELECT user_id FROM certificates')).rows;
  const needsCertSecret = certs.some((c) => !stay.has(sk(c.user_id)));
  return { neonUsers: neonUsers.length, duplicates, added, needsCertSecret };
};

/** Le secret fourni doit retrouver au moins une signature de certificat existante de la base d'origine. */
const checkCertSecret = async (neon, certSecret) => {
  const certs = (
    await neon.query(
      'SELECT certificate_number, user_id, course_id, score, issued_at, verification_hash FROM certificates LIMIT 100',
    )
  ).rows;
  if (
    certs.length &&
    !certs.some((c) => certHash(certSecret, c, c.user_id) === c.verification_hash)
  )
    throw new Error(
      "CERT_SECRET incorrect : il ne correspond à aucun certificat existant de la base d'origine. Rien n'a été modifié.",
    );
};

export const mergeData = async (neon, supa, { log = console.log, certSecret } = {}) => {
  const neonTables = await listTables(neon);
  const supaTables = await listTables(supa);
  const dataTables = supaTables.filter((t) => !EXCLUDED_TABLES.has(t));

  // ---- Contrôles préalables : rien n'est écrit tant qu'ils ne sont pas tous passés ----
  for (const t of dataTables) {
    if (KNOWN_TABLES.has(t)) continue;
    const n = await countRows(supa, t);
    if (n > 0)
      throw new Error(
        `La table « ${t} » de la base cible contient ${n} lignes que la fusion ne sait pas traiter : arrêt, rien n'a été modifié.`,
      );
  }
  const plan = await planMerge(neon, supa);
  if (plan.needsCertSecret && !certSecret)
    throw new Error(
      "CERT_SECRET manquant : des certificats de la base cible changent de propriétaire et doivent être resignés. Ajoutez CERT_SECRET (celui de Render) dans .env.migration.local. Rien n'a été modifié.",
    );
  if (certSecret) await checkCertSecret(neon, certSecret);

  const copyTables = await sortByDependencies(
    supa,
    neonTables.filter((t) => !EXCLUDED_TABLES.has(t) && dataTables.includes(t)),
  );
  for (const t of neonTables.filter((x) => !EXCLUDED_TABLES.has(x) && !dataTables.includes(x)))
    log(`Attention : la table « ${t} » n'existe pas dans la cible, elle ne sera pas copiée.`);

  const report = {
    ok: false,
    merged: [],
    added: [],
    droppedPushSubscriptions: 0,
    resignedCertificates: 0,
    tables: [],
  };

  await neon.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); // photo cohérente, aucune écriture possible
  await supa.query('BEGIN');
  try {
    // Les écritures concurrentes sont bloquées le temps de la fusion : rien ne peut être perdu entre la photo et le remplacement
    await supa.query(`LOCK TABLE ${dataTables.map(quote).join(', ')} IN ACCESS EXCLUSIVE MODE`);
    const snap = {};
    for (const t of dataTables) snap[t] = (await supa.query(`SELECT * FROM ${quote(t)}`)).rows;
    for (const t of dataTables)
      if (!KNOWN_TABLES.has(t) && snap[t].length)
        throw new Error(
          `La table « ${t} » contient des données que la fusion ne sait pas traiter.`,
        );
    log(`  photo de la base cible : ${snap.users.length} comptes à conserver`);

    await supa.query(`TRUNCATE ${dataTables.map(quote).join(', ')}`);

    // ---- 1) Tout Neon, identifiants conservés ----
    let neonLacksVerification = false;
    for (const table of copyTables) {
      const { rows, srcCols } = await copyTable(neon, supa, table);
      if (table === 'users' && !srcCols.some((c) => c.name === 'email_verified_at'))
        neonLacksVerification = true;
      report.tables.push({ name: table, neon: rows });
      log(`  ${table} : ${rows} lignes de la base d'origine`);
    }
    if (neonLacksVerification)
      await supa.query(
        'UPDATE users SET email_verified_at = created_at WHERE email_verified_at IS NULL',
      );

    // ---- 2) Les données de la base cible, rattachées aux bons comptes ----
    const q = (sql, params) => supa.query(sql, params);
    const insert = async (
      table,
      row,
      { omit = [], map = {}, conflict = '', returning = false } = {},
    ) => {
      const cols = Object.keys(row).filter((c) => !omit.includes(c));
      const params = cols.map((c) => (map[c] ? map[c](row[c]) : row[c]));
      const res = await q(
        `INSERT INTO ${quote(table)} (${cols.map(quote).join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) ${conflict}${returning ? ' RETURNING id' : ''}`,
        params,
      );
      return returning ? res.rows[0].id : null;
    };

    const neonUsers = (await q('SELECT * FROM users')).rows;
    const byEmail = new Map(neonUsers.map((u) => [u.email.toLowerCase(), u]));
    const idMap = new Map(); // ancien identifiant (base cible) → identifiant définitif
    const carry = new Set(); // comptes dont sessions et liens à usage unique sont repris
    for (const s of snap.users) {
      const n = byEmail.get(s.email.toLowerCase());
      if (n) {
        const keeps = supabaseKeepsIdentity(s, n);
        if (keeps)
          await q(
            `UPDATE users SET name = $1, role = $2, title = $3, avatar = $4, password_hash = $5, settings = $6,
               terms_accepted_at = COALESCE($7, terms_accepted_at), terms_version = COALESCE($8, terms_version),
               email_verified_at = COALESCE($9, email_verified_at), migrated_at = COALESCE(migrated_at, $10),
               points = points + $11 WHERE id = $12`,
            [
              s.name,
              s.role,
              s.title,
              s.avatar,
              s.password_hash,
              s.settings,
              s.terms_accepted_at,
              s.terms_version,
              s.email_verified_at,
              s.migrated_at,
              s.points,
              n.id,
            ],
          );
        else await q('UPDATE users SET points = points + $1 WHERE id = $2', [s.points, n.id]);
        idMap.set(sk(s.id), n.id);
        if (keeps) carry.add(sk(s.id));
        report.merged.push({
          supabaseId: s.id,
          neonId: n.id,
          identity: keeps ? 'supabase' : 'neon',
        });
      } else {
        const newId = await insert('users', s, { omit: ['id'], returning: true });
        idMap.set(sk(s.id), newId);
        carry.add(sk(s.id));
        report.added.push({ supabaseId: s.id, newId });
      }
    }
    const uid = (id) => idMap.get(sk(id));
    const withUser = (row) => ({ ...row, user_id: uid(row.user_id) });

    for (const r of snap.lesson_progress)
      await insert('lesson_progress', withUser(r), { conflict: 'ON CONFLICT DO NOTHING' });
    for (const r of snap.certificates) {
      const finalId = uid(r.user_id);
      const moved = sk(finalId) !== sk(r.user_id);
      const row = withUser(r);
      if (moved) {
        row.verification_hash = certHash(certSecret, r, finalId);
        report.resignedCertificates += 1;
      }
      await insert('certificates', row, { omit: ['id'], conflict: 'ON CONFLICT DO NOTHING' });
    }
    for (const r of snap.quiz_results) await insert('quiz_results', withUser(r), { omit: ['id'] });
    for (const r of snap.ctf_solves)
      await insert('ctf_solves', withUser(r), { omit: ['id'], conflict: 'ON CONFLICT DO NOTHING' });
    for (const r of snap.points_by_source)
      await q(
        `INSERT INTO points_by_source (user_id, source, total) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, source) DO UPDATE SET total = points_by_source.total + EXCLUDED.total`,
        [uid(r.user_id), r.source, r.total],
      );
    for (const r of snap.points_daily)
      await q(
        `INSERT INTO points_daily (user_id, day, total) VALUES ($1, $2, $3)
         ON CONFLICT (user_id, day) DO UPDATE SET total = points_daily.total + EXCLUDED.total`,
        [uid(r.user_id), r.day, r.total],
      );
    for (const r of snap.points_daily_source)
      await q(
        `INSERT INTO points_daily_source (user_id, day, source, total) VALUES ($1, $2, $3, $4)
         ON CONFLICT (user_id, day, source) DO UPDATE SET total = points_daily_source.total + EXCLUDED.total`,
        [uid(r.user_id), r.day, r.source, r.total],
      );

    const postMap = new Map();
    for (const r of snap.posts)
      postMap.set(sk(r.id), await insert('posts', withUser(r), { omit: ['id'], returning: true }));
    for (const r of snap.post_comments)
      if (postMap.has(sk(r.post_id)))
        await insert(
          'post_comments',
          { ...withUser(r), post_id: postMap.get(sk(r.post_id)) },
          { omit: ['id'] },
        );
    for (const table of ['post_likes', 'post_reports'])
      for (const r of snap[table])
        if (postMap.has(sk(r.post_id)))
          await insert(
            table,
            { ...withUser(r), post_id: postMap.get(sk(r.post_id)) },
            { conflict: 'ON CONFLICT DO NOTHING' },
          );
    for (const r of snap.reviews)
      await insert('reviews', withUser(r), {
        omit: ['id'],
        conflict: 'ON CONFLICT (user_id) DO NOTHING',
      });

    // Sessions et liens à usage unique : repris seulement pour les comptes qui gardent l'identité de la base cible.
    // Un compte « Neon » face à une inscription non confirmée ne reprend AUCUNE session (pas de prise de compte).
    for (const table of ['sessions', 'email_verifications', 'password_resets'])
      for (const r of snap[table])
        if (carry.has(sk(r.user_id)))
          await insert(table, withUser(r), { conflict: 'ON CONFLICT DO NOTHING' });
    for (const r of snap.security_log)
      await insert(
        'security_log',
        { ...r, user_id: r.user_id == null ? null : (uid(r.user_id) ?? null) },
        { omit: ['id'] },
      );

    // Écartés : abonnements aux notifications (liés aux clés d'envoi de la base cible, qui ne sont pas reprises),
    // compteurs d'échecs de connexion (temporaires) et table meta (celle d'origine fait foi).
    report.droppedPushSubscriptions = snap.push_subscriptions.length;

    // ---- 3) Contrôles finals : tout est annulé au moindre écart ----
    const total = await countRows(supa, 'users');
    const expected = neonUsers.length + report.added.length;
    if (total !== expected)
      throw new Error(`Écart sur les comptes : ${expected} attendus, ${total} obtenus.`);
    for (const { name, neon: n } of report.tables) {
      const d = await countRows(supa, name);
      if (name === 'push_subscriptions' || name === 'meta' ? d !== n : d < n)
        throw new Error(
          `Écart de comptage sur « ${name} » : ${n} dans la base d'origine, ${d} après fusion.`,
        );
    }
    for (const col of (await listColumns(supa, 'users')).filter((c) => c.identity))
      await q(
        `SELECT setval(pg_get_serial_sequence('"users"', $1), (SELECT MAX(${quote(col.name)}) FROM users))`,
        [col.name],
      );

    await supa.query('COMMIT');
    report.ok = true;
  } catch (err) {
    await supa.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await neon.query('ROLLBACK').catch(() => {});
  }
  return report;
};
