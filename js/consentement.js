/* ============================================================
   MADEMOISELLE BOBÙN — consentement aux cookies
   À charger dans le <head>, sans defer, avant tout autre script.
   Rien n'est chargé ni déposé (Google Analytics, pixel Meta) avant
   l'accord du visiteur. Le choix est gardé 6 mois, puis redemandé.

   window.mlleConsent.on('audience' | 'pub', fn) : exécute fn dès que
   l'accord est donné (tout de suite s'il l'est déjà, jamais sinon).
   ============================================================ */

(() => {
  'use strict';

  const GA_ID = 'G-N2TNW3GMPM';
  const KEY = 'mlle_consentement';
  const SIX_MONTHS = 182 * 24 * 3600 * 1000;
  const me = document.currentScript;

  let choice = null;   // { audience: bool, pub: bool, at: ms } — null tant que rien n'est choisi
  try {
    const c = JSON.parse(localStorage.getItem(KEY));
    if (c && Date.now() - c.at < SIX_MONTHS) choice = c;
  } catch (e) {}

  const waiting = { audience: [], pub: [] };
  const allowed = kind => !!(choice && choice[kind]);
  const run = fn => { try { fn(); } catch (e) { console.error(e); } };
  function on(kind, fn) { if (allowed(kind)) run(fn); else waiting[kind].push(fn); }
  function release() {
    for (const kind of Object.keys(waiting)) if (allowed(kind)) waiting[kind].splice(0).forEach(run);
  }

  /* ---------- Google Analytics ---------- */

  window.dataLayer = window.dataLayer || [];
  function push() { window.dataLayer.push(arguments); }
  window.gtag = (...args) => on('audience', () => push(...args));
  on('audience', () => {
    const ads = allowed('pub') ? 'granted' : 'denied';
    push('consent', 'default', { analytics_storage: 'granted', ad_storage: ads, ad_user_data: ads, ad_personalization: ads });
    push('js', new Date());
    // page merci : garder la vraie source de la visite, pas « checkout.stripe.com »
    push('config', GA_ID, me && me.hasAttribute('data-ignore-referrer') ? { ignore_referrer: true } : {});
    const s = document.createElement('script');
    s.async = true;
    s.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA_ID;
    document.head.appendChild(s);
  });

  /* ---------- choix ---------- */

  function dropCookies() {
    const names = document.cookie.split(';').map(c => c.split('=')[0].trim()).filter(n => /^(_ga|_gid|_gat|_fbp|_fbc)/.test(n));
    const host = location.hostname.replace(/^www\./, '');
    names.forEach(n => ['', `; domain=.${host}`, `; domain=${location.hostname}`].forEach(d => {
      document.cookie = `${n}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${d}`;
    }));
  }

  function save(audience, pub) {
    const withdrawn = (allowed('audience') && !audience) || (allowed('pub') && !pub);
    choice = { audience, pub, at: Date.now() };
    try { localStorage.setItem(KEY, JSON.stringify(choice)); } catch (e) {}
    if (!audience) { try { sessionStorage.removeItem('mlle_origine'); } catch (e) {} }
    close();
    // accord retiré : on efface les cookies et on recharge sans les traceurs
    if (withdrawn) { dropCookies(); location.reload(); return; }
    release();
  }

  /* ---------- bandeau ---------- */

  const CSS = `
    .mc { position: fixed; z-index: 2147483000; left: 16px; right: 16px; bottom: 16px; max-width: 560px; margin: 0 auto;
      max-height: calc(100vh - 32px); overflow: auto; box-sizing: border-box; padding: 18px 20px; border-radius: 16px;
      background: #17110b; color: #F4EDE0; border: 1px solid rgba(232,145,45,.35); box-shadow: 0 18px 50px rgba(0,0,0,.6);
      font: 400 14px/1.5 'Be Vietnam Pro', system-ui, sans-serif; text-align: left; }
    .mc h2 { margin: 0 0 6px; font-size: 16px; font-weight: 900; line-height: 1.3; color: inherit; }
    .mc p { margin: 0; font-size: 13px; }
    .mc a, .mc .mc-link { color: #E8912D; text-decoration: underline; }
    .mc-btns { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 14px; }
    .mc-btn { min-height: 44px; border: 0; border-radius: 999px; cursor: pointer; background: #E8912D; color: #120c06; font-family: inherit; font-size: 14px; font-weight: 700; line-height: 1.2; }
    .mc-btn:hover { filter: brightness(1.08); }
    .mc-link { background: none; border: 0; cursor: pointer; font: inherit; font-size: 13px; padding: 10px 0 0; }
    .mc label { display: flex; gap: 10px; align-items: flex-start; margin-top: 12px; font-size: 13px; cursor: pointer; }
    .mc input { width: 20px; height: 20px; flex: none; margin: 0; accent-color: #E8912D; }
    .mc :focus-visible { outline: 2px solid #F4EDE0; outline-offset: 2px; }
    .mc-manage { display: block; margin: 14px auto; background: none; border: 0; cursor: pointer; position: relative; z-index: 2;
      color: rgba(244,237,224,.7); font: 400 12px/1.4 system-ui, sans-serif; text-decoration: underline; padding: 8px; }
    .mc-legal { margin: 0 auto 14px; position: relative; z-index: 2; text-align: center; color: rgba(244,237,224,.7); font: 400 12px/1.4 system-ui, sans-serif; }
    .mc-legal a { display: inline-block; padding: 8px 4px; color: inherit; text-decoration: underline; }`;

  let box = null;
  function close() { if (box) { box.remove(); box = null; } }

  function open(details) {
    close();
    box = document.createElement('section');
    box.className = 'mc';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', 'Choix des cookies');
    box.innerHTML = `
      <h2>Vos cookies, votre choix</h2>
      <p>Avec votre accord, nous utilisons des cookies pour mesurer la fréquentation du site (Google Analytics) et l'efficacité de nos publicités (Meta). Refuser ne change rien à votre commande. Vous pouvez changer d'avis à tout moment avec «&nbsp;Gérer mes cookies&nbsp;» en bas de page. <a href="/confidentialite">En savoir plus</a></p>
      ${details ? `
      <label><input type="checkbox" id="mc-audience"${allowed('audience') ? ' checked' : ''}>
        <span><strong>Mesure d'audience.</strong> Pages vues, commandes et provenance des visites. Google, <a href="https://policies.google.com/privacy?hl=fr" target="_blank" rel="noopener">sa politique</a>.</span></label>
      <label><input type="checkbox" id="mc-pub"${allowed('pub') ? ' checked' : ''}>
        <span><strong>Publicité.</strong> Mesure et ciblage de nos annonces Facebook et Instagram. Meta, <a href="https://www.facebook.com/privacy/policy" target="_blank" rel="noopener">sa politique</a>.</span></label>` : ''}
      <div class="mc-btns">
        <button type="button" class="mc-btn" data-a="refuse">Tout refuser</button>
        <button type="button" class="mc-btn" data-a="accept">Tout accepter</button>
      </div>
      <button type="button" class="mc-link" data-a="${details ? 'save' : 'details'}">${details ? 'Enregistrer mes choix' : 'Personnaliser'}</button>`;
    box.addEventListener('click', e => {
      const a = e.target.dataset && e.target.dataset.a;
      if (a === 'refuse') save(false, false);
      else if (a === 'accept') save(true, true);
      else if (a === 'details') { open(true); box.querySelector('input').focus(); }
      else if (a === 'save') save(box.querySelector('#mc-audience').checked, box.querySelector('#mc-pub').checked);
    });
    document.body.appendChild(box);
  }

  function init() {
    const style = document.createElement('style');
    style.textContent = CSS;
    document.head.appendChild(style);

    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'mc-manage';
    manage.textContent = 'Gérer mes cookies';
    manage.addEventListener('click', () => { open(true); box.querySelector('input').focus(); });
    const base = document.querySelector('.foot-base');
    if (base) base.after(manage);
    else (document.querySelector('footer') || document.querySelector('main') || document.body).appendChild(manage);

    // liens légaux sur toutes les pages, sous « Gérer mes cookies »
    const legal = document.createElement('p');
    legal.className = 'mc-legal';
    legal.innerHTML = '<a href="/mentions-legales">Mentions légales</a> · <a href="/confidentialite">Confidentialité</a>';
    manage.after(legal);

    if (!choice) open(false);
  }

  window.mlleConsent = { on, allowed, open: () => open(true) };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
