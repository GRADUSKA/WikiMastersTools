(() => {
  const registry = window.__wmAverageFeatures ||= {};

  registry.ranking = {
    create(runtime) {
      const {
        ALL_COLLECTION_KEY, cardMetaById, cacheMemory, cacheKey,
        storageGet, storageSet, collectionReady, pricesReady, readCollection, mergeTags,
        readLocalValue, writeLocalValue, RARITIES, isGifImage, reportError
      } = runtime.core;
      // Illustration du site uniquement : celle que tous les joueurs voient.
      const isGifCard = (card) => isGifImage(card.imageUrl);
      const SALE_SETTINGS_KEY = 'wm_ranking_sale_v1';
      // v2 : les cartes sans vente sur 30 jours ne comptent plus ; comparer avec l'ancien calcul fausserait l'écart.
      const COLLECTION_VALUE_KEY = 'wm_collection_value_v2';
      const { formatAverage, chooseAverage } = runtime.priceUi;
      const pendingMarketplaceListings = new Map();
      const pendingBridgeRequests = new Map();
      // Cases de prix affichées dans le classement ouvert, redessinées quand un prix arrive.
      const priceCells = new Map();
      // Appelé à chaque prix reçu tant qu'une fenêtre est ouverte, pour recalculer sa valeur.
      let openModalPrice = null;
      // En dessous, le prix repose sur trop peu de ventes pour classer la carte.
      const MIN_RECENT_SALES = 2;
      const EASY_SALES = 3;
      const TREND_MS = 28 * 24 * 60 * 60 * 1000;
      const VALUE_PAGE_SIZE = 100;
      const VALUE_STATES = [['all', 'Toutes les cartes'], ['easy', 'Faciles à vendre'], ['bought', 'Achetées sur le Marché'],
        ['unsold', 'Sans vente / 30 j'], ['unpriced', 'Sans prix']];
      const VALUE_SORTS = [['value-desc', 'Valeur décroissante'], ['value-asc', 'Valeur croissante'],
        ['price-desc', 'Prix décroissant'], ['price-asc', 'Prix croissant'],
        ['trend-desc', 'Plus fortes hausses'], ['trend-asc', 'Plus fortes baisses'],
        ['gain-desc', 'Meilleures plus-values'], ['gain-asc', 'Pires plus-values'],
        ['sales-desc', 'Plus vendues / 30 j'], ['count-desc', 'Plus d’exemplaires'],
        ['title', 'Nom (A → Z)'], ['age-asc', 'Prix les plus anciens']];
      const byTitle = new Intl.Collator('fr');

      const salesOf = (entry, rarity) => (entry?.ok && rarity && entry.sales?.[rarity]) || null;

      function salesLabel(sales) {
        const recent = Number(sales.recent) || 0;
        return recent ? `${recent} vente${recent > 1 ? 's' : ''} / 30 j` : 'aucune vente / 30 j';
      }

      function onPriceUpdated(id) {
        for (const paint of priceCells.get(id) || []) paint();
        openModalPrice?.(id);
      }

      // Requête au bridge résolue par l'événement de réponse portant le même requestId.
      function requestBridge(eventName, detail = {}, timeoutMs = 12000) {
        return new Promise((resolve) => {
          const requestId = `${eventName}:${Date.now()}:${Math.random().toString(36).slice(2)}`;

          const timeout = setTimeout(() => {
            const pending = pendingBridgeRequests.get(requestId);
            if (!pending) return;

            pendingBridgeRequests.delete(requestId);
            resolve({
              requestId,
              ok: false,
              timeout: true,
              error: 'La requête a expiré.'
            });
          }, timeoutMs);

          pendingBridgeRequests.set(requestId, { resolve, timeout });
          window.dispatchEvent(new CustomEvent(eventName, {
            detail: { ...detail, requestId }
          }));
        });
      }

      function resolveBridgeRequest(event) {
        const detail = event.detail || {};
        const pending = pendingBridgeRequests.get(detail.requestId);
        if (!pending) return;

        clearTimeout(pending.timeout);
        pendingBridgeRequests.delete(detail.requestId);
        pending.resolve(detail);
      }

      window.addEventListener('wm-average-tag-cards', resolveBridgeRequest);
      window.addEventListener('wm-average-starred-cards', resolveBridgeRequest);
      window.addEventListener('wm-average-tag-options', resolveBridgeRequest);
      window.addEventListener('wm-average-my-listings', resolveBridgeRequest);

      function humanElapsed(timestamp) {
        const minutes = Math.max(1, Math.round((Date.now() - timestamp) / 60000));
        if (minutes < 60) return `${minutes} min`;
        const hours = Math.floor(minutes / 60);
        if (hours >= 48) return `${Math.floor(hours / 24)} jours`;
        const remaining = minutes % 60;
        return remaining ? `${hours} h ${remaining} min` : `${hours} h`;
      }

      // L'état d'une vente suit la carte, pas le bouton : un filtre peut redessiner la ligne
      // pendant la requête, et le nouveau bouton doit rester bloqué.
      function paintSale(button, sale) {
        if (sale) button.dataset.state = sale.state;
        else delete button.dataset.state;
        button.disabled = Boolean(sale) && sale.state !== 'error';
        button.textContent = sale?.text || button.dataset.idleText || 'Mettre en vente';
        button.title = sale?.title || '';
        button.closest('.wm-ranking-row')?.classList.toggle('wm-ranking-row-unowned', Boolean(sale?.unowned));
      }

      function setSale(row, sale) {
        row.sale = sale;
        if (row.sellButton?.isConnected) paintSale(row.sellButton, sale);
      }

      function requestListing({ row, amount, duration, ownedCardId, allowStarred = false }) {
        const requestId = `listing:${row.id}:${Date.now()}:${Math.random().toString(36).slice(2)}`;

        setSale(row, { state: 'pending', text: ownedCardId ? 'Mise en vente…' : 'Recherche ID…' });

        pendingMarketplaceListings.set(requestId, { row, amount, duration });

        window.dispatchEvent(new CustomEvent('wm-average-create-listing', {
          detail: {
            requestId,
            ownedCardId,
            catalogueCardId: row.id,
            title: row.title,
            baseAmount: amount,
            durationMinutes: duration,
            allowStarred
          }
        }));
      }

      // Les cartes vues pendant la session ne décrivent parfois qu'un seul exemplaire d'un doublon :
      // elles ne doivent pas faire perdre ce que le chargement complet connaît des autres copies.
      function mergeKnownCard(stored, seen) {
        const merged = { ...stored, ...seen };
        const storedCopies = Array.isArray(stored.ownedCardIds) ? stored.ownedCardIds : [];
        if (storedCopies.length <= 1) return merged;

        merged.ownedCardIds = [...new Set([
          ...storedCopies,
          ...(Array.isArray(seen.ownedCardIds) ? seen.ownedCardIds : [])
        ])];
        merged.count = Math.max(stored.count || 1, seen.count || 1, merged.ownedCardIds.length);
        merged.starred = Boolean(stored.starred || seen.starred);
        merged.tags = mergeTags(stored.tags, seen.tags);

        return merged;
      }

      // Un double clic ne doit pas empiler deux classements : on pourrait vendre deux fois la même carte.
      let rankingOpening = null;

      // valueMode : mêmes cartes et mêmes filtres, mais la fenêtre montre leur valeur au lieu du classement.
      function openRankingModal({ valueMode = false } = {}) {
        if (document.querySelector('.wm-ranking-overlay')) return Promise.resolve();
        rankingOpening ||= buildRankingModal(valueMode).finally(() => { rankingOpening = null; });
        return rankingOpening;
      }

      async function buildRankingModal(valueMode) {
        await Promise.all([collectionReady, pricesReady]);
        const collectionEntry = readCollection();
        const storedCards = Array.isArray(collectionEntry?.cards) ? collectionEntry.cards : [];

        // Merge persisted metadata with cards already discovered during this page session.
        // This lets the ranking work even before a full bulk collection load.
        const knownCards = new Map();

        for (const card of storedCards) {
          if (card?.id && card?.title) knownCards.set(card.id, { ...card });
        }

        for (const card of cardMetaById.values()) {
          if (!card?.id || !card?.title) continue;

          const previous = knownCards.get(card.id);
          const hasOwnershipEvidence =
            Boolean(card.ownedCardId) ||
            (Array.isArray(card.ownedCardIds) && card.ownedCardIds.length > 0);

          // cardMetaById is shared by several features (collection, marketplace,
          // packs, trades...). A marketplace card viewed during the session must
          // never become a collection candidate just because its price was cached.
          // Existing persisted collection cards are still allowed to absorb fresher
          // metadata, while new session-only cards need proof that they are owned.
          if (!previous && !hasOwnershipEvidence) continue;

          knownCards.set(card.id, previous ? mergeKnownCard(previous, card) : { ...card });
        }

        const candidates = [...knownCards.values()];

        if (!candidates.length) {
          runtime.modalUi.showInfoModal(
            'Aucun prix chargé',
            'Aucune carte de ta collection n’est encore connue. Parcours ta collection, puis réessaie.'
          );
          return;
        }

        const priceKeys = candidates.map((card) => cacheKey(card.id));
        const prices = storageGet(priceKeys);

        const rows = candidates
          .map((card) => {
            const entry = prices[cacheKey(card.id)];

            // Errors are not useful in a "most expensive" ranking.
            if (!entry || entry.ok === false) return null;

            const average = chooseAverage(entry, null, card.rarity || null);

            return {
              ...card,
              average,
              sales: salesOf(entry, card.rarity),
              weekly: entry.weekly?.[card.rarity] || null,
              fetchedAt: Number(entry?.fetchedAt) || 0
            };
          })
          .filter(Boolean)
          .sort((a, b) => {
            const aPrice = Number.isFinite(a.average) ? a.average : -Infinity;
            const bPrice = Number.isFinite(b.average) ? b.average : -Infinity;
            if (bPrice !== aPrice) return bPrice - aPrice;
            return a.title.localeCompare(b.title, 'fr');
          });

        // Cartes connues sans prix en cache : hors classement, mais utiles aux filtres
        // favoris / étiquettes pour ne pas donner un résultat incomplet.
        const rankedIds = new Set(rows.map((row) => row.id));
        const unpricedRows = candidates
          .filter((card) => (
            !rankedIds.has(card.id) &&
            (card.starred || (Array.isArray(card.tags) && card.tags.length > 0) || isGifCard(card))
          ))
          .map((card) => ({ ...card, average: Number.NaN, fetchedAt: 0 }))
          .sort((a, b) => a.title.localeCompare(b.title, 'fr'));

        // Toutes les cartes jamais chargées, pour l'étiquette « Sans prix ».
        const allUnpricedRows = candidates
          .filter((card) => !rankedIds.has(card.id))
          .map((card) => ({ ...card, average: Number.NaN, fetchedAt: 0 }));

        const isComplete =
          collectionEntry?.complete === true &&
          rows.length >= candidates.length;

        // Sans le Bilan (désactivé ou illisible), l'estimation s'affiche quand même, sans plus-value.
        const held = valueMode && runtime.ledger
          ? await runtime.ledger.loadHeldPurchases().catch((error) => {
              reportError('estimation (achats)', error);
              return new Map();
            })
          : new Map();

        renderRankingModal(
          rows,
          collectionEntry?.fetchedAt || 0,
          {
            valueMode,
            held,
            incomplete: !isComplete,
            unpricedRows: valueMode ? allUnpricedRows : unpricedRows,
            allUnpricedRows
          }
        );
      }

      // Une valeur par jour, gardée 60 jours, pour comparer avec la semaine précédente.
      // Seuls les classements complets sont enregistrés : un chargement partiel fausserait l'écart.
      function collectionValueHistory() {
        const history = readLocalValue(COLLECTION_VALUE_KEY);
        return history && typeof history === 'object' ? history : {};
      }

      function recordCollectionValue(total) {
        const history = collectionValueHistory();
        history[new Date(Date.now()).toISOString().slice(0, 10)] = Math.round(total);
        const days = Object.keys(history).sort().slice(-60);
        writeLocalValue(COLLECTION_VALUE_KEY, Object.fromEntries(days.map((day) => [day, history[day]])));
      }

      // Entre 7 et 10 jours avant aujourd'hui : au-delà, l'écart ne serait plus « sur 7 jours ».
      function collectionValueWeekAgo() {
        const history = collectionValueHistory();
        const oldest = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const newest = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const day = Object.keys(history).filter((key) => key >= oldest && key <= newest).sort().pop();
        return day ? Number(history[day]) : null;
      }

      // Personne ne l'a achetée en 30 jours : son vieux prix ne dit pas ce qu'elle vaut.
      const isUnsold = (row) => Boolean(row.sales) && !(Number(row.sales.recent) > 0);

      // Moyenne des 4 dernières semaines face aux 4 précédentes, pondérée par le nombre de ventes.
      function trendOf(weeks, now = Date.now()) {
        const average = (from, to) => {
          let count = 0;
          let total = 0;
          for (const [start, price, sales] of Array.isArray(weeks) ? weeks : []) {
            const at = Date.parse(start);
            if (!(at >= from && at < to && price > 0 && sales > 0)) continue;
            count += sales;
            total += price * sales;
          }
          return count >= MIN_RECENT_SALES ? { average: total / count, count } : null;
        };
        const recent = average(now - TREND_MS, Infinity);
        const before = average(now - 2 * TREND_MS, now - TREND_MS);
        return recent && before
          ? { change: (recent.average - before.average) / before.average, recent, before }
          : null;
      }

      // held : achats du Bilan pas encore revendus. S'il y en a plus que d'exemplaires, seuls les plus récents comptent.
      function describeCard(row, held = new Map(), now = Date.now()) {
        const copies = Number(row.count) || 1;
        const state = !Number.isFinite(row.average) ? 'unpriced' : (isUnsold(row) ? 'unsold' : 'counted');
        const counted = state === 'counted';
        const bought = (held.get(`${row.id}:${row.rarity}`) || []).slice(-copies);
        const paid = bought.reduce((total, purchase) => total + purchase.price, 0);
        return {
          row,
          copies,
          state,
          average: state === 'unpriced' ? null : row.average,
          value: counted ? row.average * copies : null,
          recent: row.sales ? Number(row.sales.recent) || 0 : null,
          trend: trendOf(row.weekly, now),
          bought: bought.length,
          paid,
          gain: counted && bought.length ? row.average * bought.length - paid : null
        };
      }

      const isEasy = (card) => card.state === 'counted' && card.recent >= EASY_SALES;

      function summarizeCards(cards) {
        const summary = {
          min: null, max: null, easy: 0, easyValue: 0, trending: 0, trend: null, bought: 0, paid: 0, gain: 0
        };
        let before = 0;
        let recent = 0;
        for (const card of cards) {
          if (card.state !== 'counted') continue;
          if (!summary.min || card.average < summary.min.average) summary.min = card;
          if (!summary.max || card.average > summary.max.average) summary.max = card;
          if (isEasy(card)) {
            summary.easy += 1;
            summary.easyValue += card.value;
          }
          if (card.trend) {
            summary.trending += 1;
            before += card.trend.before.average * card.copies;
            recent += card.trend.recent.average * card.copies;
          }
          if (card.bought) {
            summary.bought += card.bought;
            summary.paid += card.paid;
            summary.gain += card.gain;
          }
        }
        if (before > 0) summary.trend = (recent - before) / before;
        return summary;
      }

      // Valeur inconnue (sans prix, sans tendance, jamais achetée) : en dernier quel que soit le sens.
      function sortCards(cards, sort) {
        const [name, direction] = sort.split('-');
        const metric = {
          value: (card) => card.value,
          price: (card) => card.average,
          trend: (card) => card.trend?.change,
          gain: (card) => card.gain,
          sales: (card) => card.recent,
          count: (card) => card.copies,
          age: (card) => card.row.fetchedAt || null
        }[name] || (() => null);
        const sign = direction === 'asc' ? 1 : -1;
        return [...cards].sort((a, b) => {
          const left = metric(a) ?? null;
          const right = metric(b) ?? null;
          if (left !== right) {
            if (left === null) return 1;
            if (right === null) return -1;
            return (left - right) * sign;
          }
          return byTitle.compare(a.row.title, b.row.title);
        });
      }

      function filterCards(cards, { state = 'all', query = '' } = {}) {
        const { foldText } = registry.ledger;
        const words = foldText(query).split(/\s+/).filter(Boolean);
        return cards.filter((card) => (
          (state === 'all' ||
            (state === 'easy' ? isEasy(card) : state === 'bought' ? card.bought > 0 : card.state === state)) &&
          (!words.length || words.every((word) => foldText(card.row.title).includes(word)))
        ));
      }

      function cardsToCsv(cards) {
        const round = (value) => (Number.isFinite(value) ? Math.round(value) : '');
        return registry.ledger.csvText([
          ['Rareté', 'Carte', 'Exemplaires', 'Prix moyen (W)', 'Valeur (W)', 'Ventes / 30 j',
            'Tendance 4 semaines (%)', 'Exemplaires achetés', 'Payé (W)', 'Plus-value (W)', 'Prix relevé le'],
          ...cards.map((card) => [
            card.row.rarity || '', card.row.title, card.copies, round(card.average), round(card.value),
            card.recent ?? '', card.trend ? Math.round(card.trend.change * 100) : '',
            card.bought || '', card.bought ? round(card.paid) : '', round(card.gain ?? NaN),
            card.row.fetchedAt ? new Date(card.row.fetchedAt).toISOString() : ''
          ])
        ]);
      }

      // Prix moyen × exemplaires possédés, pour les cartes données : la catégorie choisie dans les filtres.
      function estimateValue(rows) {
        const estimate = { total: 0, counted: 0, copies: 0, unpriced: 0, unsold: 0, unsoldValue: 0, byRarity: new Map() };

        for (const row of rows) {
          if (!Number.isFinite(row.average)) {
            estimate.unpriced += 1;
            continue;
          }
          const copies = Number(row.count) || 1;
          const value = row.average * copies;
          if (isUnsold(row)) {
            estimate.unsold += 1;
            estimate.unsoldValue += value;
            continue;
          }
          estimate.total += value;
          estimate.counted += 1;
          estimate.copies += copies;
          const rarity = row.rarity || null;
          const group = estimate.byRarity.get(rarity) || { cards: 0, value: 0 };
          group.cards += 1;
          group.value += value;
          estimate.byRarity.set(rarity, group);
        }

        return estimate;
      }

      const el = (tag, className, text) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
      };
      const actionButton = (className, text, onClick) => {
        const button = el('button', className, text);
        button.type = 'button';
        button.addEventListener('click', onClick);
        return button;
      };
      const watts = (value) => `${formatAverage(Math.round(value))} W`;
      const signedWatts = (value) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${watts(Math.abs(value))}`;
      const signedPercent = (ratio) => {
        const value = Math.round(ratio * 100);
        return `${value > 0 ? '+' : value < 0 ? '−' : ''}${formatAverage(Math.abs(value))} %`;
      };
      const sharePercent = (share) => `${share > 0 && share < 1 ? '< 1' : Math.round(share)} %`;
      const tone = (value) => (value > 0 ? 'is-positive' : value < 0 ? 'is-negative' : '');

      // whole : toute la collection, sans filtre ; seule sa valeur est suivie de semaine en semaine.
      // onState / onRarity : un clic sur une case ou une barre filtre la liste.
      function createValuePanel(rows, {
        label = 'Toute la collection', whole = false, described = rows.map((row) => describeCard(row)),
        state = 'all', rarity: activeRarity = '', onState = null, onRarity = null
      } = {}) {
        const estimate = estimateValue(rows);
        const summary = summarizeCards(described);
        const cards = (count) => `${formatAverage(count)} carte${count > 1 ? 's' : ''}`;

        const panel = el('div', 'wm-value-panel');
        const hero = el('div', 'wm-value-hero');
        hero.append(
          el('span', 'wm-value-label', label),
          el('strong', null, watts(estimate.total)),
          el('span', 'wm-value-detail', `${cards(estimate.counted)} comptée${estimate.counted > 1 ? 's' : ''} • ` +
            `${formatAverage(estimate.copies)} exemplaire${estimate.copies > 1 ? 's' : ''}`)
        );
        if (whole && !estimate.unpriced) {
          const weekAgo = collectionValueWeekAgo();
          recordCollectionValue(estimate.total);
          if (weekAgo > 0) {
            const change = (estimate.total - weekAgo) / weekAgo * 100;
            hero.append(el('span', `wm-value-change ${change >= 0 ? 'is-up' : 'is-down'}`,
              `${change > 0 ? '+' : ''}${change.toFixed(1).replace('.', ',')} % sur 7 jours`));
          }
        }

        const stats = el('div', 'wm-ledger-stats');
        const addStat = (name, value, detail, { hint = '', className = '', filter = null } = {}) => {
          const clickable = Boolean(filter && onState);
          const active = clickable && state === filter;
          const classes = `wm-ledger-stat ${clickable ? 'wm-value-action' : ''} ${active ? 'is-active' : ''} ${className}`
            .replace(/\s+/g, ' ').trim();
          const box = clickable
            ? actionButton(classes, null, () => onState(active ? 'all' : filter))
            : el('div', classes);
          if (clickable) box.setAttribute('aria-pressed', String(active));
          box.append(el('span', 'wm-ledger-stat-label', name), el('strong', null, value), el('small', null, detail));
          box.title = [hint, clickable && (active ? 'Clic : revoir toutes les cartes' : 'Clic : voir ces cartes')].filter(Boolean).join('\n');
          stats.append(box);
        };
        const priceHint = 'Prix moyen d’un exemplaire, parmi les cartes comptées dans le total';
        addStat('Prix min', summary.min ? watts(summary.min.average) : '—', summary.min?.row.title || 'aucun prix connu', { hint: priceHint });
        addStat('Prix max', summary.max ? watts(summary.max.average) : '—', summary.max?.row.title || 'aucun prix connu', { hint: priceHint });
        addStat('Valeur moyenne', estimate.copies ? watts(estimate.total / estimate.copies) : '—', 'par exemplaire');
        addStat('Tendance 4 sem.', summary.trend == null ? '—' : signedPercent(summary.trend), summary.trending
          ? `sur ${cards(summary.trending)} à l’historique connu`
          : 'historique à charger avec « Valeurs »', {
          className: tone(summary.trend),
          hint: 'Prix moyen des 4 dernières semaines comparé aux 4 précédentes, pour les cartes vendues au moins ' +
            `${MIN_RECENT_SALES} fois dans chaque période`
        });
        addStat('Facile à vendre', watts(summary.easyValue), `${cards(summary.easy)} • reste ${watts(estimate.total - summary.easyValue)}`, {
          filter: 'easy',
          hint: `Cartes vendues au moins ${EASY_SALES} fois en 30 jours. Le prix du reste repose sur peu de ventes, il est moins sûr.`
        });
        addStat('Plus-value', summary.bought ? signedWatts(summary.gain) : '—', summary.bought
          ? `${summary.bought} achat${summary.bought > 1 ? 's' : ''} pour ${watts(summary.paid)}`
          : 'aucun achat connu du Bilan', {
          filter: 'bought',
          className: tone(summary.gain),
          hint: 'Ce que valent au prix moyen les cartes achetées sur le Marché et pas encore revendues, moins ce que tu les as payées'
        });
        addStat('Sans vente / 30 j', cards(estimate.unsold), estimate.unsold
          ? `non comptée${estimate.unsold > 1 ? 's' : ''} (${watts(estimate.unsoldValue)} à leur dernier prix)`
          : 'toutes les cartes au prix connu comptent', { filter: 'unsold' });
        addStat('Sans prix', cards(estimate.unpriced), estimate.unpriced
          ? `non comptée${estimate.unpriced > 1 ? 's' : ''} : prix jamais chargé ou aucune vente`
          : 'tous les prix sont connus', { filter: 'unpriced' });
        panel.append(hero, stats);

        const rarities = el('div', 'wm-value-rarities');
        for (const rarity of [...RARITIES, null]) {
          const group = estimate.byRarity.get(rarity);
          if (!group) continue;
          const share = estimate.total > 0 ? group.value / estimate.total * 100 : 0;
          const bar = el('progress', 'wm-value-bar');
          bar.max = 100;
          bar.value = share;
          bar.setAttribute('aria-label', `Part de la rareté ${rarity || 'inconnue'}`);
          const active = Boolean(rarity) && activeRarity === rarity;
          const row = rarity && onRarity
            ? actionButton('wm-value-row wm-value-action', null, () => onRarity(active ? '' : rarity))
            : el('div', 'wm-value-row');
          if (rarity && onRarity) {
            row.title = active ? 'Clic : revoir toutes les raretés' : `Clic : voir seulement les ${rarity}`;
            row.setAttribute('aria-pressed', String(active));
          }
          row.append(
            el('span', 'wm-pack-recap-rarity', rarity || '—'),
            bar,
            el('span', 'wm-value-share', sharePercent(share)),
            el('span', 'wm-value-cards', cards(group.cards)),
            el('strong', null, watts(group.value))
          );
          rarities.append(row);
        }
        panel.append(rarities);
        return panel;
      }

      function trendPill(trend) {
        const cell = el('span', 'wm-ledger-deal wm-value-trend');
        if (!trend) {
          cell.append(el('small', null, '—'));
          cell.title = 'Pas assez de ventes connues pour une tendance. « ↻ » ou « Valeurs » charge l’historique de la carte.';
          return cell;
        }
        if (Math.abs(trend.change) >= 0.05) cell.classList.add(trend.change > 0 ? 'is-good' : 'is-bad');
        cell.append(el('b', 'wm-ledger-pill', signedPercent(trend.change)));
        cell.title = `4 dernières semaines : ${watts(trend.recent.average)} (${trend.recent.count} ventes)\n` +
          `4 semaines d’avant : ${watts(trend.before.average)} (${trend.before.count} ventes)`;
        return cell;
      }

      // Contenu de la fenêtre « Estimation » : totaux de la catégorie, puis ses cartes (ou la comparaison des étiquettes).
      // Les outils de la liste restent en place quand un prix arrive : la recherche garde le curseur.
      function createValueView({ held, compareTags, onRarity, onTag, onListChange }) {
        const root = el('div', 'wm-value-view');
        const summaryBox = el('div');
        const tools = el('div', 'wm-ledger-filters wm-value-tools');
        const table = el('div', 'wm-ledger-list wm-value-list');
        root.append(summaryBox, tools, table);

        const select = (options, label) => {
          const node = el('select', 'wm-ranking-filter-tag');
          node.setAttribute('aria-label', label);
          for (const [value, text] of options) {
            const option = el('option', null, text);
            option.value = value;
            node.append(option);
          }
          node.value = options[0][0];
          return node;
        };
        const stateSelect = select(VALUE_STATES, 'Cartes affichées');
        const sortSelect = select(VALUE_SORTS, 'Tri');
        const search = el('input', 'wm-ledger-search');
        search.type = 'search';
        search.placeholder = 'Rechercher une carte…';
        search.setAttribute('aria-label', 'Rechercher une carte');
        const exportButton = actionButton('wm-tool-button', 'Exporter (CSV)', () => {
          registry.ledger.downloadCsv(cardsToCsv(listed), 'estimation-wikimasters');
        });
        exportButton.title = 'Télécharge toutes les cartes de la liste, même celles pas encore affichées';
        const compareButton = actionButton('wm-tool-button', '', () => {
          comparing = !comparing;
          paintList();
        });
        tools.append(stateSelect, search, sortSelect, exportButton, compareButton);

        let rows = [];
        let options = {};
        let cards = [];
        let listed = [];
        let shown = VALUE_PAGE_SIZE;
        let comparing = false;

        function setState(state) {
          stateSelect.value = state;
          comparing = false;
          shown = VALUE_PAGE_SIZE;
          paint(rows, options);
          onListChange();
          tools.scrollIntoView({ block: 'start' });
        }

        function cardRow(card, total) {
          const { row } = card;
          const entry = cacheMemory.get(row.id);
          const pending = runtime.priceLoader.isPending(row.id);
          const canAsk = !pending && !runtime.priceLoader.isBlocked() &&
            (!runtime.priceLoader.isFresh(entry) || (card.average != null && !entry?.weekly));
          const ask = (className, text, hint) => {
            const button = actionButton(className, text, () => {
              runtime.priceLoader.loadCacheForCards([row], { manual: true, force: true });
            });
            button.title = hint;
            return button;
          };

          const info = el('span', 'wm-value-card');
          info.append(runtime.wishlistLink?.titleLink(row.title, 'wm-ledger-title') || el('span', 'wm-ledger-title', row.title));
          const meta = el('small');
          if (card.copies > 1) meta.append(el('b', 'wm-ranking-count', `×${card.copies}`));
          if (card.bought) {
            const paid = `${card.bought > 1 ? `${card.bought} achetés` : 'acheté'} ${watts(card.paid)}`;
            meta.append(el('span', tone(card.gain), card.gain == null ? paid : `${paid} • ${signedWatts(card.gain)}`));
          }
          if (meta.childNodes.length) info.append(meta);

          const price = el('span', 'wm-ledger-price');
          if (card.average != null) {
            price.append(watts(card.average));
            if (pending) price.append(el('small', null, 'Prix…'));
            else if (row.sales) price.append(el('small', null, salesLabel(row.sales)));
          } else if (pending) {
            price.append(el('small', null, 'Prix…'));
          } else if (canAsk) {
            price.append(ask('wm-ledger-ask', 'Voir le prix', 'Charger le prix moyen de cette carte (une requête)'));
          } else {
            price.append(el('small', null, entry?.ok ? 'aucune vente connue' : '—'));
          }

          const value = el('span', 'wm-ledger-price');
          if (card.value != null) {
            value.append(watts(card.value), el('small', null, total > 0 ? sharePercent(card.value / total * 100) : ''));
          } else {
            value.append(el('small', null, 'non comptée'));
          }

          const refresh = el('span', 'wm-value-refresh');
          if (canAsk && card.average != null) {
            const button = ask('wm-ledger-refresh', '↻', 'Actualiser le prix et la tendance de cette carte (une requête)');
            button.setAttribute('aria-label', `Actualiser le prix de ${row.title}`);
            refresh.append(button);
          }

          const line = el('div', `wm-value-card-row ${card.state === 'counted' ? '' : 'is-uncounted'}`.trim());
          line.append(el('span', 'wm-pack-recap-rarity', row.rarity || '—'), info, trendPill(card.trend), price, value, refresh);
          return line;
        }

        function paintCards() {
          const total = cards.reduce((sum, card) => sum + (card.value || 0), 0);
          if (!listed.length) {
            table.replaceChildren(el('p', 'wm-gif-empty', options.note === ' • chargement…'
              ? 'Chargement des cartes…'
              : 'Aucune carte ne correspond à ces filtres.'));
            return;
          }
          const heading = el('div', 'wm-value-card-row wm-value-heading');
          for (const text of ['', `Carte (${formatAverage(listed.length)})`, 'Tendance', 'Prix moyen', 'Valeur • part', '']) {
            heading.append(el('span', null, text));
          }
          const remaining = listed.length - shown;
          table.replaceChildren(heading, ...listed.slice(0, shown).map((card) => cardRow(card, total)));
          if (remaining > 0) {
            table.append(actionButton('wm-tool-button wm-ledger-more', `Afficher plus (${formatAverage(remaining)} restante${remaining > 1 ? 's' : ''})`, () => {
              shown += VALUE_PAGE_SIZE;
              paintList();
            }));
          }
        }

        function paintTags() {
          const groups = compareTags()
            .map((group) => ({ ...group, estimate: estimateValue(group.rows) }))
            // « Sans étiquette » en dernier et hors échelle : ce gros reste écraserait les barres des autres.
            .sort((a, b) => Boolean(a.untagged) - Boolean(b.untagged) ||
              b.estimate.total - a.estimate.total || byTitle.compare(a.name, b.name));
          const best = groups.find((group) => !group.untagged)?.estimate.total || 0;
          table.replaceChildren(
            el('p', 'wm-ledger-facts', 'D’après les étiquettes que l’extension connaît déjà : il peut manquer quelques cartes. Une carte à deux étiquettes compte dans les deux.'),
            ...groups.map((group) => {
              const count = group.rows.length;
              const known = group.cardCount > count ? `${count} sur ${group.cardCount}` : formatAverage(count);
              const bar = el('progress', 'wm-value-bar');
              bar.max = 100;
              bar.value = best > 0 ? group.estimate.total / best * 100 : 0;
              bar.setAttribute('aria-hidden', 'true');
              if (group.untagged) bar.style.visibility = 'hidden';
              const line = actionButton('wm-value-tag-row wm-value-action', null, () => {
                comparing = false;
                onTag(group.key);
              });
              line.title = `Voir les cartes « ${group.name} »`;
              const name = el('span', 'wm-ledger-title');
              if (/^#[0-9a-f]{3,8}$/i.test(group.color || '')) {
                const dot = el('span', 'wm-ranking-tag-dot');
                dot.style.background = group.color;
                name.append(dot);
              }
              name.append(group.name);
              const detail = `${known} carte${count > 1 ? 's' : ''}${group.estimate.unpriced ? ` • ${formatAverage(group.estimate.unpriced)} sans prix` : ''}`;
              line.append(name, bar, el('small', null, detail), el('strong', null, watts(group.estimate.total)));
              return line;
            })
          );
        }

        function paintList() {
          for (const node of [stateSelect, search, sortSelect, exportButton]) node.hidden = comparing;
          compareButton.textContent = comparing ? 'Revenir aux cartes' : 'Comparer les étiquettes';
          listed = sortCards(filterCards(cards, { state: stateSelect.value, query: search.value }), sortSelect.value);
          exportButton.disabled = !listed.length;
          if (comparing) paintTags();
          else paintCards();
        }

        function paint(nextRows, nextOptions) {
          rows = nextRows;
          options = nextOptions;
          const now = Date.now();
          cards = rows.map((row) => describeCard(row, held, now));
          summaryBox.replaceChildren(createValuePanel(rows, {
            ...options, described: cards, state: stateSelect.value, onState: setState, onRarity
          }));
          paintList();
        }

        const restart = () => {
          shown = VALUE_PAGE_SIZE;
          paint(rows, options);
          onListChange();
        };
        stateSelect.addEventListener('change', restart);
        sortSelect.addEventListener('change', restart);
        let searchTimer = null;
        search.addEventListener('input', () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(restart, 120);
        });

        return {
          root,
          paint,
          listedRows: () => listed.map((card) => card.row),
          restart: () => { shown = VALUE_PAGE_SIZE; }
        };
      }

      function renderRankingModal(rows, collectionFetchedAt, status = {}) {
        const valueMode = status.valueMode === true;
        const salesEnabled = !valueMode && runtime.settings.isEnabled('rankingSales');
        const overlay = document.createElement('div');
        overlay.className = 'wm-modal-overlay wm-ranking-overlay';

        const modal = document.createElement('div');
        modal.className = `wm-modal wm-ranking-modal ${salesEnabled ? 'wm-ranking-sales-enabled' : 'wm-ranking-sales-disabled'}` +
          `${valueMode ? ' wm-ledger-modal' : ''}`;

        const header = document.createElement('div');
        header.className = 'wm-ranking-header';

        const headingWrap = document.createElement('div');
        const title = document.createElement('h2');
        title.textContent = valueMode ? 'Valeur estimée' : 'Cartes les plus chères';

        const subtitle = document.createElement('p');
        const pricedCount = rows.filter((row) => Number.isFinite(row.average)).length;
        subtitle.textContent = `${valueMode
          ? 'Prix moyen des ventes × exemplaires possédés'
          : `${rows.length} cartes du cache • ${pricedCount} avec un prix moyen`}${collectionFetchedAt ? ` • données collection il y a ${humanElapsed(collectionFetchedAt)}` : ''}`;

        headingWrap.append(title, subtitle);

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'wm-ranking-close';
        closeButton.setAttribute('aria-label', 'Fermer');
        closeButton.textContent = '×';

        header.append(headingWrap, closeButton);

        let cacheNotice = null;
        if (status.incomplete && !valueMode) {
          cacheNotice = document.createElement('div');
          cacheNotice.className = 'wm-ranking-cache-notice';

          const noticeTitle = document.createElement('strong');
          noticeTitle.textContent = 'Classement partiel';

          const noticeText = document.createElement('span');
          noticeText.textContent =
            'Vous n’avez pas chargé tous les prix : seules les cartes actuellement disponibles dans votre cache sont affichées ici.';

          cacheNotice.append(noticeTitle, noticeText);
        }

        const saleControls = document.createElement('div');
        saleControls.className = 'wm-ranking-sale-controls';

        const priceField = document.createElement('label');
        priceField.className = 'wm-ranking-sale-field';

        const priceLabel = document.createElement('span');
        priceLabel.textContent = 'Prix de mise en vente';

        // Par défaut, un pourcentage de la moyenne : un prix fixe unique vendait aussi bien
        // une carte à 3 W qu'une carte à 2 000 W au même montant.
        const savedSale = readLocalValue(SALE_SETTINGS_KEY) || {};

        const priceInputs = document.createElement('div');
        priceInputs.className = 'wm-ranking-price-inputs';

        const priceInput = document.createElement('input');
        priceInput.type = 'number';
        priceInput.min = '1';
        priceInput.step = '1';
        priceInput.inputMode = 'decimal';

        const unitInput = document.createElement('select');
        unitInput.setAttribute('aria-label', 'Unité du prix');
        for (const [value, label] of [['percent', '% de la moyenne'], ['fixed', 'W (prix fixe)']]) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = label;
          unitInput.append(option);
        }
        unitInput.value = savedSale.unit === 'fixed' ? 'fixed' : 'percent';
        priceInput.value = Number(savedSale.value) > 0 ? String(savedSale.value) : '100';

        priceInputs.append(priceInput, unitInput);
        priceField.append(priceLabel, priceInputs);

        const durationField = document.createElement('label');
        durationField.className = 'wm-ranking-sale-field';

        const durationLabel = document.createElement('span');
        durationLabel.textContent = 'Durée';

        const durationInput = document.createElement('select');

        const durationOptions = [
          [10, '10 min'],
          [30, '30 min'],
          [60, '1 h'],
          [180, '3 h'],
          [360, '6 h'],
          [720, '12 h']
        ];

        for (const [value, label] of durationOptions) {
          const option = document.createElement('option');
          option.value = String(value);
          option.textContent = label;
          durationInput.append(option);
        }

        durationInput.value = durationOptions.some(([value]) => value === Number(savedSale.duration))
          ? String(savedSale.duration)
          : '10';

        durationField.append(durationLabel, durationInput);

        const hint = document.createElement('div');
        hint.className = 'wm-ranking-sale-hint';
        hint.textContent = 'Chaque bouton affiche le montant de sa carte. Sans prix moyen, seul un prix fixe permet de la vendre.';

        const amountFor = (row) => {
          const value = Number(priceInput.value);
          if (!Number.isFinite(value) || value <= 0) return null;
          if (unitInput.value === 'fixed') return Math.max(1, Math.round(value));
          return Number.isFinite(row.average) && row.average > 0
            ? Math.max(1, Math.round(row.average * value / 100))
            : null;
        };

        saleControls.append(priceField, durationField, hint);

        const tagKey = (tag) => tag.id || tag.name;
        const rowTags = (row) => mergeTags(row.tags);

        // Le rang affiché reste celui du classement complet, même une fois filtré.
        const rankedRows = rows.map((row, index) => ({ row, index }));
        const rankedById = new Map(rankedRows.map((entry) => [entry.row.id, entry]));
        // Sans prix chargé : pas de rang, affichées seulement quand un filtre est actif.
        const unrankedRows = (Array.isArray(status.unpricedRows) ? status.unpricedRows : [])
          .map((row) => ({ row, index: null }));
        const filterableRows = [...rankedRows, ...unrankedRows];
        let visibleRows = rankedRows;
        let closed = false;

        const knownTags = new Map();
        const addKnownTags = (tags) => {
          for (const tag of mergeTags(tags)) {
            // Une même étiquette ne doit apparaître qu'une fois, qu'on connaisse son id ou non.
            const sameName = [...knownTags.values()].find((known) => known.name === tag.name);
            if (sameName && sameName.id && !tag.id) continue;
            if (sameName) knownTags.delete(tagKey(sameName));
            knownTags.set(tagKey(tag), {
              ...tag,
              cardCount: tag.cardCount ?? sameName?.cardCount
            });
          }
        };
        filterableRows.forEach(({ row }) => addKnownTags(row.tags));

        // Cartes d'un filtre telles que renvoyées par le site : clé -> { state, rows }.
        const fetchedResults = new Map();
        const STARRED_KEY = '__starred__';
        const UNTAGGED_KEY = '__untagged__';
        // Pseudo-étiquette calculée par l'extension : rien n'est écrit sur le compte du joueur.
        const GIF_KEY = '__gif__';
        const UNPRICED_KEY = '__unpriced__';
        const isLocalFilter = (key) => key === UNTAGGED_KEY || key === GIF_KEY || key === UNPRICED_KEY;
        // Sans prix : jamais chargées, ou chargées sans moyenne pour leur rareté (« — »). Plus rares d'abord.
        const allUnpricedRows = [
          ...rankedRows.filter(({ row }) => !Number.isFinite(row.average)),
          ...(Array.isArray(status.allUnpricedRows) ? status.allUnpricedRows : []).map((row) => ({ row, index: null }))
        ].sort((a, b) => (
          RARITIES.indexOf(a.row.rarity) - RARITIES.indexOf(b.row.rarity) || a.row.title.localeCompare(b.row.title, 'fr')
        ));

        const filters = document.createElement('div');
        filters.className = 'wm-ranking-filters';

        const starredFilter = document.createElement('label');
        starredFilter.className = 'wm-ranking-filter-starred';

        const starredInput = document.createElement('input');
        starredInput.type = 'checkbox';

        const starredText = document.createElement('span');
        starredText.textContent = '★ Favoris uniquement';

        starredFilter.append(starredInput, starredText);

        const tagSelect = document.createElement('select');
        tagSelect.className = 'wm-ranking-filter-tag';
        tagSelect.setAttribute('aria-label', 'Filtrer par étiquette');

        const allTagsOption = document.createElement('option');
        allTagsOption.value = '';
        allTagsOption.textContent = 'Toutes les étiquettes';

        const untaggedOption = document.createElement('option');
        untaggedOption.value = UNTAGGED_KEY;
        untaggedOption.textContent = 'Sans étiquette';

        const gifCount = filterableRows.filter(({ row }) => isGifCard(row)).length;
        const gifOption = document.createElement('option');
        gifOption.value = GIF_KEY;
        gifOption.textContent = `GIFs (${gifCount})`;

        const unpricedOption = document.createElement('option');
        unpricedOption.value = UNPRICED_KEY;
        unpricedOption.textContent = `Sans prix (${allUnpricedRows.length})`;

        const fillTagOptions = () => {
          const selected = tagSelect.value;
          const options = [...knownTags.values()]
            .sort((a, b) => a.name.localeCompare(b.name, 'fr'))
            .map((tag) => {
              const option = document.createElement('option');
              option.value = tagKey(tag);
              option.textContent = Number.isFinite(tag.cardCount)
                ? `${tag.name} (${tag.cardCount})`
                : tag.name;
              return option;
            });

          // Des cartes sans prix n'ont pas de valeur à estimer.
          tagSelect.replaceChildren(allTagsOption, untaggedOption, gifOption, ...(valueMode ? [] : [unpricedOption]), ...options);
          tagSelect.value = knownTags.has(selected) || isLocalFilter(selected) ? selected : '';
        };

        fillTagOptions();
        tagSelect.value = valueMode ? '' : UNTAGGED_KEY;

        const raritySelect = document.createElement('select');
        raritySelect.className = 'wm-ranking-filter-tag';
        raritySelect.setAttribute('aria-label', 'Filtrer par rareté');
        for (const value of ['', ...RARITIES]) {
          const option = document.createElement('option');
          option.value = value;
          option.textContent = value || 'Toutes les raretés';
          raritySelect.append(option);
        }

        const duplicatesFilter = document.createElement('label');
        duplicatesFilter.className = 'wm-ranking-filter-starred';

        const duplicatesInput = document.createElement('input');
        duplicatesInput.type = 'checkbox';

        const duplicatesText = document.createElement('span');
        duplicatesText.textContent = 'Doublons uniquement';

        duplicatesFilter.append(duplicatesInput, duplicatesText);

        const salesFilter = document.createElement('label');
        salesFilter.className = 'wm-ranking-filter-starred';
        salesFilter.title = 'Masque les cartes dont le prix repose sur moins de 2 ventes en 30 jours. ' +
          'Les cartes sans nombre de ventes connu restent affichées : clique sur leur prix pour l’actualiser.';

        const salesInput = document.createElement('input');
        salesInput.type = 'checkbox';

        const salesText = document.createElement('span');
        salesText.textContent = `≥ ${MIN_RECENT_SALES} ventes / 30 j`;

        salesFilter.append(salesInput, salesText);

        const filterCount = document.createElement('span');
        filterCount.className = 'wm-ranking-filter-count';

        filters.append(starredFilter, duplicatesFilter, salesFilter, tagSelect, raritySelect, filterCount);

        const list = document.createElement('div');
        list.className = 'wm-ranking-list';

        const PAGE_SIZE = 50;
        let renderedCount = 0;

        const rowByButton = new WeakMap();

        const refreshSaleButton = (button) => {
          const row = rowByButton.get(button);
          if (!row) return;
          const amount = Number(durationInput.value) > 0 ? amountFor(row) : null;
          button.dataset.idleText = amount ? `Vendre ${formatAverage(amount)} W` : 'Pas de prix';
          if (button.dataset.state === 'pending' || button.dataset.state === 'success') return;
          button.disabled = !amount;
          if (button.dataset.state !== 'error') button.textContent = button.dataset.idleText;
        };

        const refreshSaleButtons = () => {
          for (const button of list.querySelectorAll('.wm-ranking-sell-button')) refreshSaleButton(button);
        };

        const onSaleSettingsChange = () => {
          writeLocalValue(SALE_SETTINGS_KEY, {
            value: Number(priceInput.value) || null,
            unit: unitInput.value,
            duration: Number(durationInput.value)
          });
          refreshSaleButtons();
        };

        const priceEntry = (row) => cacheMemory.get(row.id) || storageGet([cacheKey(row.id)])[cacheKey(row.id)];

        const readRowPrice = (row) => {
          const entry = priceEntry(row);
          if (entry?.ok) {
            const average = chooseAverage(entry, null, row.rarity || null);
            row.average = average == null ? Number.NaN : average;
            row.sales = salesOf(entry, row.rarity);
            row.weekly = entry.weekly?.[row.rarity] || null;
            row.fetchedAt = Number(entry.fetchedAt) || 0;
          }
          return entry;
        };

        const setFilter = (control, value) => {
          control.value = value;
          applyFilters();
        };
        const valueView = !valueMode ? null : createValueView({
          held: status.held,
          compareTags,
          onRarity: (rarity) => setFilter(raritySelect, rarity),
          onTag: (key) => {
            setFilter(tagSelect, key);
            list.scrollTop = 0;
          },
          onListChange: () => values.refresh()
        });
        if (valueView) list.append(valueView.root);

        // Une ligne par étiquette, avec les autres filtres (rareté, favoris, doublons…) déjà appliqués.
        function compareTags() {
          const groups = new Map([...knownTags].map(([key, tag]) => [tag.name, { ...tag, key, rows: [] }]));
          const untagged = { key: UNTAGGED_KEY, name: 'Sans étiquette', untagged: true, rows: [] };
          for (const { row } of filterableRows) {
            if (!matchesFilters(row)) continue;
            const tags = rowTags(row);
            if (!tags.length) untagged.rows.push(row);
            for (const tag of tags) groups.get(tag.name)?.rows.push(row);
          }
          // Étiquette déjà ouverte : la liste renvoyée par le site est la bonne.
          for (const group of groups.values()) {
            const fetched = fetchedResults.get(group.key);
            if (fetched?.state === 'ready') group.rows = fetched.rows.map(({ row }) => row).filter(matchesFilters);
          }
          return [...groups.values(), untagged].filter((group) => group.rows.length);
        }

        // Jamais chargés d'abord, puis trop anciens, dans l'ordre de la liste affichée.
        const values = runtime.priceUi.createValuesControl(() => {
          const unknown = [];
          const old = [];
          for (const row of valueView ? valueView.listedRows() : visibleRows.map((entry) => entry.row)) {
            const entry = priceEntry(row);
            if (runtime.priceLoader.isPending(row.id) || runtime.priceLoader.isFresh(entry)) continue;
            (entry?.ok ? old : unknown).push(row);
          }
          return [...unknown, ...old];
        });

        let summary = { note: '', label: '', whole: false };
        const paintSummary = () => {
          const visibleCards = visibleRows.map(({ row }) => row);
          const plural = visibleRows.length > 1 ? 's' : '';

          if (valueView) {
            filterCount.textContent = `${visibleRows.length} carte${plural}${summary.note}`;
            valueView.paint(visibleCards, summary);
            values.refresh();
            return;
          }
          values.refresh();
          const estimate = estimateValue(visibleCards);
          filterCount.textContent = `${visibleRows.length} carte${plural}` +
            `${estimate.total > 0 ? ` • ≈ ${formatAverage(Math.round(estimate.total))} W` : ''}` +
            `${estimate.unpriced ? ` • ${estimate.unpriced} sans prix chargé` : ''}${summary.note}`;
        };

        // Cent cartes mises en file préviennent cent fois : un seul recalcul pour toute la rafale.
        const updatedIds = new Set();
        let summaryTimer = null;
        openModalPrice = (id) => {
          updatedIds.add(id);
          summaryTimer ??= setTimeout(() => {
            summaryTimer = null;
            if (closed) return;
            // Même les cartes hors de la catégorie affichée : le lot continue quand on en change.
            const fetchedRows = [...fetchedResults.values()].flatMap((result) => result.rows || []);
            for (const { row } of [...filterableRows, ...fetchedRows, ...visibleRows]) {
              if (updatedIds.has(row.id)) readRowPrice(row);
            }
            updatedIds.clear();
            paintSummary();
          }, 200);
        };

        const createRankingRow = (row, index) => {
          const item = document.createElement('div');
          item.className = 'wm-ranking-row';

          const rank = document.createElement('div');
          rank.className = 'wm-ranking-rank';
          rank.textContent = index == null ? '—' : String(index + 1);
          if (index == null) rank.title = 'Carte absente du classement en cache';

          const thumb = document.createElement('div');
          thumb.className = 'wm-ranking-thumb';
          if (row.imageUrl) {
            const img = document.createElement('img');
            img.src = row.imageUrl;
            img.alt = '';
            img.loading = 'lazy';
            thumb.append(img);
          }

          const info = document.createElement('div');
          info.className = 'wm-ranking-info';

          const name = document.createElement('div');
          name.className = 'wm-ranking-title';
          name.textContent = row.title;

          if (row.starred) {
            const star = document.createElement('span');
            star.className = 'wm-ranking-star';
            star.textContent = '★';
            star.title = 'Carte en favori';
            name.prepend(star);
          }

          const meta = document.createElement('div');
          meta.className = 'wm-ranking-meta';
          meta.textContent = row.rarity || '—';

          if (row.count > 1) {
            const count = document.createElement('span');
            count.className = 'wm-ranking-count';
            count.textContent = `×${row.count}`;
            count.title = `${row.count} exemplaires possédés`;
            meta.append(count);
          }

          for (const tag of rowTags(row)) {
            const chip = document.createElement('span');
            chip.className = 'wm-ranking-tag';

            if (/^#[0-9a-f]{3,8}$/i.test(tag.color || '')) {
              const dot = document.createElement('span');
              dot.className = 'wm-ranking-tag-dot';
              dot.style.background = tag.color;
              chip.append(dot);
            }

            chip.append(document.createTextNode(tag.name));
            meta.append(chip);
          }

          info.append(name, meta);

          const price = document.createElement('div');
          const paintPrice = () => {
            const entry = readRowPrice(row);
            const pending = runtime.priceLoader.isPending(row.id);
            // Un « — » de moins d'un jour vient du site lui-même (aucune vente) : rien à redemander.
            const stale = !pending && !runtime.priceLoader.isFresh(entry);
            const ask = stale && (!entry?.ok || !Number.isFinite(row.average));

            price.className = 'wm-ranking-price';
            price.title = ask
              ? 'Charger le prix moyen de la semaine pour cette carte'
              : (stale
                  ? 'Clic pour actualiser le prix et le nombre de ventes'
                  : (entry?.ok && !Number.isFinite(row.average) ? 'Le site ne connaît aucune vente de cette carte dans cette rareté' : ''));
            price.classList.toggle('wm-ranking-price-ask', ask);
            price.classList.toggle('wm-ranking-price-stale', stale && !ask);
            price.classList.toggle('wm-ranking-price-empty', !ask && !Number.isFinite(row.average));
            price.textContent = Number.isFinite(row.average)
              ? `${formatAverage(row.average)} W`
              : (pending ? 'Chargement…' : (ask ? 'Voir le prix' : '—'));
            if (Number.isFinite(row.average) && (row.sales || stale)) {
              const sales = document.createElement('small');
              sales.className = 'wm-ranking-sales';
              if (row.sales) {
                sales.classList.toggle('wm-ranking-sales-few', (Number(row.sales.recent) || 0) < MIN_RECENT_SALES);
                sales.textContent = salesLabel(row.sales);
                sales.title = `Prix calculé sur la semaine du ${new Date(row.sales.last).toLocaleDateString('fr-FR')}`;
              } else {
                sales.textContent = 'ventes ? (clic)';
              }
              price.append(sales);
            }
            if (row.sellButton) refreshSaleButton(row.sellButton);
          };
          // Un clic : une requête pour cette carte seulement, au rythme du chargeur de prix.
          price.addEventListener('click', () => {
            if (price.classList.contains('wm-ranking-price-ask') || price.classList.contains('wm-ranking-price-stale')) {
              runtime.priceLoader.loadCacheForCards([row], { manual: true });
            }
          });
          const paints = priceCells.get(row.id) || new Set();
          paints.add(paintPrice);
          priceCells.set(row.id, paints);
          paintPrice();

          const sellButton = document.createElement('button');
          sellButton.type = 'button';
          sellButton.className = 'wm-tool-button wm-ranking-sell-button';
          sellButton.dataset.cardId = row.id;
          rowByButton.set(sellButton, row);
          refreshSaleButton(sellButton);
          row.sellButton = sellButton;
          if (row.sale) {
            paintSale(sellButton, row.sale);
            if (row.sale.unowned) item.classList.add('wm-ranking-row-unowned');
          }

          sellButton.addEventListener('click', () => {
            if (row.sale && row.sale.state !== 'error') return;
            const amount = amountFor(row);
            const duration = Number(durationInput.value);

            if (!amount) {
              priceInput.focus();
              return;
            }

            if (!Number.isFinite(duration) || duration <= 0) {
              durationInput.focus();
              return;
            }

            // Le favori est connu par carte, pas par exemplaire : pour une carte en favori,
            // on laisse le bridge choisir un exemplaire non favori s'il en existe un.
            const ownedCardId = row.starred
              ? null
              : (row.ownedCardId || row.ownedCardIds?.[0] || null);

            requestListing({ row, amount, duration, ownedCardId });
          });

          item.append(rank, thumb, info, price);
          if (salesEnabled) item.append(sellButton);
          return item;
        };

        const sentinel = document.createElement('div');
        sentinel.className = 'wm-ranking-sentinel';

        const renderNextChunk = () => {
          if (renderedCount >= visibleRows.length) {
            sentinel.remove();
            return;
          }

          const fragment = document.createDocumentFragment();
          const end = Math.min(renderedCount + PAGE_SIZE, visibleRows.length);

          for (let position = renderedCount; position < end; position += 1) {
            const { row, index } = visibleRows[position];
            fragment.append(createRankingRow(row, index));
          }

          renderedCount = end;
          sentinel.remove();
          list.append(fragment);

          if (renderedCount < visibleRows.length) {
            list.append(sentinel);
          }

          refreshSaleButtons();
        };

        const byPriceThenTitle = (a, b) => {
          const aPrice = Number.isFinite(a.row.average) ? a.row.average : -Infinity;
          const bPrice = Number.isFinite(b.row.average) ? b.row.average : -Infinity;
          if (bPrice !== aPrice) return bPrice - aPrice;
          return a.row.title.localeCompare(b.row.title, 'fr');
        };

        // Le site renvoie toutes les cartes du filtre, y compris celles absentes du classement.
        // Il ne renvoie que les exemplaires concernés : on complète ce qu'on sait déjà de la carte
        // sans réduire son nombre d'exemplaires.
        const buildFetchedRows = (cards) => {
          const outside = cards.filter((card) => !rankedById.has(card.id));
          const prices = storageGet(outside.map((card) => cacheKey(card.id)));

          return cards.map((card) => {
            const ranked = rankedById.get(card.id);

            if (ranked) {
              const ownedCardIds = [...new Set([
                ...(Array.isArray(ranked.row.ownedCardIds) ? ranked.row.ownedCardIds : []),
                ...(Array.isArray(card.ownedCardIds) ? card.ownedCardIds : [])
              ])];

              Object.assign(ranked.row, {
                starred: Boolean(ranked.row.starred || card.starred),
                tags: mergeTags(ranked.row.tags, card.tags),
                count: Math.max(ranked.row.count || 1, card.count || 1, ownedCardIds.length),
                ownedCardId: ranked.row.ownedCardId || card.ownedCardId,
                ownedCardIds
              });
              return ranked;
            }

            const entry = prices[cacheKey(card.id)];
            const average = entry && entry.ok !== false
              ? chooseAverage(entry, null, card.rarity || null)
              : Number.NaN;

            return {
              row: {
                ...card,
                average: average == null ? Number.NaN : average,
                sales: salesOf(entry, card.rarity),
                weekly: entry?.weekly?.[card.rarity] || null,
                fetchedAt: Number(entry?.fetchedAt) || 0
              },
              index: null
            };
          }).sort(byPriceThenTitle);
        };

        const loadFetchedRows = (key, eventName, detail = {}) => {
          if (fetchedResults.has(key)) return;
          fetchedResults.set(key, { state: 'loading' });

          // Ces chargements paginés (250 ms entre pages) dépassent largement 12 s.
          requestBridge(eventName, detail, 180000).then((response) => {
            if (closed) return;

            fetchedResults.set(key, response.ok
              ? {
                  state: 'ready',
                  rows: buildFetchedRows(Array.isArray(response.cards) ? response.cards : [])
                }
              : { state: 'error' });

            // Ne redessine que si ce filtre est toujours celui affiché.
            const tagged = !isLocalFilter(tagSelect.value) && tagSelect.value;
            const currentKey = tagged || (starredInput.checked ? STARRED_KEY : '');
            if (currentKey === key) applyFilters();
          });
        };

        // Tous les filtres sauf l'étiquette.
        const matchesFilters = (row) => (
          (!starredInput.checked || row.starred) &&
          (!raritySelect.value || row.rarity === raritySelect.value) &&
          (!duplicatesInput.checked || (Number(row.count) || 1) > 1) &&
          (!salesInput.checked || !row.sales || (Number(row.sales.recent) || 0) >= MIN_RECENT_SALES)
        );

        const applyFilters = () => {
          const starredOnly = starredInput.checked;
          const key = tagSelect.value;
          const untaggedOnly = key === UNTAGGED_KEY;
          const gifOnly = key === GIF_KEY;
          const unpricedOnly = key === UNPRICED_KEY;
          const tag = key && !isLocalFilter(key) ? knownTags.get(key) : null;
          const rarity = raritySelect.value;
          const duplicatesOnly = duplicatesInput.checked;
          const regularSalesOnly = salesInput.checked;
          const filterActive = starredOnly || untaggedOnly || gifOnly || unpricedOnly || Boolean(tag) || Boolean(rarity) ||
            duplicatesOnly || regularSalesOnly;

          let pool = filterActive || valueMode ? filterableRows : rankedRows;
          let result = null;

          if (unpricedOnly) {
            pool = allUnpricedRows;
          } else if (tag) {
            if (tag.id) loadFetchedRows(key, 'wm-average-load-tag-cards', { tagId: tag.id });
            result = fetchedResults.get(key) || null;

            // En attendant (ou en cas d'échec) : les cartes déjà connues de l'extension.
            pool = result?.state === 'ready'
              ? result.rows
              : filterableRows.filter(({ row }) => (
                  rowTags(row).some((rowTag) => tagKey(rowTag) === key)
                ));
          } else if (starredOnly) {
            loadFetchedRows(STARRED_KEY, 'wm-average-load-starred-cards');
            result = fetchedResults.get(STARRED_KEY) || null;

            if (result?.state === 'ready') {
              const fetchedIds = new Set(result.rows.map(({ row }) => row.id));
              pool = [
                ...result.rows,
                ...filterableRows.filter(({ row }) => row.starred && !fetchedIds.has(row.id))
              ].sort(byPriceThenTitle);
            }
          }

          let note = '';
          if (result?.state === 'loading') note = ' • chargement…';
          if (result?.state === 'error') note = ' • liste peut-être incomplète';

          visibleRows = pool.filter(({ row }) => (
            matchesFilters(row) &&
            (!untaggedOnly || rowTags(row).length === 0) &&
            (!gifOnly || isGifCard(row))
          ));

          const label = [
            starredOnly && 'Favoris',
            tag ? tag.name : (untaggedOnly && 'Sans étiquette') || (gifOnly && 'GIFs'),
            rarity && `Rareté ${rarity}`,
            duplicatesOnly && 'Doublons',
            regularSalesOnly && `≥ ${MIN_RECENT_SALES} ventes / 30 j`
          ].filter(Boolean).join(' • ');
          summary = { note, rarity, label: label || 'Toute la collection', whole: !filterActive && !status.incomplete };
          valueView?.restart();
          paintSummary();
          if (valueMode) return;

          renderedCount = 0;
          priceCells.clear();
          list.replaceChildren();
          list.scrollTop = 0;

          if (!visibleRows.length) {
            const empty = document.createElement('div');
            empty.className = 'wm-ranking-empty';
            empty.textContent = result?.state === 'loading'
              ? 'Chargement des cartes…'
              : 'Aucune carte ne correspond à ces filtres.';
            list.append(empty);
            return;
          }

          renderNextChunk();
        };

        starredInput.addEventListener('change', applyFilters);
        tagSelect.addEventListener('change', applyFilters);
        raritySelect.addEventListener('change', applyFilters);
        duplicatesInput.addEventListener('change', applyFilters);
        salesInput.addEventListener('change', applyFilters);

        const observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            renderNextChunk();
          }
        }, {
          root: list,
          rootMargin: '250px 0px',
          threshold: 0
        });

        priceInput.addEventListener('input', onSaleSettingsChange);
        unitInput.addEventListener('change', onSaleSettingsChange);
        durationInput.addEventListener('change', onSaleSettingsChange);

        applyFilters();
        observer.observe(sentinel);

        const close = () => {
          closed = true;
          openModalPrice = null;
          clearTimeout(summaryTimer);
          values.stop();
          priceCells.clear();
          observer.disconnect();
          overlay.remove();
        };

        closeButton.addEventListener('click', close);
        overlay.addEventListener('click', (event) => {
          if (event.target === overlay) close();
        });

        modal.append(header);
        if (cacheNotice) modal.append(cacheNotice);
        if (salesEnabled) modal.append(saleControls);
        modal.append(filters, values.root, list);
        overlay.append(modal);
        document.body.append(overlay);

        // Le menu propose toutes les étiquettes du joueur, pas seulement celles des cartes en cache.
        requestBridge('wm-average-load-tag-options').then((detail) => {
          if (closed || !detail.ok) return;
          addKnownTags(detail.tags);
          fillTagOptions();
        });

        // Marque les cartes déjà en vente au lieu de l'apprendre seulement après un clic qui échoue.
        if (salesEnabled) {
          requestBridge('wm-average-load-my-listings').then((mine) => {
            if (closed || !mine.ok || !mine.text) return;

            for (const { row } of filterableRows) {
              if (row.sale) continue;
              const ownedCardIds = Array.isArray(row.ownedCardIds) ? row.ownedCardIds : [];
              if (ownedCardIds.length && ownedCardIds.every((id) => mine.text.includes(id))) {
                setSale(row, {
                  state: 'success',
                  text: 'Déjà en vente',
                  title: 'Toutes tes copies disponibles sont déjà en vente.'
                });
              }
            }
          });
        }
      }


      window.addEventListener('wm-average-create-listing-progress', (event) => {
        const detail = event.detail || {};
        const pending = pendingMarketplaceListings.get(detail.requestId);
        if (!pending) return;

        if (detail.state === 'refreshing-id') {
          setSale(pending.row, { state: 'pending', text: 'ID expiré • recherche…' });
        } else if (detail.state === 'resolving-id') {
          setSale(pending.row, { state: 'pending', text: 'Recherche ID…' });
        }
      });

      window.addEventListener('wm-average-create-listing-result', (event) => {
        const detail = event.detail || {};
        const pending = pendingMarketplaceListings.get(detail.requestId);
        if (!pending) return;

        pendingMarketplaceListings.delete(detail.requestId);

        const { row, amount, duration } = pending;

        if (detail.needsStarredConfirmation) {
          // Classement fermé entre-temps : pas de question surprise, la vente est abandonnée.
          if (!row.sellButton?.isConnected) {
            setSale(row, null);
            return;
          }

          setSale(row, { state: 'pending', text: 'Confirmation…' });

          runtime.modalUi.showConfirmModal(
            'Vendre ton exemplaire favori ?',
            `« ${row.title} » : le seul exemplaire disponible est en favori. Le mettre en vente quand même ?`,
            { confirmLabel: 'Vendre le favori', cancelLabel: 'Garder la carte' }
          ).then((confirmed) => {
            if (!confirmed || !row.sellButton?.isConnected) {
              setSale(row, null);
              return;
            }

            requestListing({
              row,
              amount,
              duration,
              ownedCardId: detail.ownedCardId,
              allowStarred: true
            });
          });
          return;
        }

        if (detail.ok) {
          if (detail.ownedCardId) {
            const staleId = detail.staleOwnedCardId || null;

            row.ownedCardId = detail.ownedCardId;
            row.ownedCardIds = [
              ...new Set([
                ...(Array.isArray(row.ownedCardIds) ? row.ownedCardIds : [])
                  .filter((id) => id && id !== staleId),
                detail.ownedCardId
              ])
            ];

            const stored = storageGet(ALL_COLLECTION_KEY)[ALL_COLLECTION_KEY];
            if (Array.isArray(stored?.cards)) {
              const target = stored.cards.find((card) => card?.id === row.id);
              if (target) {
                target.ownedCardId = detail.ownedCardId;
                target.ownedCardIds = [
                  ...new Set([
                    ...(Array.isArray(target.ownedCardIds) ? target.ownedCardIds : [])
                      .filter((id) => id && id !== staleId),
                    detail.ownedCardId
                  ])
                ];
                storageSet({ [ALL_COLLECTION_KEY]: stored });
              }
            }
          }

          setSale(row, {
            state: 'success',
            text: 'En vente ✓',
            title: `${formatAverage(amount)} W pendant ${formatAverage(duration)} min`
          });
          return;
        }

        if (detail.notOwned) {
          const stored = storageGet(ALL_COLLECTION_KEY)[ALL_COLLECTION_KEY];

          if (Array.isArray(stored?.cards)) {
            stored.cards = stored.cards.filter((card) => card?.id !== row.id);
            storageSet({ [ALL_COLLECTION_KEY]: stored });
          }

          row.ownedCardId = null;
          row.ownedCardIds = [];

          setSale(row, {
            state: 'success',
            text: 'Plus possédée',
            title: 'Cette carte n’est plus dans ta collection.',
            unowned: true
          });
          return;
        }

        if (detail.alreadyListed) {
          setSale(row, {
            state: 'success',
            text: 'Déjà en vente',
            title: detail.error || 'Toutes tes copies disponibles sont déjà en vente.'
          });
          return;
        }

        const staleId = detail.staleOwnedCardId || (detail.ownershipError ? detail.ownedCardId : null);

        if (staleId) {
          if (row.ownedCardId === staleId) {
            row.ownedCardId = null;
          }
          row.ownedCardIds = (Array.isArray(row.ownedCardIds) ? row.ownedCardIds : [])
            .filter((id) => id && id !== staleId);

          const stored = storageGet(ALL_COLLECTION_KEY)[ALL_COLLECTION_KEY];
          if (Array.isArray(stored?.cards)) {
            const target = stored.cards.find((card) => card?.id === row.id);
            if (target) {
              if (target.ownedCardId === staleId) {
                target.ownedCardId = null;
              }
              target.ownedCardIds = (Array.isArray(target.ownedCardIds) ? target.ownedCardIds : [])
                .filter((id) => id && id !== staleId);
              storageSet({ [ALL_COLLECTION_KEY]: stored });
            }
          }
        }

        setSale(row, {
          state: 'error',
          text: detail.ownershipError ? 'ID invalide — réessayer' : 'Erreur — réessayer',
          title: detail.error || 'Impossible de mettre cette carte en vente.'
        });
      });


      return {
        openRankingModal, onPriceUpdated, estimateValue, createValuePanel,
        describeCard, summarizeCards, sortCards, filterCards, trendOf, cardsToCsv
      };
    }
  };
})();
