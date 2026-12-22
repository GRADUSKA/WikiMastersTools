(() => {
  const registry = window.__wmAverageFeatures ||= {};

  const LEDGER_KEY = 'wm_ledger_v1';
  const VIEW_KEY = 'wm_ledger_view_v1';
  const HOUR_MS = 60 * 60 * 1000;
  const DAY_MS = 24 * HOUR_MS;
  // Horloge du navigateur un peu en retard sur celle du site : pas de faux trou pour quelques minutes.
  const CLOCK_TOLERANCE_MS = 10 * 60 * 1000;
  const RARITIES = ['L', 'UR', 'SR', 'R', 'PC', 'C'];
  const PERIODS = [['1', '24 h', DAY_MS], ['7', '7 jours', 7 * DAY_MS], ['30', '30 jours', 30 * DAY_MS],
    ['90', '90 jours', 90 * DAY_MS], ['all', 'Tout', Infinity]];
  const KINDS = [['all', 'Achats et ventes'], ['buy', 'Achats'], ['sell', 'Ventes'], ['resale', 'Reventes'],
    ['good', 'Bonnes affaires'], ['bad', 'Mauvaises affaires']];
  const SORTS = [['date-desc', 'Plus récentes'], ['date-asc', 'Plus anciennes'], ['price-desc', 'Prix décroissant'],
    ['price-asc', 'Prix croissant'], ['deal-desc', 'Meilleures affaires'], ['deal-asc', 'Pires affaires'],
    ['margin-desc', 'Meilleure revente'], ['margin-asc', 'Pire revente']];
  // À moins de 10 % du prix moyen, c'est le prix du marché : ni bonne ni mauvaise affaire.
  const DEAL_THRESHOLD = 0.1;
  const PAGE_SIZE = 100;
  // ponytail: historique du solde plafonné, une valeur par changement ; à résumer par jour s'il déborde.
  const MAX_BALANCES = 20000;
  const BACKUP_DELAY_MS = 2000;

  // Achat et vente d'une même enchère restent deux lignes distinctes.
  const entryKey = (entry) => `${entry.kind}:${entry.id}`;

  function normalizeEntry(raw) {
    const id = typeof raw?.id === 'number' ? String(raw.id) : raw?.id;
    if (typeof id !== 'string' || !id || (raw.kind !== 'buy' && raw.kind !== 'sell')) return null;
    const price = Number(raw.price);
    const time = Date.parse(raw.at);
    if (!Number.isFinite(price) || price < 0 || !Number.isFinite(time)) return null;
    return {
      id,
      kind: raw.kind,
      price,
      at: new Date(time).toISOString(),
      cardId: typeof raw.cardId === 'string' && raw.cardId ? raw.cardId : null,
      title: typeof raw.title === 'string' && raw.title ? raw.title : null,
      rarity: RARITIES.includes(raw.rarity) ? raw.rarity : null
    };
  }

  function entriesOf(ledger) {
    const entries = {};
    for (const raw of Object.values(ledger?.entries || {})) {
      const entry = normalizeEntry(raw);
      if (entry) entries[entryKey(entry)] = entry;
    }
    return entries;
  }

  function uniqueGaps(gaps) {
    const byKey = new Map();
    for (const gap of gaps) {
      if (!gap || (gap.kind !== 'buy' && gap.kind !== 'sell')) continue;
      const from = Date.parse(gap.from);
      const to = Date.parse(gap.to);
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) continue;
      const clean = { kind: gap.kind, from: new Date(from).toISOString(), to: new Date(to).toISOString() };
      byKey.set(`${clean.kind}:${clean.from}:${clean.to}`, clean);
    }
    return [...byKey.values()].sort((a, b) => a.to.localeCompare(b.to));
  }

  // Une valeur par changement : deux onglets qui lisent le même solde n'en font pas deux.
  function cleanBalances(list) {
    const sorted = (Array.isArray(list) ? list : [])
      .map((point) => ({ at: Date.parse(point?.at), balance: Number(point?.balance) }))
      .filter((point) => Number.isFinite(point.at) && Number.isFinite(point.balance) && point.balance >= 0)
      .sort((a, b) => a.at - b.at);
    const kept = [];
    for (const point of sorted) {
      if (kept.at(-1)?.balance === point.balance) continue;
      kept.push({ at: new Date(point.at).toISOString(), balance: point.balance });
    }
    return kept.slice(-MAX_BALANCES);
  }

  // Jusqu'où chaque liste du site a déjà été relevée (heure du relevé).
  function seenUntilOf(ledger) {
    const seenUntil = {};
    for (const kind of ['buy', 'sell']) {
      const time = Date.parse(ledger?.seenUntil?.[kind]);
      // Journal d'une version précédente : son dernier relevé tient lieu de limite.
      const fallback = Number(ledger?.updatedAt) || 0;
      const until = Number.isFinite(time) ? time : fallback;
      if (until > 0) seenUntil[kind] = new Date(until).toISOString();
    }
    return seenUntil;
  }

  function baseLedger(ledger, now) {
    const firstSeenAt = Number(ledger?.firstSeenAt);
    return {
      entries: entriesOf(ledger),
      gaps: uniqueGaps(Array.isArray(ledger?.gaps) ? ledger.gaps : []),
      balances: cleanBalances(ledger?.balances),
      seenUntil: seenUntilOf(ledger),
      firstSeenAt: Number.isFinite(firstSeenAt) && firstSeenAt > 0 ? firstSeenAt : now,
      updatedAt: Number(ledger?.updatedAt) || 0
    };
  }

  // Rangé par enchère : relire la même liste à chaque visite du Marché ne compte rien deux fois,
  // et les transactions sorties de la liste du site restent dans le journal.
  // Trou possible : la liste était pleine et son plus ancien élément est plus récent que le relevé précédent,
  // donc des transactions faites entre les deux ont pu sortir de la liste avant d'être vues.
  function mergeLedger(ledger, capture, now = Date.now()) {
    const next = baseLedger(ledger, now);
    const gaps = [...next.gaps];
    const seenUntil = { ...next.seenUntil };

    for (const kind of ['buy', 'sell']) {
      const oldest = Date.parse(capture?.oldest?.[kind]);
      const previous = Date.parse(seenUntil[kind]);
      if (capture?.full?.[kind] && Number.isFinite(previous) && Number.isFinite(oldest) && oldest > previous + CLOCK_TOLERANCE_MS) {
        gaps.push({ kind, from: new Date(previous).toISOString(), to: new Date(oldest).toISOString() });
      }
      if (capture?.oldest && kind in capture.oldest) seenUntil[kind] = new Date(Math.max(now, previous || 0)).toISOString();
    }

    for (const raw of Array.isArray(capture?.entries) ? capture.entries : []) {
      const entry = normalizeEntry(raw);
      if (entry) next.entries[entryKey(entry)] = entry;
    }

    return { ...next, gaps: uniqueGaps(gaps), seenUntil, updatedAt: now };
  }

  // Réunion de deux copies du journal (navigateur et sauvegarde de l'extension) : rien n'est perdu.
  // À transaction égale, la première copie (celle du navigateur, la plus à jour) l'emporte.
  function unionLedgers(a, b, now = Date.now()) {
    const left = baseLedger(a, now);
    const right = baseLedger(b, now);
    const seenUntil = { ...right.seenUntil };
    for (const [kind, until] of Object.entries(left.seenUntil)) {
      if (!seenUntil[kind] || until > seenUntil[kind]) seenUntil[kind] = until;
    }
    return {
      entries: { ...right.entries, ...left.entries },
      gaps: uniqueGaps([...left.gaps, ...right.gaps]),
      balances: cleanBalances([...left.balances, ...right.balances]),
      seenUntil,
      firstSeenAt: Math.min(left.firstSeenAt, right.firstSeenAt),
      updatedAt: Math.max(left.updatedAt, right.updatedAt)
    };
  }

  function addBalance(ledger, balance, now = Date.now()) {
    const next = baseLedger(ledger, now);
    if (!Number.isFinite(balance) || balance < 0 || next.balances.at(-1)?.balance === balance) return next;
    return { ...next, balances: cleanBalances([...next.balances, { at: new Date(now).toISOString(), balance }]) };
  }

  // Le solde affiché par le site dans l'en-tête (bouton de la boutique), lu sans requête.
  // Seulement un nombre (espaces de milliers compris) : « 1,2 K » ou un texte inattendu est ignoré.
  // ponytail: un 0 est ignoré, c'est ce qu'affiche l'en-tête pendant son chargement ; un vrai solde nul n'est pas relevé.
  function parseBalance(text) {
    const raw = String(text ?? '').trim();
    if (!/^\d[\d\s  ]*$/.test(raw)) return null;
    const value = Number(raw.replace(/\D/g, ''));
    return value > 0 ? value : null;
  }

  // Une vente reprend l'achat le plus ancien encore non revendu de la même carte, dans la même rareté :
  // acheter et vendre plusieurs fois la même carte donne une plus-value par revente.
  function matchResales(entries) {
    const bought = new Map();
    const margins = new Map();
    const ordered = [...entries].sort((a, b) => (
      a.at.localeCompare(b.at) || (a.kind === b.kind ? a.id.localeCompare(b.id) : a.kind === 'buy' ? -1 : 1)
    ));

    for (const entry of ordered) {
      if (!entry.cardId) continue;
      const key = `${entry.cardId}:${entry.rarity}`;
      const queue = bought.get(key) || [];
      if (entry.kind === 'buy') {
        queue.push(entry);
        bought.set(key, queue);
      } else if (queue.length) {
        const purchase = queue.shift();
        margins.set(entryKey(entry), { margin: entry.price - purchase.price, boughtFor: purchase.price, boughtAt: purchase.at });
      }
    }

    return { margins, held: bought };
  }

  const resaleMargins = (entries) => matchResales(entries).margins;
  // Achats pas encore revendus, du plus ancien au plus récent, rangés par « carte:rareté ».
  const heldPurchases = (entries) => matchResales(entries).held;

  const foldText = (text) => String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

  // Écart avec le prix moyen de la carte dans la rareté de la transaction : acheté sous la moyenne
  // ou vendu au-dessus, c'est une bonne affaire. « gain » est ce que la transaction a rapporté
  // (ou coûté) par rapport à un échange au prix moyen.
  function dealOf(entry, average) {
    if (!(average > 0)) return null;
    const gap = (entry.price - average) / average;
    const gain = entry.kind === 'buy' ? average - entry.price : entry.price - average;
    const verdict = Math.abs(gap) < DEAL_THRESHOLD ? 'fair' : gain > 0 ? 'good' : 'bad';
    return { average, gap, gain, verdict };
  }

  // Prix moyen à la date de la transaction, d'après les semaines [lundi, moyenne, ventes] du site :
  // la semaine en question, ou la dernière qui avait des ventes. Seule vente de sa semaine,
  // la transaction serait comparée à elle-même : la semaine d'avant est plus parlante.
  function averageAt(weeks, at) {
    const day = String(at).slice(0, 10);
    const known = (Array.isArray(weeks) ? weeks : []).filter(([start, average]) => start <= day && average > 0);
    const last = known.at(-1);
    if (!last) return null;
    const sameWeek = Date.parse(at) - Date.parse(last[0]) < 7 * DAY_MS;
    const [week, average, count] = (sameWeek && last[2] <= 1 && known.at(-2)) || last;
    return { week, average, count };
  }

  // Une affaire se juge au prix du moment ; à défaut d'historique, au prix actuel.
  function compareDeal(entry, cache, average) {
    const now = average > 0 ? average : null;
    const then = averageAt(cache?.weekly?.[entry.rarity], entry.at);
    const deal = dealOf(entry, then?.average ?? now);
    if (!deal) return null;
    const count = then ? then.count : Number(cache?.sales?.[entry.rarity]?.recent);
    return { ...deal, then, now, thin: Number.isFinite(count) && count <= 1 };
  }

  function summarizeDeals(entries, deals) {
    const summary = { compared: 0, atTime: 0, gain: 0, good: 0, bad: 0, buyGap: null, sellGap: null };
    const gaps = { buy: [], sell: [] };
    for (const entry of entries) {
      const deal = deals.get(entryKey(entry));
      if (!deal) continue;
      summary.compared += 1;
      if (deal.then) summary.atTime += 1;
      summary.gain += deal.gain;
      if (deal.verdict === 'good') summary.good += 1;
      if (deal.verdict === 'bad') summary.bad += 1;
      gaps[entry.kind].push(deal.gap);
    }
    const mean = (list) => (list.length ? list.reduce((total, value) => total + value, 0) / list.length : null);
    summary.buyGap = mean(gaps.buy);
    summary.sellGap = mean(gaps.sell);
    return summary;
  }

  function filterEntries(entries, { since = -Infinity, kind = 'all', rarity = '', query = '', deals = new Map() } = {},
    margins = new Map(), fold = foldText) {
    const words = foldText(query).split(/\s+/).filter(Boolean);
    const matchesKind = (entry) => {
      if (kind === 'all') return true;
      if (kind === 'resale') return margins.has(entryKey(entry));
      if (kind === 'good' || kind === 'bad') return deals.get(entryKey(entry))?.verdict === kind;
      return entry.kind === kind;
    };
    return entries.filter((entry) => (
      Date.parse(entry.at) >= since &&
      matchesKind(entry) &&
      (!rarity || (rarity === '?' ? !entry.rarity : entry.rarity === rarity)) &&
      (!words.length || words.every((word) => fold(entry.title).includes(word)))
    ));
  }

  function sortEntries(entries, sort, margins, deals = new Map()) {
    const marginOf = (entry) => margins.get(entryKey(entry))?.margin;
    // Gain relatif : -25 % à l'achat vaut +25 % à la vente.
    const dealOfEntry = (entry) => {
      const deal = deals.get(entryKey(entry));
      return deal ? deal.gain / deal.average : undefined;
    };
    const byDate = (a, b) => b.at.localeCompare(a.at) || entryKey(a).localeCompare(entryKey(b));
    const compare = {
      'date-desc': byDate,
      'date-asc': (a, b) => a.at.localeCompare(b.at) || entryKey(a).localeCompare(entryKey(b)),
      'price-desc': (a, b) => b.price - a.price || byDate(a, b),
      'price-asc': (a, b) => a.price - b.price || byDate(a, b),
      // Sans revente, en dernier quel que soit le sens.
      'margin-desc': (a, b) => (marginOf(b) ?? -Infinity) - (marginOf(a) ?? -Infinity) || byDate(a, b),
      'margin-asc': (a, b) => (marginOf(a) ?? Infinity) - (marginOf(b) ?? Infinity) || byDate(a, b),
      // Sans prix moyen connu, en dernier quel que soit le sens.
      'deal-desc': (a, b) => (dealOfEntry(b) ?? -Infinity) - (dealOfEntry(a) ?? -Infinity) || byDate(a, b),
      'deal-asc': (a, b) => (dealOfEntry(a) ?? Infinity) - (dealOfEntry(b) ?? Infinity) || byDate(a, b)
    }[sort] || byDate;
    return [...entries].sort(compare);
  }

  function summarize(entries, margins) {
    const buys = [];
    const sells = [];
    const byRarity = new Map();
    let spent = 0;
    let earned = 0;
    let resold = 0;
    let resaleMargin = 0;
    let biggestBuy = null;
    let biggestSell = null;

    for (const entry of entries) {
      const rarity = entry.rarity || '?';
      const row = byRarity.get(rarity) || { rarity, bought: 0, spent: 0, sold: 0, earned: 0 };
      if (entry.kind === 'buy') {
        buys.push(entry);
        spent += entry.price;
        row.bought += 1;
        row.spent += entry.price;
        if (!biggestBuy || entry.price > biggestBuy.price) biggestBuy = entry;
      } else {
        sells.push(entry);
        earned += entry.price;
        row.sold += 1;
        row.earned += entry.price;
        if (!biggestSell || entry.price > biggestSell.price) biggestSell = entry;
        const resale = margins.get(entryKey(entry));
        if (resale) {
          resold += 1;
          resaleMargin += resale.margin;
        }
      }
      byRarity.set(rarity, row);
    }

    return {
      spent,
      earned,
      bought: buys.length,
      sold: sells.length,
      averageBuy: buys.length ? spent / buys.length : null,
      averageSell: sells.length ? earned / sells.length : null,
      biggestBuy,
      biggestSell,
      resold,
      resaleMargin,
      byRarity: [...RARITIES, '?'].map((rarity) => byRarity.get(rarity)).filter(Boolean)
    };
  }

  // Évolution du solde WikiBidous sur la période : tout compris (paquets, boutique, échanges, Marché).
  function balanceChange(balances, since = -Infinity) {
    if (!balances.length) return null;
    const current = balances.at(-1);
    const before = balances.filter((point) => Date.parse(point.at) <= since).at(-1);
    const start = before || balances.find((point) => Date.parse(point.at) >= since) || balances[0];
    return { current: current.balance, change: current.balance - start.balance, from: start.at, partial: !before };
  }

  function csvCell(value) {
    let text = String(value ?? '');
    // Un titre qui commence par =, +, - ou @ serait lu comme une formule par un tableur.
    if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  }

  const csvText = (lines) => `﻿${lines.map((line) => line.map(csvCell).join(';')).join('\r\n')}`;

  function downloadCsv(text, name) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = `${name}-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  function toCsv(entries, margins, deals = new Map()) {
    const lines = [['Date', 'Type', 'Rareté', 'Carte', 'Montant (W)', 'Plus-value (W)',
      'Prix moyen du moment (W)', 'Prix moyen actuel (W)', 'Écart avec la moyenne (%)', 'Enchère']];
    for (const entry of entries) {
      const deal = deals.get(entryKey(entry));
      lines.push([
        entry.at,
        entry.kind === 'buy' ? 'Achat' : 'Vente',
        entry.rarity || '',
        entry.title || '',
        entry.kind === 'buy' ? -entry.price : entry.price,
        margins.get(entryKey(entry))?.margin ?? '',
        deal?.then ? Math.round(deal.then.average) : '',
        deal?.now ? Math.round(deal.now) : '',
        deal ? Math.round(deal.gap * 100) : '',
        entry.id
      ]);
    }
    return csvText(lines);
  }

  registry.ledger = {
    entryKey, normalizeEntry, mergeLedger, unionLedgers, addBalance, parseBalance, resaleMargins,
    filterEntries, sortEntries, summarize, balanceChange, toCsv, dealOf, averageAt, compareDeal, summarizeDeals,
    heldPurchases, foldText, csvText, downloadCsv,

    create(runtime) {
      const { isCollectionPage, readStored, updateStored, readLocalValue, writeLocalValue, reportError } = runtime.core;
      const SETTING_KEY = 'ledger';
      const enabled = () => runtime.settings.isEnabled(SETTING_KEY);
      let toolbarButton = null;
      let lastBalance = null;
      let balanceObserver = null;
      let observedBalanceButton = null;
      let refreshOpenLedger = null;
      let opening = null;
      let ledgerCardIds = new Set();
      let priceRefreshTimer = null;

      // Copie dans le stockage de l'extension : elle survit à l'effacement des données du site.
      function backupRequest(type, payload = {}) {
        return new Promise((resolve) => {
          const requestId = `ledger-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
          const timeout = setTimeout(() => {
            window.removeEventListener('message', onMessage);
            resolve(null);
          }, 5000);
          function onMessage(event) {
            const message = event.data;
            if (event.source !== window || message?.source !== 'wm-average-extension' || message.requestId !== requestId) return;
            clearTimeout(timeout);
            window.removeEventListener('message', onMessage);
            resolve(message);
          }
          window.addEventListener('message', onMessage);
          window.postMessage({ source: 'wm-average-page', type, requestId, ...payload }, '*');
        });
      }

      // Une seule copie envoyée après une rafale de changements (achat + solde, par exemple).
      let pendingBackup = null;
      let backupTimer = null;
      function saveBackup(ledger, { now = false } = {}) {
        pendingBackup = ledger;
        clearTimeout(backupTimer);
        const send = () => {
          const value = pendingBackup;
          pendingBackup = null;
          if (!value) return Promise.resolve();
          return backupRequest('ledger-backup-save', { ledger: value }).then((reply) => {
            if (!reply?.ok) reportError('bilan (sauvegarde)', new Error(reply?.error || 'Sauvegarde de l’extension indisponible'));
          });
        };
        if (now) return send();
        backupTimer = setTimeout(send, BACKUP_DELAY_MS);
        return Promise.resolve();
      }

      // Si le navigateur refuse d'écrire (stockage du site effacé ou indisponible), la sauvegarde
      // de l'extension reçoit le changement : rien n'est perdu.
      async function update(change) {
        let saved;
        try {
          saved = await updateStored(LEDGER_KEY, change);
          saveBackup(saved);
        } catch (error) {
          reportError('bilan (navigateur)', error);
          const reply = await backupRequest('ledger-backup-load');
          saved = change(reply?.ledger || null);
          await saveBackup(saved, { now: true });
        }
        refreshOpenLedger?.(saved);
        return saved;
      }

      // Au chargement : chaque copie complète l'autre (navigateur effacé, ou extension réinstallée).
      const restored = (async () => {
        if (!enabled()) return;
        const reply = await backupRequest('ledger-backup-load');
        const backup = reply?.ledger || null;
        const merged = await updateStored(LEDGER_KEY, (current) => unionLedgers(current, backup));
        const backupKeys = new Set(Object.keys(baseLedger(backup, Date.now()).entries));
        const behind = !backup ||
          Object.keys(merged.entries).some((key) => !backupKeys.has(key)) ||
          merged.gaps.length > (backup.gaps?.length || 0) ||
          (merged.balances.at(-1)?.at || '') > String(backup.balances?.at(-1)?.at || '');
        if (behind) saveBackup(merged);
      })().catch((error) => reportError('bilan (restauration)', error));

      window.addEventListener('wm-average-ledger', (event) => {
        if (!enabled() || !event.detail) return;
        const capture = event.detail;
        restored
          .then(() => update((ledger) => mergeLedger(ledger, capture)))
          .catch((error) => reportError('bilan', error));
      });

      // Même choix que le bouton Paramètres : la copie bureau du bouton, sinon celle qui est visible.
      function balanceButton() {
        const buttons = [...document.querySelectorAll('button[aria-label="Ouvrir la boutique WikiBidous"]')];
        return buttons.find((button) => {
          const parent = button.parentElement;
          return parent?.classList?.contains('fixed') && parent.classList.contains('right-0') && parent.classList.contains('md:block');
        }) || buttons.find((button) => button.getClientRects().length > 0) || buttons[0] || null;
      }

      function readBalance() {
        const balance = parseBalance(observedBalanceButton?.textContent);
        if (balance == null || balance === lastBalance) return;
        lastBalance = balance;
        restored
          .then(() => update((ledger) => addBalance(ledger, balance)))
          .catch((error) => reportError('bilan (solde)', error));
      }

      // Le site met le nombre à jour sur place : on l'observe directement.
      function trackBalance() {
        if (!enabled()) return;
        const button = balanceButton();
        if (button !== observedBalanceButton) {
          balanceObserver?.disconnect();
          observedBalanceButton = button;
          balanceObserver = button ? new MutationObserver(readBalance) : null;
          balanceObserver?.observe(button, { childList: true, subtree: true, characterData: true });
        }
        readBalance();
      }

      function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
      }

      function select(options, value, label) {
        const node = el('select', 'wm-ranking-filter-tag');
        node.setAttribute('aria-label', label);
        for (const [key, text] of options) {
          const option = el('option', null, text);
          option.value = key;
          node.append(option);
        }
        node.value = options.some(([key]) => key === value) ? value : options[0][0];
        return node;
      }

      const amount = (value) => `${runtime.priceUi.formatAverage(Math.round(value))} W`;
      const signed = (value) => `${value > 0 ? '+' : value < 0 ? '−' : ''}${amount(Math.abs(value))}`;
      const tone = (value) => (value > 0 ? 'is-positive' : value < 0 ? 'is-negative' : '');
      const plural = (count, word) => `${count} ${word}${count > 1 ? 's' : ''}`;
      const shortDate = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit' });
      const time = new Intl.DateTimeFormat('fr-FR', { hour: '2-digit', minute: '2-digit' });
      const dateOnly = new Intl.DateTimeFormat('fr-FR', { day: '2-digit', month: '2-digit', year: 'numeric' });
      const day = (iso) => dateOnly.format(new Date(iso));
      const dateTime = (value) => `${shortDate.format(new Date(value))} ${time.format(new Date(value))}`;

      function stat(label, value, detail, className = '', hint = '') {
        const box = el('div', `wm-ledger-stat ${className}`.trim());
        box.append(el('span', 'wm-ledger-stat-label', label), el('strong', null, value), el('small', null, detail));
        if (hint) box.title = hint;
        return box;
      }

      function readView() {
        const saved = readLocalValue(VIEW_KEY);
        return {
          period: typeof saved?.period === 'string' ? saved.period : '30',
          kind: typeof saved?.kind === 'string' ? saved.kind : 'all',
          rarity: typeof saved?.rarity === 'string' ? saved.rarity : '',
          sort: typeof saved?.sort === 'string' ? saved.sort : 'date-desc'
        };
      }

      const percent = (gap) => {
        const value = Math.round(gap * 100);
        return `${value > 0 ? '+' : value < 0 ? '−' : ''}${Math.abs(value)} %`;
      };

      function dealHint(entry, deal) {
        const gap = Math.abs(Math.round(deal.gap * 100));
        const average = amount(deal.average);
        const lines = [{
          'buy-good': `Acheté ${gap} % sous le prix moyen (${average}) : bonne affaire, ${amount(deal.gain)} économisés.`,
          'buy-bad': `Payé ${gap} % au-dessus du prix moyen (${average}) : ${amount(-deal.gain)} de trop.`,
          'sell-good': `Vendu ${gap} % au-dessus du prix moyen (${average}) : bien vendu, ${amount(deal.gain)} de plus.`,
          'sell-bad': `Vendu ${gap} % sous le prix moyen (${average}) : ${amount(-deal.gain)} de moins.`
        }[`${entry.kind}-${deal.verdict}`] || `Proche du prix moyen (${average}).`];
        if (deal.then) {
          lines.push(`Au moment de ${entry.kind === 'buy' ? 'l’achat' : 'la vente'} : ${amount(deal.then.average)} ` +
            `(semaine du ${day(deal.then.week)}, ${plural(deal.then.count, 'vente')}).`);
        } else {
          lines.push('Prix du moment inconnu : comparé au prix actuel. Actualise le prix pour le retrouver.');
        }
        if (deal.now) {
          const { fetchedAt } = runtime.core.cacheMemory.get(entry.cardId) || {};
          lines.push(`Aujourd’hui : ${amount(deal.now)}${fetchedAt ? ` (prix relevé le ${dateTime(fetchedAt)})` : ''}.`);
        }
        if (deal.thin) lines.push('Attention : cette moyenne repose sur une seule vente, peut-être la tienne.');
        return lines.join('\n');
      }

      // Prix à (re)demander : jamais chargé, sans historique, ou plus tout récent.
      function needsPrice(id) {
        const cache = runtime.core.cacheMemory.get(id);
        return !cache?.ok || !cache.weekly || !runtime.priceLoader.isFresh(cache);
      }

      function askButton(id, className, text, hint) {
        const ask = el('button', className, text);
        ask.type = 'button';
        ask.dataset.wmAskId = id;
        ask.dataset.wmAskForce = '1';
        ask.title = hint;
        return ask;
      }

      // Pastille verte (bonne affaire), rouge (mauvaise) ou grise (prix du marché),
      // avec dessous la moyenne du moment puis celle d'aujourd'hui.
      function dealCell(entry, deal) {
        const cell = el('span', 'wm-ledger-deal');
        const pending = Boolean(entry.cardId) && runtime.priceLoader.isPending(entry.cardId);
        const canAsk = Boolean(entry.cardId && entry.title) && !pending && !runtime.priceLoader.isBlocked();
        if (deal) {
          cell.classList.add(`is-${deal.verdict}`);
          if (deal.thin) cell.classList.add('is-thin');
          cell.title = dealHint(entry, deal);
          const top = el('span', 'wm-ledger-deal-top');
          if (canAsk && needsPrice(entry.cardId)) {
            const refresh = askButton(entry.cardId, 'wm-ledger-refresh', '↻', deal.then
              ? 'Actualiser le prix moyen de cette carte (une requête)'
              : 'Retrouver le prix moyen du moment et actualiser celui d’aujourd’hui (une requête)');
            refresh.setAttribute('aria-label', `Actualiser le prix de ${entry.title}`);
            top.append(refresh);
          }
          top.append(el('b', 'wm-ledger-pill', percent(deal.gap)));
          const now = deal.now ? amount(deal.now) : '—';
          cell.append(top, el('small', null, pending
            ? 'Prix…'
            : (deal.then ? `${amount(deal.then.average).replace(/ W$/, '')} → ${now}` : `auj. ${now}`)));
          return cell;
        }
        if (!entry.cardId) return cell;
        if (pending) {
          cell.append(el('small', null, 'Prix…'));
        } else if (runtime.core.cacheMemory.get(entry.cardId)?.ok && !needsPrice(entry.cardId)) {
          cell.append(el('small', null, 'pas de moyenne'));
          cell.title = 'Aucune vente connue de cette carte dans cette rareté';
        } else if (runtime.priceLoader.isBlocked()) {
          cell.append(el('small', null, 'prix en pause'));
        } else if (canAsk) {
          cell.append(askButton(entry.cardId, 'wm-ledger-ask', 'Voir le prix',
            'Charger le prix moyen du moment et celui d’aujourd’hui (une requête)'));
        }
        return cell;
      }

      // Cartes de la liste affichée dont le prix est à demander : d'abord celles dont le prix du moment manque.
      function cardsToRefresh(list) {
        const ids = [...new Set(list.filter((entry) => entry.cardId && entry.title).map((entry) => entry.cardId))];
        const known = (id) => Number(Boolean(runtime.core.cacheMemory.get(id)?.weekly));
        return ids
          .filter((id) => !runtime.priceLoader.isPending(id) && needsPrice(id))
          .sort((a, b) => known(a) - known(b))
          .map((id) => runtime.core.cardMetaById.get(id))
          .filter(Boolean);
      }

      // Prix moyens déjà connus (aucune requête ici), dans la rareté de chaque transaction.
      // Les cartes sont enregistrées pour que « Voir le prix » puisse charger un prix manquant d'un clic.
      function dealsFor(all) {
        const cards = [...new Map(all
          .filter((entry) => entry.cardId && entry.title)
          .map((entry) => [entry.cardId, { id: entry.cardId, title: entry.title, rarity: entry.rarity }])).values()];
        runtime.priceUi.hydrateCacheForCards(cards);
        runtime.core.registerCards(cards.map(runtime.core.preserveOwnedMeta));
        const deals = new Map();
        for (const entry of all) {
          const cache = entry.cardId ? runtime.core.cacheMemory.get(entry.cardId) : null;
          const deal = cache?.ok ? compareDeal(entry, cache, runtime.priceUi.chooseAverage(cache, null, entry.rarity)) : null;
          if (deal) deals.set(entryKey(entry), deal);
        }
        return { deals, cardIds: new Set(cards.map((card) => card.id)) };
      }

      // Calculs qui ne dépendent que du journal : refaits quand il change, pas à chaque touche.
      function prepare(ledger) {
        const all = Object.values(ledger.entries);
        const folded = new Map();
        const { deals, cardIds } = dealsFor(all);
        ledgerCardIds = cardIds;
        return {
          ledger,
          all,
          deals,
          margins: resaleMargins(all),
          firstAt: all.reduce((first, entry) => (!first || entry.at < first ? entry.at : first), null),
          fold: (title) => {
            if (!folded.has(title)) folded.set(title, foldText(title));
            return folded.get(title);
          }
        };
      }

      async function buildLedgerWindow() {
        await Promise.all([restored, runtime.core.pricesReady]);
        let data = prepare(baseLedger(await readStored(LEDGER_KEY), Date.now()));
        const view = readView();
        let shown = PAGE_SIZE;

        const overlay = el('div', 'wm-modal-overlay wm-ledger-overlay');
        const modal = el('div', 'wm-modal wm-ranking-modal wm-ledger-modal');
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-label', 'Bilan WikiBidous');
        const header = el('div', 'wm-ranking-header');
        const heading = el('div');
        const subtitle = el('p');
        heading.append(el('h2', null, 'Bilan WikiBidous'), subtitle);
        const closeButton = el('button', 'wm-ranking-close', '×');
        closeButton.type = 'button';
        closeButton.setAttribute('aria-label', 'Fermer');
        header.append(heading, closeButton);

        const periods = el('div', 'wm-ledger-periods');
        for (const [key, label] of PERIODS) {
          const button = el('button', 'wm-tool-button', label);
          button.type = 'button';
          button.dataset.period = key;
          button.addEventListener('click', () => {
            view.period = key;
            shown = PAGE_SIZE;
            render();
          });
          periods.append(button);
        }

        const kindSelect = select(KINDS, view.kind, 'Type de transaction');
        const raritySelect = select([['', 'Toutes les raretés'], ...RARITIES.map((rarity) => [rarity, rarity]), ['?', 'Rareté inconnue']],
          view.rarity, 'Rareté');
        const sortSelect = select(SORTS, view.sort, 'Tri');
        const search = el('input', 'wm-ledger-search');
        search.type = 'search';
        search.placeholder = 'Rechercher une carte…';
        search.setAttribute('aria-label', 'Rechercher une carte');
        const exportButton = el('button', 'wm-tool-button', 'Exporter (CSV)');
        exportButton.type = 'button';
        exportButton.title = 'Télécharge toutes les transactions qui correspondent aux filtres, dans un fichier CSV';
        const filters = el('div', 'wm-ledger-filters');
        filters.append(kindSelect, raritySelect, search, sortSelect, exportButton);

        const values = runtime.priceUi.createValuesControl(() => cardsToRefresh(currentList));
        const body = el('div', 'wm-ledger-body');
        modal.append(header, periods, filters, values.root, body);
        overlay.append(modal);
        document.body.append(overlay);

        let currentList = [];

        function render({ focusMore = false } = {}) {
          const { ledger, all, margins, deals, firstAt, fold } = data;
          view.kind = kindSelect.value;
          view.rarity = raritySelect.value;
          view.sort = sortSelect.value;
          writeLocalValue(VIEW_KEY, { period: view.period, kind: view.kind, rarity: view.rarity, sort: view.sort });
          for (const button of periods.querySelectorAll('button')) {
            const active = button.dataset.period === view.period;
            button.classList.toggle('is-active', active);
            button.setAttribute('aria-pressed', String(active));
          }

          const period = PERIODS.find(([key]) => key === view.period) || PERIODS[2];
          const since = Number.isFinite(period[2]) ? Date.now() - period[2] : -Infinity;
          const scoped = filterEntries(all, { since, rarity: view.rarity, query: search.value }, margins, fold);
          const list = sortEntries(filterEntries(scoped, { kind: view.kind, deals }, margins), view.sort, margins, deals);
          const summary = summarize(scoped, margins);
          const dealSummary = summarizeDeals(scoped, deals);
          const balance = balanceChange(ledger.balances, since);
          currentList = list;
          values.refresh();

          subtitle.textContent = firstAt
            ? `${plural(all.length, 'transaction')} du Marché depuis le ${day(firstAt)}` +
              (ledger.updatedAt ? ` • dernier relevé le ${shortDate.format(new Date(ledger.updatedAt))} à ${time.format(new Date(ledger.updatedAt))}` : '') +
              ' • relevé à chaque passage sur le Marché, dans ce que le site affiche déjà'
            : 'Passe sur le Marché : l’extension y lit tes derniers achats et ventes pour démarrer le bilan.';

          body.replaceChildren();
          const net = summary.earned - summary.spent;
          const stats = el('div', 'wm-ledger-stats');
          stats.append(
            stat('Dépensé', amount(summary.spent), plural(summary.bought, 'achat')),
            stat('Gagné', amount(summary.earned), plural(summary.sold, 'vente')),
            stat('Solde du Marché', signed(net), 'ventes − achats', tone(net)),
            stat('Vs prix moyen', dealSummary.compared ? signed(dealSummary.gain) : '—',
              dealSummary.compared
                ? `${dealSummary.good} bonne${dealSummary.good > 1 ? 's' : ''} affaire${dealSummary.good > 1 ? 's' : ''} • ` +
                  `${dealSummary.bad} mauvaise${dealSummary.bad > 1 ? 's' : ''}`
                : 'aucun prix moyen connu',
              tone(dealSummary.gain),
              'Ce que tes achats t’ont fait économiser et tes ventes rapporter par rapport au prix moyen de chaque carte au moment de la transaction. ' +
              `Prix du moment connu pour ${dealSummary.atTime} transaction${dealSummary.atTime > 1 ? 's' : ''} sur ${scoped.length} ; ` +
              `${dealSummary.compared - dealSummary.atTime} comparée${dealSummary.compared - dealSummary.atTime > 1 ? 's' : ''} au prix actuel en attendant.`),
            stat('Reventes', signed(summary.resaleMargin),
              summary.resold
                ? `${plural(summary.resold, 'carte')} achetée${summary.resold > 1 ? 's' : ''} puis revendue${summary.resold > 1 ? 's' : ''}`
                : 'aucune carte achetée puis revendue',
              tone(summary.resaleMargin),
              'Plus-value des ventes de la période, comparées à leur achat même s’il date d’avant la période')
          );
          if (balance) {
            stats.append(stat('Solde WikiBidous', amount(balance.current),
              `${signed(balance.change)} ${balance.partial ? `depuis le ${day(balance.from)}` : 'sur la période'}`,
              `wm-ledger-balance ${tone(balance.change)}`,
              'Solde affiché par le site, relevé sur toutes les pages : son évolution compte tout (paquets, boutique, échanges, Marché)'));
          }
          body.append(stats);
          if (view.kind !== 'all') {
            body.append(el('p', 'wm-ledger-facts', 'Les totaux portent sur les achats et les ventes ; le type choisi ne filtre que la liste.'));
          }

          const facts = [];
          if (summary.averageBuy != null) facts.push(`achat moyen ${amount(summary.averageBuy)}`);
          if (summary.averageSell != null) facts.push(`vente moyenne ${amount(summary.averageSell)}`);
          if (summary.biggestBuy) facts.push(`plus gros achat ${amount(summary.biggestBuy.price)} (${summary.biggestBuy.title || 'carte inconnue'})`);
          if (summary.biggestSell) facts.push(`plus grosse vente ${amount(summary.biggestSell.price)} (${summary.biggestSell.title || 'carte inconnue'})`);
          if (dealSummary.buyGap != null) facts.push(`achats ${percent(dealSummary.buyGap)} vs moyenne`);
          if (dealSummary.sellGap != null) facts.push(`ventes ${percent(dealSummary.sellGap)} vs moyenne`);
          if (facts.length) body.append(el('p', 'wm-ledger-facts', facts.join(' • ')));

          if (summary.byRarity.length > 1) {
            const table = el('div', 'wm-ledger-rarities');
            for (const row of summary.byRarity) {
              const cell = el('div', 'wm-ledger-rarity');
              cell.append(
                el('span', 'wm-pack-recap-rarity', row.rarity === '?' ? '—' : row.rarity),
                el('span', null, `${plural(row.bought, 'achat')} · ${amount(row.spent)}`),
                el('span', null, `${plural(row.sold, 'vente')} · ${amount(row.earned)}`)
              );
              table.append(cell);
            }
            body.append(table);
          }

          for (const gap of ledger.gaps.filter((item) => Date.parse(item.to) >= since)) {
            body.append(el('p', 'wm-ledger-warning',
              `Période possiblement incomplète : des ${gap.kind === 'buy' ? 'achats' : 'ventes'} entre le ${day(gap.from)} ` +
              `et le ${day(gap.to)} ont pu sortir de la liste du site avant ton passage sur le Marché.`));
          }

          exportButton.disabled = !list.length;
          if (!list.length) {
            body.append(el('p', 'wm-gif-empty', all.length ? 'Aucune transaction ne correspond à ces filtres.' : 'Aucune transaction relevée pour l’instant.'));
            return;
          }

          const table = el('div', 'wm-ledger-list');
          table.append(el('div', 'wm-ledger-legend', 'Écart • moyenne du moment → aujourd’hui'));
          for (const entry of list.slice(0, shown)) {
            const row = el('div', `wm-ledger-row is-${entry.kind}`);
            const resale = margins.get(entryKey(entry));
            const price = el('span', 'wm-ledger-price', `${entry.kind === 'buy' ? '−' : '+'}${amount(entry.price)}`);
            if (resale) {
              const note = el('small', tone(resale.margin), `${signed(resale.margin)} (acheté ${amount(resale.boughtFor)})`);
              note.title = `Acheté le ${dateTime(resale.boughtAt)}`;
              price.append(note);
            }
            const title = (entry.title && runtime.wishlistLink?.titleLink(entry.title, 'wm-ledger-title')) ||
              el('span', 'wm-ledger-title', entry.title || 'Carte inconnue');
            row.append(
              el('span', 'wm-ledger-date', dateTime(entry.at)),
              el('span', 'wm-ledger-kind', entry.kind === 'buy' ? 'Achat' : 'Vente'),
              el('span', 'wm-pack-recap-rarity', entry.rarity || '—'),
              title,
              price,
              dealCell(entry, deals.get(entryKey(entry)))
            );
            table.append(row);
          }
          body.append(table);

          const remaining = list.length - shown;
          if (remaining > 0) {
            const more = el('button', 'wm-tool-button wm-ledger-more',
              `Afficher plus (${remaining} restante${remaining > 1 ? 's' : ''})`);
            more.type = 'button';
            more.addEventListener('click', () => {
              shown += PAGE_SIZE;
              render({ focusMore: true });
            });
            body.append(more);
            if (focusMore) more.focus();
          }
        }

        for (const control of [kindSelect, raritySelect, sortSelect]) {
          control.addEventListener('change', () => {
            shown = PAGE_SIZE;
            render();
          });
        }
        let searchTimer = null;
        search.addEventListener('input', () => {
          clearTimeout(searchTimer);
          searchTimer = setTimeout(() => {
            shown = PAGE_SIZE;
            render();
          }, 120);
        });
        exportButton.addEventListener('click', () => downloadCsv(toCsv(currentList, data.margins, data.deals), 'bilan-wikibidous'));

        const close = () => {
          overlay.remove();
          document.removeEventListener('keydown', onKeydown, true);
          refreshOpenLedger = null;
          values.stop();
        };
        function onKeydown(event) {
          if (event.key === 'Escape') {
            event.stopPropagation();
            close();
          }
        }
        document.addEventListener('keydown', onKeydown, true);
        closeButton.addEventListener('click', close);
        overlay.addEventListener('click', (event) => {
          if (event.target === overlay) close();
        });
        // Un relevé fait dans cet onglet (Marché, Mes enchères, solde qui change) met la fenêtre à jour.
        // Sans journal donné (un prix vient d'arriver), on garde le même et on recalcule les écarts.
        refreshOpenLedger = (next) => {
          if (!overlay.isConnected) return;
          data = prepare(next === undefined ? data.ledger : baseLedger(next, Date.now()));
          render();
        };

        render();
      }

      // Un double clic n'ouvre qu'une fenêtre.
      function openLedger() {
        if (document.querySelector('.wm-ledger-overlay')) return Promise.resolve();
        opening ||= buildLedgerWindow().finally(() => { opening = null; });
        return opening;
      }

      function render() {
        trackBalance();

        if (!enabled() || !isCollectionPage()) {
          toolbarButton?.remove();
          toolbarButton = null;
          return;
        }

        const bar = document.getElementById('wm-tools-bar');
        if (!bar || toolbarButton?.parentElement === bar) return;

        toolbarButton = el('button', 'wm-tool-button', 'Bilan');
        toolbarButton.type = 'button';
        toolbarButton.title = 'WikiBidous dépensés et gagnés sur le Marché, et évolution du solde';
        toolbarButton.addEventListener('click', () => {
          openLedger().catch((error) => reportError('bilan', error));
        });
        bar.append(toolbarButton);
      }

      // Un prix chargé d'un clic (ici ou ailleurs) met à jour les écarts de la fenêtre ouverte.
      function onPriceUpdated(id) {
        if (!refreshOpenLedger || !ledgerCardIds.has(id)) return;
        clearTimeout(priceRefreshTimer);
        priceRefreshTimer = setTimeout(() => refreshOpenLedger?.(), 150);
      }

      // Pour l'Estimation : ce que les cartes encore possédées ont coûté.
      async function loadHeldPurchases() {
        if (!enabled()) return new Map();
        await restored;
        return heldPurchases(Object.values(baseLedger(await readStored(LEDGER_KEY), Date.now()).entries));
      }

      return { render, openLedger, onPriceUpdated, loadHeldPurchases };
    }
  };
})();
