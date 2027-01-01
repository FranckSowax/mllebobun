'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'js', 'panier.js'), 'utf8');
function navigateur() {
  const memoire = new Map();
  const n = { heure: Date.parse('2026-12-10T12:00:00Z'), memoire };
  const window = {};
  vm.runInNewContext(SOURCE, {
    window, document: { currentScript: null }, Date: { now: () => n.heure },
    localStorage: { getItem: k => (memoire.has(k) ? memoire.get(k) : null), setItem: (k, v) => memoire.set(k, v), removeItem: k => memoire.delete(k) }
  });
  n.panier = window.mllePanier;
  return n;
}
const plats = p => Array.from(p.lire().lines, l => l.dish);
const bol = { dish: 'boeuf', sups: ['sup_nems'], name: 'Bo Bún Bœuf', price: 1200, total: 1500 };
const nems = { dish: 'nems', sups: [], name: 'Nems', price: 600, total: 600 };
const liste = a => Array.from(a);

test('le panier garde des plats de pages différentes, suppléments et mode compris', () => {
  const { panier } = navigateur();
  panier.ecrire([bol, nems], 'drive');
  assert.deepEqual(plats(panier), ['boeuf', 'nems']);
  assert.deepEqual(liste(panier.lire().lines[0].sups), ['sup_nems']);
  assert.equal(panier.lire().mode, 'drive');
});
test('le panier expire après 3 heures', () => {
  const n = navigateur();
  n.panier.ecrire([bol], 'emporter');
  n.heure += 2.9 * 3600e3; assert.equal(plats(n.panier).length, 1);
  n.heure += 0.2 * 3600e3; assert.equal(plats(n.panier).length, 0);
});
test('une commande payée vide le panier une seule fois', () => {
  const { panier } = navigateur();
  panier.ecrire([bol], 'emporter');
  panier.vider('cs_live_abcdefghijklmnop');
  assert.deepEqual(plats(panier), []);
  panier.ecrire([nems], 'emporter');
  panier.vider('cs_live_abcdefghijklmnop'); // page merci rechargée
  assert.deepEqual(plats(panier), ['nems']);
});
test('contenu abîmé : panier vide, jamais d\'erreur', () => {
  const n = navigateur();
  for (const v of ['{', 'null', '{"lines":3}', JSON.stringify({ at: n.heure, lines: [null, { dish: '<img>' }] })]) {
    n.memoire.set('mlle_panier', v);
    assert.deepEqual(plats(n.panier), []);
  }
});
test('lien ?add= : ajoute depuis le site, ne double pas depuis un lien extérieur', () => {
  const { panier } = navigateur();
  assert.deepEqual(liste(panier.aAjouter(['boeuf'], ['boeuf'], true)), ['boeuf']);
  assert.deepEqual(liste(panier.aAjouter(['boeuf'], ['boeuf'], false)), []);
  assert.deepEqual(liste(panier.aAjouter(['boeuf', 'boeuf', 'nems'], ['boeuf'], false)), ['boeuf', 'nems']);
});
