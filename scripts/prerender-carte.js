/* Écrit la carte (plats, prix, descriptions, liens) en dur dans carte/index.html,
   pour que Google et les visiteurs la lisent sans attendre le JavaScript.
   Source : le bloc JSON #menu-data de la page. À relancer après l'avoir modifié :
     node scripts/prerender-carte.js
   (les prix du dashboard restent synchronisés dans le navigateur par carte/js/main.js) */
'use strict';

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'carte', 'index.html');
const html = fs.readFileSync(FILE, 'utf8');
const menu = JSON.parse(html.match(/<script type="application\/json" id="menu-data">([\s\S]*?)<\/script>/)[1]);

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const local = url => url.replace(/^https:\/\/www\.mademoisellebobun\.com(?=\/)/, '');
const n2 = n => String(n).padStart(2, '0');

const card = it => `
          <article class="card" role="listitem" data-id="${it.id}">
            <div class="card-media ${it.shape}">
              <img src="/carte/assets/plats/${it.id}.webp"
                   srcset="/carte/assets/plats/${it.id}@sm.webp 320w, /carte/assets/plats/${it.id}.webp 640w"
                   sizes="(max-width:820px) 78vw, 24vw"
                   alt="${esc(it.nom)} à emporter — Mademoiselle Bobùn, Bordeaux" width="640" height="640"
                   loading="lazy">
            </div>
            <h3>${esc(it.nom)}</h3>
            <p class="card-prix">${it.prix}</p>
            <p class="card-desc">${esc(it.desc)}</p>
            <a class="card-cta" href="${esc(local(it.url))}" aria-label="Commander ${esc(it.nom)}">COMMANDER</a>
          </article>`;

const rails = menu.categories.map((cat, ci) => {
  const items = menu.items.filter(i => i.cat === cat.id);
  const label = esc(cat.label);
  const next = menu.categories[ci + 1];
  return `
    <section class="rail" data-cat="${cat.id}" style="--acc:${cat.accent}">
      <div class="rail-pin">
        <div class="rail-title" aria-hidden="true">${label}&nbsp;&nbsp;·&nbsp;&nbsp;${label}</div>
        <div class="rail-head">
          <p class="eyebrow">${n2(ci + 1)} — LA CARTE</p>
          <h2>${label}</h2>
        </div>
        <div class="rail-track" role="list" aria-label="${label} — ${items.length} plats">${items.map(card).join('')}
        </div>
        <div class="rail-foot">
          <div class="rail-progress"><i></i></div>
          <span class="rail-count">01 / ${n2(items.length)}</span>
        </div>
      </div>
    </section>${next ? `
    <div class="band" data-from="${cat.accent}" data-to="${next.accent}" style="--band-acc:${next.accent}" aria-hidden="true"><svg viewBox="0 0 560 60" preserveAspectRatio="none">
      <path d="M0,30 C60,6 110,54 170,30 C230,6 280,54 340,30 C400,6 450,54 510,30 L560,30"/>
    </svg></div>` : ''}`;
}).join('');

const out = html.replace(/(<main id="rails"[^>]*>)[\s\S]*?(<\/main>)/, (m, a, b) => `${a}${rails}\n  ${b}`);
if (out === html) console.log('carte/index.html déjà à jour');
else { fs.writeFileSync(FILE, out); console.log(`carte/index.html : ${menu.items.length} plats écrits`); }
