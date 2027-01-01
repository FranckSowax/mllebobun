/* ============================================================
   MADEMOISELLE BOBÙN — panier gardé d'une page à l'autre
   Un seul panier pour tout le site (bo bún, loc lac, pad thai, entrées) :
   un client qui change de page, ou qui revient de Stripe sans payer,
   retrouve ses plats. Il reste dans le navigateur du client, 3 heures au plus,
   sans numéro ni note. Les prix gardés ici servent à l'affichage : le serveur
   (server.js) fait foi au paiement.
   ============================================================ */

(() => {
  'use strict';

  const KEY = 'mlle_panier';
  const PAID = 'mlle_panier_paye';
  const TTL = 3 * 60 * 60 * 1000;
  const MAX = 20;
  const isId = s => typeof s === 'string' && /^[a-z0-9_]{1,40}$/.test(s);

  /* { lines: [{ dish, sups: [id], name, price, total }], mode, at } */
  function lire() {
    try {
      const p = JSON.parse(localStorage.getItem(KEY));
      if (!p || !Array.isArray(p.lines) || !(Date.now() - p.at < TTL)) return { lines: [], mode: '' };
      const lines = p.lines.filter(l => l && isId(l.dish)).slice(0, MAX).map(l => ({
        dish: l.dish,
        sups: (Array.isArray(l.sups) ? l.sups : []).filter(isId),
        name: String(l.name || l.dish).slice(0, 80),
        price: Number(l.price) || 0,
        total: Number(l.total) || 0
      }));
      return { lines, mode: p.mode === 'drive' ? 'drive' : 'emporter' };
    } catch (e) { return { lines: [], mode: '' }; }
  }

  function ecrire(lines, mode) {
    try {
      if (lines.length) localStorage.setItem(KEY, JSON.stringify({ lines, mode, at: Date.now() }));
      else localStorage.removeItem(KEY);
    } catch (e) { /* navigation privée : panier limité à la page, comme avant */ }
  }

  /* après paiement : une seule fois par commande, pour qu'un rechargement de
     la page merci n'efface pas un nouveau panier */
  function vider(sessionId) {
    try {
      const ref = String(sessionId).slice(-12);
      if (localStorage.getItem(PAID) === ref) return;
      localStorage.setItem(PAID, ref);
      localStorage.removeItem(KEY);
    } catch (e) {}
  }

  /* lien ?add=… : depuis le site, on ajoute ; depuis un lien extérieur (pub,
     WhatsApp), on complète le panier sans doubler un plat déjà présent */
  function aAjouter(ids, dejaLa, interne) {
    if (interne) return ids.slice();
    const reste = dejaLa.slice();
    return ids.filter(id => {
      const i = reste.indexOf(id);
      if (i < 0) return true;
      reste.splice(i, 1);
      return false;
    });
  }

  /* ---------- barre « Voir mon panier » ---------- */

  const CSS = `
    .panier-bar { position: fixed; z-index: 190; left: 16px; right: 16px; bottom: calc(16px + env(safe-area-inset-bottom, 0px));
      max-width: 460px; margin: 0 auto; min-height: 54px; box-sizing: border-box; padding: 10px 20px; border: 0; border-radius: 999px;
      display: flex; align-items: center; justify-content: space-between; gap: 14px; cursor: pointer; text-decoration: none;
      background: #E8912D; color: #120c06; box-shadow: 0 12px 36px rgba(0,0,0,.55);
      font: 700 15px/1.2 'Be Vietnam Pro', system-ui, sans-serif; }
    .panier-bar[hidden] { display: none; }
    .panier-bar:hover { filter: brightness(1.08); }
    .panier-bar:focus-visible { outline: 2px solid #F4EDE0; outline-offset: 3px; }`;

  const eur = c => (c / 100).toFixed(2).replace('.', ',') + ' €';
  // page où s'ouvre le panier : celle du dernier plat choisi
  const pageDe = id => /^(loclac_|riz_)/.test(id) ? '/loclac/'
    : /^(padthai_|mi_xao)/.test(id) ? '/padthai/'
    : ['boeuf', 'poulet', 'crevette', 'veggie'].includes(id) ? '/bobunbeef/' : '/entrees/';

  /* défilement vers le panier : sur les pages film, Lenis pilote le défilement */
  const MARGE = 90; // hauteur du logo fixe
  function montrer(el, doux) {
    if (window.lenis) window.lenis.scrollTo(el, { offset: -MARGE, immediate: !doux, force: true });
    else window.scrollTo({ top: el.getBoundingClientRect().top + scrollY - MARGE, behavior: doux ? 'smooth' : 'instant' });
  }

  /* arrivée pour commander : le client voit son panier tout de suite, sans
     attendre le film. On le garde en place le temps que la page s'installe,
     et on s'arrête dès que le client touche à la page. */
  function arriver(el) {
    const loader = document.getElementById('loader');
    if (loader) loader.style.display = 'none';
    document.body.classList.remove('is-loading');
    const debut = Date.now();
    const gestes = ['wheel', 'touchstart', 'pointerdown', 'keydown'];
    const fin = () => { clearInterval(suivi); gestes.forEach(g => removeEventListener(g, fin, true)); if (window.lenis) window.lenis.start(); };
    const placer = () => {
      if (window.lenis) window.lenis.start(); // arrêté par la page film pendant son chargement
      if (Math.abs(el.getBoundingClientRect().top - MARGE) > 4) montrer(el, false);
      if (Date.now() - debut > 6000) fin();
    };
    const suivi = setInterval(placer, 150);
    gestes.forEach(g => addEventListener(g, fin, { capture: true, passive: true }));
    placer();
  }

  let bar = null;
  let masquee = false; // le panier lui-même est à l'écran
  function barre() {
    const { lines } = lire();
    if (!bar) {
      if (!lines.length) return;
      const style = document.createElement('style');
      style.textContent = CSS;
      document.head.appendChild(style);
      bar = document.createElement('a');
      bar.className = 'panier-bar';
      bar.innerHTML = '<span></span><span>Voir mon panier →</span>';
      bar.addEventListener('click', e => {
        const box = document.getElementById('commander');
        if (!box || box.hidden) return; // pas de panier sur cette page : suivre le lien
        e.preventDefault();
        montrer(box, true);
      });
      document.body.appendChild(bar);
    }
    bar.hidden = !lines.length || masquee;
    if (!lines.length) return;
    const n = lines.length;
    bar.firstChild.textContent = `${n} plat${n > 1 ? 's' : ''} · ${eur(lines.reduce((s, l) => s + l.total, 0))}`;
    bar.href = pageDe(lines[n - 1].dish) + '#commander';
  }

  window.mllePanier = {
    lire, ecrire, vider, aAjouter, barre, arriver,
    masquer(v) { masquee = v; barre(); }
  };

  if (document.currentScript && document.currentScript.hasAttribute('data-barre')) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', barre); else barre();
    addEventListener('pageshow', e => { if (e.persisted) barre(); });
    addEventListener('storage', e => { if (e.key === KEY) barre(); });
  }
})();
