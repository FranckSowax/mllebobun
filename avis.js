/* ============================================================
   MADEMOISELLE BOBÙN — demande d'avis Google par WhatsApp
   Un seul message par client, le lendemain de sa commande payée en ligne.
   Désactivé par défaut : s'allume dans le dashboard (Outils → Avis Google).

   Règles :
   - même message pour tous les clients, contents ou non, sans contrepartie
     (Google interdit de trier les clients ou de récompenser un avis) ;
   - seulement les commandes passées APRÈS l'activation ;
   - entre 11 h et 21 h, heure de Paris, un message au plus par passage ;
   - si l'équipe vient de prendre un client en charge, la demande est reportée de 48 h ;
   - l'état est écrit AVANT l'envoi : un doute ne provoque jamais de second message.
   ============================================================ */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LIEN = 'https://g.page/r/CXXDpdyP1qlUEBM/review';
const HEURE = 3600 * 1000;
const JOUR = 24 * HEURE;
const REPORT = 48 * HEURE;
const LIMITE = 5 * JOUR; // au-delà, la commande est trop ancienne pour demander un avis
const PASSAGE = 5 * 60 * 1000;

const MESSAGE = `Bonjour, merci pour votre commande chez Mademoiselle Bobùn 🍜

Qu’en avez-vous pensé ? Votre avis sur Google, quel qu’il soit, nous aide à progresser et guide les autres clients :
${LIEN}

Une question sur votre commande ? Répondez à ce message.
_Pour ne plus recevoir ce type de message, répondez STOP._`;

const parisFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
});
function paris(ms) {
  const p = Object.fromEntries(parisFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { jour: `${p.year}-${p.month}-${p.day}`, heure: Number(p.hour) };
}

function creer({ dataDir, commandes, numero, envoyer, reglages, equipe, maintenant = Date.now }) {
  const fichier = path.join(dataDir, 'avis.json');
  // clients : empreinte du numéro -> { etat, le } ; reports : empreinte -> date de fin
  let etat = { clients: {}, reports: {} };
  let lisible = true;
  try { etat = { ...etat, ...JSON.parse(fs.readFileSync(fichier, 'utf8')) }; }
  catch (e) {
    if (e.code !== 'ENOENT') { lisible = false; console.error('avis: état illisible, aucun envoi:', e.message); }
  }

  const cle = tel => crypto.createHash('sha256').update(tel).digest('hex').slice(0, 32);

  function enregistrer() {
    if (!lisible) return false;
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(fichier + '.tmp', JSON.stringify(etat));
      fs.renameSync(fichier + '.tmp', fichier);
      return true;
    } catch (e) { console.error('avis: enregistrement:', e.message); return false; }
  }

  function prochaine() {
    const now = maintenant();
    const ici = paris(now);
    if (ici.heure < 11 || ici.heure >= 21) return null;
    for (const o of commandes()) {
      if (o.status !== 'payée') continue; // ni démo, ni commande au comptoir
      const t = new Date(o.date).getTime();
      if (!(t >= reglages().avisDepuis) || t < now - LIMITE) continue;
      // le lendemain au plus tôt ; un jour de plus si la note parle d'un retrait « demain »
      if (paris(t + (/\bdemain\b/i.test(o.note || '') ? JOUR : 0)).jour >= ici.jour) continue;
      const tel = numero(o.phone);
      if (!/^\d{10,15}$/.test(tel) || tel === equipe) continue;
      const k = cle(tel);
      if (etat.clients[k] || etat.reports[k] > now) continue;
      return { tel, k };
    }
    return null;
  }

  let occupe = false;
  async function passage() {
    if (occupe || !lisible || reglages().avis !== true || !reglages().avisDepuis) return false;
    const c = prochaine();
    if (!c) return false;
    occupe = true;
    try {
      etat.clients[c.k] = { etat: 'en cours', le: new Date(maintenant()).toISOString() };
      if (!enregistrer()) { delete etat.clients[c.k]; return false; }
      let ok = false;
      try { ok = !!(await envoyer(c.tel, MESSAGE)); } catch (e) { console.error('avis envoi:', e.message); }
      etat.clients[c.k].etat = ok ? 'envoyé' : 'échec';
      enregistrer();
      return ok;
    } finally { occupe = false; }
  }

  return {
    MESSAGE,
    passage,
    demarrer() { setInterval(() => passage().catch(e => console.error('avis:', e.message)), PASSAGE).unref(); },
    // l'équipe s'occupe de ce client : on ne lui demande rien pendant 48 h
    reporter(tel) {
      const now = maintenant();
      for (const k of Object.keys(etat.reports)) if (etat.reports[k] < now) delete etat.reports[k];
      etat.reports[cle(tel)] = now + REPORT;
      enregistrer();
    },
    // vrai si le message est un STOP en réponse à une demande d'avis
    stop(tel, texte) {
      const c = etat.clients[cle(tel)];
      if (!c || !/^\s*stop[\s.!]*$/i.test(texte || '')) return false;
      c.etat = 'stop';
      enregistrer();
      return true;
    },
    bilan() {
      const v = Object.values(etat.clients);
      return { envoyes: v.filter(c => c.etat === 'envoyé' || c.etat === 'stop').length, echecs: v.filter(c => c.etat === 'échec').length };
    }
  };
}

module.exports = { creer, MESSAGE };
