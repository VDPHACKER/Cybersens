// Mémoire des actualités déjà vues : les nouveautés publiées pendant un arrêt ou un sommeil du serveur doivent
// quand même déclencher l'alerte au réveil (sans réseau : fetch simulé).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const news = await import('../server/news.mjs');
const realFetch = globalThis.fetch;

const rss = (titles) =>
  `<?xml version="1.0"?><rss><channel>${titles
    .map(
      (t, i) =>
        `<item><title>${t}</title><link>https://exemple.test/${t}</link>` +
        `<pubDate>Mon, 05 Oct 2026 10:0${i}:00 GMT</pubDate><description>Résumé</description></item>`,
    )
    .join('')}</channel></rss>`;

// Seule la source CERT-FR répond ; les autres échouent (HTTP 500)
const serve = (titles) => {
  globalThis.fetch = async (url) =>
    String(url).includes('cert.ssi.gouv.fr')
      ? new Response(rss(titles), { status: 200 })
      : new Response('', { status: 500 });
};
const idOf = (title) => `CERT-FR:https://exemple.test/${title}`;

let announced;
let saved;
const memoryStore = (initial, { failLoad = false, failSave = false } = {}) => ({
  load: async () => {
    if (failLoad) throw new Error('lecture impossible');
    return initial;
  },
  save: async (ids) => {
    if (failSave) throw new Error('écriture impossible');
    saved.push(ids);
  },
});

beforeEach(() => {
  news._resetForTest();
  announced = [];
  saved = [];
  news.onNewArticles((fresh) => announced.push(fresh.map((a) => a.title)));
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

test('redémarrage : un article publié pendant l’arrêt est annoncé au réveil', async () => {
  news.setKnownStore(memoryStore([idOf('A')]));
  serve(['A', 'B']); // B est paru pendant que le serveur dormait
  await news.getNews();
  assert.deepEqual(announced, [['B']]);
});

test('première installation (rien en mémoire) : on mémorise sans rien annoncer', async () => {
  news.setKnownStore(memoryStore(null));
  serve(['A', 'B']);
  await news.getNews();
  assert.deepEqual(announced, []);
  assert.equal(saved.length, 1);
  assert.deepEqual([...saved[0]].sort(), [idOf('A'), idOf('B')].sort());
});

test('une nouveauté annoncée est aussitôt mémorisée, pas de seconde annonce ensuite', async () => {
  news.setKnownStore(memoryStore([idOf('A')]));
  serve(['A', 'B']);
  await news.getNews();
  assert.ok(saved.at(-1).includes(idOf('B')), 'B est enregistré');

  news._expireCacheForTest();
  await news.getNews();
  assert.deepEqual(announced, [['B']], 'B n’est annoncé qu’une fois');
});

test('rien de nouveau : aucune écriture en base (économise la base)', async () => {
  news.setKnownStore(memoryStore([idOf('A'), idOf('B')]));
  serve(['A', 'B']);
  await news.getNews();
  news._expireCacheForTest();
  await news.getNews();
  assert.deepEqual(announced, []);
  assert.equal(saved.length, 0);
});

test('base illisible au démarrage : on se comporte comme une première installation, sans planter', async () => {
  news.setKnownStore(memoryStore(null, { failLoad: true }));
  serve(['A']);
  await news.getNews();
  assert.deepEqual(announced, []);
});

test('écriture impossible : l’alerte part quand même et l’actualité reste servie', async () => {
  news.setKnownStore(memoryStore([idOf('A')], { failSave: true }));
  serve(['A', 'B']);
  const result = await news.getNews();
  assert.deepEqual(announced, [['B']]);
  assert.equal(result.articles.length, 2);
});
