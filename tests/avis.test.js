'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { creer } = require('../avis');

const T = s => new Date(s).getTime(); // heure de Paris = +01:00 en décembre
const cmd = (phone, date, plus = {}) => ({ phone, date: new Date(date).toISOString(), status: 'payée', note: '', ...plus });

function banc(commandes, opts = {}) {
  const b = { now: T('2026-12-10T12:00:00+01:00'), envois: [], reglages: { avis: true, avisDepuis: T('2026-12-01T00:00:00+01:00') }, dir: opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'avis-')), echoue: false };
  b.creer = () => creer({
    dataDir: b.dir, commandes: () => commandes, numero: p => String(p || '').replace(/\D/g, ''), equipe: '33999999999',
    reglages: () => b.reglages, maintenant: () => b.now,
    envoyer: async (to, body) => { b.envois.push(to); if (b.echoue) throw new Error('500'); return { sent: true, body }; }
  });
  b.avis = b.creer();
  return b;
}
const HIER = '2026-12-09T19:30:00+01:00';

test('désactivé : aucun envoi', async () => {
  const b = banc([cmd('33611111111', HIER)]); b.reglages.avis = false;
  assert.equal(await b.avis.passage(), false); assert.deepEqual(b.envois, []);
});
test('le lendemain, une seule fois, même après une nouvelle commande ou un redémarrage', async () => {
  const l = [cmd('33611111111', HIER)]; const b = banc(l);
  assert.equal(await b.avis.passage(), true);
  l.push(cmd('33611111111', '2026-12-10T12:00:00+01:00')); b.now += 24 * 36e5;
  await b.avis.passage(); b.avis = b.creer(); await b.avis.passage();
  assert.deepEqual(b.envois, ['33611111111']);
});
test('jamais le jour même, ni la nuit', async () => {
  const b = banc([cmd('33611111111', '2026-12-10T08:00:00+01:00')]); await b.avis.passage();
  b.now = T('2026-12-11T10:59:00+01:00'); await b.avis.passage();
  b.now = T('2026-12-11T21:00:00+01:00'); await b.avis.passage(); assert.deepEqual(b.envois, []);
  b.now = T('2026-12-12T11:00:00+01:00'); await b.avis.passage(); assert.equal(b.envois.length, 1);
});
test('retrait « demain » : un jour de plus', async () => {
  const b = banc([cmd('33611111111', HIER, { note: 'retrait demain 20h' })]);
  await b.avis.passage(); assert.equal(b.envois.length, 0);
  b.now += 24 * 36e5; await b.avis.passage(); assert.equal(b.envois.length, 1);
});
test('exclus : avant activation, trop ancienne, démo, comptoir, sans numéro, équipe', async () => {
  const b = banc([cmd('33611111111', '2026-12-04T12:00:00+01:00'), cmd('33622222222', HIER, { status: 'démo' }),
    cmd('33633333333', HIER, { status: 'sur place' }), cmd('', HIER), cmd('33999999999', HIER)]);
  await b.avis.passage(); b.reglages.avisDepuis = b.now;
  assert.deepEqual(b.envois, []);
  const c = banc([cmd('33611111111', HIER)]); c.reglages.avisDepuis = T('2026-12-10T00:00:00+01:00');
  await c.avis.passage(); assert.deepEqual(c.envois, []);
});
test('un message au plus par passage', async () => {
  const b = banc([cmd('33611111111', HIER), cmd('33622222222', HIER)]);
  await Promise.all([b.avis.passage(), b.avis.passage()]); assert.equal(b.envois.length, 1);
  await b.avis.passage(); assert.equal(b.envois.length, 2);
});
test('client pris en charge par l’équipe : reporté de 48 h, pas écarté', async () => {
  const b = banc([cmd('33611111111', HIER)]); b.avis.reporter('33611111111');
  await b.avis.passage(); assert.equal(b.envois.length, 0);
  b.now += 48 * 36e5 + 1; await b.avis.passage(); assert.equal(b.envois.length, 1);
});
test('échec d’envoi : pas de second essai', async () => {
  const b = banc([cmd('33611111111', HIER)]); b.echoue = true; await b.avis.passage(); b.echoue = false; await b.avis.passage();
  assert.equal(b.envois.length, 1); assert.equal(b.avis.bilan().echecs, 1);
});
test('état illisible : aucun envoi et fichier conservé', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avis-')); fs.writeFileSync(path.join(dir, 'avis.json'), '{cassé');
  const b = banc([cmd('33611111111', HIER)], { dir }); b.avis.reporter('33611111111'); await b.avis.passage();
  assert.equal(b.envois.length, 0); assert.equal(fs.readFileSync(path.join(dir, 'avis.json'), 'utf8'), '{cassé');
});
test('STOP : seulement en réponse à une demande', async () => {
  const b = banc([cmd('33611111111', HIER)]);
  assert.equal(b.avis.stop('33611111111', 'STOP'), false); await b.avis.passage();
  assert.equal(b.avis.stop('33611111111', 'stop le drive ?'), false); assert.equal(b.avis.stop('33611111111', ' Stop. '), true);
});
