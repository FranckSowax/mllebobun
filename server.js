/* ============================================================
   MADEMOISELLE BOBÙN — serveur de commande à emporter
   - Sert le site statique
   - POST /api/checkout          : crée la session Stripe Checkout
   - POST /api/stripe/webhook    : paiement confirmé → enregistre la
     commande, WhatsApp client (code + QR) et équipe (via Whapi)
   - GET  /api/orders (+ /stream): dashboard temps réel (clé requise)
   Variables d'environnement :
     STRIPE_SECRET_KEY      clé secrète Stripe (obligatoire)
     STRIPE_WEBHOOK_SECRET  whsec_… (signature du webhook)
     WHAPI_TOKEN            jeton Whapi (whapi.cloud) — sinon envois ignorés
     WHAPI_API_URL          défaut https://gate.whapi.cloud
     TEAM_WHATSAPP          numéro WhatsApp équipe, chiffres seuls (33612345678)
     DASHBOARD_KEY          clé d'accès au dashboard
     DATA_DIR               répertoire de persistance (volume Railway : /data)
     AGENT_DIFFUSION_KEY    clé de dépôt des visuels par les agents (voir diffusion.js)
     PRINTER_IP             IP de l'imprimante tickets (défaut 192.168.1.16)
     PRINTER_PORT           port RAW (défaut 9100)
   ============================================================ */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');
const express = require('express');
const compression = require('compression');
const Stripe = require('stripe');
const QRCode = require('qrcode');
const { createClient } = require('@supabase/supabase-js');

const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
const WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET || '';
const WHAPI_TOKEN = process.env.WHAPI_TOKEN || '';
const WHAPI_API_URL = (process.env.WHAPI_API_URL || 'https://gate.whapi.cloud').replace(/\/$/, '');
const TEAM_WHATSAPP = (process.env.TEAM_WHATSAPP || '').replace(/\D/g, '');
const DASHBOARD_KEY = process.env.DASHBOARD_KEY || '';
const MISTRAL_KEY = process.env.MISTRAL_API_KEY || '';
const MISTRAL_MODEL = process.env.MISTRAL_MODEL || 'ministral-8b-latest';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
// jeton dérivé pour sécuriser le webhook Whapi entrant
const WHAPI_HOOK_T = WHAPI_TOKEN ? crypto.createHash('sha256').update(WHAPI_TOKEN).digest('hex').slice(0, 24) : '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PRINTER_IP = process.env.PRINTER_IP || '192.168.1.16';
const PRINTER_PORT = Number(process.env.PRINTER_PORT) || 9100;
const ORDERS_FILE = path.join(DATA_DIR, 'orders.jsonl');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

// réglages persistants (volume) : activation du concierge WhatsApp
let settings = { chatbot: true };
try { settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) }; } catch (e) {}
function saveSettings() {
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings)); }
  catch (e) { console.error('settings save:', e.message); }
}

// Supabase (optionnel) : durable + requêtable. Repli JSONL si non configuré.
const SUPABASE_URL = process.env.SUPABASE_URL || '';
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY || '';
// Init défensive : une erreur Supabase ne doit jamais faire tomber le site
// (repli transparent sur le volume). WebSocket fournie via 'ws' pour Node < 22.
let sb = null;
if (SUPABASE_URL && SUPABASE_KEY) {
  try {
    let WS;
    try { WS = require('ws'); } catch (e) { WS = undefined; }
    sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: WS ? { transport: WS } : undefined
    });
  } catch (e) {
    console.error('supabase init (repli volume):', e.message);
    sb = null;
  }
}

// provenance d'une commande : canal (source), origine de la visite, campagne
const ORIGIN_FIELDS = ['source', 'origin', 'campaign'];
let sbHasOrigin = true; // repasse à false si la table n'a pas encore ces colonnes

function orderToRow(o) {
  return {
    session_id: o.sessionId, code: o.code, order_date: o.date,
    items: o.items, amount: o.amount, note: o.note || '',
    phone: o.phone || '', email: o.email || '',
    status: o.status || 'payée', drive: o.drive || null,
    ...(sbHasOrigin ? { source: o.source || '', origin: o.origin || '', campaign: o.campaign || '' } : {})
  };
}
function rowToOrder(r) {
  const o = {
    id: (r.session_id || '').slice(-10), sessionId: r.session_id, code: r.code,
    date: r.order_date, items: r.items || [], amount: r.amount,
    note: r.note || '', phone: r.phone || '', email: r.email || '',
    status: r.status || 'payée'
  };
  if (r.drive) o.drive = r.drive;
  for (const k of ORIGIN_FIELDS) if (r[k]) o[k] = r[k];
  return o;
}
// colonnes d'origine absentes (migration pas encore jouée) : on enregistre la commande sans elles
async function sbUpsertOrders(list) {
  const send = () => sb.from('orders').upsert(list.map(orderToRow), { onConflict: 'session_id' });
  let { error } = await send();
  if (error && sbHasOrigin && error.code === 'PGRST204') {
    sbHasOrigin = false;
    console.warn('supabase: colonnes source/origin/campaign absentes — voir supabase-schema.sql');
    ({ error } = await send());
  }
  return error;
}
async function sbUpsert(o) {
  if (!sb) return;
  try {
    const error = await sbUpsertOrders([o]);
    if (error) throw error;
  } catch (e) { console.error('supabase upsert:', e.message); }
}
async function sbUpdateDrive(sessionId, drive) {
  if (!sb) return;
  try {
    const { error } = await sb.from('orders').update({ drive }).eq('session_id', sessionId);
    if (error) throw error;
  } catch (e) { console.error('supabase drive:', e.message); }
}
async function sbLoad() {
  if (!sb) return;
  try {
    const before = orders.map(o => o.sessionId);
    const { data, error } = await sb.from('orders').select('*').order('order_date', { ascending: true }).limit(5000);
    if (error) throw error;
    const known = new Set();
    for (const r of (data || [])) {
      const o = rowToOrder(r);
      known.add(o.sessionId);
      const i = orders.findIndex(x => x.sessionId === o.sessionId);
      if (i >= 0) {
        // l'origine peut n'exister que dans le volume : ne pas la perdre
        for (const k of ORIGIN_FIELDS) if (!o[k] && orders[i][k]) o[k] = orders[i][k];
        orders[i] = o;
      } else orders.push(o);
    }
    orders.sort((a, b) => new Date(a.date) - new Date(b.date));
    console.log(`supabase: ${(data || []).length} commandes chargées`);
    // back-fill : commandes présentes dans le volume mais pas encore dans Supabase
    const missing = before.filter(sid => !known.has(sid));
    if (missing.length) {
      const rows = orders.filter(o => missing.includes(o.sessionId));
      const e2 = await sbUpsertOrders(rows);
      console.log(`supabase back-fill: ${e2 ? 'échec ' + e2.message : rows.length + ' commandes importées'}`);
    }
  } catch (e) { console.error('supabase load:', e.message); }
}

// Catalogue côté serveur : les prix font foi ici, pas côté client.
const CATALOG = {
  boeuf: {
    name: 'Bo Bún Bœuf',
    amount: 1200,
    description: 'Vermicelles au bœuf citronnelle avec nems au poulet, cacahuètes, oignons frits et crudités.'
  },
  poulet: {
    name: 'Bo Bún Poulet',
    amount: 1200,
    description: 'Poulet mariné à la citronnelle, nems au poulet, cacahuètes, oignons frits et crudités.'
  },
  veggie: {
    name: 'Bo Bún Veggie',
    amount: 1200,
    description: 'Nems végétariens, tofu doré à la citronnelle, cacahuètes, oignons frits et crudités.'
  },
  crevette: {
    name: 'Bo Bún Crevette',
    amount: 1300,
    description: 'Tôm bun avec vermicelles, crevettes décortiquées et nems, cacahuètes et oignons frits et crudités.'
  },
  /* loc lac */
  loclac_boeuf: {
    name: 'Loc Lac Bœuf',
    amount: 1200,
    description: 'Dés de bœuf marinés sautés au wok, riz rouge maison ou riz jasmin, crudités et pickles de carottes.'
  },
  loclac_poulet: {
    name: 'Loc Lac Poulet',
    amount: 1200,
    description: 'Émincés de poulet marinés sautés au wok, riz rouge maison ou riz jasmin, crudités et pickles de carottes.'
  },
  loclac_veggie: {
    name: 'Loc Lac Veggie',
    amount: 1200,
    description: 'Tofu doré sauté au wok, riz rouge maison ou riz jasmin, crudités et pickles de carottes.'
  },
  /* pad thai & nouilles */
  padthai_poulet: { name: 'Pad Thai Poulet', amount: 1200, description: 'Nouilles de riz sautées au wok, poulet, œuf, pousses de soja, cacahuètes, sauce tamarin.' },
  padthai_boeuf: { name: 'Pad Thai Bœuf', amount: 1200, description: 'Nouilles de riz sautées au wok, bœuf, œuf, pousses de soja, cacahuètes, sauce tamarin.' },
  padthai_crevette: { name: 'Pad Thai Crevette', amount: 1300, description: 'Nouilles de riz sautées au wok, crevettes, œuf, pousses de soja, cacahuètes, sauce tamarin.' },
  padthai_special: { name: 'Pad Thai Spécial Bœuf & Crevette', amount: 1790, description: 'Nouilles de riz sautées au wok, bœuf et crevettes, œuf, pousses de soja, cacahuètes, sauce tamarin.' },
  mi_xao: { name: 'Mi Xao', amount: 1300, description: 'Nouilles de blé, viande au choix, légumes variés sautés au wok avec sauce secrète.' },
  riz_cantonnais: { name: 'Riz Cantonnais', amount: 1090, description: 'Riz sauté au wok, crevettes ou poulet.' },
  /* entrées */
  nems: { name: 'Nems Poulet / Veggie', amount: 600, description: 'Beignets frits garnis, servis avec sauce.' },
  samoussa: { name: 'Samoussa Poulet / Légumes', amount: 600, description: 'Servis par 4 avec sauce sweet chili.' },
  raviolis_crevettes: { name: 'Raviolis Frits aux Crevettes', amount: 600, description: 'Raviolis dorés et croustillants aux crevettes.' },
  goicuon_crevette: { name: 'Gỏi Cuốn Crevette', amount: 700, description: 'Grand rouleau de printemps aux crevettes, coupé en deux.' },
  goicuon_boeuf: { name: 'Gỏi Cuốn Bœuf / Poulet', amount: 650, description: 'Grand rouleau de printemps au bœuf citronnelle, coupé en deux.' },
  goicuon_veggie: { name: 'Gỏi Cuốn Veggie', amount: 600, description: 'Grand rouleau de printemps au tofu mariné, coupé en deux.' },
  ailes_poulet: { name: 'Ailes de Poulet', amount: 700, description: 'Ailes marinées & frites façon vietnamienne, servies par 8 avec sauce sweet chili.' },
  banh_cuon: { name: 'Bánh Cuốn', amount: 750, description: 'Crêpe de riz vietnamienne garnie de porc haché.' },
  /* spécial viêt & salades */
  boeuf_oignons: { name: 'Bœuf aux Oignons', amount: 1200, description: 'Émincés de bœuf sautés oignons & poivrons au wok, servis avec riz blanc.' },
  poulet_grille_viet: { name: 'Poulet Grillé Façon Viêt', amount: 1200, description: 'Poulet mariné sauce maison, grillé, servi avec riz blanc.' },
  brochette_boeuf: { name: 'Brochettes de Bœuf', amount: 1300, description: 'Marinées et grillées, servies avec riz parfumé ou vermicelles de riz.' },
  goi_tom_xoai: { name: 'Gỏi Tôm Xoài', amount: 900, description: 'Salade de papaye, mangue, carottes, cacahuètes et crevettes marinées.' },
  goi_ga: { name: 'Gỏi Gà', amount: 800, description: 'Salade de choux blanc, poivrons, oignons, poulet maison, cacahuètes.' },
  /* suppléments */
  sup_nems: { name: 'Supplément 2 nems', amount: 300, sup: true },
  sup_poulet: { name: 'Supplément poulet', amount: 300, sup: true },
  sup_boeuf: { name: 'Supplément bœuf', amount: 400, sup: true },
  sup_tofu: { name: 'Supplément tofu mariné', amount: 300, sup: true },
  sup_oeuf: { name: 'Supplément œuf au plat', amount: 100, sup: true }
};

const CANCEL_PATHS = ['/', '/film', '/bobunbeef/', '/loclac/', '/padthai/', '/entrees/'];

// Menu piloté par Supabase (prix, descriptions, images). Repli sur CATALOG codé en dur.
let MENU = {};   // id -> { id, cat, name, name_vn, description, amount, image, sup, active }
function catItem(id) {
  const m = MENU[id];
  if (m && m.active !== false) return m;
  const c = CATALOG[id];
  return c ? { id, name: c.name, amount: c.amount, description: c.description || '', sup: !!c.sup, active: true } : null;
}
function effectiveCatalog() {
  const out = {};
  for (const [id, c] of Object.entries(CATALOG)) {
    out[id] = { id, name: c.name, amount: c.amount, description: c.description || '', sup: !!c.sup, active: true, name_vn: '' };
  }
  for (const [id, m] of Object.entries(MENU)) if (m.active !== false) out[id] = m; else delete out[id];
  return out;
}
/* repli : instantané du menu Supabase embarqué dans le dépôt (menu-seed.json),
   utilisé tant que Supabase est injoignable (projet en pause / DNS KO). */
function loadMenuSeed() {
  try {
    const seed = JSON.parse(fs.readFileSync(path.join(__dirname, 'menu-seed.json'), 'utf8'));
    const m = {};
    for (const r of (seed.items || [])) {
      m[r.id] = {
        id: r.id, cat: r.cat || '', name: r.name, name_vn: r.name_vn || '',
        description: r.description || '', amount: r.amount, image: r.image || '',
        sup: !!r.sup, active: r.active !== false, sort: r.sort || 0
      };
    }
    MENU = m;
    console.log(`menu-seed: ${Object.keys(m).length} articles de menu chargés (repli)`);
  } catch (e) { console.error('menu-seed:', e.message); }
}
async function sbLoadMenu() {
  if (!sb) { if (!Object.keys(MENU).length) loadMenuSeed(); return; }
  try {
    const { data, error } = await sb.from('menu_items').select('*').order('sort_order', { ascending: true });
    if (error) throw error;
    const m = {};
    for (const r of (data || [])) {
      m[r.id] = {
        id: r.id, cat: r.cat, name: r.name, name_vn: r.name_vn || '',
        description: r.description || '', amount: r.amount, image: r.image || '',
        sup: !!r.is_supplement, active: r.active !== false, sort: r.sort_order || 0
      };
    }
    MENU = m;
    console.log(`supabase: ${Object.keys(m).length} articles de menu chargés`);
  } catch (e) {
    console.error('supabase menu:', e.message);
    if (!Object.keys(MENU).length) loadMenuSeed();
  }
}

/* ---------- Persistance (JSONL sur volume) ---------- */

let orders = [];
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(ORDERS_FILE)) {
    const lines = fs.readFileSync(ORDERS_FILE, 'utf8')
      .split('\n').filter(Boolean)
      .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
      .filter(Boolean);
    for (const l of lines) {
      if (l._evt === 'drive') {
        const o = orders.find(x => x.sessionId === l.sessionId);
        if (o) o.drive = { vehicle: l.vehicle, at: l.date };
      } else {
        orders.push(l);
      }
    }
  }
} catch (e) {
  console.error('storage init:', e.message);
}

function appendLine(obj) {
  try {
    fs.appendFileSync(ORDERS_FILE, JSON.stringify(obj) + '\n');
  } catch (e) {
    console.error('storage write:', e.message);
  }
}

/* ---------- Impression ticket (Star mC-Print3 ESC/POS) ---------- */

function ticketAscii(s) {
  return String(s || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u0153\u0152]/g, 'oe').replace(/\u20ac/g, 'EUR')
    .replace(/[\u00ab\u00bb\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\x20-\x7E\n]/g, '');
}
function ticketLine2(left, right, w = 32) {
  left = ticketAscii(left); right = ticketAscii(right);
  return left + ' '.repeat(Math.max(1, w - left.length - right.length)) + right + '\n';
}
function eurFmt(c) { return (c / 100).toFixed(2).replace('.', ',') + 'EUR'; }

function buildTicketBuffer(order) {
  const ESC = '\x1B', GS = '\x1D';
  const BOLD = ESC + 'E\x01', NOBOLD = ESC + 'E\x00';
  const CENTER = ESC + 'a\x01', LEFT = ESC + 'a\x00';
  const BIG = GS + '!\x11', NORMAL = GS + '!\x00';
  const CUT = GS + 'V\x41\x03';
  const sep = '--------------------------------\n';
  const d = new Date(order.date);
  const dateFmt = d.toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris', day: '2-digit', month: '2-digit', year: 'numeric' });
  const heureFmt = d.toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const nbItems = (order.items || []).reduce((s, i) => s + i.qty, 0);

  let t = ESC + '\x40';   // init
  t += CENTER + '\n';
  t += BOLD + 'Mademoiselle Bo Bun\n' + NOBOLD;
  t += BIG + '#' + ticketAscii(order.code) + '\n' + NORMAL;
  t += sep;
  t += LEFT;
  t += 'Commande passee: ' + dateFmt + ' ' + heureFmt + '\n\n';
  if (order.phone) t += 'Telephone: ' + ticketAscii(order.phone) + '\n';
  if (order.email) t += 'Email: ' + ticketAscii(order.email) + '\n';
  t += 'Methode de paiement: ' + (order.status === 'sur place' ? 'sur place' : 'carte') + '\n\n';
  if (order.note) {
    t += BOLD + 'Notes: ' + ticketAscii(order.note).toUpperCase() + '\n' + NOBOLD + '\n';
  }
  t += sep;
  for (const i of (order.items || [])) {
    t += ticketLine2(i.qty + 'x ' + ticketAscii(i.name), eurFmt(i.amount));
  }
  t += '\n';
  t += ticketLine2('Nombre de produits:', String(nbItems));
  t += BOLD + ticketLine2('Total:', eurFmt(order.amount)) + NOBOLD;
  t += sep;
  t += CENTER + '\n';
  if (order.status === 'sur place') t += BIG + 'SUR PLACE\n' + NORMAL;
  else if (order.driveWanted) t += BIG + 'DRIVE\n' + NORMAL;
  else t += BIG + 'A EMPORTER\n' + NORMAL;
  t += '\n\n' + CUT;
  return Buffer.from(t, 'binary');
}

function printTicket(order, copies = 2) {
  if (!PRINTER_IP) return;
  const buf = buildTicketBuffer(order);
  const full = Buffer.concat(Array(copies).fill(buf));
  const sock = new net.Socket();
  sock.setTimeout(5000);
  sock.connect(PRINTER_PORT, PRINTER_IP, () => {
    sock.write(full, () => sock.end());
  });
  sock.on('error', e => console.error('imprimante:', e.message));
  sock.on('timeout', () => { console.error('imprimante: timeout'); sock.destroy(); });
}

function saveOrder(order) {
  orders.push(order);
  appendLine(order);
  sbUpsert(order);
  broadcast('order', order);
  printTicket(order);
}

/* ---------- SSE (dashboard temps réel) ---------- */

const sseClients = new Set();

function broadcast(type, data) {
  const payload = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(res => { try { res.write(payload); } catch (e) { /* ignore */ } });
}

/* ---------- Code de retrait ---------- */

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sans 0/O/1/I/L
function pickupCode() {
  let s = '';
  for (let i = 0; i < 4; i++) s += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return 'BB-' + s;
}

/* ---------- Whapi (WhatsApp) ---------- */

async function whapi(endpoint, body) {
  if (!WHAPI_TOKEN) { console.log('whapi: jeton absent, envoi ignoré →', endpoint); return null; }
  const res = await fetch(`${WHAPI_API_URL}${endpoint}`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${WHAPI_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(body)
  });
  if (!res.ok) {
    const txt = await res.text().catch(() => '');
    throw new Error(`whapi ${endpoint} ${res.status}: ${txt.slice(0, 200)}`);
  }
  return res.json();
}

function frPhoneToWa(phone) {
  // "+33 6 12 34 56 78" → "33612345678"
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.startsWith('0') && digits.length === 10) return '33' + digits.slice(1);
  return digits;
}

const MAPS_URL = 'https://www.google.com/maps/dir/?api=1&destination=200+bis+rue+Malbec+33800+Bordeaux&travelmode=driving';

async function sendCustomerWhatsApp(order) {
  const to = frPhoneToWa(order.phone);
  if (!to) { console.log('whatsapp client: pas de téléphone'); return; }
  const lines = order.items.map(i => `  • ${i.qty} × ${i.name}`).join('\n');
  const caption =
    `🍜 *Mademoiselle Bobùn* — commande confirmée !\n\n` +
    `Code de retrait : *${order.code}*\n${lines}\n` +
    `Total payé : *${(order.amount / 100).toFixed(2).replace('.', ',')} €*\n\n` +
    `Présentez ce QR code (ou votre code) au retrait :\n` +
    `📍 200 bis rue Malbec, 33800 Bordeaux\n\nÀ tout de suite !`;
  const qr = await QRCode.toDataURL(order.code, { width: 480, margin: 2 });
  try {
    await whapi('/messages/image', { to, media: qr, caption });
  } catch (e) {
    console.error(e.message);
    await whapi('/messages/text', { to, body: caption }).catch(err => console.error(err.message));
  }
  // Commande « Drive » choisie au paiement : on enclenche le flux véhicule sur WhatsApp.
  if (order.driveWanted) await sendDriveProposal(order, to).catch(e => console.error('drive proposal:', e.message));
}

/* ---------- Flux Drive : itinéraire (bouton), véhicule, puis bouton « garé » ---------- */

const DRIVE_TTL = 45 * 60 * 1000;
const awaitingVehicle = new Map(); // téléphone -> { sessionId, until } : on attend la description du véhicule
const awaitingPark = new Map();    // téléphone -> { sessionId, vehicle, until } : on attend le clic « garé »

// itinéraire via boutons interactifs Whapi (url + appel), repli texte
async function sendItinerary(to) {
  const body = '🚗 *Option Drive* — on apporte votre commande directement à votre voiture !\n'
    + 'Garez-vous à proximité du *200 bis rue Malbec, Bordeaux*.';
  try {
    await whapi('/messages/interactive', {
      to,
      type: 'button',
      body: { text: body },
      footer: { text: 'Mademoiselle Bobùn' },
      action: {
        buttons: [
          { type: 'url', title: '🧭 Itinéraire', id: 'route', url: MAPS_URL },
          { type: 'call', title: '📞 Appeler', id: 'call', phone_number: '33557955439' }
        ]
      }
    });
  } catch (e) {
    console.error('itinéraire boutons:', e.message);
    await whapi('/messages/text', { to, body: body + '\n🧭 Itinéraire : ' + MAPS_URL + '\n📞 05 57 95 54 39' }).catch(() => {});
  }
}

// proposition Drive : itinéraire + demande du véhicule (le bouton « garé » viendra APRÈS)
async function sendDriveProposal(order, to) {
  await sendItinerary(to);
  awaitingVehicle.set(to, { sessionId: order.sessionId, until: Date.now() + DRIVE_TTL });
  await whapi('/messages/text', {
    to,
    body: '🅿️ Pour le Drive, *répondez d’abord avec la description de votre véhicule* '
      + '(couleur, modèle ou plaque).\nJe vous enverrai ensuite le bouton « Je suis garé devant ».'
  }).catch(e => console.error(e.message));
}

// une fois le véhicule connu : on envoie le bouton « je suis garé »
async function sendParkButton(order, to, vehicle) {
  awaitingPark.set(to, { sessionId: order.sessionId, vehicle, until: Date.now() + DRIVE_TTL });
  awaitingVehicle.delete(to);
  const body = `Merci ! 🚙 *${vehicle}* bien noté.\nDès que vous êtes garé devant le restaurant, touchez le bouton ci-dessous.`;
  try {
    await whapi('/messages/interactive', {
      to, type: 'button',
      body: { text: body },
      action: { buttons: [{ type: 'quick_reply', title: '✅ Je suis garé devant', id: `drive_${order.sessionId}` }] }
    });
  } catch (e) {
    console.error('bouton garé:', e.message);
    await whapi('/messages/text', { to, body: body + '\n(ou répondez « GARÉ » quand vous y êtes)' }).catch(() => {});
  }
}

async function sendTeamWhatsApp(order) {
  if (!TEAM_WHATSAPP) { console.log('whatsapp équipe: TEAM_WHATSAPP non défini'); return; }
  const lines = order.items.map(i => `  • ${i.qty} × ${i.name}`).join('\n');
  const body =
    `🔥 *NOUVELLE COMMANDE PAYÉE* — ${order.code}\n\n${lines}\n` +
    `Total : *${(order.amount / 100).toFixed(2).replace('.', ',')} €*\n` +
    `Note : ${order.note || '—'}\n` +
    `Client : ${order.phone || '—'}${order.email ? ' · ' + order.email : ''}`;
  await whapi('/messages/text', { to: TEAM_WHATSAPP, body }).catch(e => console.error(e.message));
}

/* ---------- App ---------- */

const app = express();
// gzip des réponses (HTML/CSS/JS/JSON) — jamais le flux SSE (il doit rester non bufferisé)
app.use(compression({ filter: (req, res) => !req.path.includes('/stream') && compression.filter(req, res) }));
app.set('trust proxy', 1);

/* CORS pour le Print Agent local (file:// ou autre origine) */
app.use('/api', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Dash-Key');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

/* Webhook Stripe : corps brut AVANT express.json pour la signature */
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (!stripe) return res.status(503).end();
  let event;
  try {
    if (WEBHOOK_SECRET) {
      event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], WEBHOOK_SECRET);
    } else {
      event = JSON.parse(req.body.toString()); // dev local uniquement
      console.warn('webhook: signature NON vérifiée (STRIPE_WEBHOOK_SECRET absent)');
    }
  } catch (e) {
    return res.status(400).send(`signature invalide: ${e.message}`);
  }

  if (event.type === 'checkout.session.completed') {
    try {
      const s = event.data.object;
      if (orders.some(o => o.sessionId === s.id)) return res.json({ received: true }); // idempotence
      const li = await stripe.checkout.sessions.listLineItems(s.id, { limit: 20 });
      const order = {
        id: s.id.slice(-10),
        sessionId: s.id,
        code: (s.metadata && s.metadata.code) || pickupCode(),
        date: new Date((s.created || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
        items: li.data.map(l => ({ name: l.description, qty: l.quantity, amount: l.amount_total })),
        amount: s.amount_total,
        note: (s.metadata && s.metadata.note !== '—' && s.metadata.note) || '',
        phone: (s.metadata && s.metadata.wa) || (s.customer_details && s.customer_details.phone) || '',
        email: (s.customer_details && s.customer_details.email) || '',
        status: 'payée',
        driveWanted: (s.metadata && s.metadata.mode) === 'drive',
        source: (s.metadata && s.metadata.source) || 'site',
        origin: (s.metadata && s.metadata.origin) || '',
        campaign: (s.metadata && s.metadata.campaign) || ''
      };
      saveOrder(order);
      // WhatsApp en arrière-plan — la réponse au webhook ne doit pas attendre
      sendCustomerWhatsApp(order).catch(e => console.error('wa client:', e.message));
      sendTeamWhatsApp(order).catch(e => console.error('wa équipe:', e.message));
    } catch (e) {
      console.error('webhook:', e.message);
    }
  }
  res.json({ received: true });
});

/* JSON : 10 Ko par défaut, mais les webhooks Whapi embarquent des aperçus base64
   énormes (paniers, images) et l'upload menu envoie des images -> limite élevée
   pour ces chemins, sinon PayloadTooLargeError et le message est PERDU. */
/* Diffusion : monté avant les lecteurs JSON globaux, il a ses propres limites de taille */
const diffusion = require('./diffusion').creer({
  dataDir: DATA_DIR, publicUrl: PUBLIC_URL, checkKey, whapiToken: WHAPI_TOKEN, whapiUrl: WHAPI_API_URL,
  equipe: TEAM_WHATSAPP, page: path.join(__dirname, 'diffusion.html')
});
app.use(diffusion.routeur);

const jsonSmall = express.json({ limit: '10kb' });
const jsonBig = express.json({ limit: '6mb' });
app.use((req, res, next) => {
  const big = req.path.startsWith('/api/whapi/webhook') || req.path === '/api/menu/upload';
  return (big ? jsonBig : jsonSmall)(req, res, next);
});

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    stripe: !!stripe,
    webhook: !!WEBHOOK_SECRET,
    whapi: !!WHAPI_TOKEN,
    team: !!TEAM_WHATSAPP,
    supabase: !!sb,
    printer: PRINTER_IP || false,
    orders: orders.length
  });
});

/* ---------- Checkout ---------- */

const ORIGINS = ['google', 'google_fiche', 'google_ads', 'instagram', 'facebook', 'meta_ads', 'tiktok', 'whatsapp', 'direct', 'autre'];
const cleanCampaign = c => String(c || '').replace(/[^\p{L}\p{N} ._-]/gu, '').trim().slice(0, 60);

app.post('/api/checkout', async (req, res) => {
  if (!stripe) return res.status(503).json({ error: 'Paiement non configuré.' });
  try {
    const { items, lines, note, page, wa, mode, origin, campaign } = req.body || {};
    const driveMode = mode === 'drive';

    const waDigits = frPhoneToWa(wa);
    if (waDigits.length < 10 || waDigits.length > 15) {
      return res.status(400).json({ error: 'Numéro WhatsApp requis pour le code de retrait.' });
    }

    const supName = n => n.replace(/^Supplément\s+/i, '').trim();
    let line_items;

    if (Array.isArray(lines) && lines.length) {
      // format « ligne » : un bol + ses propres suppléments
      const valid = lines.slice(0, 30).map(l => {
        const dish = l && catItem(l.dish);
        if (!dish || dish.sup) return null;
        const sups = (Array.isArray(l.sups) ? l.sups : [])
          .map(id => catItem(id)).filter(s => s && s.sup);
        return { dish, sups };
      }).filter(Boolean);
      if (!valid.length) return res.status(400).json({ error: 'Ajoutez au moins un bol.' });

      // regroupe les lignes identiques (même bol + mêmes suppléments)
      const groups = {};
      for (const v of valid) {
        const sig = v.dish.id + '|' + v.sups.map(s => s.id).sort().join(',');
        (groups[sig] || (groups[sig] = { v, qty: 0 })).qty++;
      }
      line_items = Object.values(groups).map(({ v, qty }) => {
        const name = v.dish.name + (v.sups.length ? ` + ${v.sups.map(s => supName(s.name)).join(', ')}` : '');
        const amount = v.dish.amount + v.sups.reduce((s, x) => s + x.amount, 0);
        return { quantity: qty, price_data: { currency: 'eur', unit_amount: amount, product_data: { name } } };
      });
    } else {
      // ancien format « plat » à plat (compat)
      const valid = (Array.isArray(items) ? items : [])
        .filter(i => i && catItem(i.id) && Number.isInteger(i.qty) && i.qty > 0 && i.qty <= 20);
      if (!valid.some(i => !catItem(i.id).sup)) {
        return res.status(400).json({ error: 'Ajoutez au moins un bol.' });
      }
      line_items = valid.map(i => {
        const c = catItem(i.id);
        return {
          quantity: i.qty,
          price_data: {
            currency: 'eur',
            unit_amount: c.amount,
            product_data: Object.assign({ name: c.name }, c.description ? { description: c.description } : {})
          }
        };
      });
    }

    const cleanNote = String(note || '').slice(0, 400).trim();
    const code = pickupCode();
    const siteUrl = `${req.protocol}://${req.get('host')}`;
    const cancelPath = CANCEL_PATHS.includes(page) ? page : '/';

    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      locale: 'fr',
      submit_type: 'pay',
      line_items,
      metadata: { source: driveMode ? 'site — Drive' : 'site — à emporter', note: cleanNote || '—', code, wa: waDigits, mode: driveMode ? 'drive' : 'emporter', origin: ORIGINS.includes(origin) ? origin : '', campaign: cleanCampaign(campaign) },
      payment_intent_data: {
        description: `Commande ${driveMode ? 'Drive' : 'à emporter'} ${code} — Mademoiselle Bobùn`
          + (cleanNote ? ` · Note : ${cleanNote.slice(0, 180)}` : '')
      },
      success_url: `${siteUrl}/merci.html?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${siteUrl}${cancelPath}#commander`
    });

    res.json({ url: session.url });
  } catch (e) {
    console.error('checkout error:', e.message);
    res.status(500).json({ error: 'Paiement indisponible pour le moment.' });
  }
});

/* ---------- DÉMO : paiement simulé, workflows réels ---------- */
app.post('/api/demo', checkKey, async (req, res) => {
  try {
    const { wa, note, item, mode } = req.body || {};
    const waDigits = frPhoneToWa(wa);
    if (waDigits.length < 10 || waDigits.length > 15) {
      return res.status(400).json({ error: 'Numéro WhatsApp requis (pour recevoir le code de la démo).' });
    }
    const c = item ? catItem(item) : null;
    const items = c
      ? [{ name: c.name + ' — DÉMO', qty: 1, amount: 0 }]
      : [{ name: 'Commande démo — test workflow', qty: 1, amount: 0 }];
    const now = new Date();
    const order = {
      id: 'demo' + now.getTime().toString(36),
      sessionId: 'demo_' + now.getTime().toString(36) + Math.random().toString(36).slice(2, 6),
      code: pickupCode(),
      date: now.toISOString(),
      items, amount: 0,
      note: String(note || '').slice(0, 400).trim(),
      phone: waDigits, email: '',
      status: 'démo',
      driveWanted: mode === 'drive'
    };
    saveOrder(order);                                   // dashboard + overlay + impression + Supabase
    sendCustomerWhatsApp(order).catch(e => console.error('demo wa client:', e.message)); // code + QR + Drive
    sendTeamWhatsApp(order).catch(e => console.error('demo wa équipe:', e.message));
    res.json({ ok: true, session_id: order.sessionId, code: order.code });
  } catch (e) {
    console.error('demo:', e.message);
    res.status(500).json({ error: 'erreur' });
  }
});

/* Code de retrait affiché sur merci.html */
app.get('/api/session/:id', async (req, res) => {
  const id = req.params.id;
  // commandes démo / sur place : lues depuis la mémoire
  if (/^(demo|surplace)_/.test(id)) {
    const o = orders.find(x => x.sessionId === id);
    return res.json(o ? { code: o.code, amount: o.amount, demo: id.startsWith('demo_') } : {});
  }
  if (!stripe || !/^cs_(live|test)_/.test(id)) return res.status(400).json({});
  try {
    const s = await stripe.checkout.sessions.retrieve(id, { expand: ['line_items'] });
    if (s.payment_status !== 'paid') return res.json({});
    // articles au format Google Analytics (événement purchase de merci.html)
    const items = ((s.line_items && s.line_items.data) || [])
      .map(l => ({ item_name: l.description, quantity: l.quantity, price: l.amount_total / l.quantity / 100 }));
    res.json({ code: (s.metadata && s.metadata.code) || '', amount: s.amount_total, items });
  } catch (e) {
    res.status(404).json({});
  }
});

/* ---------- Option Drive : le client est garé devant ---------- */

function markDrive(order, vehicle) {
  const cleanVehicle = String(vehicle || '').slice(0, 120).trim() || 'véhicule non décrit';
  const evt = { _evt: 'drive', sessionId: order.sessionId, vehicle: cleanVehicle, date: new Date().toISOString() };
  const stored = orders.find(o => o.sessionId === order.sessionId);
  const drive = { vehicle: cleanVehicle, at: evt.date };
  if (stored) stored.drive = drive;
  appendLine(evt);
  sbUpdateDrive(order.sessionId, drive);
  broadcast('drive', { code: order.code, vehicle: cleanVehicle, sessionId: order.sessionId, at: evt.date });
}

app.post('/api/drive', async (req, res) => {
  try {
    const { session_id, vehicle } = req.body || {};
    if (!/^(cs_(live|test)|demo|surplace)_/.test(String(session_id || ''))) return res.status(400).json({ error: 'session invalide' });
    let order = orders.find(o => o.sessionId === session_id);
    if (!order && /^cs_(live|test)_/.test(session_id) && stripe) {
      // le webhook peut ne pas être encore arrivé : on vérifie chez Stripe
      try {
        const s = await stripe.checkout.sessions.retrieve(session_id);
        if (s.payment_status !== 'paid') return res.status(400).json({ error: 'commande introuvable' });
        order = { code: (s.metadata && s.metadata.code) || '—', sessionId: session_id };
      } catch (e) {
        return res.status(404).json({ error: 'commande introuvable' });
      }
    }
    if (!order) return res.status(404).json({ error: 'commande introuvable' });
    markDrive(order, vehicle);
    res.json({ ok: true });
  } catch (e) {
    console.error('drive:', e.message);
    res.status(500).json({ error: 'erreur' });
  }
});

/* ---------- Menu via sondage (poll) : la carte + réponse auto au vote ---------- */

const SITE = () => PUBLIC_URL || 'https://mllebobun-production.up.railway.app';

// panier natif WhatsApp : id-produit WhatsApp (Whapi) -> id-plat du catalogue (rails)
const WID_TO_DISH = {
  '26596403743369956': 'bobun-boeuf', '27811222148508441': 'bobun-poulet', '27718442327840355': 'bobun-crevette', '27630855043244372': 'bobun-veggie',
  '28223213057262715': 'loclac-boeuf', '28076505905317920': 'loclac-poulet', '27770553009241995': 'loclac-veggie', '27293247087043409': 'riz-cantonnais',
  '36995525706729631': 'padthai-poulet', '27223951510638005': 'padthai-boeuf', '27788218260775045': 'padthai-crevette', '28863302836593573': 'mi-xao',
  '27902920422680039': 'nems', '27746997494931796': 'samoussa', '27870549665940779': 'raviolis-crevettes', '27980594338296747': 'goicuon-crevette',
  '27465779216422697': 'goicuon-boeuf', '27761145236812229': 'goicuon-veggie', '26942766625398026': 'ailes-poulet', '27755045017461245': 'banh-cuon',
  '28389531647325708': 'boeuf-oignons', '27519868124309051': 'poulet-grille-viet', '27461466293511584': 'goi-tom-xoai', '27911793615112811': 'goi-ga',
  '27943601641930128': 'coca', '27464856189851642': 'coca-zero', '28186619424361435': 'sprite', '28074100702198350': 'fuzetea-citron',
  '28446166218301700': 'fuzetea-peche', '28240650342194414': 'perrier', '37657038983910019': 'vittel', '27771203242543896': 'jus-litchi',
  '27775322102132893': 'jus-goyave', '27297916629886057': 'jus-coco', '37919693917628823': 'jus-mangue'
};
// id-produit WhatsApp -> { nom, cents } : nom/prix relus ici (jamais depuis le webhook = anti-manipulation)
const WID_INFO = {
  '26596403743369956': { nom: 'Bo Bún Bœuf', cents: 1200 }, '27811222148508441': { nom: 'Bo Bún Poulet', cents: 1200 }, '27718442327840355': { nom: 'Bo Bún Crevette', cents: 1300 }, '27630855043244372': { nom: 'Bo Bún Veggie', cents: 1200 },
  '28223213057262715': { nom: 'Loc Lac Bœuf', cents: 1200 }, '28076505905317920': { nom: 'Loc Lac Poulet', cents: 1200 }, '27770553009241995': { nom: 'Loc Lac Veggie', cents: 1200 }, '27293247087043409': { nom: 'Riz Cantonnais', cents: 1090 },
  '36995525706729631': { nom: 'Pad Thai Poulet', cents: 1200 }, '27223951510638005': { nom: 'Pad Thai Bœuf', cents: 1200 }, '27788218260775045': { nom: 'Pad Thai Crevette', cents: 1300 }, '28863302836593573': { nom: 'Mi Xao', cents: 1300 },
  '27902920422680039': { nom: 'Nems Poulet / Veggie', cents: 600 }, '27746997494931796': { nom: 'Samoussa Poulet / Légumes', cents: 600 }, '27870549665940779': { nom: 'Raviolis Frits aux Crevettes', cents: 600 }, '27980594338296747': { nom: 'Gỏi Cuốn Crevette', cents: 700 },
  '27465779216422697': { nom: 'Gỏi Cuốn Bœuf / Poulet', cents: 650 }, '27761145236812229': { nom: 'Gỏi Cuốn Veggie', cents: 600 }, '26942766625398026': { nom: 'Ailes de Poulet', cents: 700 }, '27755045017461245': { nom: 'Bánh Cuốn', cents: 750 },
  '28389531647325708': { nom: 'Bœuf aux Oignons', cents: 1200 }, '27519868124309051': { nom: 'Poulet Grillé Façon Viêt', cents: 1200 }, '27461466293511584': { nom: 'Gỏi Tôm Xoài', cents: 900 }, '27911793615112811': { nom: 'Gỏi Gà', cents: 800 },
  '27943601641930128': { nom: 'Coca-Cola', cents: 200 }, '27464856189851642': { nom: 'Coca-Cola Zéro', cents: 200 }, '28186619424361435': { nom: 'Sprite', cents: 200 }, '28074100702198350': { nom: 'Fuze Tea Citron', cents: 200 },
  '28446166218301700': { nom: 'Fuze Tea Pêche', cents: 200 }, '28240650342194414': { nom: 'Perrier', cents: 200 }, '37657038983910019': { nom: 'Vittel', cents: 200 }, '27771203242543896': { nom: 'Jus de Litchi', cents: 250 },
  '27775322102132893': { nom: 'Jus de Goyave', cents: 250 }, '27297916629886057': { nom: 'Jus de Coco', cents: 250 }, '37919693917628823': { nom: 'Jus de Mangue', cents: 250 }
};

// récupère le détail d'un panier natif WhatsApp via son token (à appeler À CHAUD — les tokens expirent vite)
async function whapiGetOrderItems(orderId, token) {
  if (!WHAPI_TOKEN || !orderId || !token) return null;
  try {
    // doc Whapi : order_token = token du panier (webhook), token = token du canal — TOUS DEUX en query
    const url = `${WHAPI_API_URL}/business/orders/${encodeURIComponent(orderId)}?order_token=${encodeURIComponent(token)}&token=${encodeURIComponent(WHAPI_TOKEN)}`;
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
    const txt = await res.text();
    if (!res.ok) { console.error('getOrderItems', res.status, txt.slice(0, 150)); return null; }
    let j = {}; try { j = JSON.parse(txt); } catch (e) { return null; }
    const arr = j.products || j.items || j.product_items || (Array.isArray(j) ? j : []);
    return arr.map(it => ({ rid: String((it && (it.retailer_id || it.product_retailer_id || it.id)) || ''), qty: Math.max(1, Number(it && it.quantity) || 1) })).filter(x => x.rid);
  } catch (e) { console.error('getOrderItems err', e.message); return null; }
}
// id-plat catalogue -> { store: id du panier order.js, page }. null = plat sans panier en ligne (entrées/spéciaux)
function railToStore(railId) {
  if (railId.startsWith('bobun-')) return { store: railId.slice(6), page: '/bobunbeef/' };
  if (railId.startsWith('loclac-')) return { store: railId.replace('-', '_'), page: '/loclac/' };
  if (railId === 'riz-cantonnais') return { store: 'riz_cantonnais', page: '/loclac/' };
  if (railId.startsWith('padthai-')) return { store: railId.replace('-', '_'), page: '/padthai/' };
  if (railId === 'mi-xao') return { store: 'mi_xao', page: '/padthai/' };
  return null;
}

// paniers natifs WhatsApp en attente de choix du mode : from -> { cents, count, at }
const pendingCart = new Map();

// paiement du TOTAL d'un panier WhatsApp (on n'a pas le détail des plats, seulement le montant)
async function createCartCheckout(from, pc, mode) {
  if (!stripe) return null;
  const drive = mode === 'drive';
  const code = pickupCode();
  let line_items, note;
  if (pc.lines && pc.lines.length) {
    // panier détaillé (via le token) : vraies lignes, prix relus dans WID_INFO
    line_items = pc.lines.map(l => ({ quantity: l.qty, price_data: { currency: 'eur', unit_amount: l.cents, product_data: { name: l.name } } }));
    note = 'Commande WhatsApp';
  } else {
    // repli : on n'a que le total
    line_items = [{ quantity: 1, price_data: { currency: 'eur', unit_amount: pc.cents, product_data: { name: `Commande WhatsApp — ${pc.count} article${pc.count > 1 ? 's' : ''}` } } }];
    note = 'Panier WhatsApp — détail visible dans l’app WhatsApp Business';
  }
  for (const x of (pc.extras || [])) {
    line_items.push({ quantity: 1, price_data: { currency: 'eur', unit_amount: x.cents, product_data: { name: x.name } } });
    note += ' · +' + x.name;
  }
  const total = line_items.reduce((s, li) => s + li.price_data.unit_amount * li.quantity, 0);
  const session = await stripe.checkout.sessions.create({
    mode: 'payment', locale: 'fr', submit_type: 'pay', line_items,
    metadata: { source: drive ? 'whatsapp — Drive' : 'whatsapp — à emporter', note, code, wa: from, mode: drive ? 'drive' : 'emporter' },
    payment_intent_data: { description: `Commande ${drive ? 'Drive' : 'à emporter'} ${code} — Mademoiselle Bobùn (WhatsApp)` },
    success_url: `${SITE()}/merci.html?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${SITE()}/`
  });
  return { url: session.url, code, total };
}
const centsEur = a => (a / 100).toFixed(2).replace('.', ',') + ' €';
function dishEmoji(id) {
  if (/crevette/.test(id)) return '🦐';
  if (/poulet/.test(id)) return '🍗';
  if (/veggie/.test(id)) return '🌱';
  return '🥩';
}
function dishPage(cat) {
  if (cat === 'loclac') return '/loclac/';
  if (cat === 'padthai') return '/padthai/';
  if (cat === 'bobun') return '/bobunbeef/';
  return '/'; // entrées & spécial : pas de page panier dédiée -> la carte
}
function dishJpg(item) {
  const m = String(item.image || '').match(/\/assets\/plats\/([a-z0-9-]+)\.webp$/i);
  return m ? `/assets/plats/${m[1]}.jpg` : '';
}
function menuDishes() {
  return Object.values(effectiveCatalog())
    .filter(c => !c.sup && c.active !== false)
    .sort((a, b) => (a.sort || 0) - (b.sort || 0));
}

const recentCard = new Map(); // "from|dishId" -> ts (anti double-envoi)

// lien qui ouvre DIRECTEMENT le catalogue WhatsApp du resto
const WA_CATALOG_LINK = 'https://wa.me/c/33770271688';

// bouton « Voir le menu » -> ouvre le catalogue WhatsApp (repli lien texte)
async function sendMenuButton(to, intro) {
  const body = intro || '📋 Notre menu complet — photos et prix à jour.\nChoisissez vos plats et *envoyez-moi votre panier*, je m’occupe du reste 😊';
  await whapi('/messages/interactive', {
    to, type: 'button',
    body: { text: body },
    footer: { text: 'Mademoiselle Bobùn' },
    action: { buttons: [{ type: 'url', title: '📋 Voir le menu', id: 'menu', url: WA_CATALOG_LINK }] }
  }).catch(async e => {
    console.error('bouton menu:', e.message);
    await whapi('/messages/text', { to, body: `${body}\n👉 ${WA_CATALOG_LINK}` }).catch(() => {});
  });
}

// fiche plat : photo + prix + description, PUIS le bouton « Voir le menu » (catalogue)
async function sendDishCard(to, dish) {
  const key = to + '|' + dish.id;
  const now = Date.now();
  if (recentCard.get(key) > now - 30000) return;
  recentCard.set(key, now);
  const caption = `${dishEmoji(dish.id)} *${dish.name}* — ${centsEur(dish.amount)}\n${dish.description || ''}`;
  const jpg = dishJpg(dish);
  if (jpg) {
    await whapi('/messages/image', { to, media: SITE() + jpg, caption }).catch(e => console.error('dish card img:', e.message));
  } else {
    await whapi('/messages/text', { to, body: caption }).catch(() => {});
  }
  await sendMenuButton(to, '🛒 Envie de celui-ci ? Ajoutez-le à votre panier depuis le menu 👇');
}

// la carte -> on ouvre le catalogue WhatsApp (plus de liste texte ni de liens produits)
async function sendCarte(to) {
  return sendMenuButton(to);
}

/* ---------- Concierge IA (Mistral) : comprend un message libre et répond ---------- */

async function mistralChat(messages, tools, attempt = 0) {
  const r = await fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${MISTRAL_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MISTRAL_MODEL, messages, tools, tool_choice: 'auto', temperature: 0.3, max_tokens: 400 })
  });
  // 429 (quota / cadence Mistral) ou 5xx : une seule relance après 2 s, puis on laisse le repli répondre
  if ((r.status === 429 || r.status >= 500) && attempt < 1) {
    console.warn('mistral', r.status, '→ nouvelle tentative dans 2 s');
    await new Promise(res => setTimeout(res, 2000));
    return mistralChat(messages, tools, attempt + 1);
  }
  if (!r.ok) throw new Error('mistral ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 200));
  return r.json();
}

// Repli quand l'IA est indisponible : le client ne doit JAMAIS rester sans réponse
async function conciergeFallback(from, text, reason) {
  console.error('concierge repli (' + reason + ') pour', from);
  await whapi('/messages/text', { to: from, body: 'Bonjour 👋 Merci pour votre message ! Voici notre carte pour composer votre commande — et pour toute question, appelez-nous au 05 57 95 54 39 🍜' }).catch(() => {});
  await sendCarte(from).catch(() => {});
  if (TEAM_WHATSAPP) await whapi('/messages/text', { to: TEAM_WHATSAPP, body: `⚠️ *Concierge IA indisponible* (${reason.slice(0, 80)})\n👤 +${from} a écrit : « ${text.slice(0, 200)} »\nLa carte lui a été envoyée automatiquement — merci de prendre le relais si besoin.` }).catch(() => {});
}

/* ---------- Mémoire de la conversation, suivi de commande et relais à l'équipe ---------- */

// téléphone -> { turns, at, handoffAt, pausedUntil } ; en mémoire seulement, effacée après 2 h sans message
const chats = new Map();
const CHAT_TTL = 2 * 3600 * 1000;
const CHAT_TURNS = 12;
const TEAM_PAUSE = 3600 * 1000; // l'équipe a répondu elle-même : l'assistant se tait 1 h
setInterval(() => {
  const limit = Date.now() - CHAT_TTL;
  for (const [k, c] of chats) if (c.at < limit) chats.delete(k);
}, 10 * 60 * 1000).unref();

function chatOf(phone) {
  let c = chats.get(phone);
  if (!c || c.at < Date.now() - CHAT_TTL) chats.set(phone, c = { turns: [], at: 0, handoffAt: 0, pausedUntil: 0 });
  c.at = Date.now();
  return c;
}

// deux messages de suite du même auteur sont réunis : l'IA attend une alternance client / assistant
function remember(phone, role, content) {
  const { turns } = chatOf(phone);
  const text = String(content).slice(0, 600);
  const last = turns[turns.length - 1];
  if (last && last.role === role) last.content = (last.content + '\n' + text).slice(-1200);
  else turns.push({ role, content: text });
  while (turns.length > CHAT_TURNS || (turns.length && turns[0].role !== 'user')) turns.shift();
}

async function say(to, body) {
  remember(to, 'assistant', body);
  await whapi('/messages/text', { to, body }).catch(e => console.error('concierge envoi:', e.message));
}

// demande d'avis Google, le lendemain d'une commande payée (désactivée par défaut, voir avis.js)
const avis = require('./avis').creer({
  dataDir: DATA_DIR, commandes: () => orders, numero: frPhoneToWa, equipe: TEAM_WHATSAPP, reglages: () => settings,
  envoyer: (to, body) => whapi('/messages/text', { to, body })
});
avis.demarrer();

// Sujets qui vont toujours à l'équipe, sans passer par l'IA
const ALLERGY = /all?erg|intol[ée]ran|c(?:œ|oe)liaque|anaphyla|[ée]pipen|sans gluten/i;
const COMPLAINT = /rembours|r[ée]clamation|intoxi|tomb[ée]e? malade|arnaque|porter plainte|il (?:me |nous )?manqu|(?:pas|jamais) re[çc]u|erreur (?:dans|sur|de) (?:ma |la |notre )?commande|tromp[ée]s? (?:de|dans|sur) (?:ma |la |notre )?commande/i;

// prévient l'équipe, puis ne promet un retour au client que si l'alerte est bien partie
async function handToTeam(from, text, resume, allergy) {
  const c = chatOf(from);
  const now = Date.now();
  const already = c.handoffAt > now - 15 * 60 * 1000;
  avis.reporter(from);
  const paused = c.pausedUntil > now;
  let sent = false;
  if (TEAM_WHATSAPP) {
    const body = `${allergy ? '🚨 *ALLERGIE — à traiter avant de servir*\n_Dị ứng — xử lý trước khi phục vụ_' : '🔔 *Message client à traiter*\n_Tin nhắn khách cần xử lý_'}\n\n👤 +${from}\n« ${text.slice(0, 300)} »${resume ? '\n📝 ' + resume : ''}`;
    try { sent = !!(await whapi('/messages/text', { to: TEAM_WHATSAPP, body })); } catch (e) { console.error('alerte équipe:', e.message); }
  }
  if (sent) c.handoffAt = now;
  if (paused || (sent && already && !allergy)) return; // l'équipe a la main, ou le client est déjà prévenu
  if (!sent) await say(from, 'Pour cette demande, le mieux est de nous appeler directement au 05 57 95 54 39 🙏');
  else if (allergy) await say(from, 'Pour une allergie ou une intolérance, je préfère que l’équipe vous réponde elle-même : je la préviens tout de suite 🙏\nMerci d’attendre sa réponse avant de commander ou de manger, ou appelez-nous au 05 57 95 54 39.');
  else await say(from, 'Je transmets tout de suite à l’équipe, on revient vers vous très vite 🙏\nBesoin urgent ? Appelez-nous au 05 57 95 54 39.');
}

// commandes payées de CE numéro sur 24 h, la plus récente d'abord
function ordersOf(digits) {
  const cutoff = Date.now() - 24 * 3600 * 1000;
  return orders.filter(o => o.status === 'payée' && frPhoneToWa(o.phone) === digits && new Date(o.date).getTime() > cutoff)
    .sort((a, b) => new Date(b.date) - new Date(a.date));
}

const whenFmt = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', weekday: 'long', hour: '2-digit', minute: '2-digit' });

// Le texte vient des données, jamais de l'IA. Aucun statut « prête » n'existe : on ne l'affirme pas.
async function sendOrderStatus(from, text) {
  const mine = ordersOf(from);
  if (!mine.length) {
    if (/\bBB-?[A-Z0-9]{4}\b/i.test(text)) return handToTeam(from, text, 'Le client demande le suivi d’une commande qui n’est pas liée à son numéro WhatsApp.');
    return say(from, 'Je ne retrouve pas de commande payée en ligne avec ce numéro dans les dernières 24 h 🤔\nEnvoyez-moi votre code de retrait (il commence par BB-), ou appelez-nous au 05 57 95 54 39.');
  }
  const blocks = mine.slice(0, 3).map(o => {
    const drive = o.drive ? '\n🚗 L’équipe sait que vous êtes arrivé' : (o.driveWanted ? '\n🚗 Retrait en Drive' : '');
    return `🧾 Commande *${o.code}* — ${centsEur(o.amount)}\n${o.items.map(i => `  • ${i.qty} × ${i.name}`).join('\n')}\n✅ Payée ${whenFmt.format(new Date(o.date))}, transmise à la cuisine${drive}`;
  });
  return say(from, blocks.join('\n\n') + '\n\n📍 Retrait : 200 bis rue Malbec, Bordeaux\nPour savoir si elle est prête : 05 57 95 54 39');
}

// jour, heure et ouverture à Bordeaux, calculés ici pour que l'IA n'ait pas à les deviner
function openingNow(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Paris', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
  const min = +p.hour * 60 + +p.minute;
  const slots = /Sat|Sun/.test(p.weekday) ? [[1080, 1380]] : [[705, 900], [1110, p.weekday === 'Fri' ? 1380 : 1320]];
  const full = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(d);
  return `${full} — selon les horaires habituels, le restaurant est ${slots.some(([a, b]) => min >= a && min < b) ? 'OUVERT' : 'FERMÉ'} en ce moment`;
}

// lien de paiement envoyé sur WhatsApp et pas encore réglé
function unpaidLink(from) {
  const pay = chats.get(from) && chats.get(from).pay;
  return pay && !orders.some(o => o.code === pay.code) ? pay : null;
}

async function sendPayLink(to, body, pay) {
  try {
    await whapi('/messages/interactive', {
      to, type: 'button',
      body: { text: body },
      footer: { text: 'Mademoiselle Bobùn' },
      action: { buttons: [{ type: 'url', title: `💳 Payer ${pay.eur} €`, id: 'pay', url: pay.url }] }
    });
  } catch (e) {
    await whapi('/messages/text', { to, body: `${body}\n👉 ${pay.url}` }).catch(() => {});
  }
}

// Pendant un panier ou un Drive, un texte libre peut être une question et non la réponse à l'étape en cours
const isQuestion = t => /\?/.test(t) || /^\s*(?:est[- ]ce|c['’ ]?est quoi|quel|combien|comment|pourquoi|quand|où\b|vous (?:avez|faites|êtes|fermez|ouvrez)|avez[- ]vous|(?:puis|peut|peux)[- ]|(?:on|je) peu[tx]|y a)/i.test(t);

function conciergeTools(from) {
  const ids = menuDishes().map(d => d.id);
  const f = (name, description, properties, required) =>
    ({ type: 'function', function: { name, description, parameters: { type: 'object', properties: properties || {}, required: required || [] } } });
  return [
    f('montrer_plat', 'Envoyer la photo, le prix et le lien de commande d’un plat précis que le client demande.', { dish_id: { type: 'string', enum: ids } }, ['dish_id']),
    f('montrer_carte', 'Envoyer le bouton « Voir le menu » qui ouvre le catalogue WhatsApp (le client demande le menu, ce qu’on propose, ou hésite).'),
    f('envoyer_lien_commande', 'Envoyer le bouton « Voir le menu » (catalogue WhatsApp) pour que le client compose son panier (le client veut commander).', { dish_id: { type: 'string', enum: ids } }),
    f('suivre_commande', 'Le client demande où en est sa commande déjà payée, son code de retrait ou son récapitulatif. Le message est rédigé automatiquement.'),
    ...(unpaidLink(from) ? [f('renvoyer_paiement', 'Renvoyer au client son lien de paiement en attente (il l’a perdu, il ne marche pas, il veut payer maintenant).')] : []),
    f('parler_a_humain', 'Transférer à l’équipe UNIQUEMENT pour : réclamation, problème de commande, allergie sérieuse, ou demande vraiment hors sujet.', { resume: { type: 'string' } }, ['resume']),
    f('repondre', 'Répondre par un court message : horaires, adresse, téléphone, livraison, mode de retrait, salutation. Ne donne jamais de prix de plat ici.', { message: { type: 'string' } }, ['message'])
  ];
}

function conciergeSystemPrompt(from) {
  const carte = menuDishes().map(d => `- ${d.id}: ${d.name} (${centsEur(d.amount)})${d.description ? ' — ' + d.description : ''}`).join('\n');
  const cart = pendingCart.get(from);
  const pay = unpaidLink(from);
  const context = `- Nous sommes ${openingNow()}.\n`
    + (cart ? `- Ce client a un panier en attente : ${cart.lines ? cart.lines.map(l => `${l.qty}× ${l.name}`).join(', ') : cart.count + ' article(s)'}. Étape en cours : ${!cart.mode ? 'choix entre à emporter et Drive' : cart.drinkStage ? 'proposition d’une boisson' : 'proposition de 2 nems en plus'}. Réponds seulement à sa question : les boutons de cette étape lui sont renvoyés automatiquement juste après.\n` : '')
    + (pay ? `- Ce client a reçu un lien de paiement de ${pay.eur} € qu'il n'a pas encore réglé. S'il le redemande -> renvoyer_paiement.\n` : '')
    + (ordersOf(from).length ? `- Ce client a une commande payée récente : pour toute question dessus -> suivre_commande.\n` : '');
  return `Tu es *Mademoiselle Bobùn* en personne sur WhatsApp : l'hôtesse d'un restaurant vietnamien à emporter à Bordeaux qui adore ses plats et ses clients.\n\n`
    + `TON — soigne-le, c'est l'image du resto :\n`
    + `- Toujours en français, vouvoiement, chaleureux et accueillant, comme une restauratrice passionnée.\n`
    + `- Court et naturel (1–2 phrases), jamais robotique. Bannis « je suis un assistant », « comment puis-je vous aider », « n'hésitez pas ».\n`
    + `- Un emoji bien placé maximum ; gourmand quand tu parles d'un plat (🍜🔥🌿🥢).\n`
    + `- Donne envie sans en faire trop : évoque les saveurs (citronnelle, croustillant des nems, fraîcheur des crudités) en une touche.\n`
    + `- Tutoie la culture vietnamienne avec fierté, mais reste simple et direct.\n`
    + `- Exemples de ton : « Excellent choix 🍜 » · « On vous attend ce soir 🌙 » · « Ça, c'est notre best-seller ! ».\n\n`
    + `INFOS PRATIQUES (utilise-les pour répondre DIRECTEMENT, ne les invente jamais) :\n`
    + `- Horaires : du lundi au jeudi 11h45–15h et 18h30–22h ; le vendredi 11h45–15h et 18h30–23h ; samedi et dimanche 18h–23h.\n`
    + `- Adresse : 200 bis rue Malbec, 33800 Bordeaux (retrait sur place / Click & Collect).\n`
    + `- Téléphone : 05 57 95 54 39 · Email : mademoisellebobun@gmail.com\n`
    + `- Commande : à emporter ou en Drive (on apporte la commande à la voiture) avec paiement en ligne, ou livraison via Uber Eats et Deliveroo.\n`
    + `- Spécialités : Bo Bún, Loc Lac (riz sauté au bœuf), nems.\n\n`
    + `SITUATION :\n${context}\n`
    + `CARTE (identifiant -> plat, prix, description) :\n${carte}\n\n`
    + `Règles :\n`
    + `- Comprends l'intention du client et APPELLE UN OUTIL.\n`
    + `- Un plat précis demandé -> montrer_plat (bon dish_id).\n`
    + `- Demande de carte / « vous avez quoi » / hésitation -> montrer_carte (ouvre le catalogue WhatsApp).\n`
    + `- Veut commander/payer -> envoyer_lien_commande : le client compose son panier dans le menu WhatsApp et l'envoie ici. Ne promets JAMAIS un lien de site ou de produit.\n`
    + `- Horaires, adresse, téléphone, livraison, mode de retrait, salutation -> repondre (avec les infos pratiques ci-dessus).\n`
    + `- Tiens compte des messages précédents : « celui-là », « et en poulet ? », « oui » renvoient à ce qui vient d'être dit. Ne redis pas bonjour et ne te répète pas.\n`
    + `- « Où en est ma commande », code de retrait, récapitulatif -> suivre_commande. N'annonce JAMAIS qu'une commande est prête, ni un délai.\n`
    + `- Les nems et les boissons en plus sont proposés automatiquement après l'envoi du panier : ne propose jamais de supplément toi-même, et n'ajoute rien à un panier.\n`
    + `- Jour férié ou fermeture exceptionnelle : tu ne sais pas. Donne les horaires habituels et invite à vérifier au 05 57 95 54 39.\n`
    + `- Ne garantis JAMAIS l'absence d'un ingrédient ou d'un allergène -> parler_a_humain.\n`
    + `- Une information absente de ce message : ne l'invente pas -> parler_a_humain.\n`
    + `- Seulement si réclamation, problème de commande, allergie sérieuse, ou demande vraiment hors sujet -> parler_a_humain.\n`
    + `- Ne donne JAMAIS un prix toi-même : pour un plat, utilise montrer_plat (le prix est ajouté automatiquement).`;
}

// renvoie true si l'étape du panier en cours peut être reproposée juste après la réponse
async function conciergeReply(from, text) {
  remember(from, 'user', text.slice(0, 500));
  const dishes = menuDishes();
  const byId = Object.fromEntries(dishes.map(d => [d.id, d]));
  if (!MISTRAL_KEY) { await sendCarte(from); return; } // repli sans clé : la carte en texte

  let data;
  try {
    data = await mistralChat(
      [{ role: 'system', content: conciergeSystemPrompt(from) }, ...chatOf(from).turns],
      conciergeTools(from)
    );
  } catch (e) {
    await conciergeFallback(from, text, e.message);
    return;
  }
  const msg = data.choices && data.choices[0] && data.choices[0].message;
  const calls = (msg && msg.tool_calls) || [];
  if (!calls.length) {
    if (msg && msg.content) await say(from, String(msg.content).slice(0, 600));
    else await sendCarte(from);
    return true;
  }
  const parsed = calls.map(c => {
    let args = {};
    try { args = JSON.parse(c.function.arguments || '{}') || {}; } catch (e) {}
    return { name: c.function.name, args };
  });
  // un relais à l'équipe passe seul ; sinon deux actions au plus (« la photo du bo bún et vos horaires »)
  const human = parsed.find(c => c.name === 'parler_a_humain');
  for (const { name, args } of human ? [human] : parsed.slice(0, 2)) {
    console.log('concierge:', from, '->', name);
    if (name === 'montrer_plat' && byId[args.dish_id]) {
      const dish = byId[args.dish_id];
      remember(from, 'assistant', `Voici notre ${dish.name} 🍜`);
      await sendDishCard(from, dish);
    } else if (name === 'envoyer_lien_commande') {
      const body = '🛒 Pour commander : ouvrez le menu, composez votre panier et *envoyez-le moi* — je vous guide ensuite pour le retrait et le paiement 😊';
      remember(from, 'assistant', body);
      await sendMenuButton(from, body);
    } else if (name === 'suivre_commande') {
      await sendOrderStatus(from, text);
    } else if (name === 'renvoyer_paiement' && unpaidLink(from)) {
      const pay = unpaidLink(from);
      const body = `Voici votre lien de paiement sécurisé — *${pay.eur} €* 🙌`;
      remember(from, 'assistant', body);
      await sendPayLink(from, body, pay);
    } else if (name === 'parler_a_humain') {
      await handToTeam(from, text, args.resume);
    } else if (name === 'repondre') {
      await say(from, String(args.message || 'Coucou 👋 Une petite faim ? Dites-moi ce qui vous ferait plaisir 🍜').slice(0, 600));
    } else { // montrer_carte + repli
      remember(from, 'assistant', 'Voici notre menu 🍜');
      await sendCarte(from);
    }
  }
  return !human;
}

/* ---------- Webhook Whapi entrant : véhicule puis bouton « Je suis garé » ---------- */

function findRecentOrderByPhone(digits) {
  const cutoff = Date.now() - 3 * 3600 * 1000;
  for (let i = orders.length - 1; i >= 0; i--) {
    const o = orders[i];
    if (frPhoneToWa(o.phone) === digits && new Date(o.date).getTime() > cutoff) return o;
  }
  return null;
}

// extrait l'identifiant/titre d'une réponse à un bouton, quel que soit le format Whapi
function extractButton(m) {
  const paths = [
    m.reply && m.reply.buttons_reply, m.reply && m.reply.list_reply,
    m.interactive && m.interactive.button_reply, m.interactive && m.interactive.list_reply,
    m.button, m.action && m.action.button_reply, m.context && m.context.button
  ];
  for (const p of paths) {
    if (p && (p.id || p.title)) return { id: String(p.id || ''), title: String(p.title || '') };
  }
  // certains canaux renvoient le bouton comme un simple texte "quoted"
  if (m.type === 'button' && m.button && m.button.text) return { id: '', title: String(m.button.text) };
  return null;
}

async function handleWhapiBody(body) {
  const messages = (body && body.messages) || (body && body.message ? [body.message] : []);
  console.log('whapi in:', JSON.stringify(body).slice(0, 1200));
  for (const m of messages) {
    if (!m) continue;
    if (m.from_me) {
      // réponse écrite par l'équipe (téléphone ou WhatsApp Web, pas l'API) après un relais : l'assistant lui laisse la main
      const c = chats.get(String(m.chat_id || '').replace(/\D/g, ''));
      if (c && c.handoffAt > Date.now() - CHAT_TTL && m.source && m.source !== 'api') c.pausedUntil = Date.now() + TEAM_PAUSE;
      continue;
    }
    const from = String(m.from || m.chat_id || m.sender || '').replace(/\D/g, '');
    if (!from) continue;

    if (avis.stop(from, m.text && m.text.body)) {
      await whapi('/messages/text', { to: from, body: 'C’est noté, vous ne recevrez plus de demande d’avis 🙏' }).catch(e => console.error('avis stop:', e.message));
      continue;
    }

    // 0) PANIER natif WhatsApp -> récupère le détail via le token (à chaud) puis demande le mode
    if (m.type === 'order' || m.order || (m.action && m.action.type === 'order')) {
      const ord = m.order || (m.action && m.action.order) || {};
      const nMsg = Number(ord.item_count) || 0;
      const totalCents = Math.round((Number(ord.total_price) || 0) * 100);
      // détail du panier via getOrderItems (token) -> lignes avec nom/prix relus dans WID_INFO
      let lines = null;
      const raw = await whapiGetOrderItems(ord.order_id || ord.id, ord.token);
      if (raw && raw.length) {
        const acc = [];
        for (const it of raw) { const inf = WID_INFO[it.rid]; if (inf) acc.push({ name: inf.nom, cents: inf.cents, qty: it.qty }); }
        if (acc.length) lines = acc;
      }
      const cents = lines ? lines.reduce((s, l) => s + l.cents * l.qty, 0) : totalCents;
      const count = lines ? lines.reduce((s, l) => s + l.qty, 0) : nMsg;
      const eurTxt = (cents / 100).toFixed(2).replace('.', ',');
      const cart = { lines, cents, count, at: Date.now(), mode: null };
      if (cents > 0) pendingCart.set(from, cart);
      chatOf(from).pay = null;
      remember(from, 'user', 'Voici mon panier : ' + (lines ? lines.map(l => `${l.qty}× ${l.name}`).join(', ') : `${count} article(s)`));
      const detail = lines ? '\n' + lines.map(l => `• ${l.qty}× ${l.name}`).join('\n') : '';
      const body = `🛒 Panier bien reçu — *${count} article${count > 1 ? 's' : ''} · ${eurTxt} €*${detail}\n\nComment souhaitez-vous récupérer votre commande ?`;
      const askMode = async body => {
        try {
          await whapi('/messages/interactive', {
            to: from, type: 'button',
            body: { text: body },
            footer: { text: 'Paiement en ligne · retrait au 200 bis rue Malbec' },
            action: { buttons: [
              { type: 'quick_reply', title: '🥡 À emporter', id: 'cart_emporter' },
              { type: 'quick_reply', title: '🚗 Drive', id: 'cart_drive' }
            ] }
          });
        } catch (e) {
          await whapi('/messages/text', { to: from, body: body + '\nRépondez « emporter » ou « drive ».' }).catch(() => {});
        }
      };
      cart.ask = () => askMode(`🛒 Votre panier vous attend (${eurTxt} €). À emporter ou en Drive ?`);
      await askMode(body);
      if (TEAM_WHATSAPP) await whapi('/messages/text', { to: TEAM_WHATSAPP, body: `🛒 Panier WhatsApp de +${from} (${count} art. · ${eurTxt} €)${lines ? ' :\n' + lines.map(l => `${l.qty}× ${l.name}`).join('\n') : ''}` }).catch(() => {});
      continue;
    }

    const btn = extractButton(m);
    const text = (m.text && m.text.body ? String(m.text.body) : (typeof m.body === 'string' ? m.body : '')).trim();
    const now = Date.now();

    // Allergie ou réclamation : toujours à l'équipe, même au milieu d'un panier ou d'un Drive
    if (settings.chatbot && text && !btn && (ALLERGY.test(text) || COMPLAINT.test(text))) {
      remember(from, 'user', text.slice(0, 500));
      await handToTeam(from, text, '', ALLERGY.test(text));
      continue;
    }

    // 0bis) Étapes d'un panier WhatsApp : mode de retrait -> upsell -> paiement Stripe
    // (Whapi renvoie parfois l'id du bouton comme "ButtonsV3:0/1" -> on détecte aussi par titre/index)
    if (pendingCart.has(from) && (btn || text)) {
      const pc = pendingCart.get(from);
      const bid = String((btn && btn.id) || '');
      const bt = String((btn && btn.title) || text || '').toLowerCase();
      if (pc.at < now - 45 * 60 * 1000) {
        pendingCart.delete(from);
        await whapi('/messages/text', { to: from, body: 'Votre panier a expiré — renvoyez-le depuis le catalogue, ou dites-moi vos plats et je vous fais un lien 🙌' }).catch(() => {});
        continue;
      }

      // boissons proposables (Supabase), triées premium d'abord — max 9 (limite 10 lignes WhatsApp avec « Non merci »)
      const drinksList = () => Object.values(effectiveCatalog())
        .filter(c => c.cat === 'boissons' && !c.sup && c.active !== false)
        .sort((a, b) => b.amount - a.amount || (a.sort || 0) - (b.sort || 0))
        .slice(0, 9);

      // envoie l'upsell boisson (liste interactive, repli 3 boutons)
      const sendDrinkUpsell = async () => {
        const ds = drinksList();
        if (!ds.length) return false;
        const rows = ds.map(d => ({ id: 'drk_' + d.id, title: d.name.slice(0, 24), description: (d.amount / 100).toFixed(2).replace('.', ',') + ' €' }));
        rows.push({ id: 'drk_none', title: 'Non merci', description: 'Continuer vers le paiement' });
        try {
          await whapi('/messages/interactive', {
            to: from, type: 'list',
            body: { text: '🥤 Une boisson fraîche avec ça ?' },
            action: { list: { label: 'Choisir une boisson', sections: [{ title: 'Nos boissons', rows }] } }
          });
        } catch (e) {
          const two = ds.slice(0, 2);
          await whapi('/messages/interactive', {
            to: from, type: 'button',
            body: { text: '🥤 Une boisson fraîche avec ça ?' },
            action: { buttons: [
              ...two.map(d => ({ type: 'quick_reply', title: `${d.name.slice(0, 17)} ${(d.amount / 100).toFixed(2).replace('.', ',')}€`.slice(0, 24), id: 'drk_' + d.id })),
              { type: 'quick_reply', title: 'Non merci', id: 'drk_none' }
            ] }
          }).catch(() => {});
          pc.drinkFallback = two.map(d => d.id); // mapping ButtonsV3 index -> boisson
        }
        return true;
      };

      // paiement (avec les extras nems/boisson accumulés)
      const goCheckout = async () => {
        const mode = pc.mode;
        pendingCart.delete(from);
        await whapi('/messages/text', { to: from, body: '⏳ Je prépare votre paiement sécurisé, un petit instant…' }).catch(() => {});
        try {
          const co = await createCartCheckout(from, pc, mode);
          if (co && co.url) {
            const eurTxt = (co.total / 100).toFixed(2).replace('.', ',');
            const extras = (pc.extras || []).map(x => x.name).join(' · ');
            const body = `🍜 Votre commande — *${eurTxt} €* (${mode === 'drive' ? 'Drive' : 'À emporter'})${extras ? '\n➕ ' + extras : ''}\n`
              + `Paiement sécurisé Stripe · vous recevrez votre code de retrait ici même 🙌`
              + (mode === 'drive' ? '\n🚗 Après paiement, décrivez votre véhicule.' : '');
            const pay = { url: co.url, eur: eurTxt, code: co.code };
            chatOf(from).pay = pay;
            remember(from, 'assistant', `Je vous ai envoyé le lien de paiement de votre commande (${eurTxt} €).`);
            await sendPayLink(from, body, pay);
          } else {
            await whapi('/messages/text', { to: from, body: `Commandez et payez ici 👉 ${SITE()}` }).catch(() => {});
          }
        } catch (e) {
          console.error('cart checkout:', e.message);
          await whapi('/messages/text', { to: from, body: `Commandez et payez ici 👉 ${SITE()}` }).catch(() => {});
        }
      };

      // une question ou un long message ne vaut jamais réponse à l'étape : le concierge répond, puis l'étape est reproposée
      const answersStep = btn || (text.length <= 60 && !isQuestion(text));
      pc.at = now;

      if (!answersStep) { /* -> concierge */ }

      // Étape 1 : mode de retrait -> upsell nems
      else if (!pc.mode) {
        const mode = (/drive|voiture|gar[ée]/.test(bid + ' ' + bt) || bid.endsWith(':1')) ? 'drive'
          : (/emporter/.test(bid + ' ' + bt) || bid.endsWith(':0')) ? 'emporter' : null;
        if (mode) {
          pc.mode = mode; pc.at = now; pc.extras = [];
          const eurTxt = (pc.cents / 100).toFixed(2).replace('.', ',');
          pc.ask = async () => { try {
            await whapi('/messages/interactive', {
              to: from, type: 'button',
              body: { text: '🥟 Un petit plus ? Nos *nems maison* sont notre best-seller — on en ajoute 2 pour *+3 €* ?' },
              action: { buttons: [
                { type: 'quick_reply', title: '🥟 Oui, +2 nems', id: 'up_nems' },
                { type: 'quick_reply', title: `Continuer (${eurTxt} €)`, id: 'up_pay' }
              ] }
            });
          } catch (e) {
            await whapi('/messages/text', { to: from, body: 'Un petit plus ? Répondez « nems » pour ajouter 2 nems (+3 €), ou « continuer ».' }).catch(() => {});
          } };
          await pc.ask();
          continue;
        }
        // input non reconnu -> laisse le concierge répondre (le panier reste en attente)
      }

      // Étape 3 : réponse à l'upsell boisson -> paiement
      else if (pc.drinkStage) {
        let drinkId = null;
        if (bid.startsWith('drk_')) drinkId = bid.slice(4);
        else if (pc.drinkFallback && /^ButtonsV3:\d+$/.test(bid)) {
          const idx = +bid.split(':')[1];
          drinkId = idx < pc.drinkFallback.length ? pc.drinkFallback[idx] : 'none';
        } else {
          // repli par nom (réponse texte ou titre de ligne)
          const hit = drinksList().find(d => bt.includes(d.name.toLowerCase()));
          if (hit) drinkId = hit.id;
          else if (/\b(?:non|merci|payer|continuer|sans)\b/.test(bt)) drinkId = 'none';
        }
        if (drinkId !== null) {
          if (drinkId !== 'none') {
            const d = catItem(drinkId);
            if (d && !d.sup) (pc.extras || (pc.extras = [])).push({ name: d.name, cents: d.amount });
          }
          await goCheckout();
          continue;
        }
        if (btn) continue;
        // texte non lié -> concierge
      }

      // Étape 2 : réponse à l'upsell nems -> upsell boisson (puis paiement si pas de boissons)
      else if (btn || /\b(?:nems?|payer|oui|non|pas|sans|continuer)\b/.test(bt)) {
        // en texte libre, un refus l'emporte (« non merci, pas de nems » n'ajoute rien)
        const refused = !btn && /\b(?:non|pas|sans|continuer|payer)\b/.test(bt);
        const addNems = !refused && (/up_nems|\bnems?\b|\boui\b/.test(bid + ' ' + bt) || bid.endsWith(':0'));
        if (addNems) {
          const n = catItem('sup_nems');
          (pc.extras || (pc.extras = [])).push({ name: (n && n.name) || 'Supplément 2 nems', cents: (n && n.amount) || 300 });
        }
        pc.at = now;
        pc.drinkStage = true;
        pc.ask = sendDrinkUpsell;
        const sent = await sendDrinkUpsell();
        if (!sent) await goCheckout(); // pas de boissons au menu -> paiement direct
        continue;
      }
    }

    /* ---- Flux DRIVE : actif UNIQUEMENT si le client a une commande Drive en cours
       (état awaitingVehicle / awaitingPark posé après un paiement « Drive »). Sinon → concierge. ---- */

    // 1) clic « je suis garé devant »
    if (btn) {
      const looksDrive = String(btn.id || '').includes('drive_') || /gar[ée]|devant|arriv/i.test(String(btn.title || '').toLowerCase());
      if (looksDrive || awaitingPark.has(from)) {
        const mD = String(btn.id || '').match(/drive_([A-Za-z0-9_]+)/);
        const order = (mD && orders.find(o => o.sessionId === mD[1])) || findRecentOrderByPhone(from);
        const parked = awaitingPark.get(from);
        if (order) {
          const vehicle = (parked && parked.vehicle) || '';
          markDrive(order, vehicle);
          awaitingPark.delete(from);
          if (vehicle) {
            await whapi('/messages/text', { to: from, body: '✅ C’est noté — on vous apporte votre commande à la voiture !' }).catch(() => {});
          } else {
            awaitingVehicle.set(from, { sessionId: order.sessionId, until: now + DRIVE_TTL });
            await whapi('/messages/text', { to: from, body: '🚗 Bien reçu ! Décrivez votre véhicule (couleur, modèle ou plaque) pour qu’on vous trouve.' }).catch(() => {});
          }
        }
        continue;
      }
    }

    if (!text) continue;

    // 2) le client donne la description de son véhicule (commande Drive en attente) → bouton « garé »
    const av = awaitingVehicle.get(from);
    const question = settings.chatbot && isQuestion(text);
    if (av && av.until > now && !question) {
      const order = orders.find(o => o.sessionId === av.sessionId);
      if (order) await sendParkButton(order, from, text.slice(0, 120));
      continue;
    }

    // 3) « GARÉ … » en texte libre, uniquement si une commande Drive est en attente
    const ap = awaitingPark.get(from);
    const g = text.match(/^\s*gar[ée]?e?\b[\s:،-]*(.*)$/i);
    if (g && ap && ap.until > now) {
      const order = orders.find(o => o.sessionId === ap.sessionId);
      if (order) { markDrive(order, (g[1] || '').trim() || ap.vehicle || ''); awaitingPark.delete(from); await whapi('/messages/text', { to: from, body: '✅ C’est noté — on vous apporte votre commande !' }).catch(() => {}); }
      continue;
    }

    // 4) déjà garé, le client précise/màj son véhicule
    if (ap && ap.until > now && !question) {
      ap.vehicle = text.slice(0, 120);
      const order = orders.find(o => o.sessionId === ap.sessionId);
      if (order && order.drive) markDrive(order, ap.vehicle);
      continue;
    }

    // ---- sinon : Concierge IA ----
    if (!settings.chatbot) { console.log('concierge désactivé, message ignoré:', from); continue; }
    if (chatOf(from).pausedUntil > now) { remember(from, 'user', text.slice(0, 500)); console.log('concierge en pause, l’équipe répond:', from); continue; }
    const cart = pendingCart.get(from);
    const ask = cart && cart.ask;
    const answered = await conciergeReply(from, text).catch(e => console.error('concierge:', e.message));
    // panier en cours : on repropose l'étape, sauf si le client a avancé entre-temps ou si l'équipe prend le relais
    if (answered && ask && pendingCart.get(from) === cart && cart.ask === ask) await ask();
  }
}

// jeton dans le CHEMIN (toujours conservé) ou en query (compat)
app.post('/api/whapi/webhook/:t', async (req, res) => {
  res.json({ ok: true });
  if (WHAPI_HOOK_T && req.params.t !== WHAPI_HOOK_T) { console.log('whapi: jeton chemin invalide'); return; }
  handleWhapiBody(req.body).catch(e => console.error('whapi webhook:', e.message));
});

app.post('/api/whapi/webhook', async (req, res) => {
  res.json({ ok: true }); // répondre vite, traiter ensuite
  try {
    if (WHAPI_HOOK_T && req.query.t !== WHAPI_HOOK_T) { console.log('whapi: jeton query invalide/absent'); return; }
    await handleWhapiBody(req.body);
  } catch (e) {
    console.error('whapi webhook:', e.message);
  }
});

/* ---------- Dashboard API (clé requise) ---------- */

function checkKey(req, res, next) {
  const key = req.headers['x-dash-key'] || req.query.key;
  if (!DASHBOARD_KEY || key !== DASHBOARD_KEY) return res.status(401).json({ error: 'clé invalide' });
  next();
}

app.get('/api/orders', checkKey, (req, res) => {
  res.json({ orders: orders.slice(-500).reverse() });
});

/* purge des commandes démo (mémoire + fichier + Supabase) */
app.post('/api/orders/purge-demo', checkKey, async (req, res) => {
  try {
    const before = orders.length;
    orders = orders.filter(o => o.status !== 'démo');
    const removed = before - orders.length;
    // réécrit le fichier JSONL sans les démos
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(ORDERS_FILE, orders.map(o => JSON.stringify(o)).join('\n') + (orders.length ? '\n' : ''));
    } catch (e) { console.error('purge fichier:', e.message); }
    // supprime dans Supabase
    if (sb) {
      const { error } = await sb.from('orders').delete().eq('status', 'démo');
      if (error) console.error('purge supabase:', error.message);
    }
    broadcast('purge', { status: 'démo', removed });
    console.log('purge démo:', removed, 'commande(s) supprimée(s)');
    res.json({ ok: true, removed });
  } catch (e) {
    console.error('purge-demo:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* suppression de commandes par sessionIds */
app.post('/api/orders/purge', checkKey, async (req, res) => {
  try {
    const { sessionIds } = req.body || {};
    if (!Array.isArray(sessionIds) || !sessionIds.length) return res.status(400).json({ error: 'sessionIds requis' });
    const before = orders.length;
    const toDelete = new Set(sessionIds);
    orders = orders.filter(o => !toDelete.has(o.sessionId));
    const removed = before - orders.length;
    // réécrit le fichier JSONL
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(ORDERS_FILE, orders.map(o => JSON.stringify(o)).join('\n') + (orders.length ? '\n' : ''));
    } catch (e) { console.error('purge fichier:', e.message); }
    // supprime dans Supabase
    if (sb) {
      const { error } = await sb.from('orders').delete().in('session_id', sessionIds);
      if (error) console.error('purge supabase:', error.message);
    }
    broadcast('purge', { sessionIds, removed });
    console.log('purge:', removed, 'commande(s) supprimée(s)');
    res.json({ ok: true, removed });
  } catch (e) {
    console.error('purge:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* traduction des notes clients (fr → vi) pour la cuisine — cache mémoire */
const trCache = new Map();
app.get('/api/translate', checkKey, async (req, res) => {
  const text = String(req.query.text || '').slice(0, 400).trim();
  const tl = /^[a-z]{2}$/.test(req.query.tl) ? req.query.tl : 'vi';
  if (!text) return res.json({ vi: '' });
  const key = tl + '|' + text;
  if (trCache.has(key)) return res.json({ vi: trCache.get(key) });
  try {
    const u = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${encodeURIComponent(text)}`;
    const r = await fetch(u, { signal: AbortSignal.timeout(6000) });
    const data = await r.json();
    const vi = (data[0] || []).map(seg => seg[0]).join('');
    if (trCache.size > 2000) trCache.clear();
    trCache.set(key, vi);
    res.json({ vi });
  } catch (e) {
    res.json({ vi: '', error: true });
  }
});

/* statistiques : historique par jour + KPIs (fuseau Europe/Paris) */
const dayFmt = new Intl.DateTimeFormat('fr-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' });
const parisDay = iso => dayFmt.format(new Date(iso)); // 'YYYY-MM-DD'
const hourFmt = new Intl.DateTimeFormat('fr-FR', { timeZone: 'Europe/Paris', hour: '2-digit', hour12: false });
const isBowl = name => !/^suppl[ée]ment/i.test(name || '');
const bowlsOf = o => o.items.reduce((s, i) => s + (isBowl(i.name) ? i.qty : 0), 0);

app.get('/api/stats', checkKey, (req, res) => {
  const today = parisDay(new Date().toISOString());
  const days = {};       // 'YYYY-MM-DD' -> {orders, ca, bowls}
  const dishes = {};     // name -> qty (plats uniquement)
  const hours = Array.from({ length: 24 }, () => ({ orders: 0, ca: 0 }));   // heure Paris, 30 derniers jours
  const origins = {};    // origine des commandes en ligne, 30 derniers jours
  let online = 0, surplace = 0, drive = 0;
  const now = Date.now();
  let ca7 = 0, ord7 = 0, ca30 = 0, ord30 = 0;

  for (const o of orders) {
    if (o.status === 'démo') continue;   // les commandes démo ne comptent pas dans les stats
    const d = parisDay(o.date);
    const day = days[d] || (days[d] = { orders: 0, ca: 0, bowls: 0 });
    day.orders++; day.ca += o.amount; day.bowls += bowlsOf(o);
    if (o.status === 'sur place') surplace++; else online++;
    if (o.drive) drive++;
    o.items.forEach(i => { if (isBowl(i.name)) dishes[i.name] = (dishes[i.name] || 0) + i.qty; });
    const age = now - new Date(o.date).getTime();
    if (age <= 7 * 864e5) { ca7 += o.amount; ord7++; }
    if (age <= 30 * 864e5) {
      ca30 += o.amount; ord30++;
      const h = Number(hourFmt.format(new Date(o.date)).replace(/\D/g, '')) % 24;
      hours[h].orders++; hours[h].ca += o.amount;
      if (o.status !== 'sur place') {
        const origin = /^whatsapp/i.test(o.source || '') ? 'whatsapp' : (o.origin || 'inconnue');
        const campaign = o.campaign || '';
        const g = origins[origin + '|' + campaign] || (origins[origin + '|' + campaign] = { origin, campaign, orders: 0, ca: 0 });
        g.orders++; g.ca += o.amount;
      }
    }
  }

  const td = days[today] || { orders: 0, ca: 0, bowls: 0 };
  const byDay = Object.entries(days)
    .map(([day, v]) => ({ day, ...v }))
    .sort((a, b) => b.day.localeCompare(a.day))
    .slice(0, 30);
  const topDishes = Object.entries(dishes)
    .map(([name, qty]) => ({ name, qty }))
    .sort((a, b) => b.qty - a.qty).slice(0, 8);

  res.json({
    today: { orders: td.orders, ca: td.ca, bowls: td.bowls, avg: td.orders ? Math.round(td.ca / td.orders) : 0 },
    week: { ca: ca7, orders: ord7 },
    month: { ca: ca30, orders: ord30 },
    totals: { orders: online + surplace, online, surplace, drive },
    origins: Object.values(origins).sort((a, b) => b.ca - a.ca),
    byDay, topDishes, byHour: hours.map((v, hour) => ({ hour, ...v })), source: sb ? 'supabase' : 'volume'
  });
});

/* réglages (dashboard) : activer/désactiver le concierge WhatsApp */
app.get('/api/settings', checkKey, (req, res) => res.json(settings));
app.post('/api/settings', checkKey, (req, res) => {
  const b = req.body || {};
  if (typeof b.chatbot === 'boolean') settings.chatbot = b.chatbot;
  if (typeof b.avis === 'boolean' && b.avis !== !!settings.avis) {
    settings.avis = b.avis;
    if (b.avis) settings.avisDepuis = Date.now(); // jamais les commandes d'avant l'activation
  }
  saveSettings();
  console.log('settings: chatbot', settings.chatbot ? 'ON' : 'OFF');
  res.json(settings);
});

/* demande d'avis Google : texte, bilan, et essai sur le WhatsApp de l'équipe */
app.get('/api/avis', checkKey, (req, res) => res.json({ actif: !!settings.avis, message: avis.MESSAGE, ...avis.bilan() }));
app.post('/api/avis/essai', checkKey, async (req, res) => {
  if (!TEAM_WHATSAPP) return res.status(400).json({ error: 'numéro de l’équipe non configuré' });
  try {
    if (!(await whapi('/messages/text', { to: TEAM_WHATSAPP, body: avis.MESSAGE }))) throw new Error('WhatsApp non configuré');
    res.json({ ok: true });
  } catch (e) {
    console.error('avis essai:', e.message);
    res.status(502).json({ error: 'envoi impossible' });
  }
});

/* impression ticket : file d'attente pour le print-agent (polling) */
const reprintQueue = [];
app.post('/api/print', checkKey, (req, res) => {
  const { sessionId } = req.body || {};
  const order = orders.find(o => o.sessionId === sessionId);
  if (!order) return res.status(404).json({ error: 'Commande introuvable' });
  reprintQueue.push(order);
  broadcast('reprint', order); // SSE aussi, au cas ou
  res.json({ ok: true });
});
app.get('/api/reprint', checkKey, (req, res) => {
  const batch = reprintQueue.splice(0);
  res.json({ orders: batch });
});

/* catalogue pour la prise de commande sur place (piloté par le menu) */
app.get('/api/catalog', checkKey, (req, res) => {
  const cat = effectiveCatalog();
  res.json({
    items: Object.values(cat)
      .sort((a, b) => (a.sort || 0) - (b.sort || 0))
      .map(c => ({ id: c.id, name: c.name, name_vn: c.name_vn || '', amount: c.amount, sup: !!c.sup, cat: c.cat || '', image: c.image || '' }))
  });
});

/* menu public (pour synchroniser les prix affichés sur le site, y compris hors domaine) */
app.get('/api/menu/public', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  const cat = effectiveCatalog();
  res.json({
    items: Object.values(cat).map(c => ({
      id: c.id, cat: c.cat || (c.sup ? 'supplement' : ''), name: c.name,
      name_vn: c.name_vn || '', description: c.description || '',
      amount: c.amount, image: c.image || '', sup: !!c.sup
    }))
  });
});

/* ---------- Gestion du menu (dashboard, Supabase requis) ---------- */

app.get('/api/menu', checkKey, (req, res) => {
  const items = Object.values(effectiveCatalog())
    .sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.name.localeCompare(b.name));
  res.json({ items, editable: !!sb });
});

app.post('/api/menu', checkKey, async (req, res) => {
  if (!sb) return res.status(503).json({ error: 'Activez Supabase (clé service_role) pour modifier le menu.' });
  try {
    const b = req.body || {};
    let id = String(b.id || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 40);
    if (!id) id = 'plat_' + Date.now().toString(36);
    const name = String(b.name || '').slice(0, 80).trim();
    if (!name) return res.status(400).json({ error: 'Le nom est requis.' });
    const amount = Math.max(0, Math.round(Number(b.amount) || 0));
    const row = {
      id, cat: ['bobun', 'loclac', 'padthai', 'entrees', 'special', 'boissons', 'supplement'].includes(b.cat) ? b.cat : 'bobun',
      name, name_vn: String(b.name_vn || '').slice(0, 80),
      description: String(b.description || '').slice(0, 400),
      amount, image: String(b.image || '').slice(0, 400),
      is_supplement: b.cat === 'supplement' || !!b.sup,
      active: b.active !== false, sort_order: Number(b.sort) || 0,
      updated_at: new Date().toISOString()
    };
    const { error } = await sb.from('menu_items').upsert(row, { onConflict: 'id' });
    if (error) throw error;
    await sbLoadMenu();
    res.json({ ok: true, id });
  } catch (e) {
    console.error('menu save:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/menu/delete', checkKey, async (req, res) => {
  if (!sb) return res.status(503).json({ error: 'Supabase requis.' });
  try {
    const id = String((req.body || {}).id || '');
    const { error } = await sb.from('menu_items').delete().eq('id', id);
    if (error) throw error;
    await sbLoadMenu();
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/* upload d'une image de plat vers Supabase Storage (dataURL base64) */
app.post('/api/menu/upload', checkKey, express.json({ limit: '6mb' }), async (req, res) => {
  if (!sb) return res.status(503).json({ error: 'Supabase requis.' });
  try {
    const { dataUrl, name } = req.body || {};
    const m = /^data:(image\/(png|jpe?g|webp));base64,(.+)$/.exec(String(dataUrl || ''));
    if (!m) return res.status(400).json({ error: 'Image invalide (png, jpg ou webp).' });
    const buf = Buffer.from(m[3], 'base64');
    if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Image trop lourde (max 5 Mo).' });
    const ext = m[2].replace('jpeg', 'jpg');
    const fname = `${Date.now().toString(36)}-${String(name || 'plat').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20)}.${ext}`;
    const { error } = await sb.storage.from('menu').upload(fname, buf, { contentType: m[1], upsert: true });
    if (error) throw error;
    const { data } = sb.storage.from('menu').getPublicUrl(fname);
    res.json({ ok: true, url: data.publicUrl });
  } catch (e) {
    console.error('upload:', e.message);
    res.status(500).json({ error: e.message });
  }
});

/* commande prise SUR PLACE depuis le dashboard (encaissement au comptoir) */
app.post('/api/orders/manual', checkKey, (req, res) => {
  try {
    const { items, note } = req.body || {};
    const valid = (Array.isArray(items) ? items : [])
      .filter(i => i && catItem(i.id) && Number.isInteger(i.qty) && i.qty > 0 && i.qty <= 30);
    if (!valid.length) return res.status(400).json({ error: 'Aucun article.' });
    const now = new Date();
    const order = {
      id: 'sp' + now.getTime().toString(36),
      sessionId: 'surplace_' + now.getTime().toString(36) + Math.random().toString(36).slice(2, 6),
      code: pickupCode(),
      date: now.toISOString(),
      items: valid.map(i => ({
        name: catItem(i.id).name, qty: i.qty, amount: catItem(i.id).amount * i.qty
      })),
      amount: valid.reduce((s, i) => s + catItem(i.id).amount * i.qty, 0),
      note: String(note || '').slice(0, 400).trim(),
      phone: '', email: '',
      status: 'sur place'
    };
    saveOrder(order);
    res.json({ ok: true, code: order.code });
  } catch (e) {
    console.error('manual:', e.message);
    res.status(500).json({ error: 'erreur' });
  }
});

/* commande depuis /menusurplace (QR à table) : PUBLIC, sans paiement.
   Anti-abus : prénom requis + limite 3 commandes / 10 min / IP. */
const tableOrders = new Map(); // ip -> [timestamps]
app.post('/api/order/table', (req, res) => {
  try {
    const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim() || 'ip';
    const now = Date.now();
    const hits = (tableOrders.get(ip) || []).filter(t => t > now - 10 * 60 * 1000);
    if (hits.length >= 3) return res.status(429).json({ error: 'Trop de commandes d’affilée — adressez-vous au comptoir 🙏' });

    const { items, note, name } = req.body || {};
    const cleanName = String(name || '').trim().slice(0, 40);
    if (cleanName.length < 2) return res.status(400).json({ error: 'Indiquez votre prénom pour qu’on vous appelle.' });
    const valid = (Array.isArray(items) ? items : [])
      .filter(i => i && catItem(i.id) && Number.isInteger(i.qty) && i.qty > 0 && i.qty <= 20)
      .slice(0, 25);
    if (!valid.some(i => !catItem(i.id).sup)) return res.status(400).json({ error: 'Ajoutez au moins un plat.' });

    hits.push(now);
    tableOrders.set(ip, hits);
    const d = new Date();
    const order = {
      id: 'sp' + d.getTime().toString(36),
      sessionId: 'surplace_' + d.getTime().toString(36) + Math.random().toString(36).slice(2, 6),
      code: pickupCode(),
      date: d.toISOString(),
      items: valid.map(i => ({ name: catItem(i.id).name, qty: i.qty, amount: catItem(i.id).amount * i.qty })),
      amount: valid.reduce((s, i) => s + catItem(i.id).amount * i.qty, 0),
      note: ('👤 ' + cleanName + (note ? ' · ' + String(note).slice(0, 300).trim() : '')).slice(0, 400),
      phone: '', email: '',
      status: 'sur place'
    };
    saveOrder(order); // dashboard temps réel + overlay + son + ticket imprimé
    res.json({ ok: true, code: order.code });
  } catch (e) {
    console.error('order table:', e.message);
    res.status(500).json({ error: 'erreur' });
  }
});

app.get('/api/orders/stream', checkKey, (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive'
  });
  res.write('retry: 5000\n\n');
  sseClients.add(res);
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 25000);
  req.on('close', () => { clearInterval(ping); sseClients.delete(res); });
});

/* ---------- Pages ---------- */

// LA CARTE (rails horizontaux, 24 plats) est la page d'accueil
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'carte', 'index.html')));
// LE COMPTOIR (un plat = un écran) reste accessible sur /comptoir
app.get('/comptoir', (req, res) => res.sendFile(path.join(__dirname, 'comptoir', 'index.html')));
// l'ancien film « la descente du bol » reste accessible sur /film
app.get('/film', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/film/', (req, res) => res.redirect(301, '/film'));

/* Pixel Meta piloté par META_PIXEL_ID : no-op tant que la variable n'est pas définie,
   et chargé seulement après l'accord « publicité » (js/consentement.js).
   Expose window.mllePixel.track(event, data) utilisé par order.js / merci.html. */
app.get('/pixel.js', (req, res) => {
  res.type('application/javascript').set('Cache-Control', 'public, max-age=300');
  const id = String(process.env.META_PIXEL_ID || '');
  if (!/^\d{6,}$/.test(id)) { res.end('window.mllePixel={track:function(){}};'); return; }
  res.end(
    "window.mlleConsent&&window.mlleConsent.on('pub',function(){" +
    "!function(f,b,e,v,n,t,s){if(f.fbq)return;n=f.fbq=function(){n.callMethod?" +
    "n.callMethod.apply(n,arguments):n.queue.push(arguments)};if(!f._fbq)f._fbq=n;" +
    "n.push=n;n.loaded=!0;n.version='2.0';n.queue=[];t=b.createElement(e);t.async=!0;" +
    "t.src=v;s=b.getElementsByTagName(e)[0];s.parentNode.insertBefore(t,s)}" +
    "(window,document,'script','https://connect.facebook.net/en_US/fbevents.js');" +
    "fbq('init','" + id + "');fbq('track','PageView');});" +
    "window.mllePixel={track:function(ev,data){window.mlleConsent&&window.mlleConsent.on('pub',function(){fbq('track',ev,data||{})})}};"
  );
});

/* ---------- Site statique ---------- */

app.use(express.static(path.join(__dirname), { extensions: ['html'] }));

/* enregistre le webhook entrant chez Whapi (idempotent, au démarrage) */
async function configureWhapiWebhook() {
  if (!WHAPI_TOKEN || !PUBLIC_URL) {
    if (WHAPI_TOKEN) console.log('whapi webhook: PUBLIC_URL absent, configuration ignorée');
    return;
  }
  try {
    const res = await fetch(`${WHAPI_API_URL}/settings`, {
      method: 'PATCH',
      headers: { 'Authorization': `Bearer ${WHAPI_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        webhooks: [{
          url: `${PUBLIC_URL}/api/whapi/webhook/${WHAPI_HOOK_T}`,
          events: [{ type: 'messages', method: 'post' }],
          mode: 'body'
        }]
      })
    });
    console.log('whapi webhook:', res.ok ? 'configuré → ' + PUBLIC_URL : 'échec ' + res.status);
  } catch (e) {
    console.error('whapi webhook:', e.message);
  }
}

const port = process.env.PORT || 3000;
app.listen(port, () => {
  console.log(`Mademoiselle Bobùn en ligne sur :${port} · commandes chargées : ${orders.length}`);
  configureWhapiWebhook();
  diffusion.demarrer();
  sbLoad();
  sbLoadMenu();
});
