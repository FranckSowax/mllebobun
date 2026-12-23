/* npm test — Whapi et Google sont simulés : aucun envoi réel. */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { creer, adapterTexte, versIso, heureParis, typeFichier } = require('../diffusion');

const PNG = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(100)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(100)]);
const CHAINE = '120363000000000001@newsletter';

async function monter({ env = {}, dir, panne = {} } = {}) {
  dir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'diffusion-'));
  const envois = [];
  const rep = (j, status = 200) => new Response(JSON.stringify(j), { status });
  const fauxFetch = async (url, o = {}) => {
    const u = String(url);
    if (u.includes('/health')) return rep({ status: { text: panne.sante || 'AUTH' } });
    if (u.includes('/newsletters')) return rep({ newsletters: [{ id: CHAINE, name: 'Bobùn', subscribers_count: 12 }] });
    if (u.startsWith('https://raw.githubusercontent.com/')) return new Response(PNG);
    if (u.includes('oauth2')) return rep({ access_token: 'jeton' });
    envois.push({ url: u, corps: JSON.parse(o.body) });
    if (panne.chemin && u.includes(panne.chemin)) return rep({ error: { message: 'panne' } }, 500);
    return rep({ sent: true, searchUrl: 'https://g/x' });
  };
  const m = creer({
    dataDir: dir, publicUrl: 'https://site.test', whapiToken: 't', whapiUrl: 'https://whapi.test', equipe: '33600000000',
    page: __filename, env, fetch: fauxFetch, pause: 0,
    checkKey: (req, res, next) => req.headers['x-dash-key'] === 'k' ? next() : res.status(401).json({ error: 'clé invalide' })
  });
  const app = express().use(m.routeur);
  const srv = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${srv.address().port}`;
  const appel = async (chemin, corps, h = { 'x-dash-key': 'k' }) => {
    const brut = Buffer.isBuffer(corps);
    const r = await fetch(base + chemin, corps === undefined ? { headers: h }
      : { method: 'POST', headers: { ...h, 'Content-Type': brut ? 'application/octet-stream' : 'application/json' }, body: brut ? corps : JSON.stringify(corps) });
    return { status: r.status, j: await r.json().catch(() => null) };
  };
  return { m, dir, envois, panne, appel, base, fin: () => srv.close() };
}

test('heure de Paris, été et hiver', () => {
  assert.equal(versIso('2027-01-04T11:00'), '2027-01-04T10:00:00.000Z');
  assert.equal(versIso('2027-07-04T11:00'), '2027-07-04T09:00:00.000Z');
  assert.equal(versIso('2027-03-28T04:00'), '2027-03-28T02:00:00.000Z');
  assert.equal(versIso('2027-02-31T11:00'), null);
  assert.equal(versIso('demain'), null);
  assert.equal(heureParis('2027-07-04T09:00:00Z'), '2027-07-04T11:00');
});

test('textes Instagram adaptés à WhatsApp et à Google', () => {
  const t = 'Nems, 6 €.\n\nCommandez en direct : lien en bio, ou WhatsApp 07 70 27 16 88.\n200 bis rue Malbec.\n\n#bordeaux #bobun';
  assert.equal(adapterTexte(t, 'whatsapp', 'https://site.test'),
    'Nems, 6 €.\n\nCommandez en direct : https://site.test/?utm_source=wa&utm_campaign=diffusion\n200 bis rue Malbec.');
  assert.equal(adapterTexte(t, 'google', 'https://site.test'), 'Nems, 6 €.\n\n200 bis rue Malbec.');
  assert.equal(adapterTexte('Appelez le +33 7 70 27 16 88', 'google', ''), '');
});

test('type réel du fichier', () => {
  assert.equal(typeFichier(PNG), 'png');
  assert.equal(typeFichier(MP4), 'mp4');
  assert.equal(typeFichier(Buffer.from('<html>un faux png</html>')), null);
});

test('clé exigée, formats refusés', async () => {
  const s = await monter();
  assert.equal((await s.appel('/api/diffusion', undefined, {})).status, 401);
  assert.equal((await s.appel('/api/diffusion/medias', PNG, {})).status, 401);
  assert.equal((await s.appel('/api/diffusion/medias', Buffer.from('pas une image du tout'))).status, 415);
  assert.equal((await s.appel('/api/diffusion/medias', Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024)]))).status, 413);
  assert.equal((await s.appel('/api/diffusion/medias', Buffer.alloc(18 * 1024 * 1024))).status, 413);
  s.fin();
});

test('un dépôt d’agent attend toujours la validation', async () => {
  const s = await monter({ env: { AGENT_DIFFUSION_KEY: 'agent' } });
  const lot = { fichiers: [
    { url: 'https://raw.githubusercontent.com/FranckSowax/mllebobun/b/x.png', titre: 'A', texte: 'Bonjour #x', date: '2020-01-01T10:00', reference: 'p1', etat: 'programmee' },
    { url: 'https://raw.githubusercontent.com/autre/depot/x.png' },
    { contenu: MP4.toString('base64'), titre: 'Vidéo', canaux: ['statut', 'google'] }
  ] };
  assert.equal((await s.appel('/api/agent/diffusion', lot, { 'x-agent-key': 'non' })).status, 401);
  assert.equal((await s.appel('/api/agent/diffusion', lot, { 'x-dash-key': 'k' })).status, 401);
  const r = (await s.appel('/api/agent/diffusion', lot, { 'x-agent-key': 'agent' })).j.resultats;
  assert.deepEqual(r.map(x => x.ok), [true, false, true]);
  await s.m.tic();
  assert.equal(s.envois.length, 0);
  assert.ok(s.m.etat().publications.every(p => p.etat === 'a_valider'));
  assert.equal(s.m.etat().publications[1].canaux.google, false);
  const encore = (await s.appel('/api/agent/diffusion', { fichiers: [lot.fichiers[0]] }, { 'x-agent-key': 'agent' })).j.resultats;
  assert.equal(encore[0].deja_recu, true);
  assert.equal(s.m.etat().publications.length, 2);
  s.fin();
});

test('dépôt d’agent fermé sans clé configurée', async () => {
  const s = await monter();
  assert.equal((await s.appel('/api/agent/diffusion', { fichiers: [{}] }, { 'x-agent-key': '' })).status, 503);
  s.fin();
});

test('programmation puis publication, une seule fois', async () => {
  const s = await monter();
  const p = (await s.appel('/api/diffusion/medias?titre=Nems', PNG)).j;
  assert.equal((await fetch(s.base + p.url)).status, 200);
  assert.equal((await s.appel('/api/diffusion/reglages', { chaine_id: 'x@newsletter' })).status, 400);
  assert.equal((await s.appel('/api/diffusion/' + p.id, { canaux: { statut: true, chaine: true }, texte: 'Bonjour' })).status, 200);
  assert.equal((await s.appel(`/api/diffusion/${p.id}/programmer`, {})).status, 400); // chaîne non choisie
  await s.appel('/api/diffusion/reglages', { chaine_id: CHAINE });
  assert.equal((await s.appel(`/api/diffusion/${p.id}/programmer`, {})).status, 400); // pas de date
  const dans1h = new Date(Date.now() + 3600e3);
  await s.appel('/api/diffusion/' + p.id, { date: heureParis(dans1h) });
  assert.equal((await s.appel(`/api/diffusion/${p.id}/programmer`, {})).j.etat, 'programmee');
  assert.equal((await s.appel('/api/diffusion/' + p.id, { texte: 'change' })).status, 409);
  await s.m.tic();
  assert.equal(s.envois.length, 0);
  await Promise.all([s.m.tic(Date.now() + 3700e3), s.m.tic(Date.now() + 3700e3)]);
  assert.deepEqual(s.envois.map(e => e.url), ['https://whapi.test/stories', 'https://whapi.test/messages/image']);
  assert.deepEqual(s.envois[1].corps, { to: CHAINE, media: 'https://site.test' + p.url, caption: 'Bonjour' });
  assert.equal(s.m.etat().publications[0].etat, 'publiee');
  s.fin();
});

test('un canal en panne : seul lui est renvoyé', async () => {
  const s = await monter({ panne: { chemin: '/messages/' } });
  await s.appel('/api/diffusion/reglages', { chaine_id: CHAINE });
  const p = (await s.appel('/api/diffusion/medias', PNG)).j;
  await s.appel(`/api/diffusion/${p.id}/publier`, {}); await s.m.tic();
  let q = s.m.etat().publications[0];
  assert.equal(q.etat, 'echec'); assert.equal(q.resultats.statut.ok, true); assert.equal(q.resultats.chaine.ok, false);
  s.panne.chemin = null; s.envois.length = 0;
  await s.appel(`/api/diffusion/${p.id}/publier`, {}); await s.m.tic();
  assert.deepEqual(s.envois.map(e => e.url), ['https://whapi.test/messages/image']);
  assert.equal(s.m.etat().publications[0].etat, 'publiee');
  s.fin();
});

test('WhatsApp déconnecté : rien n’est envoyé', async () => {
  const s = await monter({ panne: { sante: 'QR' } });
  const p = (await s.appel('/api/diffusion/medias', PNG)).j;
  await s.appel(`/api/diffusion/${p.id}/publier`, {}); await s.m.tic();
  assert.equal(s.envois.length, 0);
  assert.match(s.m.etat().publications[0].resultats.statut.erreur, /pas connecté/);
  s.fin();
});

test('redémarrage pendant un envoi, et créneau manqué : pas de publication automatique', async () => {
  const a = await monter();
  const p = (await a.appel('/api/diffusion/medias', PNG)).j;
  await a.appel('/api/diffusion/medias', PNG);
  a.fin();
  const f = path.join(a.dir, 'diffusion', 'publications.json');
  const e = JSON.parse(fs.readFileSync(f, 'utf8'));
  e.publications[0].etat = 'en_cours';
  e.publications[1].etat = 'programmee'; e.publications[1].date = new Date(Date.now() - 5 * 3600e3).toISOString();
  fs.writeFileSync(f, JSON.stringify(e));
  const b = await monter({ dir: a.dir });
  await b.m.tic();
  assert.equal(b.envois.length, 0);
  const l = b.m.etat().publications;
  assert.match(l.find(x => x.id === p.id).resultats.statut.erreur, /redémarrage/);
  assert.match(l[1].erreur, /Créneau manqué/);
  b.fin();
});

test('fiche Google : refusée sans connexion, bon format une fois connectée, repli à la main', async () => {
  const s = await monter();
  const p = (await s.appel('/api/diffusion/medias', PNG)).j;
  await s.appel('/api/diffusion/' + p.id, { canaux: { google: true }, texte_google: 'Nems' });
  assert.equal((await s.appel(`/api/diffusion/${p.id}/publier`, {})).status, 400);
  assert.equal((await s.appel(`/api/diffusion/${p.id}/google-fait`, {})).j.etat, 'publiee');
  s.fin();
  const g = await monter({ env: { GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b', GOOGLE_REFRESH_TOKEN: 'c', GOOGLE_LOCATION: 'accounts/1/locations/2' } });
  const q = (await g.appel('/api/diffusion/medias', PNG)).j;
  await g.appel('/api/diffusion/' + q.id, { canaux: { google: true }, texte_google: 'Nems' });
  await g.appel(`/api/diffusion/${q.id}/publier`, {}); await g.m.tic();
  assert.equal(g.envois[0].url, 'https://mybusiness.googleapis.com/v4/accounts/1/locations/2/localPosts');
  assert.equal(g.envois[0].corps.media[0].sourceUrl, 'https://site.test' + q.url);
  assert.equal(g.m.etat().publications[0].etat, 'publiee');
  g.fin();
});
