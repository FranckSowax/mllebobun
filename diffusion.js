/* ============================================================
   MADEMOISELLE BOBÙN — Diffusion (page /dashboard/diffusion)
   Réception des visuels et vidéos (dépôt manuel ou agents), validation,
   programmation, puis publication sur :
     - statut   : statut WhatsApp (Whapi POST /stories)
     - chaine   : chaîne WhatsApp (Whapi POST /messages/image|video)
     - google   : fiche Google (Business Profile API v4, localPosts)
   Règle : tout contenu reçu attend une validation humaine. Un dépôt
   d'agent ne peut ni valider, ni publier.
   Stockage : DATA_DIR/diffusion (volume Railway), aucune table à créer.
   Variables d'environnement (toutes facultatives) :
     AGENT_DIFFUSION_KEY    clé de dépôt des agents (sinon route fermée)
     AGENT_MEDIA_HOSTS      adresses https autorisées pour les dépôts par lien
     GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
     GOOGLE_LOCATION        accounts/<id>/locations/<id>
   ============================================================ */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const CANAUX = ['statut', 'chaine', 'google'];
const MO = 1024 * 1024;
const TYPES = {
  jpg: { genre: 'image', mime: 'image/jpeg', max: 5 * MO },
  png: { genre: 'image', mime: 'image/png', max: 5 * MO },
  mp4: { genre: 'video', mime: 'video/mp4', max: 16 * MO } // limite WhatsApp
};
const MAX_TEXTE = { whatsapp: 1000, google: 1500 };
const RETARD_MAX = 2 * 3600 * 1000; // serveur arrêté : au-delà, on ne publie plus en retard
const FUSEAU = 'Europe/Paris';

/* ---------- Fonctions pures ---------- */

// type réel du fichier, lu dans ses premiers octets (le nom et le type annoncés ne font pas foi)
function typeFichier(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.readUInt32BE(0) === 0x89504e47) return 'png';
  if (buf.toString('latin1', 4, 8) === 'ftyp' && buf.toString('latin1', 8, 10) !== 'qt') return 'mp4';
  return null;
}

// « 2027-01-04T11:00 » (heure de Paris) ou date ISO avec fuseau → ISO UTC, null si invalide
function versIso(valeur) {
  const s = String(valeur || '').trim();
  if (!s) return null;
  if (/(Z|[+-]\d\d:?\d\d)$/.test(s) && s.includes('T')) {
    const d = new Date(s);
    return isNaN(d) ? null : d.toISOString();
  }
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(:\d\d)?$/.exec(s);
  if (!m) return null;
  const voulu = Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5]);
  if (new Date(voulu).toISOString().slice(0, 16) !== s.slice(0, 16)) return null; // 31 février…
  let t = voulu;
  for (let i = 0; i < 2; i++) t += voulu - Date.parse(heureParis(t) + ':00Z');
  return new Date(t).toISOString();
}
// instant → « 2027-01-04T11:00 » à Paris
function heureParis(t) {
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-GB', {
    timeZone: FUSEAU, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
  }).formatToParts(new Date(t))) p[x.type] = x.value;
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/* Les textes reçus sont écrits pour Instagram. WhatsApp : pas de hashtags, et un vrai
   lien à la place de « lien en bio ». Google : refuse en plus les numéros de téléphone. */
function adapterTexte(texte, canal, site) {
  const lien = `${site}/?utm_source=wa&utm_campaign=diffusion`;
  const lignes = String(texte || '').replace(/\r/g, '').split('\n').map(l => {
    let x = l.replace(/(^|\s)#[\p{L}\p{N}_]+/gu, '').trimEnd();
    if (/lien (en|dans la) bio/i.test(x)) x = canal === 'whatsapp' ? `Commandez en direct : ${lien}` : '';
    else if (canal === 'google' && /(\+33|\b0)\s?[1-9]([ .-]?\d\d){4}\b/.test(x)) x = '';
    return x;
  });
  return lignes.join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX_TEXTE[canal]);
}

function canauxPropres(c) {
  const out = {};
  for (const k of CANAUX) out[k] = !!(c && (Array.isArray(c) ? c.includes(k) : c[k]));
  return out;
}

function memeCle(a, b) {
  const h = x => crypto.createHash('sha256').update(String(x)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

const erreurHttp = (status, message) => Object.assign(new Error(message), { status });

/* ---------- Module ---------- */

function creer({ dataDir, publicUrl, checkKey, whapiToken, whapiUrl, equipe, page, env = process.env, fetch = globalThis.fetch, pause = 3000 }) {
  const DIR = path.join(dataDir, 'diffusion');
  const MEDIAS = path.join(DIR, 'medias');
  const FICHIER = path.join(DIR, 'publications.json');
  const SITE = publicUrl || 'https://www.mademoisellebobun.com';
  const routeur = express.Router();

  let etat = { reglages: { chaine_id: '', chaine_nom: '' }, publications: [] };
  if (fs.existsSync(FICHIER)) {
    // un fichier illisible n'est jamais écrasé : il est mis de côté
    try { etat = { ...etat, ...JSON.parse(fs.readFileSync(FICHIER, 'utf8')) }; }
    catch (e) {
      console.error('diffusion: publications.json illisible, mis de côté —', e.message);
      fs.renameSync(FICHIER, `${FICHIER}.illisible-${Date.now()}`);
    }
  }
  function enregistrer() {
    fs.mkdirSync(MEDIAS, { recursive: true });
    fs.writeFileSync(FICHIER + '.tmp', JSON.stringify(etat, null, 1));
    fs.renameSync(FICHIER + '.tmp', FICHIER);
  }

  // coupure pendant un envoi : on ignore s'il est parti, donc jamais de renvoi automatique
  for (const p of etat.publications) {
    if (p.etat !== 'en_cours') continue;
    p.etat = 'echec';
    for (const c of CANAUX) {
      if (p.canaux[c] && !(p.resultats[c] && p.resultats[c].ok)) {
        p.resultats[c] = { ok: false, at: new Date().toISOString(), erreur: 'Envoi interrompu par un redémarrage. Vérifiez sur le canal avant de réessayer.' };
      }
    }
  }

  const trouver = id => {
    const p = etat.publications.find(x => x.id === id);
    if (!p) throw erreurHttp(404, 'Publication introuvable.');
    return p;
  };
  const urlMedia = p => `${SITE}/media/diffusion/${p.fichier}`;

  /* ---------- Whapi ---------- */

  async function appelWhapi(chemin, corps) {
    if (!whapiToken) throw new Error('Whapi non configuré');
    const res = await fetch(whapiUrl + chemin, {
      method: corps ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${whapiToken}`, ...(corps ? { 'Content-Type': 'application/json' } : {}) },
      body: corps ? JSON.stringify(corps) : undefined,
      signal: AbortSignal.timeout(corps ? 90000 : 15000)
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) {
      const e = j && (j.error || j.message);
      throw new Error(`Whapi ${res.status} : ${String((e && (e.details || e.message)) || e || 'erreur').slice(0, 200)}`);
    }
    if (corps && j && j.sent === false) throw new Error('Whapi : message non envoyé');
    return j || {};
  }
  async function santeWhatsapp() {
    if (!whapiToken) return { ok: false, statut: 'non configuré' };
    try {
      const h = await appelWhapi('/health?wakeup=true');
      const statut = String((h.status && h.status.text) || 'inconnu');
      return { ok: statut === 'AUTH', statut };
    } catch (e) { return { ok: false, statut: e.message.slice(0, 120) }; }
  }
  async function chaines() {
    const r = await appelWhapi('/newsletters?count=100');
    return (r.newsletters || []).filter(n => /@newsletter$/.test(String(n.id || ''))).map(n => ({
      id: n.id, nom: n.name || n.id, abonnes: n.subscribers_count != null ? n.subscribers_count : (n.subscribers != null ? n.subscribers : null)
    }));
  }

  /* ---------- Fiche Google ---------- */

  const googlePret = () => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN &&
    /^accounts\/[^/]+\/locations\/[^/]+$/.test(env.GOOGLE_LOCATION || ''));

  async function publierGoogle(p) {
    const jeton = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
        refresh_token: env.GOOGLE_REFRESH_TOKEN, grant_type: 'refresh_token'
      }),
      signal: AbortSignal.timeout(20000)
    });
    const j = await jeton.json().catch(() => ({}));
    if (!jeton.ok || !j.access_token) throw new Error(`Google : connexion refusée (${j.error || jeton.status})`);
    const res = await fetch(`https://mybusiness.googleapis.com/v4/${env.GOOGLE_LOCATION}/localPosts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${j.access_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        languageCode: 'fr', topicType: 'STANDARD', summary: p.texte_google,
        callToAction: { actionType: 'ORDER', url: `${SITE}/?utm_source=google&utm_medium=fiche&utm_campaign=diffusion` },
        media: [{ mediaFormat: 'PHOTO', sourceUrl: urlMedia(p) }]
      }),
      signal: AbortSignal.timeout(60000)
    });
    const r = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Google ${res.status} : ${String((r.error && r.error.message) || 'erreur').slice(0, 200)}`);
    if (r.state === 'REJECTED') throw new Error('Google a refusé le post.');
    return r.searchUrl || '';
  }

  /* ---------- Réception ---------- */

  function recevoir(buf, infos) {
    const ext = typeFichier(buf);
    if (!ext) throw erreurHttp(415, 'Format refusé : photo JPEG ou PNG, vidéo MP4.');
    const t = TYPES[ext];
    if (buf.length > t.max) throw erreurHttp(413, `Fichier trop lourd : ${t.max / MO} Mo au plus pour une ${t.genre === 'video' ? 'vidéo' : 'photo'}.`);
    const texte = String(infos.texte || '');
    const p = {
      id: crypto.randomUUID(),
      titre: String(infos.titre || 'Sans titre').trim().slice(0, 100) || 'Sans titre',
      source: infos.source,
      reference: String(infos.reference || '').slice(0, 120),
      fichier: `${crypto.randomBytes(16).toString('hex')}.${ext}`,
      genre: t.genre, taille: buf.length,
      texte: String(infos.texte_whatsapp || adapterTexte(texte, 'whatsapp', SITE)).slice(0, MAX_TEXTE.whatsapp),
      texte_google: String(infos.texte_google || adapterTexte(texte, 'google', SITE)).slice(0, MAX_TEXTE.google),
      canaux: infos.canaux ? canauxPropres(infos.canaux) : { statut: true, chaine: !!etat.reglages.chaine_id, google: false },
      date: versIso(infos.date),
      etat: 'a_valider', resultats: {},
      recu_le: new Date().toISOString()
    };
    if (p.genre === 'video') p.canaux.google = false;
    fs.mkdirSync(MEDIAS, { recursive: true });
    fs.writeFileSync(path.join(MEDIAS, p.fichier), buf);
    etat.publications.push(p);
    enregistrer();
    return p;
  }

  /* ---------- Publication ---------- */

  const attendre = ms => new Promise(r => setTimeout(r, ms));

  const toutParti = p => CANAUX.every(c => !p.canaux[c] || (p.resultats[c] && p.resultats[c].ok));

  function verifierPubliable(p) {
    const c = CANAUX.filter(k => p.canaux[k] && !(p.resultats[k] && p.resultats[k].ok));
    if (!c.length) throw erreurHttp(400, 'Choisissez au moins un canal.');
    if (c.includes('chaine') && !etat.reglages.chaine_id) throw erreurHttp(400, 'Choisissez d’abord la chaîne WhatsApp en haut de la page.');
    if (c.includes('google') && !googlePret()) throw erreurHttp(400, 'La fiche Google n’est pas encore connectée : décochez-la, ou publiez-la à la main.');
    if (c.includes('google') && p.genre === 'video') throw erreurHttp(400, 'La fiche Google n’accepte ici que les photos.');
    if (c.includes('google') && !p.texte_google) throw erreurHttp(400, 'Ajoutez un texte pour la fiche Google.');
    return c;
  }

  // l'état « en cours » est écrit sur le disque AVANT le premier envoi : jamais de double publication
  async function publier(p) {
    const aFaire = verifierPubliable(p);
    p.etat = 'en_cours';
    enregistrer();
    const wa = aFaire.some(c => c !== 'google') ? await santeWhatsapp() : { ok: true };
    for (const canal of aFaire) {
      const r = { ok: true, at: '' };
      try {
        if (canal === 'google') r.lien = await publierGoogle(p);
        else {
          if (!wa.ok) throw new Error(`WhatsApp n’est pas connecté (${wa.statut}). Rien n’a été envoyé.`);
          const corps = { media: urlMedia(p), ...(p.texte ? { caption: p.texte } : {}) };
          if (canal === 'statut') await appelWhapi('/stories', corps);
          else await appelWhapi(`/messages/${p.genre}`, { to: etat.reglages.chaine_id, ...corps });
          await attendre(pause);
        }
      } catch (e) {
        r.ok = false;
        r.erreur = e.name === 'TimeoutError' ? 'Pas de réponse à temps. Vérifiez sur le canal avant de réessayer.' : e.message;
        console.error(`diffusion ${canal}:`, e.message);
      }
      r.at = new Date().toISOString();
      p.resultats[canal] = r;
      enregistrer();
    }
    p.etat = toutParti(p) ? 'publiee' : 'echec';
    if (p.etat === 'publiee') p.publiee_le = new Date().toISOString();
    enregistrer();
  }

  // une seule publication à la fois
  let file = Promise.resolve();
  function enFile(p) {
    file = file.then(() => p.etat === 'programmee' ? publier(p) : null).catch(e => {
      console.error('diffusion:', e.message);
      p.etat = 'echec'; p.erreur = e.message;
      try { enregistrer(); } catch (e2) { console.error('diffusion:', e2.message); }
    });
    return file;
  }
  async function tic(maintenant = Date.now()) {
    for (const p of etat.publications) {
      if (p.etat !== 'programmee' || !p.date) continue;
      const retard = maintenant - Date.parse(p.date);
      if (retard < 0) continue;
      if (retard > RETARD_MAX) {
        p.etat = 'echec';
        p.erreur = 'Créneau manqué : le serveur était arrêté. Choisissez une nouvelle date.';
        enregistrer();
      } else enFile(p);
    }
    return file;
  }

  /* ---------- Routes ---------- */

  const json = express.json({ limit: '30kb' });
  const route = fn => async (req, res) => {
    try { res.json(await fn(req)); }
    catch (e) {
      if (!e.status) console.error('diffusion:', e);
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Erreur du serveur.' });
    }
  };
  const vue = p => ({ ...p, url: `/media/diffusion/${p.fichier}`, date_paris: p.date ? heureParis(p.date) : '' });

  routeur.get('/dashboard/diffusion', (req, res) => res.sendFile(page));

  // les serveurs de Whapi et de Google viennent chercher le fichier ici (nom impossible à deviner)
  routeur.get('/media/diffusion/:f', (req, res) => {
    if (!/^[a-f0-9]{32}\.(jpg|png|mp4)$/.test(req.params.f)) return res.sendStatus(404);
    res.set('X-Robots-Tag', 'noindex');
    res.sendFile(path.join(MEDIAS, req.params.f), { maxAge: '1d', dotfiles: 'allow' }, e => { if (e && !res.headersSent) res.sendStatus(404); });
  });

  routeur.get('/api/diffusion', checkKey, route(async () => ({
    publications: etat.publications.map(vue).reverse(),
    reglages: etat.reglages, google: googlePret(), depot_agents: !!env.AGENT_DIFFUSION_KEY, apercu: !!equipe,
    maintenant_paris: heureParis(Date.now())
  })));

  routeur.get('/api/diffusion/canaux', checkKey, route(async () => {
    const whatsapp = await santeWhatsapp();
    const r = { whatsapp, chaines: [] };
    if (whatsapp.ok) {
      try { r.chaines = await chaines(); } catch (e) { r.erreur_chaines = e.message; }
    }
    return r;
  }));

  routeur.post('/api/diffusion/reglages', checkKey, json, route(async req => {
    const id = String((req.body || {}).chaine_id || '');
    if (id) {
      const c = (await chaines()).find(x => x.id === id);
      if (!c) throw erreurHttp(400, 'Chaîne introuvable sur ce numéro WhatsApp.');
      etat.reglages = { chaine_id: c.id, chaine_nom: c.nom };
    } else etat.reglages = { chaine_id: '', chaine_nom: '' };
    enregistrer();
    return etat.reglages;
  }));

  routeur.post('/api/diffusion/medias', checkKey, express.raw({ type: () => true, limit: '17mb' }), route(async req =>
    vue(recevoir(Buffer.isBuffer(req.body) ? req.body : null, { titre: req.query.titre, source: 'manuel' }))));

  routeur.post('/api/diffusion/:id', checkKey, json, route(async req => {
    const p = trouver(req.params.id);
    if (!['a_valider', 'echec'].includes(p.etat)) throw erreurHttp(409, 'Retirez d’abord cette publication du calendrier pour la modifier.');
    const b = req.body || {};
    const n = {};
    if (typeof b.titre === 'string') n.titre = b.titre.trim().slice(0, 100) || 'Sans titre';
    if (typeof b.texte === 'string') n.texte = b.texte.trim().slice(0, MAX_TEXTE.whatsapp);
    if (typeof b.texte_google === 'string') n.texte_google = b.texte_google.trim().slice(0, MAX_TEXTE.google);
    if (b.canaux) {
      n.canaux = canauxPropres(b.canaux);
      for (const c of CANAUX) if (p.resultats[c] && p.resultats[c].ok) n.canaux[c] = true; // déjà parti
    }
    if (b.date !== undefined) {
      n.date = versIso(b.date);
      if (b.date && !n.date) throw erreurHttp(400, 'Date invalide.');
    }
    Object.assign(p, n);
    enregistrer();
    return vue(p);
  }));

  routeur.post('/api/diffusion/:id/:action', checkKey, json, route(async req => {
    const p = trouver(req.params.id);
    const attend = (...etats) => { if (!etats.includes(p.etat)) throw erreurHttp(409, 'Cette publication a changé d’état. Rechargez la page.'); };
    switch (req.params.action) {
      case 'programmer':
        attend('a_valider', 'echec');
        verifierPubliable(p);
        if (!p.date || Date.parse(p.date) <= Date.now()) throw erreurHttp(400, 'Choisissez une date à venir.');
        p.etat = 'programmee'; delete p.erreur;
        enregistrer();
        break;
      case 'publier':
        attend('a_valider', 'echec', 'programmee');
        verifierPubliable(p);
        p.etat = 'programmee'; p.date = new Date().toISOString(); delete p.erreur;
        enregistrer();
        enFile(p); // la page suit l'avancement
        break;
      case 'retirer':
        attend('programmee');
        p.etat = 'a_valider';
        enregistrer();
        break;
      case 'apercu': {
        if (!equipe) throw erreurHttp(400, 'Aucun numéro d’équipe configuré.');
        try { await appelWhapi(`/messages/${p.genre}`, { to: equipe, media: urlMedia(p), caption: p.texte }); }
        catch (e) { throw erreurHttp(502, e.message); }
        break;
      }
      case 'google-fait':
        // publié à la main sur la fiche : on garde la trace
        attend('a_valider', 'programmee', 'echec', 'publiee');
        p.canaux.google = true;
        p.resultats.google = { ok: true, manuel: true, at: new Date().toISOString() };
        if (toutParti(p)) { p.etat = 'publiee'; p.publiee_le = p.publiee_le || p.resultats.google.at; }
        enregistrer();
        break;
      case 'supprimer':
        if (p.etat === 'en_cours') throw erreurHttp(409, 'Publication en cours d’envoi.');
        etat.publications = etat.publications.filter(x => x !== p);
        enregistrer();
        fs.rmSync(path.join(MEDIAS, p.fichier), { force: true });
        break;
      default: throw erreurHttp(404, 'Action inconnue.');
    }
    return vue(p);
  }));

  /* ---------- Dépôt par les agents : toujours « à valider » ---------- */

  const SOURCES = (env.AGENT_MEDIA_HOSTS ||
    'https://raw.githubusercontent.com/FranckSowax/mllebobun/,https://d8j0ntlcm91z4.cloudfront.net/').split(',').map(s => s.trim()).filter(Boolean);

  async function telecharger(adresse) {
    let u;
    try { u = new URL(adresse); } catch (e) { throw erreurHttp(400, 'Adresse invalide.'); }
    if (u.protocol !== 'https:' || !SOURCES.some(s => u.href.startsWith(s))) throw erreurHttp(400, 'Adresse non autorisée pour les dépôts.');
    let res;
    try { res = await fetch(u.href, { redirect: 'error', signal: AbortSignal.timeout(60000) }); }
    catch (e) { throw erreurHttp(502, 'Téléchargement impossible.'); }
    if (!res.ok) throw erreurHttp(502, `Téléchargement impossible (${res.status}).`);
    const morceaux = [];
    let total = 0;
    for await (const m of res.body) {
      total += m.length;
      if (total > TYPES.mp4.max) throw erreurHttp(413, 'Fichier trop lourd : 16 Mo au plus.');
      morceaux.push(m);
    }
    return Buffer.concat(morceaux);
  }

  const cleAgent = (req, res, next) => {
    if (!env.AGENT_DIFFUSION_KEY) return res.status(503).json({ error: 'Dépôt des agents non activé (AGENT_DIFFUSION_KEY).' });
    if (!memeCle(req.headers['x-agent-key'] || '', env.AGENT_DIFFUSION_KEY)) return res.status(401).json({ error: 'clé invalide' });
    next();
  };
  routeur.post('/api/agent/diffusion', cleAgent, express.json({ limit: '24mb' }), route(async req => {
    const fichiers = (req.body || {}).fichiers;
    if (!Array.isArray(fichiers) || !fichiers.length || fichiers.length > 10) throw erreurHttp(400, 'De 1 à 10 fichiers par dépôt.');
    const resultats = [];
    for (const f of fichiers) {
      try {
        // même référence : déjà reçu, on ne crée pas de doublon
        const deja = f.reference && etat.publications.find(p => p.reference === String(f.reference).slice(0, 120));
        if (deja) { resultats.push({ ok: true, id: deja.id, etat: deja.etat, deja_recu: true }); continue; }
        const buf = f.contenu ? Buffer.from(String(f.contenu), 'base64') : await telecharger(f.url);
        const p = recevoir(buf, {
          titre: f.titre, texte: f.texte, texte_whatsapp: f.texte_whatsapp, texte_google: f.texte_google,
          canaux: f.canaux, date: f.date, reference: f.reference, source: 'agent'
        });
        resultats.push({ ok: true, id: p.id, etat: p.etat });
      } catch (e) {
        if (!e.status) console.error('diffusion dépôt:', e);
        resultats.push({ ok: false, error: e.status ? e.message : 'Erreur du serveur.' });
      }
    }
    return { resultats };
  }));

  // fichier trop lourd refusé par le lecteur de corps : réponse JSON lisible
  routeur.use((e, req, res, next) => {
    if (e && e.type === 'entity.too.large') return res.status(413).json({ error: 'Fichier trop lourd : 5 Mo par photo, 16 Mo par vidéo.' });
    next(e);
  });

  function demarrer() { setInterval(() => tic().catch(e => console.error('diffusion:', e.message)), 20000).unref(); }

  return { routeur, demarrer, tic, etat: () => etat };
}

module.exports = { creer, adapterTexte, versIso, heureParis, typeFichier };
