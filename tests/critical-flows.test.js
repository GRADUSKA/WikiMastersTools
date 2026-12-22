const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

async function flush() { for (let i = 0; i < 20; i++) await Promise.resolve(); }
function harness(files, extras = {}) {
  const timers = new Map();
  let now = Date.parse('2026-10-05T12:00:00Z');
  let seq = 0;
  const window = new EventTarget();
  const context = vm.createContext({
    window, console: { debug() {}, warn() {}, error() {} }, CustomEvent,
    AbortController, Response, URL, Headers, structuredClone, navigator: {}, CSS: { escape: v => v },
    location: { origin: 'https://www.wiki-masters.com', pathname: '/collection' },
    document: {}, localStorage: { getItem() { return null; }, setItem() {} },
    Date: class extends Date { static now() { return now; } },
    setTimeout(fn, delay) { const id = ++seq; timers.set(id, {fn, at:now + delay}); return id; },
    clearTimeout(id) { timers.delete(id); }, ...extras
  });
  for (const file of files) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  return {
    window, context, timers,
    send(type, detail) { window.dispatchEvent(new CustomEvent(type, { detail })); },
    async advance(ms) {
      const target = now + ms;
      while (true) {
        const next = [...timers].filter(([,timer]) => timer.at <= target).sort((a,b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
      }
      now = target; await flush();
    }
  };
}
function priceHarness(extras) {
  const h = harness(['features/core.js','features/price-ui.js','features/price-loader.js'], extras);
  const registry = h.window.__wmAverageFeatures;
  const core = registry.core.create();
  const runtime = { core, settings: { isEnabled: () => true } };
  runtime.priceUi = registry.priceUi.create(runtime);
  runtime.priceLoader = registry.priceLoader.create(runtime);
  return { ...h, core, runtime };
}
function packHarness(fetch, navigator) {
  const h = harness(['bridge/packs.js'], { navigator: navigator || {
    locks: { request: (_name, _options, callback) => Promise.resolve().then(() => callback({})) }
  }});
  const packs = h.window.__wmBridgeFeatures.bridgePacks.create({core:{
    originalFetch: fetch, MAX_BULK_PACKS: 100,
    mapPackCards: json => Array.isArray(json?.cards) ? json.cards : []
  }});
  const results = [], progress = [];
  h.window.addEventListener('wm-average-open-all-packs-result', e => results.push(e.detail));
  h.window.addEventListener('wm-average-open-all-packs-progress', e => progress.push(e.detail));
  return { ...h, packs, results, progress };
}
const response = (body, status = 200) => new Response(JSON.stringify(body), {status});
const card = {id:'a', title:'Carte A', rarity:'C'};

test('un prix manquant ne reprend jamais la moyenne d’une autre rareté', () => {
  const {runtime} = priceHarness();
  const choose = runtime.priceUi.chooseAverage;
  assert.equal(choose({ok:true, averages:{UR:200}}, null, 'C'), null);
  assert.equal(choose({ok:true, averages:{UR:200}}, null), 200);
  assert.equal(choose({ok:true, averages:{C:3,UR:200}}, null), null);
  assert.equal(choose({ok:false, averages:{C:3}}, null, 'C'), null);
});

test('null, valeurs vides, booléens et prix négatifs ne deviennent pas des prix', () => {
  const {runtime} = priceHarness();
  for (const value of [null, undefined, '', ' ', false, true, -1, Infinity, NaN, 'invalide']) {
    assert.equal(runtime.priceUi.chooseAverage({ok:true, averages:{C:value}}, null, 'C'), null);
  }
  for (const value of [0, '0', 2.5, '2.5']) {
    assert.equal(runtime.priceUi.chooseAverage({ok:true, averages:{C:value}}, null, 'C'), Number(value));
  }
});

test('cache : un prix obtenu ne périme jamais, Retry-After borné et horodatages futurs rejetés', () => {
  const {core} = priceHarness();
  const now = 100000000;
  const entry = {ok:true, fetchedAt:now, averages:{C:3}};
  assert.equal(core.isCacheEntryValid(entry, now), true);
  assert.equal(core.isCacheEntryValid(entry, now + 365 * core.CACHE_TTL), true);
  assert.equal(core.isCacheEntryValid(entry, now - 1), false);
  assert.equal(core.isCacheEntryValid({...entry,ok:false,retryAfterMs:120000}, now + 90000), true);
  assert.equal(core.isCacheEntryValid({...entry,ok:false,retryAfterMs:Infinity}, now + 300000), false);
  assert.equal(core.isCacheEntryValid({fetchedAt:now}, now), false);
});

test('la réponse met à jour tous les exemplaires et respecte leur rareté affichée', () => {
  const badges = [];
  const cards = ['C','UR','UR'].map(rarity => {
    const badge = {className:'wm-average-badge', classList:{contains:() => false}, parentElement:{}, textContent:'Prix…', dataset:{}};
    badges.push(badge);
    return {dataset:{wmCardId:'a'}, querySelector:selector => selector === '.wm-average-badge' ? badge : null,
      querySelectorAll:() => [{textContent:rarity}]};
  });
  const {core, runtime} = priceHarness({document:{querySelectorAll:() => cards}});
  core.cardMetaById.set('a', {id:'a', title:'A', rarity:'UR'});
  core.cacheMemory.set('a', {ok:true, averages:{C:2,UR:200}});
  runtime.priceUi.renderKnownCard('a');
  assert.deepEqual(badges.map(b => b.textContent), ['Moy. 2 W','Moy. 200 W','Moy. 200 W']);
});

test('des milliers de prix rendus dans la même tâche ne parcourent la page qu’une fois', async () => {
  let scans = 0;
  const badge = {classList:{contains:() => true}, parentElement:{}, textContent:'Prix…', dataset:{}};
  const cards = ['a','b'].map(id => ({dataset:{wmCardId:id}, querySelector:selector => selector === '.wm-average-badge' ? badge : null, querySelectorAll:() => []}));
  const document = {querySelectorAll:selector => { if (selector === '[data-wm-card-id]') scans++; return selector === '[data-wm-card-id]' ? cards : []; }};
  const {runtime} = priceHarness({document});
  for (let n = 0; n < 1000; n++) runtime.priceUi.renderKnownCard(n % 2 ? 'a' : 'b');
  assert.equal(scans,1);
  await flush();
  runtime.priceUi.renderKnownCard('a');
  assert.equal(scans,2);
});

test('un paquet tiré est valorisé dès que tous ses prix sont connus', () => {
  const h = harness(['features/pull-stats.js']);
  const prices = new Map([['a',{ok:true,averages:{C:2}}]]);
  const store = new Map();
  const stats = h.window.__wmAverageFeatures.pullStats.create({
    RARITIES:['L','UR','SR','R','PC','C'], PULL_STATS_KEY:'s',
    readLocalValue: key => store.get(key), writeLocalValue: (key, value) => store.set(key, structuredClone(value)),
    isPullsPage: () => false, isFeatureEnabled: () => true,
    priceEntry: id => prices.get(id), chooseAverage: (entry, _el, rarity) => entry.averages[rarity] ?? null, formatAverage: String
  });

  stats.recordPullStats([{id:'a',rarity:'C'},{id:'b',rarity:'UR'}]);
  assert.equal(store.get('s').value.packs,0);
  assert.equal(store.get('s').pending.length,1);

  prices.set('b',{ok:true,averages:{UR:100}});
  stats.recordPullStats([{id:'a',rarity:'C'}]);
  assert.deepEqual(store.get('s').value,{packs:2,total:104,best:102});
  assert.equal(store.get('s').pending.length,0);
  assert.equal(store.get('s').counts.C,2);
});

function loaderHarness(extras) {
  const h = priceHarness(extras);
  const requests = [], rendered = [];
  h.runtime.priceUi = {renderKnownCard:id => rendered.push(id)};
  const progress = [];
  let finished = 0;
  h.runtime.collectionBulk = {updateBulkProgress:(...args) => progress.push(args), finishBulkLoad:() => finished++};
  h.window.addEventListener('wm-average-request', e => requests.push(e.detail));
  const loader = h.window.__wmAverageFeatures.priceLoader.create(h.runtime);
  return {...h, loader, requests, rendered, progress, finished:() => finished};
}

const cards = ids => ids.map(id => ({...card,id}));
const answer = (h, request, averages = {C:1}) => h.send('wm-average-response',{...request,ok:true,averages});

test('sans clic, aucun prix n’est demandé au site', () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','b','c']));
  h.loader.loadCacheForCards(cards(['d']), {priority:true, markBulk:true});
  assert.equal(h.requests.length, 0);
  assert.equal(h.loader.isPending('a'), false);
});

test('« Valeurs » charge les prix d’une catégorie à la suite, 100 au plus par clic, et s’arrête sur demande', async () => {
  const document = documentFixture();
  const h = priceHarness({ document, localStorage: storageFixture() });
  const requests = [];
  h.window.addEventListener('wm-average-request', e => requests.push(e.detail));
  const list = cards(Array.from({length:130}, (_, n) => `c${n}`));
  const todo = () => list.filter(c => !h.runtime.priceLoader.isPending(c.id) && !h.runtime.priceLoader.isFresh(h.core.cacheMemory.get(c.id)));
  const control = h.runtime.priceUi.createValuesControl(todo);
  control.refresh();
  const [button, status] = control.root.children;
  assert.equal(button.textContent, 'Valeurs');
  assert.match(status.textContent, /^130 prix à charger ou actualiser \(100 par clic\)$/);
  // Rien ne part sans clic, puis une seule requête à la fois, espacée de 4 s.
  assert.equal(requests.length, 0);
  button.click();
  assert.equal(requests.length, 1);
  assert.equal(list.filter(c => h.runtime.priceLoader.isPending(c.id)).length, 100);
  answer(h, requests[0]);
  await h.advance(3999); assert.equal(requests.length, 1);
  await h.advance(1); assert.equal(requests.length, 2);
  control.refresh();
  assert.match(status.textContent, /1 sur 100 • environ 7 min/);

  button.click();
  assert.equal(list.filter(c => h.runtime.priceLoader.isPending(c.id)).length, 1);
  answer(h, requests[1]);
  await h.advance(60000);
  assert.equal(requests.length, 2);
  control.refresh();
  assert.equal(button.textContent, 'Valeurs');
  assert.match(status.textContent, /^128 prix/);
});

test('trois échecs de suite arrêtent le reste de la file', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','b','c','d','e']), {manual:true});
  for (let n = 0; n < 3; n++) {
    h.send('wm-average-response', {...h.requests[n], ok:false, error:'HTTP 500'});
    await h.advance(4000);
  }
  assert.equal(h.requests.length, 3);
  assert.equal(h.loader.isPending('d'), false);
});

test('un prix connu reste affiché quel que soit son âge, sans être redemandé', async () => {
  const store = new Map([['wm_avg_v4_a', JSON.stringify({ok:true,fetchedAt:Date.parse('2026-01-01T00:00:00Z'),averages:{C:7}})]]);
  const h = loaderHarness({ localStorage: {
    getItem: key => store.has(key) ? store.get(key) : null, setItem: (key, value) => store.set(key, value)
  }});
  h.loader.loadCacheForCards([card]);
  assert.equal(h.core.cacheMemory.get('a').averages.C, 7);
  assert.equal(h.requests.length, 0);
  // Un clic sur un prix ancien le redemande.
  h.loader.loadCacheForCards([card], {manual:true});
  assert.equal(h.requests.length, 1);
});

test('les clics partent une carte à la fois, espacées de 4 s, sans doublon', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','a','b']), {manual:true});
  h.loader.loadCacheForCards(cards(['b']), {manual:true});
  assert.deepEqual(h.requests.map(r => r.id), ['a']);
  answer(h, h.requests[0]);
  assert.equal(h.requests.length, 1);
  await h.advance(3999); assert.equal(h.requests.length, 1);
  await h.advance(1); assert.deepEqual(h.requests.map(r => r.id), ['a','b']);
  answer(h, h.requests[1]);
  await h.advance(60000); assert.equal(h.requests.length, 2);
});

test('un clic sur un prix de moins d’un jour n’envoie rien ; les communes restent fraîches 7 jours', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards([{...card,id:'c1',rarity:'C'}], {manual:true});
  answer(h, h.requests[0]);
  await h.advance(4000);
  h.loader.loadCacheForCards([{...card,id:'r1',rarity:'R'}], {manual:true});
  answer(h, h.requests[1], {R:100});
  await h.advance(60000);
  h.loader.loadCacheForCards([{...card,id:'c1',rarity:'C'},{...card,id:'r1',rarity:'R'}], {manual:true});
  assert.equal(h.requests.length, 2);

  const start = Date.parse('2026-10-05T12:00:00Z'), day = 24 * 60 * 60 * 1000;
  assert.equal(h.loader.isFresh(h.core.cacheMemory.get('c1'), start + 3 * day), true);
  assert.equal(h.loader.isFresh(h.core.cacheMemory.get('r1'), start + day + 5000), false);
});

test('les réponses inconnues et dupliquées ne libèrent aucun emplacement', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','b']), {manual:true});
  h.send('wm-average-response',{requestId:'inconnu',id:'b',ok:true});
  await h.advance(5000);
  assert.equal(h.requests.length, 1);
  answer(h, h.requests[0]);
  answer(h, h.requests[0], {C:999});
  assert.equal(h.core.cacheMemory.get('a').averages.C, 1);
});

test('une requête sans réponse expire et la file reprend', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','b']), {manual:true});
  await h.advance(80000);
  assert.equal(h.requests.length, 2);
  assert.equal(h.core.cacheMemory.get('a').ok, false);
  answer(h, h.requests[0], {C:999});
  assert.equal(h.core.cacheMemory.get('a').ok, false);
});

test('un échec ne remplace pas un ancien prix, une erreur de rendu ne bloque pas la file', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','b']), {manual:true});
  answer(h, h.requests[0]);
  await h.advance(4000);
  h.runtime.priceUi.renderKnownCard = () => { throw new Error('DOM retiré'); };
  answer(h, h.requests[1]);
  h.core.cacheMemory.set('a', {...h.core.cacheMemory.get('a'), fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000});
  h.runtime.priceUi.renderKnownCard = () => {};
  await h.advance(4000);
  h.loader.loadCacheForCards(cards(['a']), {manual:true});
  h.send('wm-average-response',{...h.requests.at(-1),ok:false});
  assert.equal(h.core.cacheMemory.get('a').ok, true);
});

test('un blocage du site arrête tout : clics en attente abandonnés, pause d’au moins 10 min', async () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards(cards(['a','b','c']), {manual:true});
  h.send('wm-average-response',{...h.requests[0],ok:false,rateLimited:true,retryAfterHintMs:5000});
  assert.equal(h.loader.isPending('b'), false);
  assert.equal(h.core.cacheMemory.has('a'), false);
  await h.advance(60 * 60 * 1000);
  assert.equal(h.requests.length, 1);
});

test('pendant la pause d’un autre onglet, un clic n’envoie rien et n’est pas rejoué', async () => {
  const store = new Map([['wm_price_block_until_v1', String(Date.parse('2026-10-05T12:00:00Z') + 30000)]]);
  const h = loaderHarness({ localStorage: {
    getItem: key => store.has(key) ? store.get(key) : null, setItem: (key, value) => store.set(key, value)
  }});
  assert.equal(h.loader.isBlocked(), true);
  h.loader.loadCacheForCards([card], {manual:true});
  await h.advance(60000);
  assert.equal(h.requests.length,0);
  h.loader.loadCacheForCards([card], {manual:true});
  assert.equal(h.requests.length,1);
});

test('Tout ouvrir conserve les cartes et s’arrête quand le serveur annonce zéro', async () => {
  let calls = 0;
  const h = packHarness(async () => response({cards:[card],packs_remaining:++calls === 1 ? 1 : 0}));
  const run = h.packs.openAllPacks('x');
  await flush(); await h.advance(2000); await run;
  assert.equal(calls,2);
  assert.equal(h.results[0].openedPacks,2);
  assert.equal(h.results[0].cards.length,2);
  assert.equal(h.results[0].ok,true);
});

test('un compteur null ne signifie pas zéro paquet restant', async () => {
  let calls = 0;
  const h = packHarness(async () => response({cards:[card],packs_remaining:++calls === 1 ? null : 0}));
  const run = h.packs.openAllPacks('x');
  await flush(); await h.advance(2000); await run;
  assert.equal(calls,2);
});

test('Arrêter interrompt l’attente sans perdre le paquet déjà ouvert', async () => {
  let calls = 0;
  const h = packHarness(async () => { calls++; return response({cards:[card],packs_remaining:8}); });
  const run = h.packs.openAllPacks('x');
  await flush(); h.send('wm-average-cancel-open-all-packs',{requestId:'x'}); await run;
  assert.equal(calls,1);
  assert.equal(h.results[0].cancelled,true);
  assert.equal(h.results[0].cards.length,1);
});

test('Arrêter pendant le POST attend la réponse et conserve ses cartes', async () => {
  let resolve;
  const h = packHarness(() => new Promise(r => {resolve=r;}));
  const run = h.packs.openAllPacks('x'); await flush();
  h.packs.cancelOpenAllPacks('x');
  resolve(response({cards:[card],packs_remaining:8})); await run;
  assert.equal(h.results[0].openedPacks,1);
  assert.equal(h.results[0].cards.length,1);
  assert.equal(h.results[0].cancelled,true);
});

test('une erreur réseau sur POST ne déclenche jamais de nouvel essai', async () => {
  let calls = 0;
  const h = packHarness(async () => { calls++; throw new Error('network'); });
  await h.packs.openAllPacks('x');
  assert.equal(calls,1);
  assert.equal(h.results[0].ok,false);
  assert.match(h.results[0].error,/peut avoir été consommé/);
});

test('une erreur après un paquet conserve le résultat partiel', async () => {
  let calls = 0;
  const h = packHarness(async () => ++calls === 1 ? response({cards:[card],packs_remaining:2}) : response({error:'Maintenance'},503));
  const run = h.packs.openAllPacks('x'); await flush(); await h.advance(2000); await run;
  assert.equal(calls,2);
  assert.equal(h.results[0].ok,false);
  assert.equal(h.results[0].cards.length,1);
});

test('une limite quotidienne termine immédiatement le lot', async () => {
  let calls = 0;
  const h = packHarness(async () => { calls++; return response({rate_limited:true,rate_limit_daily:true,retry_after:new Date(Date.now()+5000).toISOString()},429); });
  await h.packs.openAllPacks('x');
  assert.equal(calls,1);
  assert.equal(h.results[0].ok,false);
});

test('une limitation temporaire attend la date serveur puis reprend', async () => {
  let calls = 0;
  const h = packHarness(async () => ++calls === 1 ? response({rate_limited:true,retry_after:'2026-10-05T12:00:01Z',packs_remaining:1},429) : response({cards:[card],packs_remaining:0}));
  const run = h.packs.openAllPacks('x'); await flush();
  assert.equal(calls,1); await h.advance(1199); assert.equal(calls,1);
  await h.advance(1); await run;
  assert.equal(calls,2);
  assert.equal(h.results[0].ok,true);
});

test('une attente excessive et des limitations répétées sont bornées', async () => {
  const excessive = packHarness(async () => response({rate_limited:true,retry_after:'2026-10-05T12:10:00Z'},429));
  await excessive.packs.openAllPacks('x');
  assert.equal(excessive.results[0].ok,false);
  let calls = 0;
  const repeated = packHarness(async () => { calls++; return response({rate_limited:true,retry_after:'2026-10-05T12:00:00Z'},429); });
  const run = repeated.packs.openAllPacks('x'); await flush(); await repeated.advance(1500); await run;
  assert.equal(calls,6);
  assert.equal(repeated.results[0].ok,false);
});

test('le verrou empêche les lots concurrents entre onglets', async () => {
  let locked = false, calls = 0;
  const navigator = {locks:{async request(_name,_options,callback) {
    if (locked) return callback(null);
    locked=true;
    try { return await callback({}); } finally { locked=false; }
  }}};
  const first = packHarness(async () => {calls++; return response({cards:[card],packs_remaining:8});},navigator);
  const second = packHarness(async () => {calls++; return response({cards:[card],packs_remaining:8});},navigator);
  const run = first.packs.openAllPacks('a'); await flush();
  await second.packs.openAllPacks('b');
  assert.equal(calls,1);
  assert.match(second.results[0].error,/autre onglet/);
  assert.equal(second.results[0].lockBusy,true);
  first.packs.cancelOpenAllPacks('a'); await run;
  assert.equal(first.results[0].lockBusy,false);
});

test('un blocage 403 sans JSON attend puis reprend au lieu d’annoncer un paquet perdu', async () => {
  let calls = 0;
  const h = packHarness(async () => ++calls === 1 ? new Response('<html>Forbidden</html>', {status:403}) : response({cards:[card],packs_remaining:0}));
  const run = h.packs.openAllPacks('x'); await flush();
  assert.equal(calls,1); await h.advance(60199); assert.equal(calls,1);
  await h.advance(1); await run;
  assert.equal(calls,2);
  assert.equal(h.results[0].ok,true);
  assert.equal(h.progress[0].waiting,true);
});

test('deux mises en vente simultanées de la même carte n’envoient qu’une annonce', async () => {
  const h = harness(['bridge/marketplace.js']);
  let posts = 0, release;
  h.window.__wmBridgeFeatures.bridgeMarketplace.create({core:{
    originalFetch: async () => { posts++; await new Promise(resolve => { release = resolve; }); return response({id:'l1'}); },
    fetchJsonRetry: async () => ({}), extractCards: () => [], sleep: async () => {},
    emitMarketplaceDetail() {}, MAX_COLLECTION_PAGES: 1, MARKETPLACE_MINE_CACHE_TTL: 60000
  }});
  const results = [];
  h.window.addEventListener('wm-average-create-listing-result', e => results.push(e.detail));
  const sell = requestId => h.send('wm-average-create-listing', {requestId, ownedCardId:'o1', catalogueCardId:'a', title:'A', baseAmount:10, durationMinutes:10});

  sell('r1'); await flush(); sell('r2'); await flush();
  assert.equal(posts,1);
  assert.equal(results.length,1);
  assert.equal(results[0].requestId,'r2');
  assert.match(results[0].error,/déjà en cours/);

  release(); await flush();
  assert.equal(results[1].requestId,'r1');
  assert.equal(results[1].ok,true);

  sell('r3'); await flush();
  assert.doesNotMatch(results[2].error || '',/déjà en cours/);
});

test('« Plus chères » peut demander à l’avance les ventes en cours', async () => {
  const h = harness(['bridge/marketplace.js']);
  h.window.__wmBridgeFeatures.bridgeMarketplace.create({core:{
    originalFetch: async () => response({}),
    fetchJsonRetry: async () => ({listings:[{owned_card_id:'o1'}]}),
    extractCards: () => [], sleep: async () => {}, emitMarketplaceDetail() {},
    MAX_COLLECTION_PAGES: 1, MARKETPLACE_MINE_CACHE_TTL: 60000
  }});
  const responses = [];
  h.window.addEventListener('wm-average-my-listings', e => responses.push(e.detail));
  h.send('wm-average-load-my-listings', {requestId:'r1'});
  await flush();

  assert.equal(responses[0].ok,true);
  assert.match(responses[0].text,/o1/);
  assert.doesNotMatch(responses[0].text,/o2/);
});

test('un événement dupliqué ne lance pas un nouveau lot', async () => {
  let calls=0;
  const h = packHarness(async () => {calls++; return response({cards:[card],packs_remaining:8});});
  const run=h.packs.openAllPacks('a'); await flush();
  await h.packs.openAllPacks('a');
  assert.equal(h.results.length,0);
  assert.equal(calls,1);
  h.packs.cancelOpenAllPacks('a'); await run;
  assert.equal(h.results.length,1);
});

test('un serveur sans paquets est une fin normale', async () => {
  const h = packHarness(async () => response({packs_remaining:0,error:'Aucun paquet'},400));
  await h.packs.openAllPacks('x');
  assert.equal(h.results[0].ok,true);
  assert.equal(h.results[0].openedPacks,0);
});

test('un POST bloqué expire sans être relancé', async () => {
  let calls=0;
  const h = packHarness((_url,{signal}) => new Promise((_resolve,reject) => {
    calls++; signal.addEventListener('abort',() => reject(new Error('aborted')));
  }));
  const run = h.packs.openAllPacks('x'); await flush(); await h.advance(30000); await run;
  assert.equal(calls,1);
  assert.equal(h.results[0].ok,false);
});

function salesHarness(fetch) {
  const h = harness(['bridge/prices.js']);
  h.window.__wmBridgeFeatures.bridgePrices.create({core:{originalFetch:fetch}});
  const results=[];
  h.window.addEventListener('wm-average-response', e => results.push(e.detail));
  h.send('wm-average-request',{id:'a',requestId:'sales'});
  return {...h,results};
}

test('le prix est la moyenne de la dernière semaine avec des ventes, comme l’onglet Marché du site', async () => {
  let url = null;
  const h = salesHarness(async (requested) => { url = requested; return response({by_rarity:{
    UR:{weekly:[{start:'2026-11-23',avg:300,count:1},{start:'2026-11-09',avg:243,count:48},{start:'2026-11-16',avg:312,count:51}],monthly:[]},
    L:{weekly:[{start:'2026-11-02',avg:0,count:2},{start:'2026-11-09',avg:null,count:3},{start:'2026-11-16',avg:900,count:0}]},
    SR:{weekly:[{start:'2026-11-16',avg:-2,count:1}]},
    X:{weekly:[{start:'2026-11-16',avg:10,count:1}]}
  }}); });
  await flush();
  assert.match(url,/\/cards\/a\/price-history$/);
  assert.equal(h.results[0].ok,true);
  assert.equal(JSON.stringify(h.results[0].averages),JSON.stringify({UR:300,L:0}));
  assert.equal(h.timers.size,0);
});

test('le nombre de ventes sur 30 jours accompagne le prix, pour repérer une vente isolée', async () => {
  const h = salesHarness(async () => response({by_rarity:{
    C:{weekly:[{start:'2026-07-06',avg:130000,count:1}]},
    R:{weekly:[{start:'2026-08-31',avg:50,count:9},{start:'2026-09-07',avg:60,count:4},{start:'2026-09-28',avg:70,count:3}]}
  }}));
  await flush();
  assert.equal(JSON.stringify(h.results[0].averages),JSON.stringify({C:130000,R:70}));
  assert.equal(JSON.stringify(h.results[0].sales),JSON.stringify({
    C:{recent:0,last:'2026-07-06'},
    R:{recent:7,last:'2026-09-28'}
  }));
  assert.equal(JSON.stringify(h.results[0].weekly.R),JSON.stringify([['2026-08-31',50,9],['2026-09-07',60,4],['2026-09-28',70,3]]));
});

test('l’historique que le site charge lui-même est reconnu à son adresse', () => {
  const h = harness(['bridge/prices.js']);
  const prices = h.window.__wmBridgeFeatures.bridgePrices.create({core:{originalFetch() {}}});
  const seen = [];
  h.window.addEventListener('wm-average-prices-seen', e => seen.push(e.detail));
  assert.equal(prices.priceHistoryCardId('/api/marketplace/cards/a-1/price-history?x=1'), 'a-1');
  assert.equal(prices.priceHistoryCardId('/api/marketplace/a-1'), null);
  assert.equal(prices.priceHistoryCardId(undefined), null);
  prices.emitSeenPrices('a-1', {by_rarity:{R:{weekly:[{start:'2026-09-28',avg:70,count:3}]}}});
  prices.emitSeenPrices('a-1', {erreur:true});
  assert.equal(seen.length, 1);
  assert.equal(`${seen[0].id}:${seen[0].averages.R}`, 'a-1:70');
});

test('une réponse de format inconnu échoue en une seule requête au lieu de cacher une réponse vide', async () => {
  let calls=0;
  const h = salesHarness(async () => {calls++; return response({});});
  await flush(); await h.advance(1000);
  assert.equal(calls,1);
  assert.equal(h.results[0].ok,false);
  assert.equal(h.timers.size,0);
});

test('aucune vente : prix connu mais vide, pas une erreur', async () => {
  const h = salesHarness(async () => response({computed_at:'2026-11-23',by_rarity:{}}));
  await flush();
  assert.equal(h.results[0].ok,true);
  assert.equal(JSON.stringify(h.results[0].averages),'{}');
});

test('HTTP 429 respecte Retry-After sans relancer immédiatement', async () => {
  let calls=0;
  const h = salesHarness(async () => {calls++; return new Response('{}',{status:429,headers:{'Retry-After':'120'}});});
  await flush();
  assert.equal(calls,1);
  assert.equal(h.results[0].rateLimited,true);
  assert.equal(h.results[0].retryAfterMs,120000);
});

test('la collection abandonne après trois erreurs réseau et rend le contrôle à l’interface', async () => {
  let calls=0;
  const h = harness(['bridge/core.js','bridge/collection.js']);
  h.window.fetch=async () => { calls++; throw new Error('offline'); };
  const core=h.window.__wmBridgeFeatures.bridgeCore.create();
  const collection=h.window.__wmBridgeFeatures.bridgeCollection.create({core});
  const results=[];
  h.window.addEventListener('wm-average-tag-cards',e => results.push(e.detail));
  const run=collection.fetchTagCards('x','tag');
  await flush(); await h.advance(1000); await run;
  assert.equal(calls,3);
  assert.equal(results[0].ok,false);
});

test('une requête sans réponse est abandonnée avec un message clair, puis retentée plus tard', async () => {
  const h = harness(['bridge/core.js']);
  let calls = 0;
  h.window.fetch = (_url,{signal}) => ++calls === 1
    ? new Promise((_resolve,reject) => signal.addEventListener('abort',() => reject(Object.assign(new Error('signal is aborted without reason'),{name:'AbortError'}))))
    : Promise.resolve(response({ok:true}));
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const run = core.fetchJsonRetry('/api/my-collection',{}, {label:'Collection page 3',timeoutMs:15000});
  await flush(); await h.advance(15000);
  assert.equal(calls,1);
  await h.advance(2999); assert.equal(calls,1);
  await h.advance(1);
  assert.deepEqual(await run,{ok:true});
  assert.equal(calls,2);
});

test('trois requêtes sans réponse donnent « pas de réponse en 15 s », pas le message technique', async () => {
  const h = harness(['bridge/core.js']);
  h.window.fetch = (_url,{signal}) => new Promise((_resolve,reject) => signal.addEventListener('abort',() => reject(Object.assign(new Error('signal is aborted without reason'),{name:'AbortError'}))));
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const run = core.fetchJsonRetry('/api/my-collection',{}, {label:'Collection page 3'});
  const rejected = assert.rejects(run,/Collection page 3: pas de réponse en 15 s/);
  await flush(); await h.advance(120000); await rejected;
});

test('le chargement collection expire aussi si fetch ne répond pas', async () => {
  const h=harness(['bridge/core.js']);
  h.window.fetch=(_url,{signal}) => new Promise((_resolve,reject) => signal.addEventListener('abort',() => reject(new Error('timeout'))));
  const core=h.window.__wmBridgeFeatures.bridgeCore.create();
  const run=core.fetchJsonRetry('/api/my-collection',{}, {maxAttempts:1,timeoutMs:15000});
  const rejected=assert.rejects(run,/timeout/);
  await flush(); await h.advance(15000); await rejected;
});

// DOM minimal pour tester les interactions du module, sans navigateur ni dépendance.
function documentFixture() {
  class Element extends EventTarget {
    constructor(tag) { super(); this.tagName=tag.toUpperCase(); this.children=[]; this.dataset={}; this.className=''; this.hidden=false; this.disabled=false; this._text=''; }
    get childElementCount() {return this.children.length;}
    get textContent() {return this._text+this.children.map(c => c.textContent).join('');}
    set textContent(v) {this._text=String(v); this.children=[];}
    get classList() {return {
      contains:name => this.className.split(' ').includes(name),
      add:(...names) => {this.className=[...new Set([...this.className.split(' '),...names])].join(' ');},
      toggle:(name,enabled) => {const names=new Set(this.className.split(' ')); enabled ? names.add(name) : names.delete(name); this.className=[...names].join(' ');}
    };}
    get isConnected() {return this.tagName==='BODY' || Boolean(this.parentElement?.isConnected);}
    append(...nodes) {for(const node of nodes) {node.remove(); node.parentElement=this; this.children.push(node);}}
    appendChild(node) {this.append(node); return node;}
    replaceChildren(...nodes) {for(const child of this.children) child.parentElement=null; this.children=[]; this._text=''; this.append(...nodes);}
    remove() {if(this.parentElement) {this.parentElement.children=this.parentElement.children.filter(child => child!==this); this.parentElement=null;}}
    insertAdjacentElement(position,node) {
      if(position==='afterend') {node.remove(); const parent=this.parentElement; node.parentElement=parent; parent.children.splice(parent.children.indexOf(this)+1,0,node);}
    }
    setAttribute(name,value) {this[name]=value;}
    click() {if(!this.disabled) this.dispatchEvent(new Event('click'));}
    querySelectorAll(selector) {
      const match=node => selector.startsWith('.') ? node.className.split(' ').includes(selector.slice(1))
        : selector.startsWith('[data-role=') ? node.dataset.role===selector.match(/"(.*?)"/)[1]
        : node.tagName===selector.toUpperCase();
      return this.children.flatMap(child => [...(match(child)?[child]:[]),...child.querySelectorAll(selector)]);
    }
    querySelector(selector) {return this.querySelectorAll(selector)[0] || null;}
  }
  const document=new EventTarget();
  document.body=new Element('body');
  document.createElement=tag => new Element(tag);
  document.createTextNode=text => {const node=new Element('#text'); node.textContent=text; return node;};
  document.createDocumentFragment=() => new Element('#fragment');
  document.querySelectorAll=selector => document.body.querySelectorAll(selector);
  document.getElementById=id => {
    const visit=node => node.id===id ? node : node.children.map(visit).find(Boolean);
    return visit(document.body) || null;
  };
  const header=new Element('header'), h1=new Element('h1'), subtitle=new Element('p');
  h1.textContent='Ouvrir un paquet'; subtitle.textContent='Découvrez 5 cartes';
  header.append(h1,subtitle); document.body.append(header);
  return document;
}
function storageFixture() {
  const data=new Map();
  return {getItem:key => data.get(key) ?? null, setItem:(key,value) => data.set(key,String(value)), removeItem:key => data.delete(key)};
}
function packsUiHarness({ savedRecap = null } = {}) {
  const document=documentFixture(), localStorage=storageFixture(), sessionStorage=storageFixture();
  if (savedRecap) sessionStorage.setItem('wm_pack_batch_recap_v1', JSON.stringify(savedRecap));
  const h=harness(['features/core.js','features/price-ui.js','features/packs.js'], {
    document, localStorage, sessionStorage, location:{pathname:'/pulls',reload() {}}
  });
  const registry=h.window.__wmAverageFeatures;
  const core=registry.core.create(); core.isLastPullCardVisible=() => false;
  const recorded=[], requests=[], cancellations=[];
  const runtime={core,settings:{isEnabled:() => true},pullStats:{recordPullStats:cards => recorded.push(cards)},priceLoader:{loadCacheForCards() {},isPending:() => false},modalUi:{showInfoModal() {}}};
  runtime.priceUi=registry.priceUi.create(runtime);
  runtime.packs=registry.packs.create(runtime);
  runtime.packs.ensurePullsToolbar();
  h.window.addEventListener('wm-average-open-all-packs',e => requests.push(e.detail));
  h.window.addEventListener('wm-average-cancel-open-all-packs',e => cancellations.push(e.detail));
  return {...h, document, localStorage, sessionStorage, runtime, recorded, requests, cancellations,
    button:text => document.querySelectorAll('button').find(button => button.textContent===text)};
}

test('double clic sur Tout ouvrir : une seule confirmation, puis une seule requête', async () => {
  const h=packsUiHarness();
  h.button('Tout ouvrir').click(); h.button('Tout ouvrir').click();
  assert.equal(h.document.querySelectorAll('.wm-confirm-modal').length,1);
  assert.equal(h.requests.length,0);
  h.document.querySelectorAll('.wm-confirm-modal')[0].querySelectorAll('button').find(button => button.textContent==='Tout ouvrir').click();
  await flush();
  assert.equal(h.requests.length,1);
});

test('la progression du lot garde le total pendant les attentes et ne double ni stats ni exemplaires', async () => {
  const h=packsUiHarness();
  h.runtime.core.storageSet({[h.runtime.core.ALL_COLLECTION_KEY]:{fetchedAt:123,cards:[{...card,count:4}]}});
  h.button('Tout ouvrir').click();
  h.document.querySelectorAll('.wm-confirm-modal')[0].querySelectorAll('button').find(button => button.textContent==='Tout ouvrir').click(); await flush();
  const requestId=h.requests[0].requestId;
  const detail={requestId,openedPacks:1,cards:[card],packsRemaining:4};
  h.send('wm-average-open-all-packs-progress',detail);
  h.send('wm-average-open-all-packs-progress',detail);
  assert.equal(h.recorded.length,1);
  const stored=h.runtime.core.storageGet(h.runtime.core.ALL_COLLECTION_KEY)[h.runtime.core.ALL_COLLECTION_KEY];
  assert.equal(stored.cards[0].count,5);
  assert.equal(stored.fetchedAt,123);
  const counter=h.document.querySelectorAll('.wm-open-all-progress')[0];
  assert.equal(counter.textContent,'1/5 ouverts');
  assert.equal(counter.hidden,false);
  h.send('wm-average-open-all-packs-progress',{requestId,openedPacks:3,packsRemaining:2,waiting:true,waitMs:1500});
  assert.equal(counter.textContent,'3/5 ouverts');
  h.send('wm-average-open-all-packs-progress',{requestId,openedPacks:3,packsRemaining:null,waiting:true,waitMs:1500});
  assert.equal(counter.textContent,'3/5 ouverts');
  assert.equal(h.button('Ouverture…').disabled,true);
  assert.equal(h.cancellations.length,0);
  h.send('wm-average-open-all-packs-result',{...detail,ok:true});
  assert.equal(counter.hidden,true);
  assert.equal(h.button('Tout ouvrir').disabled,false);
  assert.ok(h.document.getElementById('wm-open-all-overlay'));
});

test('la désactivation automatique arrête le lot et garde son récap sans doubler les cartes', async () => {
  const h=packsUiHarness();
  h.runtime.core.writeLocalValue(h.runtime.core.AUTO_OPEN_MIN_MINUTES_KEY,1);
  h.runtime.core.writeLocalValue(h.runtime.core.AUTO_OPEN_MAX_MINUTES_KEY,1);
  const toggle=h.document.querySelectorAll('input')[1];
  toggle.checked=true; toggle.dispatchEvent(new Event('change'));
  await h.advance(60000);
  assert.equal(h.requests.length,1);
  const detail={requestId:h.requests[0].requestId,openedPacks:1,cards:[card],packsRemaining:8};
  h.send('wm-average-open-all-packs-progress',detail);
  toggle.checked=false; toggle.dispatchEvent(new Event('change'));
  assert.equal(h.cancellations.length,1);
  h.send('wm-average-open-all-packs-result',{...detail,ok:true,cancelled:true});
  const session=JSON.parse(h.localStorage.getItem(h.runtime.core.AUTO_OPEN_SESSION_KEY));
  assert.equal(session.cards.length,1);
  assert.equal(session.openedPacks,1);
  assert.equal(session.runs,1);
  assert.match(h.document.getElementById('wm-open-all-overlay').textContent,/Récap ouverture automatique/);
  await h.advance(60000);
  assert.equal(h.requests.length,1);
});

test('la valeur estimée d’une catégorie ne compte pas les cartes sans vente sur 30 jours', () => {
  const document=documentFixture();
  const fresh=harness(['features/core.js','features/price-ui.js','features/ranking.js'], {document,localStorage:storageFixture(),sessionStorage:storageFixture()});
  const registry=fresh.window.__wmAverageFeatures, core=registry.core.create();
  const runtime={core,settings:{isEnabled:() => true},priceLoader:{loadCacheForCards() {},isPending:() => false,isFresh:() => true},modalUi:{showInfoModal() {}}};
  runtime.priceUi=registry.priceUi.create(runtime);
  const ranking=registry.ranking.create(runtime);
  const rows=[
    {id:'a', rarity:'R', average:100, count:2, sales:{recent:3}},
    {id:'b', rarity:'C', average:1000, count:1, sales:{recent:0}},
    {id:'c', rarity:'R', average:50, count:1},
    {id:'d', rarity:'C', average:Number.NaN, count:1}
  ];
  const {byRarity, ...estimate}=ranking.estimateValue(rows);
  assert.equal(JSON.stringify(estimate), JSON.stringify({total:250, counted:2, copies:3, unpriced:1, unsold:1, unsoldValue:1000}));
  assert.equal(JSON.stringify([...byRarity]), JSON.stringify([['R',{cards:2, value:250}]]));

  const text=ranking.createValuePanel(rows, {label:'Doublons'}).textContent.replace(/\s/g,' ');
  assert.match(text, /^Doublons250 W2 cartes comptées • 3 exemplaires/);
  assert.match(text, /Sans vente \/ 30 j1 cartenon comptée \(1 000 W à leur dernier prix\)/);
  assert.match(text, /Sans prix1 cartenon comptée/);
  assert.match(text, /R100 %2 cartes250 W$/);
});

test('l’estimation donne le min, le max, la tendance, la plus-value et trie les cartes', () => {
  const document=documentFixture();
  const fresh=harness(['features/core.js','features/price-ui.js','features/ranking.js','features/ledger.js'], {document,localStorage:storageFixture(),sessionStorage:storageFixture()});
  const registry=fresh.window.__wmAverageFeatures, core=registry.core.create();
  const runtime={core,settings:{isEnabled:() => true},priceLoader:{loadCacheForCards() {},isPending:() => false,isFresh:() => true},modalUi:{showInfoModal() {}}};
  runtime.priceUi=registry.priceUi.create(runtime);
  const ranking=registry.ranking.create(runtime);
  const now=Date.parse('2026-10-05T12:00:00Z');
  const buy=(id,cardId,price,at) => ({kind:'buy',id,cardId,rarity:'R',price,at,title:cardId});
  // « a » : trois achats dont le plus ancien est revendu ; un seul exemplaire possédé, donc seul le dernier compte.
  const held=registry.ledger.heldPurchases([
    buy('1','a',10,'2026-09-01T00:00:00.000Z'), buy('2','a',20,'2026-09-02T00:00:00.000Z'), buy('3','a',60,'2026-09-03T00:00:00.000Z'),
    {kind:'sell',id:'4',cardId:'a',rarity:'R',price:90,at:'2026-09-04T00:00:00.000Z',title:'a'}
  ]);
  const weekly=[['2026-08-17',100,2],['2026-08-31',50,2],['2026-09-14',90,1],['2026-09-28',120,3]];
  const rows=[
    {id:'a', title:'Éclair', rarity:'R', average:100, count:1, sales:{recent:4}, weekly},
    {id:'b', title:'Balle', rarity:'R', average:30, count:4, sales:{recent:1}},
    {id:'c', title:'Vieille', rarity:'R', average:5000, count:1, sales:{recent:0}},
    {id:'d', title:'Mystère', rarity:'R', average:Number.NaN, count:1}
  ];
  const cards=rows.map(row => ranking.describeCard(row, held, now));
  const ids=list => list.map(c => c.row.id).join('');

  // (120×3 + 90×1) / 4 = 112,5 contre (100×2 + 50×2) / 4 = 75 : +50 %.
  assert.equal(cards[0].trend.change, 0.5);
  assert.equal(ranking.trendOf([['2026-09-28',120,1],['2026-08-31',50,2]], now), null);
  assert.equal(cards[0].gain, 40);

  // La carte sans vente ne fausse pas le prix max.
  const summary=ranking.summarizeCards(cards);
  assert.equal(summary.min.row.id, 'b');
  assert.equal(summary.max.row.id, 'a');
  assert.equal(JSON.stringify([summary.easy, summary.easyValue, summary.trend, summary.bought, summary.paid, summary.gain]), JSON.stringify([1,100,0.5,1,60,40]));

  // Sans valeur connue : en dernier dans les deux sens.
  assert.equal(ids(ranking.sortCards(cards,'value-desc')), 'badc');
  assert.equal(ids(ranking.sortCards(cards,'value-asc')), 'abdc');
  assert.equal(ids(ranking.sortCards(cards,'price-desc')), 'cabd');
  assert.equal(ids(ranking.sortCards(cards,'title')), 'badc');
  assert.equal(ids(ranking.filterCards(cards,{query:'eclair'})), 'a');
  assert.equal(['easy','bought','unsold','unpriced'].map(state => ids(ranking.filterCards(cards,{state}))).join(' '), 'a a c d');
  assert.match(ranking.cardsToCsv(cards).split('\r\n')[1], /^R;Éclair;1;100;100;4;50;1;60;40;$/);

  const text=ranking.createValuePanel(rows,{described:cards}).textContent.replace(/\s/g,' ');
  assert.match(text, /Prix min30 WBalle/);
  assert.match(text, /Prix max100 WÉclair/);
  assert.match(text, /Tendance 4 sem\.\+50 %sur 1 carte/);
  assert.match(text, /Plus-value\+40 W1 achat pour 60 W/);
});

test('le récap natif évite de recréer le DOM quand les prix n’ont pas changé', () => {
  const document=documentFixture();
  const fresh=harness(['features/core.js','features/price-ui.js','features/packs.js'], {document,localStorage:storageFixture(),sessionStorage:storageFixture(),location:{pathname:'/pulls'}});
  const registry=fresh.window.__wmAverageFeatures, core=registry.core.create();
  core.isLastPullCardVisible=() => true;
  const runtime={core,settings:{isEnabled:() => true},pullStats:{recordPullStats() {}},priceLoader:{loadCacheForCards() {},isPending:() => false}};
  runtime.priceUi=registry.priceUi.create(runtime); runtime.packs=registry.packs.create(runtime);
  fresh.send('wm-average-pack-opened',{cards:[card]});
  const panel=document.getElementById('wm-pack-recap'), children=panel.children;
  runtime.packs.renderPackRecap();
  assert.equal(panel.children,children);
});

test('quitter les paquets ferme le récap, sans qu’il revienne au retour', () => {
  const document=documentFixture(), location={pathname:'/pulls'};
  const fresh=harness(['features/core.js','features/price-ui.js','features/packs.js'], {document,localStorage:storageFixture(),sessionStorage:storageFixture(),location});
  const registry=fresh.window.__wmAverageFeatures, core=registry.core.create();
  core.isLastPullCardVisible=() => true;
  const runtime={core,settings:{isEnabled:() => true},pullStats:{recordPullStats() {}},priceLoader:{loadCacheForCards() {},isPending:() => false}};
  runtime.priceUi=registry.priceUi.create(runtime); runtime.packs=registry.packs.create(runtime);
  fresh.send('wm-average-pack-opened',{cards:[card]});
  assert.ok(document.getElementById('wm-pack-recap'));
  location.pathname='/collection'; runtime.packs.renderPackRecap();
  assert.equal(document.getElementById('wm-pack-recap'),null);
  location.pathname='/pulls'; runtime.packs.renderPackRecap();
  assert.equal(document.getElementById('wm-pack-recap'),null);
});

test('pendant la révélation, le récap ne liste que les cartes déjà retournées', () => {
  const document=documentFixture();
  const fresh=harness(['features/core.js','features/price-ui.js','features/packs.js'], {document,localStorage:storageFixture(),sessionStorage:storageFixture(),location:{pathname:'/pulls'}});
  const registry=fresh.window.__wmAverageFeatures, core=registry.core.create();
  let last=false, shown=[];
  core.isLastPullCardVisible=() => last;
  const bodyQuery=document.querySelectorAll;
  document.querySelectorAll=selector => selector==='main *' ? shown.map(textContent => ({textContent})) : bodyQuery(selector);
  const runtime={core,settings:{isEnabled:() => true},pullStats:{recordPullStats() {}},priceLoader:{loadCacheForCards() {},isPending:() => false}};
  runtime.priceUi=registry.priceUi.create(runtime); runtime.packs=registry.packs.create(runtime);
  const other={id:'b', title:'Carte B', rarity:'R'};
  const names=() => document.querySelectorAll('.wm-pack-recap-name').map(el => el.textContent).join(',');
  fresh.send('wm-average-pack-opened',{cards:[card,other]});
  assert.equal(document.getElementById('wm-pack-recap'),null);
  shown=['Carte A']; runtime.packs.renderPackRecap();
  assert.equal(names(),'Carte A');
  shown=['Carte B']; runtime.packs.renderPackRecap();
  assert.equal(names(),'Carte A,Carte B');
  shown=[]; last=true; runtime.packs.renderPackRecap();
  assert.equal(names(),'Carte A,Carte B');
  last=false; shown=['Carte A']; runtime.packs.renderPackRecap();
  assert.equal(document.getElementById('wm-pack-recap'),null);
});

test('souhait depuis un profil : nouvel onglet, puis recherche et fiche de la carte dans Toutes les cartes', async () => {
  const opened=[], replaced=[], searched=[], clicked=[];
  const node=(name, extra={}) => ({...extra, click() { clicked.push(name); }});
  const h3=title => ({textContent:title, closest:() => node(title)});
  const profileCard={children:[], querySelector(selector) { return selector==='h3' ? h3('Pangolin à petites écailles') : this.children[0] || null; }, append(child) { this.children.push(child); }};
  const pages={
    '/profile/greendesk':{'main div[class*="glow-"][class*="cursor-pointer"]':[profileCard]},
    // La racine de la page porte des classes wm-… de l'extension : seule une fenêtre de l'extension doit écarter un bouton.
    '/global-collection':{'main button':[node('Rechercher',{textContent:'Rechercher',closest:selector => selector==='.wm-modal-overlay' ? null : {}})],'main h3':[h3('Autre carte'),h3('Pangolin à petites écailles')]}
  };
  const location={pathname:'/profile/greendesk', search:'', hash:''};
  const document={querySelectorAll:selector => pages[location.pathname][selector] || [], querySelector:selector => (pages[location.pathname][selector] || [])[0] || null, createElement:() => {
    const button=new EventTarget(); button.textContent=''; return button;
  }};
  const h=harness(['features/wishlist-link.js'], {document, location, history:{state:null, replaceState:(state,title,url) => replaced.push(url)}});
  h.window.open=(url) => opened.push(url);
  const input={};
  const core={
    isGlobalCollectionPage:() => location.pathname==='/global-collection', normalizeTitle:v => String(v||'').trim(), reportError(scope,error) { throw error; },
    wait:async () => {}, waitFor:async find => find(), siteSearchInput:() => input, setSiteSearch:(target,value) => searched.push(value)
  };
  const feature=h.window.__wmAverageFeatures.wishlistLink.create({core,settings:{isEnabled:() => true},modalUi:{showInfoModal() { throw new Error('introuvable'); }}});
  feature.render(); feature.render();
  assert.equal(profileCard.children.length,1);
  profileCard.children[0].dispatchEvent(new Event('click'));
  assert.equal(opened.length,1);
  assert.equal(opened[0],'/global-collection#wm-wish=Pangolin%20%C3%A0%20petites%20%C3%A9cailles');
  Object.assign(location,{pathname:'/global-collection', hash:opened[0].slice(opened[0].indexOf('#'))});
  feature.render(); await flush();
  assert.equal(replaced.join(),'/global-collection');
  assert.equal(searched.join(),'Pangolin à petites écailles');
  assert.equal(clicked.join(),'Rechercher,Pangolin à petites écailles');
});

test('la navigation entre annonces n’envoie aucune requête et ignore une ancienne réponse', () => {
  const a='00000000-0000-0000-0000-000000000001', b='00000000-0000-0000-0000-000000000002';
  const h=priceHarness({document:{querySelectorAll:() => [],getElementById:() => null},location:{pathname:'/marketplace/'+a}});
  const loaded=[], requested=[];
  h.runtime.priceLoader={loadCacheForCards:cards => loaded.push(cards[0].id)};
  h.window.addEventListener('wm-average-load-marketplace-detail',e => requested.push(e.detail.auctionId));
  h.send('wm-average-marketplace-detail',{auctionId:a,card:{...card,id:'card-a'}});
  h.context.location.pathname='/marketplace/'+b;
  h.runtime.priceUi.renderMarketplaceCurrent();
  assert.deepEqual(requested,[]);
  h.send('wm-average-marketplace-detail',{auctionId:a,card:{...card,id:'card-a'}});
  assert.deepEqual(loaded,['card-a']);
  h.send('wm-average-marketplace-detail',{auctionId:b,card:{...card,id:'card-b'}});
  assert.deepEqual(loaded,['card-a','card-b']);
});

test('une ouverture de paquet du site passe telle quelle, une seule requête, lue par l’extension', async () => {
  let calls=0;
  const h=harness(['bridge/core.js','bridge/packs.js','bridge/intercept.js'], {
    navigator:{locks:{request:(_name,_opts,callback) => Promise.resolve().then(() => callback(null))}}
  });
  h.window.fetch=async () => {calls++; return response({cards:[]});};
  const registry=h.window.__wmBridgeFeatures, core=registry.bridgeCore.create();
  const runtime={core}; runtime.packs=registry.bridgePacks.create(runtime);
  registry.bridgeIntercept.create(runtime);
  await h.window.fetch('/api/packs/open',{method:'POST'});
  assert.equal(calls,1);
});


test('la barre des paquets masque le compteur au repos et n’offre ni arrêt ni ancien récap', () => {
  const h=packsUiHarness({savedRecap:{cards:[card],openedPacks:1}});
  assert.equal(h.button('Arrêter'),undefined);
  assert.equal(h.button('Revoir le dernier récap'),undefined);
  assert.equal(h.document.querySelectorAll('.wm-open-all-progress')[0].hidden,true);
});

// Chargement de collection : le fetch simulé répond par URL, aucune requête réelle.
function collectionHarness(handler) {
  const h = harness(['bridge/core.js','bridge/collection.js']);
  const pages = [];
  h.window.fetch = async (url) => {
    const { pathname, searchParams } = new URL(url, 'https://www.wiki-masters.com');
    if (pathname.endsWith('/stats')) return handler({ stats: true });
    const page = Number(searchParams.get('page'));
    pages.push(page);
    return handler({ page });
  };
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const collection = h.window.__wmBridgeFeatures.bridgeCollection.create({core});
  const results = [];
  h.window.addEventListener('wm-average-all-collection', e => results.push(e.detail));
  return { ...h, core, collection, pages, results };
}
async function settle(h, run) {
  let done = false;
  run.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 200 && !done; i++) {
    await new Promise(resolve => setImmediate(resolve));
    await h.advance(1000);
  }
}
const entry = (id, title = id) => ({id:`o-${id}`, card_id:id, card:{id, wikipedia_title:title, rarity:'C'}, count:1});
const untitled = {id:'o-x', card_id:'x', card:{id:'x', rarity:'C'}, count:1};

test('les minuteurs passent par un Worker et retombent sur setTimeout s’il échoue', async () => {
  const workers = [];
  class FakeWorker { constructor() { this.sent = []; workers.push(this); } postMessage(message) { this.sent.push(message); } }
  const h = harness(['bridge/core.js'], { Worker: FakeWorker, Blob: class {}, URL: { createObjectURL: () => 'blob:x' } });
  const { timer } = h.window.__wmBridgeFeatures;
  let fired = 0;

  const id = timer.set(() => fired++, 5000);
  assert.equal(workers.length, 1);
  assert.equal(JSON.stringify(workers[0].sent), JSON.stringify([{ id, ms: 5000 }]));
  workers[0].onmessage({ data: id });
  assert.equal(fired, 1);

  const cancelled = timer.set(() => fired++, 1000);
  timer.clear(cancelled);
  workers[0].onmessage({ data: cancelled });
  assert.equal(fired, 1);

  timer.set(() => fired++, 3000);
  workers[0].onerror();
  await h.advance(2999); assert.equal(fired, 1);
  await h.advance(1); assert.equal(fired, 2);
});

test('un 403 ou 429 du site arrête la requête sans nouvel essai, avec le statut sur l’erreur', async () => {
  for (const status of [403, 429]) {
    const h = harness(['bridge/core.js']);
    let calls = 0;
    h.window.fetch = async () => { calls++; return new Response('blocked',{status}); };
    const core = h.window.__wmBridgeFeatures.bridgeCore.create();
    const run = core.fetchJsonRetry('/api/my-collection',{}, {label:'Collection page 117'});
    const rejected = assert.rejects(run, error => error.status === status && /Collection page 117: HTTP/.test(error.message));
    await flush(); await h.advance(60000); await rejected;
    assert.equal(calls,1);
  }
});

test('HTTP 403 sur les prix suspend la file comme une limitation', async () => {
  let calls=0;
  const h = salesHarness(async () => {calls++; return new Response('blocked',{status:403});});
  await flush();
  assert.equal(calls,1);
  assert.equal(h.results[0].rateLimited,true);
  assert.equal(h.results[0].retryAfterMs,60000);
});

test('la liste du Marketplace est lue, mais pas la requête « mine=1 » de Mes enchères', () => {
  const h = harness(['bridge/core.js']);
  h.window.fetch = async () => response({});
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const lists = [];
  h.window.addEventListener('wm-average-marketplace-list', e => lists.push(e.detail.auctions));

  assert.equal(core.isMarketplaceListApi('/api/marketplace?page=1&limit=24'),true);
  assert.equal(core.isMarketplaceListApi('/api/marketplace?page=1&limit=1&mine=1'),false);
  assert.equal(core.isMarketplaceListApi('/api/marketplace/00000000-0000-4000-8000-000000000000'),false);

  core.emitMarketplaceList({total:2, auctions:[
    {id:'l1', card_id:'a', current_bid:12, snapshot_rarity:'UR', card:{wikipedia_title:'A'}},
    {id:'l2', base_amount:30, card:{id:'b', wikipedia_title:'B', rarity:'L'}},
    {id:'l3', card_id:'c', card:{}}
  ]});
  assert.equal(JSON.stringify(lists), JSON.stringify([[
    {id:'l1', price:12, card:{id:'a', title:'A', rarity:'UR', imageUrl:null}},
    {id:'l2', price:30, card:{id:'b', title:'B', rarity:'L', imageUrl:null}}
  ]]));
});

test('les listes du Marché, « mine=1 » comprise, disent quelles cartes sont encore possédées', () => {
  const h = harness(['bridge/core.js']);
  h.window.fetch = async () => response({});
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const events = [];
  h.window.addEventListener('wm-average-ownership', e => events.push(e.detail.owned));

  assert.equal(core.isMarketplaceFeedApi('/api/marketplace?page=1&limit=50&sort=recent&mine=1'),true);
  assert.equal(core.isMarketplaceFeedApi('/api/marketplace/00000000-0000-4000-8000-000000000000'),false);

  core.emitOwnership({page:1, history:[
    {id:'v1', card_id:'sold', owned:false, status:'settled_sold'},
    {id:'v2', card:{id:'kept'}, owned:true, status:'cancelled'},
    {id:'v3', card_id:'unknown'}
  ], selling:[]});
  core.emitOwnership({history:[]});
  assert.equal(JSON.stringify(events), JSON.stringify([{sold:false, kept:true}]));
});

test('une carte que le Marché dit non possédée sort de la collection mémorisée', async () => {
  const h = priceHarness();
  const {core} = h;
  await core.collectionReady;
  core.storageSet({[core.ALL_COLLECTION_KEY]:{fetchedAt:123, complete:true, cards:[
    {...card, id:'sold'}, {...card, id:'kept'}
  ]}});
  core.registerCards([{...card, id:'sold', ownedCardId:'o1', ownedCardIds:['o1']}]);

  h.send('wm-average-ownership', {owned:{sold:false, kept:true}});
  await flush();

  const stored = core.readCollection();
  assert.deepEqual(stored.cards.map(c => c.id), ['kept']);
  assert.equal(stored.complete, true);
  assert.equal(stored.fetchedAt, 123);
  assert.equal(core.cardMetaById.get('sold').ownedCardIds.length, 0);
  assert.equal(core.cardMetaById.get('sold').ownedCardId, null);
});

test('la liste « mine=1 » du Marché donne tes achats et tes ventes conclues', () => {
  const h = harness(['bridge/core.js']);
  h.window.fetch = async () => response({});
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const events = [];
  h.window.addEventListener('wm-average-ledger', e => events.push(e.detail));
  const sale = (id, status, price, at) => ({id, status, final_price:price, settled_at:at, card_id:'c-'+id, snapshot_rarity:'R', card:{wikipedia_title:'Titre '+id}});

  core.emitLedger({auctions:[], won:[sale('a1','settled_sold',50,'2026-12-05T10:00:00Z')], history:[
    sale('v1','settled_sold',190,'2026-12-04T10:00:00Z'),
    {...sale('v2','cancelled',null,null), end_at:'2026-12-01T10:00:00Z'},
    sale('v3','settled_unsold',null,'2026-12-03T10:00:00Z')
  ], limit:'2', mine:true});
  core.emitLedger({auctions:[], won:[sale('x','settled_sold',5,'2026-12-05T10:00:00Z')]});
  // « Mes enchères » demande limit=1 : une liste de 50 achats reste une liste pleine.
  core.emitLedger({won:Array.from({length:50}, (_, i) => sale('w'+i,'settled_sold',1,'2026-12-06T10:00:00Z')), history:[], limit:'1', mine:true});

  assert.equal(events.length, 2);
  const [detail, capped] = events;
  assert.equal(detail.entries.map(e => `${e.id}:${e.kind}:${e.price}:${e.title}:${e.rarity}`).join(), 'a1:buy:50:Titre a1:R,v1:sell:190:Titre v1:R');
  assert.equal(detail.full.buy, false);
  assert.equal(detail.full.sell, false);
  assert.equal(detail.oldest.sell, '2026-12-01T10:00:00.000Z');
  assert.equal(capped.full.buy, true);
});

function ledgerApi() {
  return harness(['features/ledger.js']).window.__wmAverageFeatures.ledger;
}
const ledgerEntry = (id, kind, price, at, cardId = 'c1', rarity = 'R', title = 'Carte') => ({id, kind, price, at, cardId, rarity, title});

test('le journal garde les transactions sorties de la liste du site et ne compte rien deux fois', () => {
  const {mergeLedger} = ledgerApi();
  let ledger = mergeLedger(undefined, {entries:[
    ledgerEntry('b1','buy',100,'2026-09-01T10:00:00.123456+00:00'),
    ledgerEntry('b2','buy',40,'2026-10-01T10:00:00Z','c2')
  ], full:{buy:false, sell:false}, oldest:{}}, 1000);
  // Visite suivante : b1 n'est plus dans les 50 derniers, b2 revient, une nouvelle vente arrive.
  ledger = mergeLedger(ledger, {entries:[
    ledgerEntry('b2','buy',40,'2026-10-01T10:00:00Z','c2'),
    ledgerEntry('s1','sell',250,'2026-10-02T10:00:00Z'),
    {id:'bad', kind:'buy', price:'abc', at:'2026-10-02T10:00:00Z'},
    {id:'bad2', kind:'gift', price:5, at:'2026-10-02T10:00:00Z'}
  ], full:{buy:false, sell:false}, oldest:{}}, 2000);

  assert.equal(Object.keys(ledger.entries).sort().join(), 'buy:b1,buy:b2,sell:s1');
  assert.equal(ledger.entries['buy:b1'].at, '2026-09-01T10:00:00.123Z');
  assert.equal(ledger.gaps.length, 0);
  assert.equal(ledger.firstSeenAt, 1000);
  assert.equal(ledger.updatedAt, 2000);

  // Même id d'enchère vu en achat et en vente : deux lignes distinctes.
  ledger = mergeLedger(ledger, {entries:[ledgerEntry('x','buy',5,'2026-10-03T10:00:00Z'), ledgerEntry('x','sell',9,'2026-10-03T11:00:00Z')]});
  assert.equal(Object.keys(ledger.entries).length, 5);

  // Un identifiant numérique reste lisible.
  ledger = mergeLedger(ledger, {entries:[{...ledgerEntry('x','buy',5,'2026-10-03T12:00:00Z'), id:42}]});
  assert.ok(ledger.entries['buy:42']);
});

test('un trou n’est signalé que si une liste pleine ne rejoint plus le relevé précédent', () => {
  const {mergeLedger} = ledgerApi();
  const at = iso => Date.parse(iso);
  const capture = (oldest, full = {buy:true, sell:true}, entries = []) => ({entries, full, oldest});

  // Premier relevé, même plein : rien avant, donc pas de trou. Dernière vente conclue le 01/09.
  let ledger = mergeLedger(undefined, capture({buy:'2026-10-01T00:00:00Z', sell:'2026-10-01T00:00:00Z'}, undefined,
    [ledgerEntry('s0','sell',10,'2026-09-01T00:00:00Z')]), at('2026-10-05T12:00:00Z'));
  assert.equal(ledger.gaps.length, 0);
  assert.equal(ledger.seenUntil.buy, '2026-10-05T12:00:00.000Z');

  // Visite le lendemain, liste de ventes pleine d'annonces annulées, bien plus récentes que la dernière vente
  // mais qui remontent avant le relevé d'hier : rien n'a pu échapper, pas de trou.
  ledger = mergeLedger(ledger, capture({buy:'2026-10-02T00:00:00Z', sell:'2026-10-05T08:00:00Z'}), at('2026-10-06T12:00:00Z'));
  assert.equal(ledger.gaps.length, 0);

  // Dix jours sans passer sur le Marché, listes pleines plus récentes que le dernier relevé : deux trous.
  ledger = mergeLedger(ledger, capture({buy:'2026-10-12T00:00:00Z', sell:'2026-10-14T00:00:00Z'}), at('2026-10-16T12:00:00Z'));
  assert.equal(ledger.gaps.map(g => `${g.kind}:${g.from}:${g.to}`).join(),
    'buy:2026-10-06T12:00:00.000Z:2026-10-12T00:00:00.000Z,sell:2026-10-06T12:00:00.000Z:2026-10-14T00:00:00.000Z');

  // Le même relevé lu une deuxième fois ne crée pas de nouveau trou.
  ledger = mergeLedger(ledger, capture({buy:'2026-10-12T00:00:00Z', sell:'2026-10-14T00:00:00Z'}), at('2026-10-16T12:05:00Z'));
  assert.equal(ledger.gaps.length, 2);

  // Liste qui n'est pas pleine : elle contient tout, pas de trou même après une longue absence.
  ledger = mergeLedger(ledger, capture({buy:'2026-11-20T00:00:00Z', sell:'2026-11-20T00:00:00Z'}, {buy:false, sell:false}), at('2026-11-21T12:00:00Z'));
  assert.equal(ledger.gaps.length, 2);

  // Horloge du navigateur en retard de quelques minutes : pas de faux trou.
  ledger = mergeLedger(ledger, capture({buy:'2026-11-21T12:05:00Z', sell:'2026-11-21T12:05:00Z'}), at('2026-11-21T12:06:00Z'));
  assert.equal(ledger.gaps.length, 2);
});

test('acheter et vendre plusieurs fois la même carte donne une plus-value par revente', () => {
  const {resaleMargins, entryKey} = ledgerApi();
  const entries = [
    ledgerEntry('b1','buy',100,'2026-10-01T10:00:00.000Z'),
    ledgerEntry('b2','buy',300,'2026-10-02T10:00:00.000Z'),
    ledgerEntry('s1','sell',250,'2026-10-03T10:00:00.000Z'),
    ledgerEntry('s2','sell',200,'2026-10-04T10:00:00.000Z'),
    ledgerEntry('s3','sell',90,'2026-10-05T10:00:00.000Z'),
    // Autre rareté de la même carte : pas la même revente.
    ledgerEntry('s4','sell',500,'2026-10-06T10:00:00.000Z','c1','UR'),
    // Achat et vente à la même seconde : l'achat passe d'abord.
    ledgerEntry('s5','sell',60,'2026-10-07T10:00:00.000Z','c5'),
    ledgerEntry('b5','buy',50,'2026-10-07T10:00:00.000Z','c5'),
    {...ledgerEntry('s6','sell',60,'2026-10-08T10:00:00.000Z'), cardId:null}
  ];
  const margins = resaleMargins(entries);
  const marginOf = id => margins.get(entryKey(entries.find(e => e.id === id)))?.margin;
  assert.equal(marginOf('s1'), 150);
  assert.equal(marginOf('s2'), -100);
  assert.equal(marginOf('s3'), undefined);
  assert.equal(marginOf('s4'), undefined);
  assert.equal(marginOf('s5'), 10);
  assert.equal(marginOf('s6'), undefined);
  assert.equal(margins.size, 3);
});

test('les filtres, le tri, le résumé et l’export du bilan', () => {
  const {resaleMargins, filterEntries, sortEntries, summarize, toCsv} = ledgerApi();
  const entries = [
    ledgerEntry('b1','buy',100,'2026-10-01T10:00:00.000Z','c1','R','Élan'),
    ledgerEntry('s1','sell',250,'2026-10-03T10:00:00.000Z','c1','R','Élan'),
    ledgerEntry('b2','buy',1000,'2026-10-04T10:00:00.000Z','c2','L','=SOMME(A1)'),
    ledgerEntry('s2','sell',30,'2026-10-05T10:00:00.000Z','c3','C','Pomme; "golden"')
  ];
  const margins = resaleMargins(entries);

  assert.equal(filterEntries(entries, {query:'elan'}).length, 2);
  assert.equal(filterEntries(entries, {query:'pomme golden'}).length, 1);
  assert.equal(filterEntries(entries, {rarity:'L'}).map(e => e.id).join(), 'b2');
  assert.equal(filterEntries(entries, {kind:'sell'}).map(e => e.id).join(), 's1,s2');
  assert.equal(filterEntries(entries, {kind:'resale'}, margins).map(e => e.id).join(), 's1');
  assert.equal(filterEntries(entries, {since:Date.parse('2026-10-04T00:00:00Z')}).map(e => e.id).join(), 'b2,s2');

  assert.equal(sortEntries(entries, 'price-desc', margins).map(e => e.id).join(), 'b2,s1,b1,s2');
  assert.equal(sortEntries(entries, 'date-asc', margins).map(e => e.id).join(), 'b1,s1,b2,s2');
  assert.equal(sortEntries(entries, 'margin-desc', margins)[0].id, 's1');
  assert.equal(sortEntries(entries, 'margin-asc', margins)[0].id, 's1');

  const summary = summarize(entries, margins);
  assert.equal(`${summary.spent}:${summary.earned}:${summary.bought}:${summary.sold}`, '1100:280:2:2');
  assert.equal(`${summary.averageBuy}:${summary.averageSell}`, '550:140');
  assert.equal(`${summary.biggestBuy.id}:${summary.biggestSell.id}`, 'b2:s1');
  assert.equal(`${summary.resold}:${summary.resaleMargin}`, '1:150');
  assert.equal(summary.byRarity.map(r => `${r.rarity}:${r.bought}/${r.spent}:${r.sold}/${r.earned}`).join(), 'L:1/1000:0/0,R:1/100:1/250,C:0/0:1/30');

  const deals = new Map([['buy:b1', {average:125, gap:-0.2, then:{average:125}, now:90}]]);
  const csv = toCsv(sortEntries(entries, 'date-asc', margins), margins, deals);
  const lines = csv.slice(1).split('\r\n');
  assert.equal(csv[0], '﻿');
  assert.equal(lines[0], 'Date;Type;Rareté;Carte;Montant (W);Plus-value (W);Prix moyen du moment (W);Prix moyen actuel (W);Écart avec la moyenne (%);Enchère');
  assert.equal(lines[1], '2026-10-01T10:00:00.000Z;Achat;R;Élan;-100;;125;90;-20;b1');
  assert.equal(lines[2], '2026-10-03T10:00:00.000Z;Vente;R;Élan;250;150;;;;s1');
  assert.equal(lines[3], "2026-10-04T10:00:00.000Z;Achat;L;'=SOMME(A1);-1000;;;;;b2");
  assert.equal(lines[4], '2026-10-05T10:00:00.000Z;Vente;C;"Pomme; ""golden""";30;;;;;s2');
});

test('le prix moyen du moment vient de la semaine de la transaction, pas du prix actuel', () => {
  const {averageAt, compareDeal} = ledgerApi();
  const weeks = [['2026-11-30',1019,5],['2026-12-07',1232,3],['2026-12-14',745,8],['2026-12-21',771,1]];
  const at = (iso) => averageAt(weeks, iso)?.week;
  assert.equal(at('2026-12-07T00:00:00.000Z'), '2026-12-07');
  assert.equal(at('2026-12-13T23:59:59.000Z'), '2026-12-07');
  assert.equal(at('2026-12-14T00:00:00.000Z'), '2026-12-14');
  // Seule vente de sa semaine (la transaction elle-même) : la semaine d'avant sert de repère.
  assert.equal(at('2026-12-22T10:00:00.000Z'), '2026-12-14');
  // Semaine sans vente connue : la dernière qui en avait ; avant le premier relevé, rien.
  assert.equal(at('2026-12-30T10:00:00.000Z'), '2026-12-21');
  assert.equal(at('2026-11-01T10:00:00.000Z'), undefined);
  assert.equal(averageAt([['2026-12-21',771,1]], '2026-12-22T10:00:00.000Z').count, 1);
  assert.equal(averageAt(undefined, '2026-12-22T10:00:00.000Z'), null);

  const bought = ledgerEntry('b1','buy',1000,'2026-12-10T10:00:00.000Z','c1','L');
  // Bonne affaire ce jour-là (1 232), même si la carte vaut moins aujourd'hui.
  const deal = compareDeal(bought, {weekly:{L:weeks}, sales:{L:{recent:17}}}, 771);
  assert.equal(`${deal.verdict}:${deal.average}:${deal.now}:${deal.gain}:${deal.thin}`, 'good:1232:771:232:false');
  // Sans historique : comparé au prix actuel, en le disant (then absent).
  const current = compareDeal(bought, {sales:{L:{recent:1}}}, 771);
  assert.equal(`${current.verdict}:${current.average}:${current.then}:${current.thin}`, 'bad:771:null:true');
  assert.equal(compareDeal(bought, {}, null), null);
});

test('chaque achat ou vente est comparé au prix moyen : bonne affaire, mauvaise ou prix du marché', () => {
  const {dealOf, summarizeDeals, filterEntries, sortEntries, entryKey} = ledgerApi();
  const entries = [
    ledgerEntry('b1','buy',75,'2026-10-01T10:00:00.000Z'),    // 25 % sous la moyenne de 100
    ledgerEntry('b2','buy',130,'2026-10-02T10:00:00.000Z'),   // 30 % au-dessus
    ledgerEntry('b3','buy',95,'2026-10-03T10:00:00.000Z'),    // 5 % sous : prix du marché
    ledgerEntry('s1','sell',150,'2026-10-04T10:00:00.000Z'),  // vendu 50 % au-dessus
    ledgerEntry('s2','sell',60,'2026-10-05T10:00:00.000Z'),   // vendu 40 % sous
    ledgerEntry('s3','sell',60,'2026-10-06T10:00:00.000Z')    // pas de moyenne connue
  ];
  const deals = new Map();
  for (const entry of entries.slice(0, 5)) deals.set(entryKey(entry), dealOf(entry, 100));
  const verdict = id => deals.get(entryKey(entries.find(e => e.id === id)))?.verdict;
  assert.equal(['b1','b2','b3','s1','s2'].map(verdict).join(), 'good,bad,fair,good,bad');
  assert.equal(dealOf(entries[0], 0), null);
  assert.equal(dealOf(entries[0], Number.NaN), null);

  const summary = summarizeDeals(entries, deals);
  // Gains : +25 (b1), -30 (b2), +5 (b3), +50 (s1), -40 (s2).
  assert.equal(`${summary.compared}:${summary.gain}:${summary.good}:${summary.bad}`, '5:10:2:2');
  assert.equal(Math.round(summary.buyGap * 1000), Math.round(((-0.25 + 0.3 - 0.05) / 3) * 1000));
  assert.equal(summary.sellGap, (0.5 - 0.4) / 2);

  assert.equal(filterEntries(entries, {kind:'good', deals}).map(e => e.id).join(), 'b1,s1');
  assert.equal(filterEntries(entries, {kind:'bad', deals}).map(e => e.id).join(), 'b2,s2');
  assert.equal(sortEntries(entries, 'deal-desc', new Map(), deals).map(e => e.id).join(), 's1,b1,b3,b2,s2,s3');
  assert.equal(sortEntries(entries, 'deal-asc', new Map(), deals).map(e => e.id).join(), 's2,b2,b3,b1,s1,s3');
});

test('le solde WikiBidous relevé dans l’en-tête donne l’évolution sur la période', () => {
  const {addBalance, parseBalance, balanceChange} = ledgerApi();
  assert.equal(parseBalance('1 234'), 1234);
  assert.equal(parseBalance(' 1 234 '), 1234);
  assert.equal(parseBalance('229'), 229);
  assert.equal(parseBalance(''), null);
  assert.equal(parseBalance(undefined), null);
  assert.equal(parseBalance('1,2 K'), null);
  assert.equal(parseBalance('0'), null);

  let ledger = addBalance(undefined, 100, Date.parse('2026-10-01T10:00:00Z'));
  ledger = addBalance(ledger, 100, Date.parse('2026-10-02T10:00:00Z'));
  ledger = addBalance(ledger, 250, Date.parse('2026-10-03T10:00:00Z'));
  ledger = addBalance(ledger, -5, Date.parse('2026-10-04T10:00:00Z'));
  ledger = addBalance(ledger, 180, Date.parse('2026-10-05T10:00:00Z'));
  assert.equal(ledger.balances.map(p => p.balance).join(), '100,250,180');

  const all = balanceChange(ledger.balances);
  assert.equal(`${all.current}:${all.change}`, '180:80');
  const recent = balanceChange(ledger.balances, Date.parse('2026-10-04T00:00:00Z'));
  assert.equal(`${recent.change}:${recent.partial}`, '-70:false');
  const tooOld = balanceChange(ledger.balances, Date.parse('2026-09-01T00:00:00Z'));
  assert.equal(`${tooOld.change}:${tooOld.partial}:${tooOld.from}`, '80:true:2026-10-01T10:00:00.000Z');
  assert.equal(balanceChange([]), null);
});

test('le journal du navigateur et la sauvegarde de l’extension se complètent sans rien perdre', () => {
  const {unionLedgers, mergeLedger} = ledgerApi();
  const {mergeLedgerBackup} = require('../bootstrap.js');
  const browserCopy = mergeLedger(undefined, {entries:[ledgerEntry('b1','buy',100,'2026-10-01T10:00:00Z')]}, 5000);
  const backup = mergeLedger(undefined, {entries:[ledgerEntry('s1','sell',250,'2026-10-02T10:00:00Z')]}, 3000);

  const union = unionLedgers(browserCopy, backup);
  assert.equal(Object.keys(union.entries).sort().join(), 'buy:b1,sell:s1');
  assert.equal(union.firstSeenAt, 3000);
  assert.equal(Object.keys(unionLedgers(undefined, backup).entries).join(), 'sell:s1');

  // La sauvegarde ne rétrécit jamais : une copie vide ou invalide n'efface rien.
  const saved = mergeLedgerBackup(backup, browserCopy);
  assert.equal(Object.keys(saved.entries).sort().join(), 'buy:b1,sell:s1');
  assert.equal(mergeLedgerBackup(saved, {entries:{}}).entries['sell:s1'].price, 250);
  assert.equal(mergeLedgerBackup(saved, null), saved);
  assert.equal(mergeLedgerBackup(saved, 'n importe quoi'), saved);
  assert.equal(mergeLedgerBackup(null, null), null);

  // Un script de la page ne peut ni réécrire un prix sauvegardé, ni glisser des lignes invalides,
  // ni chasser l'historique du solde avec des dates dans le futur.
  const now = Date.parse('2026-12-07T12:00:00Z');
  const withBalance = mergeLedgerBackup(saved, {...saved, balances:[{at:'2026-12-01T10:00:00Z', balance:500}]}, now);
  const spoofed = mergeLedgerBackup(withBalance, {
    entries:{'sell:s1':{...saved.entries['sell:s1'], price:1}, junk:{id:'j', kind:'buy', price:'abc', at:'x'}, legacy:{id:'z', kind:'sell', price:7, at:'2026-12-02T10:00:00Z'}},
    balances:[{at:'9999-01-01T00:00:00Z', balance:1}, {at:'zzz', balance:2}]
  }, now);
  assert.equal(spoofed.entries['sell:s1'].price, 250);
  assert.equal(Object.keys(spoofed.entries).sort().join(), 'buy:b1,sell:s1,sell:z');
  assert.equal(spoofed.balances.map(p => `${p.at}:${p.balance}`).join(), '2026-12-01T10:00:00.000Z:500');
});

test('une mise à jour du journal lit et écrit d’un coup, et une erreur l’annule', async () => {
  const { data, indexedDB } = fakeIndexedDB();
  const {core} = priceHarness({ indexedDB });
  assert.equal((await core.updateStored('wm_test_key', (current) => ({v:(current?.v || 0) + 1}))).v, 1);
  assert.equal((await core.updateStored('wm_test_key', (current) => ({v:(current?.v || 0) + 1}))).v, 2);
  await assert.rejects(core.updateStored('wm_test_key', () => { throw new Error('boom'); }));
  assert.equal(data.get('wm_test_key').v, 2);
  assert.equal((await core.readStored('wm_test_key')).v, 2);
});

test('une page de collection du site met à jour les étiquettes et le favori mémorisés', async () => {
  const h = priceHarness();
  const {core} = h;
  await core.collectionReady;
  const info = {id:'t1', name:'Info', color:'#eb8837'}, old = {id:'t0', name:'Ancienne', color:null};
  core.storageSet({[core.ALL_COLLECTION_KEY]:{fetchedAt:123, complete:true, cards:[
    {...card, id:'vie', ownedCardIds:['o1'], tags:[old], starred:false},
    {...card, id:'double', ownedCardIds:['o2','o3'], tags:[old], starred:true},
    {...card, id:'autre', ownedCardIds:['o4'], tags:[old]}
  ]}});

  h.send('wm-average-collection', {cards:[
    {...card, id:'vie', ownedCardIds:['o1'], tags:[info], starred:true},
    {...card, id:'double', ownedCardIds:['o2'], tags:[info], starred:false}
  ]});
  await flush();

  const byId = new Map(core.readCollection().cards.map(c => [c.id, c]));
  assert.equal(byId.get('vie').tags.map(t => t.name).join(), 'Info');
  assert.equal(byId.get('vie').starred, true);
  assert.equal(byId.get('double').tags.map(t => t.name).join(), 'Ancienne,Info');
  assert.equal(byId.get('double').starred, true);
  assert.equal(byId.get('autre').tags.map(t => t.name).join(), 'Ancienne');
  assert.equal(core.readCollection().fetchedAt, 123);
});

test('les pages de la liste de souhaits du site sont relayées, avec le total seulement sans filtre', () => {
  const h = harness(['bridge/core.js']);
  h.window.fetch = async () => response({});
  const core = h.window.__wmBridgeFeatures.bridgeCore.create();
  const events = [];
  h.window.addEventListener('wm-average-wishlist-page', e => events.push(e.detail));

  assert.equal(core.isWishlistCardsApi('/api/cards?page=0&sort=rarity&wishlist=1'), true);
  assert.equal(core.isWishlistCardsApi('/api/cards?page=0&sort=rarity'), false);
  assert.equal(core.isWishlistCardsApi('https://ailleurs.example/api/cards?wishlist=1'), false);

  const json = {cards:[{id:'a', wikipedia_title:'A'}], total:273, ownedCardIds:['a'], friendOwners:{a:[{username:'MrJaune', rarities:['UR']}]}};
  core.emitWishlistPage('/api/cards?page=0&sort=rarity&wishlist=1', json);
  core.emitWishlistPage('/api/cards?page=0&sort=rarity&wishlist=1&q=chat', json);
  core.emitWishlistPage('/api/cards?page=0&sort=rarity&wishlist=1', {error:'x'});
  assert.equal(events.length, 2);
  assert.equal(`${events[0].total}:${events[1].total}`, '273:null');
  assert.equal(events[0].friendOwners.a[0].username, 'MrJaune');
});

test('la famille Liste de souhaits se complète au passage et se remplace sur « Actualiser »', () => {
  const {mapWishlistPage, mergeWishlist} = harness(['features/theme-tracker.js']).window.__wmAverageFeatures.themeTracker;
  const raw = (id, title) => ({id, wikipedia_title:title, rarity:'UR', image_url:`https://x.test/${id}.png`, atk:'12', def:null});
  const page = mapWishlistPage({
    cards:[raw('b','Bravo'), raw('a','Alpha'), {id:'x'}],
    ownedCardIds:['a'],
    friendOwners:{b:[{username:'MrJaune', rarities:['UR','SR']}, {username:''}, {rarities:['C']}]}
  }, 1000);
  assert.equal(page.length, 2);
  const [bravo, alpha] = page;
  assert.equal(`${alpha.owned}:${alpha.ownedCount}:${bravo.owned}`, 'true:1:false');
  assert.equal(`${bravo.atk}:${bravo.def}:${bravo.imageUrl}`, '12:null:https://x.test/b.png');
  assert.equal(bravo.friends.map(f => `${f.username}:${f.rarities.join('/')}`).join(), 'MrJaune:UR/SR');

  let saved = mergeWishlist(undefined, page, {total:3, now:2000});
  assert.equal(saved.cards.map(c => c.title).join(), 'Alpha,Bravo');
  assert.equal(`${saved.total}:${saved.refreshedAt}:${saved.ownershipUpdatedAt}`, '3:0:2000');

  // Page filtrée vue au passage : une carte de plus, le total connu ne bouge pas.
  saved = mergeWishlist(saved, mapWishlistPage({cards:[raw('c','Charlie')]}), {total:null, now:3000});
  assert.equal(saved.cards.map(c => c.title).join(), 'Alpha,Bravo,Charlie');
  assert.equal(saved.total, 3);

  // « Actualiser » : Bravo a été retiré de la liste de souhaits sur le site.
  saved = mergeWishlist(saved, mapWishlistPage({cards:[raw('a','Alpha'), raw('c','Charlie')]}), {total:2, replace:true, now:4000});
  assert.equal(saved.cards.map(c => c.title).join(), 'Alpha,Charlie');
  assert.equal(`${saved.total}:${saved.refreshedAt}`, '2:4000');
});

test('la valeur d’une famille compte les exemplaires possédés et le coût des manquantes au prix connu', () => {
  const h = harness(['features/theme-tracker.js']);
  const cacheMemory = new Map([
    ['a', {ok:true, averages:{R:100}}],
    ['b', {ok:true, averages:{UR:40, R:999}}],
    ['c', {ok:false, averages:{}}]
  ]);
  const tracker = h.window.__wmAverageFeatures.themeTracker.create({
    core:{readLocalValue() {}, writeLocalValue() { return true; }, registerCards() {}, cacheMemory, reportError() {}},
    settings:{isEnabled:() => false},
    priceUi:{
      hydrateCacheForCards() {},
      chooseAverage:(entry, el, rarity) => (entry.ok && Number.isFinite(entry.averages[rarity]) ? entry.averages[rarity] : null),
      formatAverage:String
    }
  });
  const value = tracker.familyValue({cards:[
    {id:'a', rarity:'R', owned:true, ownedCount:3},
    {id:'b', rarity:'UR', owned:false},
    {id:'c', rarity:'C', owned:false},
    {id:'d', rarity:'C', owned:true}
  ]});
  assert.equal(`${value.owned}:${value.missing}:${value.missingPriced}:${value.unpriced}:${value.noSales}`, '300:40:1:2:0');
  // Prix chargé, mais aucune vente dans la rareté de la carte : ni à charger, ni à compter.
  cacheMemory.set('d', {ok:true, averages:{R:5}});
  const again = tracker.familyValue({cards:[{id:'d', rarity:'C', owned:true}]});
  assert.equal(`${again.unpriced}:${again.noSales}:${again.owned}`, '0:1:0');
});

test('la recherche de toutes les manquantes ne déclare « aucune annonce » qu’après une recherche complète', async () => {
  // Marché factice qui suit les règles observées sur le site : sous-chaîne sans accents du titre
  // puis de la catégorie, 50 annonces par page, hasMore.
  const fold = s => String(s).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const listing = (id, cardId, title, category) => ({id, card_id:cardId, status:'active', card:{wikipedia_title:title}, doc:fold(`${title} ${category}`)});
  const listings = [];
  for (let i = 0; i < 300; i += 1) listings.push(listing(`x${i}`, `other${i}`, `Film ${i}`, 'film'));
  listings.splice(10, 0, listing('l-fargo', 'f', 'Fargo', 'film américain'));
  listings.splice(250, 0, listing('l-star', 's', 'Star Wars', 'saga de films'));
  listings.push(listing('l-oxt', 'o', 'OXT', 'cryptomonnaie'));
  const queries = [];
  const fetch = async (url) => {
    const parsed = new URL(url, 'https://www.wiki-masters.com');
    const q = fold(parsed.searchParams.get('q')), page = Number(parsed.searchParams.get('page'));
    queries.push(`${q}#${page}`);
    const hits = listings.filter(l => l.doc.includes(q));
    const auctions = hits.slice((page - 1) * 50, page * 50);
    return { ok:true, json: async () => ({ auctions, hasMore: page * 50 < hits.length }) };
  };
  const h = harness(['features/theme-tracker.js'], { fetch, document:{ getElementById:() => null } });
  const tracker = h.window.__wmAverageFeatures.themeTracker.create({
    core:{readLocalValue() {}, writeLocalValue() { return true; }, registerCards() {}, cacheMemory:new Map(), reportError() {}},
    settings:{isEnabled:() => true}, priceUi:{}
  });
  const family = {id:'fam', cards:[
    {id:'s', title:'Star Wars', category:'saga de films', owned:false},
    {id:'f', title:'Fargo', category:'film américain', owned:false},
    {id:'o', title:'OXT', category:'cryptomonnaie', owned:false},
    {id:'p', title:'Paris', category:'capitale de la France', owned:false},
    {id:'mine', title:'Film possédé', category:'film', owned:true}
  ]};

  let done = false;
  tracker.searchAllMissingMarketplace(family).then(() => { done = true; });
  for (let i = 0; i < 40 && !done; i += 1) { await flush(); await h.advance(2000); }
  assert.equal(done, true);

  const state = id => tracker.marketCardState(id);
  // « film » couvre Star Wars et Fargo mais donne plus d'une page : avec seulement deux cartes à vérifier,
  // il n'a droit qu'à une page. Il ne prouve rien pour Star Wars, retrouvée ensuite par son titre
  // au lieu d'être déclarée sans annonce.
  assert.equal(queries.filter(q => q.startsWith('film#')).length, 1);
  assert.equal(state('s').listings.map(l => l.id).join(), 'l-star');
  assert.equal(state('f').listings.map(l => l.id).join(), 'l-fargo');
  assert.equal(state('o').listings.map(l => l.id).join(), 'l-oxt');
  assert.equal(state('p').listings.length, 0);
  assert.ok(state('p').searchedAt > 0);
  assert.equal(state('mine').searchedAt, 0);
});

test('une carte achetée au Marché et encore possédée entre dans la collection mémorisée', async () => {
  const bridge = harness(['bridge/core.js']);
  bridge.window.fetch = async () => response({});
  const bridgeCore = bridge.window.__wmBridgeFeatures.bridgeCore.create();
  const details = [];
  bridge.window.addEventListener('wm-average-ownership', e => details.push(e.detail));
  const auction = (id, cardId, owned, title) => ({id, card_id:cardId, owned, status:'settled_sold', snapshot_rarity:'SR', card:{wikipedia_title:title, image_url:`https://x.test/${cardId}.gif`, rarity:'C'}});
  bridgeCore.emitOwnership({mine:true, won:[auction('a1','new',true,'Nouvelle'), auction('a2','resold',false,'Revendue'), auction('a3','old',true,'Ancienne')], history:[], selling:[]});
  assert.equal(details[0].bought.map(c => `${c.id}:${c.title}:${c.rarity}:${c.imageUrl}`).join(),
    'new:Nouvelle:SR:https://x.test/new.gif,old:Ancienne:SR:https://x.test/old.gif');

  const h = priceHarness();
  const {core} = h;
  await core.collectionReady;
  core.storageSet({[core.ALL_COLLECTION_KEY]:{fetchedAt:123, complete:true, cards:[
    {...card, id:'old', title:'Ancienne', ownedCardId:'o1', ownedCardIds:['o1'], count:2, tags:[], starred:true},
    {...card, id:'resold', title:'Revendue', ownedCardId:'o2', ownedCardIds:['o2'], count:1, tags:[], starred:false}
  ]}});
  h.send('wm-average-ownership', details[0]);
  await flush();

  const byId = new Map(core.readCollection().cards.map(c => [c.id, c]));
  assert.equal([...byId.keys()].sort().join(), 'new,old');
  assert.equal(`${byId.get('new').title}:${byId.get('new').rarity}:${byId.get('new').ownedCardIds.length}:${byId.get('new').count}`, 'Nouvelle:SR:0:1');
  assert.equal(core.isGifImage(byId.get('new').imageUrl), true);
  assert.equal(`${byId.get('old').count}:${byId.get('old').starred}`, '2:true');
  assert.equal(core.readCollection().fetchedAt, 123);
});

test('une carte obtenue depuis le chargement complet entre dans la collection mémorisée quand le site l’affiche', async () => {
  const h = priceHarness();
  const {core} = h;
  await core.collectionReady;
  const gif = 'https://upload.wikimedia.org/wikipedia/commons/4/46/Comb_sort_demo.gif?utm_source=fr.wikipedia.org';
  core.storageSet({[core.ALL_COLLECTION_KEY]:{fetchedAt:123, complete:true, cards:[
    {...card, id:'old', ownedCardId:'o1', ownedCardIds:['o1'], count:1, imageUrl:'https://x.test/a.png', tags:[], starred:false},
    {...card, id:'pair', ownedCardId:'o2', ownedCardIds:['o2'], count:1, imageUrl:'https://x.test/b.png', tags:[], starred:false},
    {...card, id:'untouched', ownedCardId:'o9', ownedCardIds:['o9'], count:1, imageUrl:null, tags:[], starred:false}
  ]}});

  h.send('wm-average-collection', {cards:[
    {...card, id:'peigne', title:'Tri à peigne', ownedCardId:'n1', ownedCardIds:['n1'], count:1, imageUrl:gif, tags:[], starred:false, wikipediaUrl:'https://fr.wikipedia.org/wiki/Tri_%C3%A0_peigne'},
    {...card, id:'old', ownedCardId:'o1', ownedCardIds:['o1'], count:1, imageUrl:gif, tags:[], starred:false},
    {...card, id:'pair', ownedCardId:'o3', ownedCardIds:['o3'], count:1, imageUrl:'https://x.test/b.png', tags:[], starred:false}
  ]});
  await flush();

  const stored = core.readCollection();
  const byId = new Map(stored.cards.map(c => [c.id, c]));
  assert.equal(stored.cards.length, 4);
  assert.equal(stored.fetchedAt, 123);
  assert.equal(byId.get('peigne').title, 'Tri à peigne');
  assert.equal(core.isGifImage(byId.get('peigne').imageUrl), true);
  assert.equal('wikipediaUrl' in byId.get('peigne'), false);
  assert.equal(byId.get('old').imageUrl, gif);
  assert.equal(byId.get('pair').ownedCardIds.join(), 'o2,o3');
  assert.equal(byId.get('pair').count, 2);
  assert.equal(byId.get('untouched').ownedCardIds.join(), 'o9');
});

test('une moyenne de 0 n’est pas traitée comme une carte bon marché', () => {
  const h = loaderHarness();
  h.loader.loadCacheForCards([{...card,id:'r0',rarity:'R'}], {manual:true});
  h.requests.forEach(request => h.send('wm-average-response',{...request,ok:true,averages:{R:0}}));

  const now = Date.parse('2026-10-05T12:00:00Z');
  assert.equal(h.loader.isFresh(h.core.cacheMemory.get('r0'), now + 25 * 60 * 60 * 1000),false);
});

test('une carte vue au Marketplace ou en enchère ne garde ni rareté ni compte si elle est possédée', () => {
  const h = priceHarness();
  h.core.registerCards([{id:'a', title:'A', rarity:'C', ownedCardId:'o1', ownedCardIds:['o1','o2'], count:2}]);

  const unowned = h.core.preserveOwnedMeta({id:'b', title:'B', rarity:'UR', imageUrl:'https://x/b.webp'});
  assert.equal(unowned.rarity,'UR');
  assert.equal(unowned.count,1);

  const owned = h.core.preserveOwnedMeta({id:'a', title:'A', rarity:'UR', imageUrl:'https://x/a-foil.webp'});
  assert.equal(owned.rarity,'C');
  assert.equal(owned.imageUrl,null);
  assert.equal(owned.count,2);
});

test('une image introuvable à cause d’une erreur réseau n’est pas mémorisée comme absente', async () => {
  const store = new Map();
  let failing = true;
  const h = harness(['features/image-resolver.js'], {
    URLSearchParams,
    fetch: async () => {
      if (failing) throw new Error('HTTP 429');
      return new Response(JSON.stringify({search:[], query:{pages:{}}}), {status:200});
    }
  });
  const resolver = h.window.__wmAverageFeatures.imageResolver.create({
    normalizeTitle: value => String(value || '').trim(),
    readLocalValue: key => store.get(key), writeLocalValue: (key, value) => store.set(key, value),
    MISSING_IMAGE_CACHE_PREFIX: 'img_', MISSING_IMAGE_FOUND_TTL: 1e9, MISSING_IMAGE_MISS_TTL: 1e9
  });

  const failed = await resolver.resolveMissingImage('Chat');
  assert.equal(failed.error,true);
  assert.equal(store.size,0);

  failing = false;
  const missing = await resolver.resolveMissingImage('Chat');
  assert.equal(missing.found,false);
  assert.equal(store.size,1);
});

test('une illustration est un GIF seulement si l’adresse finit par .gif', () => {
  const {core} = priceHarness();
  assert.equal(core.isGifImage('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Chat.gif/330px-Chat.gif'),true);
  assert.equal(core.isGifImage('https://cdn.example.com/cards/a.GIF?v=2'),true);
  assert.equal(core.isGifImage('https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Chat.gif/330px-Chat.gif.png'),false);
  assert.equal(core.isGifImage('https://cdn.example.com/cards/a.webp'),false);
  assert.equal(core.isGifImage('data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP'),false);
  assert.equal(core.isGifImage(null),false);
});

test('la liste du Marketplace n’est traitée que sur la page Marketplace, pas masquée par Mes enchères', () => {
  const elsewhere = priceHarness({location:{origin:'https://www.wiki-masters.com', pathname:'/pulls'}});
  elsewhere.send('wm-average-marketplace-list', {auctions:[{id:'l1', price:10, card:{id:'a', title:'A', rarity:'C'}}]});
  assert.equal(elsewhere.core.cardMetaById.has('a'), false);

  const h = priceHarness({location:{origin:'https://www.wiki-masters.com', pathname:'/marketplace'}});
  h.send('wm-average-marketplace-list', {auctions:[{id:'l1', price:10, card:{id:'a', title:'A', rarity:'C'}}]});
  assert.equal(h.core.cardMetaById.has('a'), true);

  h.runtime.myBids = {isBidsPage:() => true};
  h.send('wm-average-marketplace-list', {auctions:[{id:'l2', price:10, card:{id:'b', title:'B', rarity:'C'}}]});
  assert.equal(h.core.cardMetaById.has('b'), false);
});

test('une carte sans titre en page 0 ne crée pas de page hors bornes', async () => {
  const h = collectionHarness(({stats,page}) => response(stats ? {} : {
    total:6, collection: page === 0 ? [entry('a'),entry('b'),untitled] : [entry('c'),entry('d'),entry('e')]
  }));
  const run = h.collection.fetchAllCollection('r',[]);
  await settle(h,run);
  assert.deepEqual(h.pages,[0,1]);
  assert.equal(h.results[0].ok,true);
  assert.equal(h.results[0].complete,true);
  assert.equal(h.results[0].cards.length,5);
});

test('avec la rareté C cochée, les stats de rareté ne raccourcissent pas le chargement', async () => {
  const h = collectionHarness(({stats,page}) => response(stats ? {rarityCounts:{C:1}} : {
    total:6, collection: page === 0 ? [entry('a'),entry('b'),entry('c')] : [entry('d'),entry('e'),entry('f')]
  }));
  const run = h.collection.fetchAllCollection('r',['C']);
  await settle(h,run);
  assert.deepEqual(h.pages,[0,1]);
  assert.equal(h.results[0].complete,true);
});

test('un quota plein libère les prix en échec et les images expirées, garde les prix valides', () => {
  const store = new Map([
    ['wm_avg_v4_bad', JSON.stringify({ok:false,fetchedAt:1,averages:{}})],
    ['wm_avg_v4_good', JSON.stringify({ok:true,fetchedAt:Date.parse('2026-10-05T12:00:00Z'),averages:{}})],
    ['wm_missing_img_v2_old', JSON.stringify({found:false,fetchedAt:1})]
  ]);
  const localStorage = {
    get length() { return store.size; },
    key: index => [...store.keys()][index] ?? null,
    getItem: key => store.has(key) ? store.get(key) : null,
    removeItem: key => store.delete(key),
    setItem(key, value) {
      if (!store.has(key) && store.size >= 3) throw new Error('QuotaExceededError');
      store.set(key, value);
    }
  };
  const h = priceHarness({ localStorage });

  assert.equal(h.core.writeLocalValue('wm_new', {a:1}), true);
  assert.deepEqual([...store.keys()].sort(), ['wm_avg_v4_good','wm_new']);
});

test('vider le cache efface le recalculable et garde réglages, familles et statistiques', () => {
  const keep = ['wm_feature_settings_v1','wm_families_v1','wm_pull_stats_v1','wm_auto_open_min_minutes_v1','wm_my_bids_sound_v1','autre_cle_du_site'];
  const clear = ['wm_avg_v4_a','wm_avg_v3_old','wm_missing_img_v2_x','wm_all_collection_v1','wm_price_pace_v1','wm_price_block_until_v1','wm_bulk_rarity_last_load_v1','wm_avg_cache_cleanup_v1'];
  const store = new Map([...keep, ...clear].map(key => [key, JSON.stringify({key})]));
  const localStorage = {
    get length() { return store.size; },
    key: index => [...store.keys()][index] ?? null,
    getItem: key => store.has(key) ? store.get(key) : null,
    removeItem: key => store.delete(key),
    setItem: (key, value) => store.set(key, value)
  };
  const h = priceHarness({ localStorage });
  h.core.cacheMemory.set('a',{ok:true});

  const result = h.core.clearCaches();
  assert.equal(result.removed,clear.length);
  assert.deepEqual([...store.keys()].sort(), [...keep].sort());
  assert.equal(h.core.cacheMemory.size,0);
});

function memoryStorage(entries = []) {
  const store = new Map(entries);
  return { store, localStorage: {
    get length() { return store.size; },
    key: index => [...store.keys()][index] ?? null,
    getItem: key => store.has(key) ? store.get(key) : null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key)
  }};
}
const img = name => `https://cdn.example.com/storage/v1/object/public/cards/${name}.webp`;
const fullCards = [
  {id:'a', ownedCardId:'o1', ownedCardIds:['o1'], title:'A', rarity:'C', imageUrl:img('a'), count:1, starred:false, tags:[]},
  {id:'b', ownedCardId:'o3', ownedCardIds:['o2','o3'], title:'B', rarity:'R', imageUrl:img('b'), count:2, starred:true, tags:[{id:'t',name:'T',color:null}]},
  {id:'c', ownedCardId:null, ownedCardIds:['o4'], title:'C', rarity:'SR', imageUrl:'https://autre.example.org/c.png', count:1, starred:false, tags:[]},
  {id:'d', ownedCardId:null, ownedCardIds:[], title:'D', rarity:'UR', imageUrl:null, count:3, starred:false, tags:[]}
];

// L'ordre des clés d'une carte peut changer après compactage : seul le contenu compte.
const sameCards = (actual, expected) => assert.equal(
  JSON.stringify(actual.map(card => Object.fromEntries(Object.entries(card).sort()))),
  JSON.stringify(expected.map(card => Object.fromEntries(Object.entries(card).sort())))
);

const IDBKeyRange = { bound: (lower, upper) => ({ includes: key => key >= lower && key <= upper }) };

// Juste ce que core.js utilise d'IndexedDB : open, transaction (abort compris), get, getAll, put, delete.
function fakeIndexedDB(entries = []) {
  const data = new Map(entries);
  const later = fn => Promise.resolve().then(fn);
  const db = { transaction() {
    const tx = { aborted:false, abort() { tx.aborted = true; tx.error = new Error('aborted'); later(() => tx.onabort?.()); } };
    const done = request => {
      request.transaction = tx;
      later(() => { request.onsuccess?.(); later(() => { if (!tx.aborted) tx.oncomplete(); }); });
      return request;
    };
    const inRange = range => [...data.keys()].filter(key => range.includes(key)).sort();
    tx.objectStore = () => ({
      getAll: range => done({ result: inRange(range).map(key => structuredClone(data.get(key))) }),
      getAllKeys: range => done({ result: inRange(range) }),
      get: key => done({ result: structuredClone(data.get(key)) }),
      put: (value, key) => done(data.set(key, structuredClone(value)) && {}),
      delete: key => done((key?.includes && typeof key !== 'string' ? inRange(key).forEach(k => data.delete(k)) : data.delete(key)) || {})
    });
    return tx;
  }};
  return { data, indexedDB: { open() { const request = { result: db }; later(() => request.onsuccess()); return request; } } };
}

test('la collection est enregistrée dans IndexedDB, plus dans localStorage, et relue au rechargement', async () => {
  const { store, localStorage } = memoryStorage();
  const { data, indexedDB } = fakeIndexedDB();
  const h = priceHarness({ localStorage, indexedDB });
  const key = h.core.ALL_COLLECTION_KEY;
  h.core.storageSet({[key]:{fetchedAt:1, complete:true, cards:fullCards}});
  await flush();

  assert.equal(store.has(key), false);
  sameCards(data.get(key).cards, fullCards);

  const reloaded = priceHarness({ localStorage, indexedDB });
  await reloaded.core.collectionReady;
  const read = reloaded.core.storageGet(key)[key];
  assert.equal(read.fetchedAt, 1);
  assert.equal(read.complete, true);
  sameCards(read.cards, fullCards);
});

test('modifier la collection lue ne change pas la copie gardée tant qu’elle n’est pas réenregistrée', () => {
  const h = priceHarness();
  const key = h.core.ALL_COLLECTION_KEY;
  h.core.storageSet({[key]:{fetchedAt:1, cards:[{id:'a', count:1}]}});
  h.core.storageGet(key)[key].cards[0].count = 9;
  assert.equal(h.core.storageGet(key)[key].cards[0].count, 1);
});

test('une collection de localStorage, compacte ou non, passe dans IndexedDB au démarrage', async () => {
  const compact = {v:2, fetchedAt:1, complete:true, imagePrefix:img('').slice(0, -5), cards:[
    {id:'a', ownedCardIds:['o1'], title:'A', rarity:'C', img:'a.webp'},
    {id:'b', ownedCardId:'o3', ownedCardIds:['o2','o3'], title:'B', rarity:'R', img:'b.webp', count:2, starred:true, tags:[{id:'t',name:'T',color:null}]},
    {id:'c', ownedCardId:null, ownedCardIds:['o4'], title:'C', rarity:'SR', imageUrl:'https://autre.example.org/c.png'},
    {id:'d', title:'D', rarity:'UR', count:3}
  ]};
  for (const legacy of [{fetchedAt:1, complete:true, cards:fullCards}, compact]) {
    const { store, localStorage } = memoryStorage([['wm_all_collection_v1', JSON.stringify(legacy)]]);
    const { data, indexedDB } = fakeIndexedDB();
    const h = priceHarness({ localStorage, indexedDB });
    await h.core.collectionReady;

    assert.equal(store.has('wm_all_collection_v1'), false);
    sameCards(data.get('wm_all_collection_v1').cards, fullCards);
    sameCards(h.core.storageGet('wm_all_collection_v1').wm_all_collection_v1.cards, fullCards);
  }
});

test('sans IndexedDB, la collection reste utilisable et sa copie localStorage n’est pas effacée', async () => {
  const { store, localStorage } = memoryStorage([['wm_all_collection_v1', JSON.stringify({fetchedAt:1, cards:fullCards})]]);
  const h = priceHarness({ localStorage });
  await h.core.collectionReady;

  assert.equal(store.has('wm_all_collection_v1'), true);
  sameCards(h.core.storageGet('wm_all_collection_v1').wm_all_collection_v1.cards, fullCards);
});

test('les prix de localStorage passent dans IndexedDB sans en perdre, et sont relus au rechargement', async () => {
  const price = (average, fetchedAt = 1000) => ({ok:true, fetchedAt, averages:{C:average}});
  const { store, localStorage } = memoryStorage([
    ['wm_avg_v4_a', JSON.stringify(price(7))],
    ['wm_avg_v4_b', JSON.stringify(price(8, 500))],
    ['wm_avg_v4_ko', JSON.stringify({ok:false, fetchedAt:1000, averages:{}})],
    ['wm_families_v1', '[]']
  ]);
  // « b » est déjà dans IndexedDB avec un prix plus récent : il n'est pas remplacé.
  const { data, indexedDB } = fakeIndexedDB([['wm_avg_v4_b', price(9, 2000)]]);
  const h = priceHarness({ localStorage, indexedDB, IDBKeyRange });
  // Lisible tout de suite, avant même la fin de la copie.
  assert.equal(h.core.storageGet('wm_avg_v4_a').wm_avg_v4_a.averages.C, 7);
  await h.core.pricesReady;
  await flush();
  assert.deepEqual([...store.keys()], ['wm_families_v1']);
  assert.equal(data.get('wm_avg_v4_a').averages.C, 7);
  assert.equal(data.get('wm_avg_v4_b').averages.C, 9);

  h.core.storageSet({wm_avg_v4_c: price(3)});
  await flush();
  assert.equal(store.has('wm_avg_v4_c'), false);
  const reloaded = priceHarness({ localStorage, indexedDB, IDBKeyRange });
  await reloaded.core.pricesReady;
  assert.equal(['a','b','c'].map(id => reloaded.core.storageGet(`wm_avg_v4_${id}`)[`wm_avg_v4_${id}`].averages.C).join(), '7,9,3');

  await reloaded.core.clearCaches().done;
  assert.equal([...data.keys()].filter(key => key.startsWith('wm_avg_v4_')).length, 0);
  assert.equal(reloaded.core.storageGet('wm_avg_v4_a').wm_avg_v4_a, undefined);
});

test('sans IndexedDB, les prix restent dans localStorage', async () => {
  const { store, localStorage } = memoryStorage([['wm_avg_v4_a', JSON.stringify({ok:true, fetchedAt:1, averages:{C:7}})]]);
  const h = priceHarness({ localStorage });
  await h.core.pricesReady;
  h.core.storageSet({wm_avg_v4_b:{ok:true, fetchedAt:1, averages:{C:8}}});
  await flush();
  assert.deepEqual([...store.keys()].sort(), ['wm_avg_v4_a','wm_avg_v4_b']);
});

test('l’historique d’un prix garde les semaines que le site ne donne plus, et se lit aussi au passage', () => {
  const h = priceHarness();
  h.core.cacheMemory.set('a', {ok:true, fetchedAt:1, averages:{R:5}, weekly:{R:[['2026-01-05',5,2],['2026-09-28',6,1]]}});
  h.send('wm-average-prices-seen', {id:'a', ok:true, averages:{R:9}, sales:{R:{recent:4,last:'2026-10-05'}}, weekly:{R:[['2026-09-28',7,3],['2026-10-05',9,1]]}});
  const entry = h.core.cacheMemory.get('a');
  assert.equal(entry.averages.R, 9);
  assert.equal(JSON.stringify(entry.weekly.R), JSON.stringify([['2026-01-05',5,2],['2026-09-28',7,3],['2026-10-05',9,1]]));
});

test('vider le cache efface aussi la collection d’IndexedDB', async () => {
  const { localStorage } = memoryStorage();
  const { data, indexedDB } = fakeIndexedDB([['wm_all_collection_v1', {fetchedAt:1, cards:fullCards}]]);
  const h = priceHarness({ localStorage, indexedDB });
  await h.core.collectionReady;

  h.core.clearCaches();
  await flush();
  assert.equal(data.has('wm_all_collection_v1'), false);
  assert.equal(h.core.storageGet('wm_all_collection_v1').wm_all_collection_v1, undefined);
});

test('les cartes persistées perdent wikipediaUrl, jamais relue depuis ce cache', () => {
  const h = priceHarness();
  assert.equal(
    JSON.stringify(h.core.toStoredCard({id:'a', title:'A', wikipediaUrl:'https://fr.wikipedia.org/wiki/A', count:2})),
    JSON.stringify({id:'a', title:'A', count:2})
  );
});

test('une erreur tardive garde les pages déjà lues et les signale comme partielles', async () => {
  const h = collectionHarness(({stats,page}) => {
    if (stats) return response({});
    if (page === 2) return new Response('blocked',{status:403});
    return response({total:9, collection:[1,2,3].map(n => entry(`p${page}-${n}`))});
  });
  const run = h.collection.fetchAllCollection('r',[]);
  await settle(h,run);
  assert.equal(h.results[0].ok,true);
  assert.equal(h.results[0].complete,false);
  assert.match(h.results[0].partialError,/Collection page 2: HTTP 403/);
  assert.equal(h.results[0].cards.length,6);
  assert.deepEqual(h.pages,[0,1,2]);
});
