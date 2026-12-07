function getExtensionRuntime() {
  return (typeof browser !== 'undefined' && browser?.runtime)
    ? browser.runtime
    : (typeof chrome !== 'undefined' && chrome?.runtime)
      ? chrome.runtime
      : null;
}

const LEDGER_BACKUP_KEY = 'wm_ledger_backup_v1';

function getExtensionStorage() {
  return (typeof browser !== 'undefined' && browser?.storage?.local)
    ? browser.storage.local
    : (typeof chrome !== 'undefined' && chrome?.storage?.local)
      ? chrome.storage.local
      : null;
}

const LEDGER_MAX_BALANCES = 20000;
// ponytail: plus de 20 ans de transactions au rythme actuel ; au-delà, archiver les plus anciennes.
const LEDGER_BACKUP_MAX_CHARS = 40 * 1024 * 1024;
let ledgerBackupQueue = Promise.resolve();
const LEDGER_RARITIES = ['L', 'UR', 'SR', 'R', 'PC', 'C'];

// N'importe quel script de la page peut envoyer un message : chaque ligne est vérifiée,
// une date dans le futur est refusée, et une transaction déjà sauvegardée n'est jamais remplacée.
function cleanLedgerPart(value, now = Date.now()) {
  const maxTime = now + 24 * 60 * 60 * 1000;
  const time = (raw) => {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed <= maxTime ? parsed : null;
  };
  const entries = {};
  for (const raw of Object.values(value?.entries && typeof value.entries === 'object' ? value.entries : {})) {
    const at = time(raw?.at);
    const price = Number(raw?.price);
    if (typeof raw?.id !== 'string' || !raw.id || (raw.kind !== 'buy' && raw.kind !== 'sell') ||
      at == null || !Number.isFinite(price) || price < 0) continue;
    entries[`${raw.kind}:${raw.id}`] = {
      id: raw.id,
      kind: raw.kind,
      price,
      at: new Date(at).toISOString(),
      cardId: typeof raw.cardId === 'string' && raw.cardId ? raw.cardId : null,
      title: typeof raw.title === 'string' && raw.title ? raw.title.slice(0, 300) : null,
      rarity: LEDGER_RARITIES.includes(raw.rarity) ? raw.rarity : null
    };
  }
  const gaps = (Array.isArray(value?.gaps) ? value.gaps : [])
    .map((gap) => ({ kind: gap?.kind, from: time(gap?.from), to: time(gap?.to) }))
    .filter((gap) => (gap.kind === 'buy' || gap.kind === 'sell') && gap.from != null && gap.to != null && gap.to > gap.from)
    .map((gap) => ({ kind: gap.kind, from: new Date(gap.from).toISOString(), to: new Date(gap.to).toISOString() }));
  const balances = (Array.isArray(value?.balances) ? value.balances : [])
    .map((point) => ({ at: time(point?.at), balance: Number(point?.balance) }))
    .filter((point) => point.at != null && Number.isFinite(point.balance) && point.balance >= 0);
  const seenUntil = {};
  for (const kind of ['buy', 'sell']) {
    const until = time(value?.seenUntil?.[kind]);
    if (until != null) seenUntil[kind] = new Date(until).toISOString();
  }
  return {
    entries, gaps, balances, seenUntil,
    firstSeenAt: Number.isFinite(Number(value?.firstSeenAt)) && Number(value.firstSeenAt) > 0 ? Number(value.firstSeenAt) : null,
    updatedAt: Number.isFinite(Number(value?.updatedAt)) ? Number(value.updatedAt) : 0
  };
}

// La sauvegarde ne fait que grandir : une copie vide, partielle ou invalide envoyée par la page n'efface rien.
function mergeLedgerBackup(backup, incoming, now = Date.now()) {
  const valid = (value) => Boolean(value && typeof value === 'object' && value.entries && typeof value.entries === 'object');
  if (!valid(incoming)) return valid(backup) ? backup : null;

  const old = cleanLedgerPart(valid(backup) ? backup : null, now);
  const fresh = cleanLedgerPart(incoming, now);
  const gaps = new Map([...old.gaps, ...fresh.gaps].map((gap) => [`${gap.kind}:${gap.from}:${gap.to}`, gap]));
  const balances = [];
  for (const point of [...old.balances, ...fresh.balances].sort((a, b) => a.at - b.at)) {
    if (balances.at(-1)?.balance === point.balance) continue;
    balances.push({ at: new Date(point.at).toISOString(), balance: point.balance });
  }
  const seenUntil = { ...fresh.seenUntil };
  for (const [kind, until] of Object.entries(old.seenUntil)) {
    if (!seenUntil[kind] || until > seenUntil[kind]) seenUntil[kind] = until;
  }
  const firstSeen = [old.firstSeenAt, fresh.firstSeenAt].filter(Boolean);
  return {
    entries: { ...fresh.entries, ...old.entries },
    gaps: [...gaps.values()].sort((a, b) => a.to.localeCompare(b.to)),
    balances: balances.slice(-LEDGER_MAX_BALANCES),
    seenUntil,
    firstSeenAt: firstSeen.length ? Math.min(...firstSeen) : now,
    updatedAt: Math.max(old.updatedAt, fresh.updatedAt)
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  (() => {
    if (window.__wmAverageBootstrapInjected) return;
    window.__wmAverageBootstrapInjected = true;

    // Pont page -> stockage de l'extension : sauvegarde du bilan WikiBidous, à l'abri d'un effacement des données du site.
    window.addEventListener('message', async (event) => {
      const message = event.data;
      if (
        event.source !== window ||
        message?.source !== 'wm-average-page' ||
        typeof message.requestId !== 'string' ||
        (message.type !== 'ledger-backup-load' && message.type !== 'ledger-backup-save')
      ) {
        return;
      }

      const reply = (payload) => window.postMessage({
        source: 'wm-average-extension',
        type: `${message.type}-result`,
        requestId: message.requestId,
        ...payload
      }, '*');

      const storage = getExtensionStorage();
      if (!storage) {
        reply({ ok: false, ledger: null });
        return;
      }

      // Lectures et écritures à la suite : deux sauvegardes rapprochées ne s'écrasent pas.
      ledgerBackupQueue = ledgerBackupQueue.then(async () => {
        try {
          const backup = (await storage.get(LEDGER_BACKUP_KEY))?.[LEDGER_BACKUP_KEY] || null;
          if (message.type === 'ledger-backup-load') {
            reply({ ok: true, ledger: backup });
            return;
          }
          // Copie propre au contexte de l'extension (Firefox), et taille bornée.
          const incoming = structuredClone(message.ledger);
          if (JSON.stringify(incoming ?? null).length > LEDGER_BACKUP_MAX_CHARS) throw new Error('Sauvegarde trop volumineuse');
          const merged = mergeLedgerBackup(backup, incoming);
          if (merged && merged !== backup) await storage.set({ [LEDGER_BACKUP_KEY]: merged });
          reply({ ok: true });
        } catch (error) {
          console.warn('[WM Average] sauvegarde du bilan impossible', error);
          reply({ ok: false, ledger: null, error: String(error?.message || error) });
        }
      });
    });

    // Pont page -> contexte extension : écriture d'une image PNG dans le presse-papiers.
    window.addEventListener('message', async (event) => {
      if (event.source !== window) return;

      const message = event.data;
      if (
        !message ||
        message.source !== 'wm-average-page' ||
        typeof message.requestId !== 'string'
      ) {
        return;
      }

      if (
        message.type !== 'copy-card-image' ||
        typeof message.dataUrl !== 'string'
      ) {
        return;
      }

      const reply = (ok, error = null) => {
        window.postMessage({
          source: 'wm-average-extension',
          type: 'copy-card-image-result',
          requestId: message.requestId,
          ok,
          error
        }, '*');
      };

      try {
        const response = await fetch(message.dataUrl);
        const blob = await response.blob();

        if (
          typeof ClipboardItem === 'function' &&
          typeof navigator.clipboard?.write === 'function'
        ) {
          await navigator.clipboard.write([
            new ClipboardItem({ 'image/png': blob })
          ]);
          reply(true);
          return;
        }

        throw new Error('API de copie d’image indisponible');
      } catch (error) {
        console.error('[WM Average] copie image extension impossible', error);
        reply(false, String(error?.message || error));
      }
    });

    // Posé dès document_start : le CSS peut masquer le design WikiMasters
    // avant le premier paint, sauf si l'utilisateur a désactivé les cartes premium.
    let premiumCardsEnabled = true;
    try {
      const saved = JSON.parse(localStorage.getItem('wm_feature_settings_v1') || 'null');
      premiumCardsEnabled = saved?.premiumCards !== false;
    } catch (_) {}

    if (premiumCardsEnabled) {
      document.documentElement?.classList.add('wm-premium-cards-enabled');
    }

    const extensionRuntime = getExtensionRuntime();
    if (!extensionRuntime?.getURL) return;
    document.documentElement.dataset.wmExtensionVersion = extensionRuntime.getManifest?.().version || 'unknown';

    const paths = [
      'bridge/core.js',
      'bridge/collection.js',
      'bridge/packs.js',
      'bridge/intercept.js',
      'bridge/marketplace.js',
      'bridge/prices.js',
      'page-bridge.js',
      'features/core.js',
      'features/settings.js',
      'features/image-resolver.js',
      'features/price-ui.js',
      'features/price-loader.js',
      'features/card-extras.js',
      'features/pull-stats.js',
      'features/compact-mode.js',
      'features/trades.js',
      'features/modal-ui.js',
      'features/packs.js',
      'features/ranking.js',
      'features/collection-bulk.js',
      'features/gif-view.js',
      'features/wishlist-link.js',
      'features/ledger.js',
      'features/extra-tools.js',
      'features/theme-tracker.js',
      'features/my-bids-logic.js',
      'features/my-bids.js',
      'features/app.js',
      'content.js'
    ];

    const parent = document.head || document.documentElement;

    const injectScript = (path) => new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = extensionRuntime.getURL(path);
      script.async = false;
      script.dataset.wmAverageInjected = '1';

      script.addEventListener('load', () => resolve(), { once: true });
      script.addEventListener('error', () => {
        reject(new Error(`Impossible de charger ${path}`));
      }, { once: true });

      parent.appendChild(script);
    });

    // async = false : les scripts se téléchargent en parallèle mais s'exécutent dans l'ordre.
    Promise.all(paths.map(injectScript)).catch((error) => {
      // Évite de laisser les cartes masquées si l'initialisation de l'extension échoue.
      document.documentElement?.classList.remove('wm-premium-cards-enabled');
      console.error('[WM Average] chargement interrompu', error);
    });
  })();
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { getExtensionRuntime, mergeLedgerBackup };
}