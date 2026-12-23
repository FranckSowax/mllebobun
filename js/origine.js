/* ============================================================
   MADEMOISELLE BOBÙN — origine de la visite (Google, Instagram, pub…)
   Retient d'où vient le client le temps de la session, pour que la
   commande payée porte son origine (dashboard). Aucun identifiant n'est
   conservé : seulement un libellé et le nom de la campagne éventuelle,
   et seulement si le visiteur accepte la mesure d'audience.
   Liens de campagne : ?utm_source=instagram&utm_medium=paid&utm_campaign=nom
   ============================================================ */

(() => {
  'use strict';

  const KEY = 'mlle_origine';

  function detect() {
    const q = new URLSearchParams(location.search);
    const src = (q.get('utm_source') || '').toLowerCase();
    const med = (q.get('utm_medium') || '').toLowerCase();
    const campaign = q.get('utm_campaign') || '';
    const paid = /cpc|ppc|paid|ads?$/.test(med);
    let ref = '';
    try { ref = document.referrer ? new URL(document.referrer).hostname.toLowerCase() : ''; } catch (e) {}

    if (q.has('gclid') || q.has('gbraid') || q.has('wbraid')) return { origin: 'google_ads', campaign };
    if (src) {
      if (/^(ig|instagram|fb|facebook|meta)/.test(src)) {
        return { origin: paid ? 'meta_ads' : /^(ig|instagram)/.test(src) ? 'instagram' : 'facebook', campaign };
      }
      if (/google|gmb|gbp/.test(src)) {
        return { origin: paid ? 'google_ads' : /gmb|gbp|maps|fiche/.test(src + ' ' + med + ' ' + campaign.toLowerCase()) ? 'google_fiche' : 'google', campaign };
      }
      if (/tiktok/.test(src)) return { origin: 'tiktok', campaign };
      if (/whatsapp|^wa$/.test(src)) return { origin: 'whatsapp', campaign };
      return { origin: 'autre', campaign: campaign || src };
    }

    // retour de Stripe ou navigation interne : pas une nouvelle visite
    const own = location.hostname.replace(/^www\./, '');
    if (ref && (ref === own || ref.endsWith('.' + own) || ref.endsWith('stripe.com'))) return null;

    const ua = navigator.userAgent;
    if (/(^|\.)instagram\.com$/.test(ref) || (!ref && /Instagram/.test(ua))) return { origin: 'instagram', campaign };
    if (/(^|\.)(facebook\.com|fb\.com)$/.test(ref) || (!ref && (q.has('fbclid') || /FBAN|FBAV/.test(ua)))) return { origin: 'facebook', campaign };
    if (/(^|\.)google\.[a-z.]+$/.test(ref)) return { origin: 'google', campaign };
    if (/(^|\.)tiktok\.com$/.test(ref)) return { origin: 'tiktok', campaign };
    if (/(^|\.)(whatsapp\.com|wa\.me)$/.test(ref)) return { origin: 'whatsapp', campaign };
    if (ref) return { origin: 'autre', campaign: ref };
    return { origin: 'direct', campaign };
  }

  let current = null;
  const consent = window.mlleConsent;
  try { if (consent.allowed('audience')) current = JSON.parse(sessionStorage.getItem(KEY)); } catch (e) {}
  const found = detect();
  // une visite « directe » (rechargement, favori) n'efface pas une origine connue
  if (found && (!current || found.origin !== 'direct')) {
    current = found;
    if (consent) consent.on('audience', () => sessionStorage.setItem(KEY, JSON.stringify(found)));
  }
  // sans accord, l'origine se perd d'une page à l'autre : commande « Non mesurée »
  window.mlleOrigine = current || { origin: '', campaign: '' };
})();
