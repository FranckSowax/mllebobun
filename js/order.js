/* ============================================================
   MADEMOISELLE BOBÙN — commande à emporter (panier + Stripe)
   Module partagé par les deux pages. Les prix affichés ici sont
   indicatifs : le serveur (server.js) fait foi au paiement.
   ============================================================ */

(async () => {
  'use strict';

  /* prix à jour depuis le menu Supabase (repli sur les prix par défaut) */
  async function syncPrices(items, sups) {
    try {
      const r = await fetch('/api/menu/public', { signal: AbortSignal.timeout(3000) });
      if (!r.ok) return null;
      const map = {};
      (await r.json()).items.forEach(m => { map[m.id] = m; });
      items.forEach(i => { if (map[i.id]) i.price = map[i.id].amount; });
      sups.forEach(s => { if (map[s.id]) { s.price = map[s.id].amount; if (map[s.id].name) s.name = map[s.id].name; } });
      return map;
    } catch (e) { return null; /* prix par défaut conservés */ }
  }

  /* la page peut définir son propre catalogue via window.ORDER_ITEMS */
  const ITEMS = window.ORDER_ITEMS || [
    { id: 'boeuf', price: 1200 },
    { id: 'poulet', price: 1200 },
    { id: 'crevette', price: 1300 },
    { id: 'veggie', price: 1200 }
  ];
  const SUPS = [
    { id: 'sup_nems', name: 'Supplément 2 nems', price: 300 },
    { id: 'sup_poulet', name: 'Supplément poulet', price: 300 },
    { id: 'sup_boeuf', name: 'Supplément bœuf', price: 400 },
    { id: 'sup_tofu', name: 'Supplément tofu mariné', price: 300 },
    { id: 'sup_oeuf', name: 'Supplément œuf au plat', price: 100 }
  ];
  const MAX_QTY = 20;

  const eur = c => (c / 100).toFixed(2).replace('.', ',') + ' €';

  // id du panier (ex. "boeuf", "loclac_boeuf") -> retailer_id du catalogue Meta (ex. "bobun-boeuf")
  const catalogId = id => ['boeuf', 'poulet', 'crevette', 'veggie'].includes(id) ? 'bobun-' + id : id.replace(/_/g, '-');
  // pixel Meta (no-op si META_PIXEL_ID absent — voir /pixel.js)
  const px = (ev, data) => { try { window.mllePixel && window.mllePixel.track(ev, data); } catch (e) {} };

  // Google Analytics : étapes du panier (l'achat est envoyé par merci.html)
  const ga = (ev, data) => { try { window.gtag && window.gtag('event', ev, data); } catch (e) {} };
  const gaItem = (id, price) => ({ item_id: id, item_name: bowlName(id), price: price / 100, quantity: 1 });
  function trackAdd(id) {
    const value = dishById[id].price / 100;
    px('AddToCart', { content_type: 'product', content_ids: [catalogId(id)], currency: 'EUR', value });
    ga('add_to_cart', { currency: 'EUR', value, items: [gaItem(id, dishById[id].price)] });
  }

  const grid = document.querySelector('.choix-grid');
  const platformRow = document.querySelector('.platform-row');
  if (!grid || !platformRow) return;

  const PAGE = location.pathname.includes('/bobunbeef') ? '/bobunbeef/'
    : location.pathname.includes('/loclac') ? '/loclac/'
    : location.pathname.includes('/padthai') ? '/padthai/'
    : location.pathname.includes('/entrees') ? '/entrees/'
    : location.pathname.includes('/film') ? '/film'
    : '/';

  // synchronise les prix affichés avec le menu géré dans le dashboard
  const menu = await syncPrices(ITEMS, SUPS);

  /* --- steppers dans chaque carte --- */
  ITEMS.forEach(item => {
    const card = grid.querySelector(`.choix-card[data-id="${item.id}"]`);
    if (!card) return;
    const row = document.createElement('div');
    row.className = 'order-row';
    row.innerHTML = `
      <span class="choix-price">${eur(item.price)}</span>
      <div class="qty" data-id="${item.id}">
        <button type="button" class="qty-btn" data-d="-1" aria-label="Retirer un bol">−</button>
        <span class="qty-n" aria-live="polite">0</span>
        <button type="button" class="qty-btn" data-d="1" aria-label="Ajouter un bol">+</button>
      </div>`;
    card.appendChild(row);
  });

  /* --- panier : un bol = une ligne, avec ses propres suppléments --- */
  const box = document.createElement('div');
  box.id = 'commander';
  box.className = 'order-box';
  box.hidden = true;
  box.innerHTML = `
    <p class="eyebrow">PAIEMENT EN LIGNE</p>
    <div class="order-mode" role="group" aria-label="Mode de retrait">
      <button type="button" class="mode-opt on" data-mode="emporter">🥡 À emporter</button>
      <button type="button" class="mode-opt" data-mode="drive">🚗 Drive</button>
    </div>
    <p class="order-pickup-note" id="order-mode-note">🥡 <strong>À emporter</strong>&nbsp;: vous venez la récupérer au
      <strong>200 bis rue Malbec, Bordeaux</strong>. Votre code de retrait arrive sur WhatsApp.</p>
    <p class="order-sups-hint">Ajoutez un plat, puis choisissez ses suppléments&nbsp;: chaque plat a les siens.</p>
    <div class="order-lines" aria-live="polite"></div>
    <nav class="order-more" aria-label="Ajouter un autre plat">
      <span class="order-more-label">Ajouter un autre plat&nbsp;? Votre panier vous suit.</span>
      ${[['/bobunbeef/', 'Bo Bún'], ['/loclac/', 'Loc Lac'], ['/padthai/', 'Pad Thai'], ['/entrees/', 'Nems et entrées']]
    .filter(([href]) => href !== PAGE).map(([href, nom]) => `<a href="${href}#choix">+ ${nom}</a>`).join('')}
    </nav>
    <label class="order-note-label" for="order-wa">VOTRE NUMÉRO WHATSAPP · POUR RECEVOIR LE CODE DE RETRAIT ET SON QR CODE</label>
    <input id="order-wa" type="tel" inputmode="tel" autocomplete="tel" maxlength="20" placeholder="06 12 34 56 78" required>
    <label class="order-note-label" for="order-note">UNE NOTE POUR LA CUISINE&nbsp;? (ALLERGIES, HEURE DE RETRAIT…)</label>
    <textarea id="order-note" maxlength="400" rows="2" placeholder="Ex. : sans cacahuètes, retrait vers 20h…"></textarea>
    <button type="button" id="order-pay" class="btn-brand btn-stripe">Payer — <span class="order-total"></span></button>
    <p class="order-hint">PAIEMENT SÉCURISÉ STRIPE · RETRAIT AU COMPTOIR OU EN DRIVE</p>
    <p class="order-error" role="alert" hidden></p>`;
  platformRow.parentNode.insertBefore(box, platformRow);

  const linesEl = box.querySelector('.order-lines');
  const totalEl = box.querySelector('.order-total');
  const errorEl = box.querySelector('.order-error');
  const payBtn = box.querySelector('#order-pay');
  const waInput = box.querySelector('#order-wa');

  const dishById = Object.fromEntries(ITEMS.map(i => [i.id, i]));
  const supById = Object.fromEntries(SUPS.map(s => [s.id, s]));
  let lines = [];   // { uid, dishId, sups: { supId: true } }
  let uidSeq = 1;
  let mode = new URLSearchParams(location.search).get('mode') === 'drive' ? 'drive' : 'emporter';

  /* panier commun à tout le site (js/panier.js) : les plats des autres pages y figurent aussi */
  const panier = window.mllePanier;
  const ailleurs = {};   // plats choisis sur une autre page : id -> nom
  function restaurer() {
    const p = panier.lire();
    lines = p.lines
      .filter(l => !menu || (menu[l.dish] && !menu[l.dish].sup)) // plat retiré de la carte entre-temps
      .map(l => {
        if (!ITEMS.some(i => i.id === l.dish)) {
          const m = menu && menu[l.dish];
          dishById[l.dish] = { id: l.dish, price: m ? m.amount : l.price };
          ailleurs[l.dish] = (m && m.name) || l.name;
        }
        return { uid: uidSeq++, dishId: l.dish, sups: Object.fromEntries(l.sups.filter(id => supById[id]).map(id => [id, true])) };
      });
    return p.mode;
  }
  function memoriser() {
    panier.ecrire(lines.map(l => ({
      dish: l.dishId, sups: Object.keys(l.sups), name: bowlName(l.dishId), price: dishById[l.dishId].price, total: lineSubtotal(l)
    })), mode);
    panier.barre();
  }

  const modeNote = box.querySelector('#order-mode-note');
  const NOTE = {
    emporter: '🥡 <strong>À emporter</strong>&nbsp;: vous venez la récupérer au <strong>200 bis rue Malbec, Bordeaux</strong>. Votre code de retrait arrive sur WhatsApp.',
    drive: '🚗 <strong>Drive</strong>&nbsp;: restez en voiture, on vous apporte la commande ! Après paiement, WhatsApp vous demandera la description de votre véhicule.'
  };
  function applyMode(m) {
    mode = m;
    box.querySelectorAll('.mode-opt').forEach(o => o.classList.toggle('on', o.dataset.mode === m));
    modeNote.innerHTML = NOTE[m];
    payBtn.firstChild.textContent = (m === 'drive' ? 'Payer (Drive) — ' : 'Payer — ');
  }
  box.querySelector('.order-mode').addEventListener('click', e => {
    const b = e.target.closest('.mode-opt');
    if (b) { applyMode(b.dataset.mode); memoriser(); }
  });
  const modeGarde = restaurer();
  if (mode === 'drive' || modeGarde === 'drive') applyMode('drive');

  function bowlName(id) {
    const card = grid.querySelector(`.choix-card[data-id="${id}"] h3`);
    return card ? card.textContent.trim() : ailleurs[id] || id;
  }
  function dishCount(id) { return lines.filter(l => l.dishId === id).length; }
  function lineSubtotal(l) {
    return dishById[l.dishId].price + Object.keys(l.sups)
      .reduce((s, sid) => s + (supById[sid] ? supById[sid].price : 0), 0);
  }
  const texte = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  function supShort(name) { return name.replace(/^Supplément\s+/i, ''); }
  const SUP_ICON = { sup_nems: '🥟', sup_poulet: '🍗', sup_boeuf: '🥩', sup_tofu: '🌱', sup_oeuf: '🍳' };

  function render(garder = true) {
    // compteurs sur les cartes de plats
    ITEMS.forEach(it => {
      const n = dishCount(it.id);
      const el = grid.querySelector(`.qty[data-id="${it.id}"] .qty-n`);
      if (el) el.textContent = n;
      const card = grid.querySelector(`.choix-card[data-id="${it.id}"]`);
      if (card) card.classList.toggle('in-cart', n > 0);
    });
    // lignes du panier
    linesEl.innerHTML = lines.map(l => {
      const chips = SUPS.map(s => {
        const on = !!l.sups[s.id];
        return `<button type="button" class="sup-chip${on ? ' on' : ''}" data-uid="${l.uid}" data-sup="${s.id}" aria-pressed="${on}">
          <span class="sup-ic">${SUP_ICON[s.id] || '➕'}</span>
          <span class="sup-nm">${supShort(s.name)}</span>
          <span class="sup-pr">+${eur(s.price)}</span>
          <span class="sup-tick" aria-hidden="true"></span>
        </button>`;
      }).join('');
      return `<div class="cart-line" data-uid="${l.uid}">
        <div class="cart-line-head">
          <span class="cart-line-name">${texte(bowlName(l.dishId))}</span>
          <span class="cart-line-price">${eur(lineSubtotal(l))}</span>
          <button type="button" class="cart-line-del" data-uid="${l.uid}" aria-label="Retirer ce plat">✕</button>
        </div>
        <div class="cart-line-sups">
          <span class="cart-sup-label">Un petit plus&nbsp;?</span>
          <div class="sup-chips">${chips}</div>
        </div>
      </div>`;
    }).join('');
    totalEl.textContent = eur(lines.reduce((s, l) => s + lineSubtotal(l), 0));
    box.hidden = lines.length === 0;
    if (garder) memoriser();
  }

  function showError(msg) { errorEl.textContent = msg; errorEl.hidden = false; }

  // +/- sur une carte de plat : ajoute / retire une ligne de ce bol
  grid.addEventListener('click', e => {
    const btn = e.target.closest('.qty-btn');
    if (!btn) return;
    const id = btn.closest('.qty').dataset.id;
    if (+btn.dataset.d > 0) {
      if (lines.length < MAX_QTY) {
        lines.push({ uid: uidSeq++, dishId: id, sups: {} });
        trackAdd(id);
      }
    } else {
      for (let i = lines.length - 1; i >= 0; i--) { if (lines[i].dishId === id) { lines.splice(i, 1); break; } }
    }
    errorEl.hidden = true;
    render();
  });

  // dans le panier : (dé)sélectionner un supplément d'une ligne, ou retirer la ligne
  box.addEventListener('click', e => {
    const chip = e.target.closest('.sup-chip');
    if (chip) {
      const l = lines.find(x => String(x.uid) === chip.dataset.uid);
      if (l) { const sid = chip.dataset.sup; if (l.sups[sid]) delete l.sups[sid]; else l.sups[sid] = true; render(); }
      return;
    }
    const del = e.target.closest('.cart-line-del');
    if (del) { lines = lines.filter(x => String(x.uid) !== del.dataset.uid); render(); }
  });

  payBtn.addEventListener('click', async () => {
    if (!lines.length) return;
    const waDigits = waInput.value.replace(/\D/g, '');
    if (waDigits.length < 10) {
      showError('Indiquez votre numéro WhatsApp — c\'est là que vous recevrez votre code de retrait.');
      waInput.focus();
      return;
    }
    payBtn.disabled = true;
    payBtn.classList.add('is-loading');
    errorEl.hidden = true;
    try {
      const res = await fetch('/api/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lines: lines.map(l => ({ dish: l.dishId, sups: Object.keys(l.sups) })),
          note: document.getElementById('order-note').value,
          wa: waInput.value,
          page: PAGE,
          mode,
          origin: (window.mlleOrigine || {}).origin,
          campaign: (window.mlleOrigine || {}).campaign
        })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) throw new Error(data.error || 'indisponible');
      ga('begin_checkout', {
        currency: 'EUR',
        value: lines.reduce((s, l) => s + lineSubtotal(l), 0) / 100,
        items: lines.map(l => gaItem(l.dishId, lineSubtotal(l)))
      });
      window.location.href = data.url;
    } catch (e) {
      showError(e.message !== 'indisponible' && e.message
        ? e.message
        : 'Le paiement en ligne est indisponible pour le moment — commandez via Uber Eats ou Deliveroo ci-dessous.');
      payBtn.disabled = false;
      payBtn.classList.remove('is-loading');
    }
  });

  // pixel : vue des plats de cette page (retargeting)
  px('ViewContent', { content_type: 'product', content_ids: ITEMS.map(i => catalogId(i.id)), currency: 'EUR' });

  // lien profond (carte, pubs catalogue, concierge) : ?add=<id>[,<id>] -> panier complété, prêt à payer
  const params = new URLSearchParams(location.search);
  const addParam = params.get('add');
  if (addParam) {
    let interne = false;
    try { interne = new URL(document.referrer).host === location.host; } catch (e) {}
    const ids = addParam.split(',').map(x => x.trim()).filter(id => ITEMS.some(i => i.id === id));
    panier.aAjouter(ids, lines.map(l => l.dishId), interne).forEach(id => {
      if (lines.length < MAX_QTY) {
        lines.push({ uid: uidSeq++, dishId: id, sups: {} });
        trackAdd(id);
      }
    });
    // un rechargement ou un retour arrière ne doit pas ajouter le plat une seconde fois
    params.delete('add');
    const q = params.toString();
    history.replaceState(history.state, '', location.pathname + (q ? '?' + q : '') + location.hash);
  }

  render();

  // arrivée par un lien vers le panier ou vers les plats : ces blocs n'existaient pas au chargement
  const cible = (addParam || location.hash === '#commander') && lines.length ? box
    : location.hash === '#choix' ? grid : null;
  if (cible) panier.arriver(cible);

  // la barre « Voir mon panier » s'efface quand le panier est à l'écran
  if (window.IntersectionObserver) {
    new IntersectionObserver(([e]) => panier.masquer(e.isIntersecting)).observe(box);
  }

  // retour arrière (depuis Stripe ou une autre page), ou panier modifié dans un autre onglet
  function resynchroniser() {
    applyMode(restaurer() || mode);
    payBtn.disabled = false;
    payBtn.classList.remove('is-loading');
    render(false); // sans réécrire : deux onglets ouverts se répondraient sans fin
    panier.barre();
  }
  addEventListener('pageshow', e => { if (e.persisted) resynchroniser(); });
  addEventListener('storage', e => { if (e.key === 'mlle_panier') resynchroniser(); });
})();
