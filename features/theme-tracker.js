(() => {
  const registry = window.__wmAverageFeatures ||= {};

  // Une page de ta liste de souhaits telle que le site l'envoie : la carte, si tu la possèdes,
  // et les amis qui l'ont (avec leurs raretés).
  function mapWishlistPage(page, now = Date.now()) {
    const ownedCounts = new Map();
    for (const id of Array.isArray(page?.ownedCardIds) ? page.ownedCardIds : []) {
      if (id) ownedCounts.set(id, (ownedCounts.get(id) || 0) + 1);
    }
    const friendOwners = page?.friendOwners && typeof page.friendOwners === 'object' ? page.friendOwners : {};
    const number = (value) => (Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null);

    return (Array.isArray(page?.cards) ? page.cards : []).map((raw) => {
      const id = raw?.id;
      const title = raw?.wikipedia_title || raw?.title;
      if (!id || !title) return null;
      const ownedCount = ownedCounts.get(id) || 0;
      const friends = (Array.isArray(friendOwners[id]) ? friendOwners[id] : [])
        .filter((friend) => friend?.username)
        .map((friend) => ({
          username: String(friend.username),
          rarities: (Array.isArray(friend.rarities) ? friend.rarities : []).filter((rarity) => typeof rarity === 'string')
        }));
      return {
        id,
        title,
        rarity: raw.rarity || null,
        category: raw.category || null,
        imageUrl: raw.image_url || null,
        wikipediaUrl: raw.wikipedia_url || null,
        atk: number(raw.atk),
        def: number(raw.def),
        owned: ownedCount > 0,
        ownedCount,
        ownershipCheckedAt: now,
        friends
      };
    }).filter(Boolean);
  }

  // Les pages vues au passage ajoutent ou mettent à jour des cartes ; seule une relecture complète
  // (« Actualiser ») remplace la liste et retire les cartes enlevées de la liste de souhaits.
  function mergeWishlist(saved, cards, { total = null, replace = false, now = Date.now() } = {}) {
    const byId = new Map(replace ? [] : (Array.isArray(saved?.cards) ? saved.cards : []).map((card) => [card.id, card]));
    for (const card of cards) byId.set(card.id, card);
    return {
      cards: [...byId.values()].sort((a, b) => a.title.localeCompare(b.title, 'fr')),
      total: Number.isFinite(total) ? total : (Number.isFinite(saved?.total) ? saved.total : null),
      refreshedAt: replace ? now : (Number(saved?.refreshedAt) || 0),
      ownershipUpdatedAt: now,
      updatedAt: now
    };
  }

  registry.themeTracker = {
    mapWishlistPage,
    mergeWishlist,

    create(runtime) {
      const {
        readLocalValue,
        writeLocalValue,
        registerCards
      } = runtime.core;

      const PAGE_ID = 'wm-theme-tracker-page';
      const NAV_ID = 'wm-theme-tracker-nav';
      const STORAGE_KEY = 'wm_families_v1';
      const CARD_BATCH = 80;
      const SEARCH_MIN_LENGTH = 2;
      const WHOLE_WORD_MAX_PAGES = 10;
      // Une page toutes les 1,5 s au plus, comme une personne qui parcourt les résultats.
      const PAGE_GAP_MS = 1500;
      const MAX_OWNERSHIP_KEYWORDS = 8;
      const MAX_OWNERSHIP_PAGES_PER_KEYWORD = 10;
      const OWNERSHIP_COVERAGE_TARGET = 0.95;
      const MAX_MARKET_PAGES_PER_CARD = 3;
      const MARKET_PAGE_SIZE = 50;
      // Recherche de toutes les manquantes : au plus 40 requêtes par clic (une page toutes les 1,5 s,
      // soit une minute environ), puis « Continuer » reprend les cartes restantes.
      const MARKET_RUN_REQUESTS = 40;
      // Un mot-clé dont les résultats dépassent 4 pages est trop large pour prouver quoi que ce soit.
      const MARKET_KEYWORD_PAGES = 4;
      const MARKET_RUN_FAILURES = 3;
      // Famille intégrée, tenue par le site : gardée à part des familles créées à la main.
      const WISHLIST_ID = 'wishlist';
      const WISHLIST_KEY = 'wm_wishlist_family_v1';
      const WISHLIST_PAGE_SIZE = 50;
      const WISHLIST_MAX_PAGES = 40;

      let activeFamilyId = null;
      let editingFamilyId = null;
      let marketFamilyId = null;
      let currentFilter = 'all';
      let currentSort = 'title';
      let visibleCount = CARD_BATCH;
      let searchState = createEmptySearchState();
      let wholeWord = false;
      let marketState = createEmptyMarketState();

      function createEmptyMarketState(familyId = null) {
        return {
          familyId,
          cards: {},
          batchLoading: false,
          batchProgress: '',
          batchError: ''
        };
      }

      function createEmptySearchState(familyId = null) {
        return {
          familyId,
          query: '',
          page: 0,
          results: [],
          hasMore: false,
          lastPage: null,
          highestKnownPage: 0,
          loading: false,
          error: '',
          requestToken: 0
        };
      }

      function isThemeRoute() {
        if (location.pathname !== '/global-collection') return false;
        try {
          return new URLSearchParams(location.search).get('wm') === 'themes';
        } catch (_) {
          return false;
        }
      }

      function isThemePage() {
        return runtime.settings.isEnabled('themeTracker') && isThemeRoute();
      }

      function normalize(value) {
        return String(value || '')
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .toLocaleLowerCase('fr')
          .replace(/[’']/g, "'")
          .replace(/[^a-z0-9' -]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
      }

      function wait(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
      }

      function familyId() {
        return `family-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      }

      function readFamilies() {
        const value = readLocalValue(STORAGE_KEY);
        return Array.isArray(value)
          ? value.filter((item) => item?.id && item?.name && Array.isArray(item.cards))
          : [];
      }

      function writeFamilies(families) {
        if (writeLocalValue(STORAGE_KEY, families)) return;

        // localStorage is shared with disposable extension caches. Large price/image
        // caches can exhaust the browser quota even though the Families payload is
        // relatively small. Families are user-created data, so preserve them and
        // evict expendable caches progressively before giving up.
        const removable = [];

        try {
          for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index);
            if (!key || key === STORAGE_KEY) continue;

            const isPriceCache = /^wm_avg_v[1234]_/.test(key);
            const isMissingImageCache = key.startsWith('wm_missing_img_v2_');
            if (!isPriceCache && !isMissingImageCache) continue;

            let timestamp = 0;
            try {
              const value = JSON.parse(localStorage.getItem(key) || 'null');
              timestamp = Number(
                value?.fetchedAt ??
                value?.checkedAt ??
                value?.updatedAt ??
                value?.createdAt
              ) || 0;
            } catch (_) {}

            removable.push({
              key,
              timestamp,
              priority: isPriceCache ? 0 : 1
            });
          }

          removable.sort((a, b) =>
            a.priority - b.priority ||
            a.timestamp - b.timestamp
          );

          const BATCH_SIZE = 25;

          for (let offset = 0; offset < removable.length; offset += BATCH_SIZE) {
            const batch = removable.slice(offset, offset + BATCH_SIZE);
            for (const entry of batch) {
              localStorage.removeItem(entry.key);
            }

            if (writeLocalValue(STORAGE_KEY, families)) {
              console.info(
                `[WM Average] quota localStorage libéré pour les Familles (${Math.min(offset + BATCH_SIZE, removable.length)} cache(s) supprimé(s))`
              );
              return;
            }
          }
        } catch (error) {
          console.debug('[WM Average] nettoyage quota Familles impossible', error);
        }

        throw new Error(
          'Impossible d’enregistrer les Familles : le stockage local du navigateur est plein.'
        );
      }

      function readWishlistFamily() {
        const saved = readLocalValue(WISHLIST_KEY);
        return {
          id: WISHLIST_ID,
          name: 'Liste de souhaits',
          builtin: true,
          coverCardId: null,
          cards: Array.isArray(saved?.cards) ? saved.cards.filter((card) => card?.id && card?.title) : [],
          total: Number.isFinite(saved?.total) ? saved.total : null,
          refreshedAt: Number(saved?.refreshedAt) || 0,
          ownershipUpdatedAt: Number(saved?.ownershipUpdatedAt) || 0,
          updatedAt: Number(saved?.updatedAt) || 0
        };
      }

      function writeWishlistFamily(family) {
        const { cards, total, refreshedAt, ownershipUpdatedAt, updatedAt } = family;
        if (!writeLocalValue(WISHLIST_KEY, { cards, total, refreshedAt, ownershipUpdatedAt, updatedAt })) {
          throw new Error('Impossible d’enregistrer la liste de souhaits : le stockage local du navigateur est plein.');
        }
      }

      function getFamily(id) {
        if (id === WISHLIST_ID) return readWishlistFamily();
        return readFamilies().find((item) => item.id === id) || null;
      }

      function saveFamily(family) {
        if (family.id === WISHLIST_ID) {
          writeWishlistFamily(family);
          return;
        }
        const families = readFamilies();
        const index = families.findIndex((item) => item.id === family.id);
        if (index >= 0) families[index] = family;
        else families.unshift(family);
        writeFamilies(families);
      }

      function removeFamily(id) {
        writeFamilies(readFamilies().filter((item) => item.id !== id));
      }

      function formatDate(timestamp) {
        if (!timestamp) return '';
        try {
          return new Intl.DateTimeFormat('fr-FR', {
            day: 'numeric',
            month: 'short',
            year: 'numeric'
          }).format(new Date(timestamp));
        } catch (_) {
          return '';
        }
      }

      function wikipediaUrlForTitle(title) {
        const slug = encodeURIComponent(String(title || '').trim().replace(/ /g, '_'));
        return slug ? `https://fr.wikipedia.org/wiki/${slug}` : null;
      }

      function bytesToBase64Url(bytes) {
        let binary = '';
        const chunkSize = 0x8000;

        for (let offset = 0; offset < bytes.length; offset += chunkSize) {
          const chunk = bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize));
          binary += String.fromCharCode(...chunk);
        }

        return btoa(binary)
          .replace(/\+/g, '-')
          .replace(/\//g, '_')
          .replace(/=+$/g, '');
      }

      function base64UrlToBytes(value) {
        const normalized = String(value || '')
          .replace(/-/g, '+')
          .replace(/_/g, '/');
        const padding = '='.repeat((4 - (normalized.length % 4 || 4)) % 4);
        const binary = atob(normalized + padding);
        const bytes = new Uint8Array(binary.length);

        for (let index = 0; index < binary.length; index += 1) {
          bytes[index] = binary.charCodeAt(index);
        }

        return bytes;
      }

      async function compressBytes(bytes) {
        if (typeof CompressionStream !== 'function') return null;

        const stream = new Blob([bytes])
          .stream()
          .pipeThrough(new CompressionStream('gzip'));

        return new Uint8Array(await new Response(stream).arrayBuffer());
      }

      async function decompressBytes(bytes) {
        if (typeof DecompressionStream !== 'function') {
          throw new Error('La décompression gzip n’est pas disponible dans ce navigateur.');
        }

        const stream = new Blob([bytes])
          .stream()
          .pipeThrough(new DecompressionStream('gzip'));

        return new Uint8Array(await new Response(stream).arrayBuffer());
      }

      function compactFamilyPayload(family) {
        const cards = Array.isArray(family?.cards) ? family.cards : [];
        const coverIndex = family?.coverCardId
          ? cards.findIndex((card) => card.id === family.coverCardId)
          : -1;

        return [
          String(family?.name || '').trim(),
          coverIndex,
          cards.map((card) => [
            String(card?.id || ''),
            String(card?.title || ''),
            card?.rarity || '',
            card?.category || '',
            card?.imageUrl || '',
            Number.isFinite(Number(card?.atk)) ? Number(card.atk) : '',
            Number.isFinite(Number(card?.def)) ? Number(card.def) : ''
          ])
        ];
      }

      async function encodeFamilyCode(family) {
        const json = JSON.stringify(compactFamilyPayload(family));
        const rawBytes = new TextEncoder().encode(json);
        const rawCode = `F0.${bytesToBase64Url(rawBytes)}`;

        try {
          const compressed = await compressBytes(rawBytes);
          if (compressed) {
            const compressedCode = `F1.${bytesToBase64Url(compressed)}`;
            if (compressedCode.length < rawCode.length) return compressedCode;
          }
        } catch (_) {}

        return rawCode;
      }

      async function decodeFamilyCode(rawCode) {
        const code = String(rawCode || '').replace(/\s+/g, '').trim();
        if (!code) throw new Error('Colle un code de famille.');

        const separator = code.indexOf('.');
        if (separator <= 0) throw new Error('Code de famille invalide.');

        const version = code.slice(0, separator);
        const encoded = code.slice(separator + 1);
        if (!encoded) throw new Error('Code de famille invalide.');

        let bytes = base64UrlToBytes(encoded);

        if (version === 'F1') {
          bytes = await decompressBytes(bytes);
        } else if (version !== 'F0') {
          throw new Error('Version de famille non prise en charge.');
        }

        let payload;
        try {
          payload = JSON.parse(new TextDecoder().decode(bytes));
        } catch (_) {
          throw new Error('Le code de famille est corrompu.');
        }

        if (!Array.isArray(payload) || payload.length < 3) {
          throw new Error('Format de famille invalide.');
        }

        const name = String(payload[0] || '').trim();
        const coverIndex = Number(payload[1]);
        const rows = Array.isArray(payload[2]) ? payload[2] : [];

        if (!name || name.length > 120) {
          throw new Error('Nom de famille invalide.');
        }
        if (rows.length > 5000) {
          throw new Error('Cette famille contient trop de cartes.');
        }

        const cards = [];
        const seen = new Set();

        for (const row of rows) {
          if (!Array.isArray(row) || row.length < 2) continue;

          const id = String(row[0] || '').trim();
          const title = String(row[1] || '').trim();
          if (!id || !title || seen.has(id)) continue;
          seen.add(id);

          const rarity = ['L', 'UR', 'SR', 'R', 'PC', 'C'].includes(row[2])
            ? row[2]
            : 'C';
          const atk = row[5] === '' || row[5] == null ? null : Number(row[5]);
          const def = row[6] === '' || row[6] == null ? null : Number(row[6]);

          cards.push({
            id,
            title,
            rarity,
            category: String(row[3] || '').trim() || null,
            imageUrl: String(row[4] || '').trim() || null,
            wikipediaUrl: wikipediaUrlForTitle(title),
            atk: atk != null && Number.isFinite(atk) ? atk : null,
            def: def != null && Number.isFinite(def) ? def : null,
            owned: null,
            ownedCount: 0
          });
        }

        const importedCoverId =
          Number.isInteger(coverIndex) &&
          coverIndex >= 0 &&
          coverIndex < rows.length
            ? String(rows[coverIndex]?.[0] || '')
            : null;

        const now = Date.now();
        return {
          id: familyId(),
          name,
          cards: cards.sort((a, b) => a.title.localeCompare(b.title, 'fr')),
          coverCardId: importedCoverId && seen.has(importedCoverId)
            ? importedCoverId
            : null,
          createdAt: now,
          updatedAt: now,
          ownershipUpdatedAt: null,
          mode: 'manual'
        };
      }

      async function copyText(value) {
        const text = String(value || '');

        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
          }
        } catch (_) {}

        const textarea = document.createElement('textarea');
        textarea.value = text;
        textarea.setAttribute('readonly', '');
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.append(textarea);
        textarea.select();

        let copied = false;
        try {
          copied = document.execCommand('copy');
        } catch (_) {}

        textarea.remove();
        return copied;
      }

      function ensureNavLink() {
        if (!runtime.settings.isEnabled('themeTracker')) {
          document.getElementById(NAV_ID)?.remove();
          return;
        }

        let link = document.getElementById(NAV_ID);

        if (!link) {
          const anchor =
            document.querySelector('nav a[href="/collection"]') ||
            document.querySelector('nav a[href="/global-collection"]');

          if (!anchor?.parentElement) return;

          link = document.createElement('a');
          link.id = NAV_ID;
          link.href = '/global-collection?wm=themes';
          link.className = 'wm-family-nav flex items-center gap-3 px-4 py-3 rounded-xl text-sm font-medium transition-all duration-200';

          const icon = document.createElement('span');
          icon.className = 'wm-family-nav-icon';
          icon.innerHTML = `
            <svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="7" height="7" rx="2"></rect>
              <rect x="14" y="4" width="7" height="7" rx="2"></rect>
              <rect x="3" y="14" width="7" height="7" rx="2"></rect>
              <rect x="14" y="14" width="7" height="7" rx="2"></rect>
            </svg>`;

          const label = document.createElement('span');
          label.textContent = 'Familles';

          link.append(icon, label);
          anchor.insertAdjacentElement('afterend', link);
        }

        link.classList.toggle('is-active', isThemePage());
        if (isThemePage()) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }

      async function fetchJson(url, init = {}) {
        const parsed = new URL(url, location.origin);
        const maxAttempts = 4;
        let lastError = null;

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          try {
            const response = await fetch(parsed.toString(), {
              method: 'GET',
              credentials: init.credentials ?? 'include',
              headers: { accept: '*/*', ...(init.headers || {}) }
            });

            if (!response.ok) {
              const error = new Error(`HTTP ${response.status}`);
              error.status = response.status;
              throw error;
            }

            return response.json();
          } catch (error) {
            lastError = error;
            const status = Number(error?.status);
            const retryable =
              !Number.isFinite(status) ||
              status === 408 ||
              status === 425 ||
              status >= 500;

            if (!retryable || attempt >= maxAttempts) break;
            await wait(Math.min(4000, 500 * (2 ** (attempt - 1))));
          }
        }

        throw lastError || new Error('Requête WikiMasters impossible');
      }

      function ownedCountsFromIds(ids) {
        const counts = new Map();
        for (const id of Array.isArray(ids) ? ids : []) {
          if (!id) continue;
          counts.set(id, (counts.get(id) || 0) + 1);
        }
        return counts;
      }

      function mapGlobalCard(raw, ownedCounts = new Map()) {
        const card = raw?.card || raw;
        const id = raw?.card_id || card?.id;
        const title = card?.wikipedia_title || card?.title;
        if (!id || !title) return null;

        const ownedCount = ownedCounts.get(id) || 0;

        return {
          id,
          title,
          rarity: card?.rarity || raw?.rarity || null,
          category: card?.category || raw?.category || null,
          imageUrl: card?.image_url || raw?.image_url || null,
          wikipediaUrl: card?.wikipedia_url || raw?.wikipedia_url || null,
          atk: Number.isFinite(Number(card?.atk ?? raw?.atk)) ? Number(card?.atk ?? raw?.atk) : null,
          def: Number.isFinite(Number(card?.def ?? raw?.def)) ? Number(card?.def ?? raw?.def) : null,
          owned: ownedCount > 0,
          ownedCount,
          ownershipCheckedAt: Date.now()
        };
      }

      async function searchGlobalCards(query, page = 0) {
        const clean = String(query || '').trim();
        if (clean.length < SEARCH_MIN_LENGTH) {
          return { cards: [], hasMore: false };
        }

        const json = await fetchJson(
          `/api/cards?page=${page}&q=${encodeURIComponent(clean)}&sort=rarity`,
          { credentials: 'include' }
        );

        const ownedCounts = ownedCountsFromIds(json?.ownedCardIds);
        const cards = (Array.isArray(json?.cards) ? json.cards : [])
          .map((raw) => mapGlobalCard(raw, ownedCounts))
          .filter(Boolean);

        return {
          cards,
          hasMore: typeof json?.searchHasMore === 'boolean'
            ? json.searchHasMore
            : cards.length >= 50
        };
      }

      function wordsOf(value) {
        return ` ${normalize(value).replace(/[^a-z0-9]+/g, ' ').trim()} `;
      }

      function matchesWholeWord(card, query) {
        const wanted = wordsOf(query);
        return wanted.trim() !== '' && [card.title, card.category].some((value) => wordsOf(value).includes(wanted));
      }

      // Le site cherche des sous-chaînes (« tri » trouve « actrice ») : on parcourt ses pages
      // et on ne garde que les mots entiers du titre ou de la catégorie.
      async function searchWholeWord(query) {
        const cards = [];
        for (let page = 0; page < WHOLE_WORD_MAX_PAGES; page += 1) {
          const result = await searchGlobalCards(query, page);
          cards.push(...result.cards.filter((card) => matchesWholeWord(card, query)));
          if (!result.hasMore) return { cards, truncated: false };
          await wait(PAGE_GAP_MS);
        }
        return { cards, truncated: true };
      }

      function familyStats(family) {
        const cards = Array.isArray(family?.cards) ? family.cards : [];
        const owned = cards.filter((card) => card.owned === true).length;
        const missing = cards.filter((card) => card.owned === false).length;
        const unchecked = cards.filter((card) => card.owned == null).length;
        const total = cards.length;

        return {
          total,
          owned,
          missing,
          unchecked,
          percent: total ? Math.round((owned / total) * 100) : 0
        };
      }

      function registerFamilyCards(family) {
        registerCards((family?.cards || []).map((card) => ({
          id: card.id,
          title: card.title,
          rarity: card.rarity,
          imageUrl: card.imageUrl,
          wikipediaUrl: card.wikipediaUrl,
          count: Math.max(1, card.ownedCount || 1)
        })));
      }

      function addCardToFamily(familyIdValue, card) {
        const family = getFamily(familyIdValue);
        if (!family || !card?.id) return false;
        if (family.cards.some((item) => item.id === card.id)) return false;

        family.cards.push({ ...card });
        family.cards.sort((a, b) => a.title.localeCompare(b.title, 'fr'));
        family.updatedAt = Date.now();
        saveFamily(family);
        registerFamilyCards(family);
        return true;
      }

      function removeCardFromFamily(familyIdValue, cardId) {
        const family = getFamily(familyIdValue);
        if (!family) return false;

        const next = family.cards.filter((card) => card.id !== cardId);
        if (next.length === family.cards.length) return false;

        family.cards = next;
        if (family.coverCardId === cardId) family.coverCardId = null;
        family.updatedAt = Date.now();
        saveFamily(family);
        return true;
      }

      function setFamilyCoverCard(familyIdValue, cardId) {
        const family = getFamily(familyIdValue);
        if (!family || !family.cards.some((card) => card.id === cardId)) return false;

        family.coverCardId = cardId;
        family.updatedAt = Date.now();
        saveFamily(family);
        return true;
      }

      const OWNERSHIP_STOPWORDS = new Set([
        'avec', 'dans', 'pour', 'sans', 'sous', 'chez', 'entre', 'vers', 'plus',
        'moins', 'ainsi', 'comme', 'dont', 'leur', 'leurs', 'cette', 'celui', 'celle',
        'ceux', 'elles', 'elle', 'lui', 'des', 'les', 'une', 'un', 'du', 'de', 'la',
        'le', 'et', 'en', 'au', 'aux', 'sur', 'par', 'est', 'sont', 'être',
        'groupe', 'type', 'genre', 'forme', 'personne', 'personnes', 'article'
      ]);

      function tokenizeOwnershipText(value) {
        return normalize(value)
          .split(' ')
          .map((token) => token.trim())
          .filter((token) =>
            token.length >= 4 &&
            !OWNERSHIP_STOPWORDS.has(token) &&
            !/^\d+$/.test(token)
          );
      }

      function ownershipCorpus(card) {
        return normalize([card?.title, card?.category].filter(Boolean).join(' '));
      }

      function buildOwnershipKeywords(cards) {
        const familyIds = new Set(cards.map((card) => card.id).filter(Boolean));
        const corpusById = new Map(
          cards
            .filter((card) => card?.id)
            .map((card) => [card.id, ownershipCorpus(card)])
        );
        const coverage = new Map();

        const addCandidate = (candidate) => {
          const clean = normalize(candidate);
          if (!clean || clean.length < 4 || OWNERSHIP_STOPWORDS.has(clean)) return;

          // Le corpus est fixe : un mot déjà balayé donnerait exactement le même ensemble.
          if (coverage.has(clean)) return;

          const set = new Set();
          coverage.set(clean, set);

          for (const [id, corpus] of corpusById) {
            if (corpus.includes(clean)) set.add(id);
          }
        };

        for (const card of cards) {
          const titleTokens = tokenizeOwnershipText(card?.title);
          const categoryTokens = tokenizeOwnershipText(card?.category);

          for (const token of [...titleTokens, ...categoryTokens]) addCandidate(token);

          for (const tokens of [titleTokens, categoryTokens]) {
            for (let index = 0; index < tokens.length - 1; index += 1) {
              addCandidate(`${tokens[index]} ${tokens[index + 1]}`);
            }
          }
        }

        const selected = [];
        const covered = new Set();

        while (
          selected.length < MAX_OWNERSHIP_KEYWORDS &&
          covered.size / Math.max(1, familyIds.size) < OWNERSHIP_COVERAGE_TARGET
        ) {
          let best = null;

          for (const [keyword, ids] of coverage) {
            if (selected.includes(keyword)) continue;

            let gain = 0;
            for (const id of ids) {
              if (!covered.has(id)) gain += 1;
            }
            if (!gain) continue;

            const words = keyword.split(' ').filter(Boolean).length;
            const specificity = words >= 2 ? 1.25 : 1;
            const score = gain * specificity;

            if (!best || score > best.score) {
              best = { keyword, score };
            }
          }

          if (!best) break;
          selected.push(best.keyword);
          for (const id of coverage.get(best.keyword) || []) covered.add(id);
        }

        return { keywords: selected, coverageByKeyword: coverage };
      }

      function createMarketplaceIcon() {
        const span = document.createElement('span');
        span.className = 'wm-family-market-icon';
        span.innerHTML = `
          <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="m14 13-8.381 8.38a1 1 0 0 1-3.001-3l8.384-8.381"></path>
            <path d="m16 16 6-6"></path>
            <path d="m21.5 10.5-8-8"></path>
            <path d="m8 8 6-6"></path>
            <path d="m8.5 7.5 8 8"></path>
          </svg>`;
        return span;
      }

      function setMarketplaceButtonContent(button, label) {
        button.replaceChildren(createMarketplaceIcon(), document.createTextNode(label));
      }

      function marketplacePrice(auction) {
        const values = [
          auction?.effective_bid,
          auction?.current_bid,
          auction?.listing_base_amount,
          auction?.base_amount
        ];

        for (const value of values) {
          const number = Number(value);
          if (Number.isFinite(number) && number > 0) return number;
        }

        return null;
      }

      function formatMarketplaceEnd(value) {
        if (!value) return '';
        try {
          return new Intl.DateTimeFormat('fr-FR', {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
          }).format(new Date(value));
        } catch (_) {
          return '';
        }
      }

      function marketCardState(cardId) {
        return marketState.cards?.[cardId] || {
          loading: false,
          error: '',
          listings: [],
          searchedAt: 0
        };
      }

      function setMarketCardState(familyIdValue, cardId, next) {
        const currentCards = marketState.familyId === familyIdValue
          ? (marketState.cards || {})
          : {};

        marketState = {
          ...(marketState.familyId === familyIdValue ? marketState : createEmptyMarketState(familyIdValue)),
          familyId: familyIdValue,
          cards: {
            ...currentCards,
            [cardId]: {
              ...marketCardState(cardId),
              ...next
            }
          }
        };
      }

      // Lit les annonces d'une recherche du site. « complete » dit si toutes les pages ont été lues :
      // sinon, une carte absente des résultats peut quand même être en vente plus loin.
      async function readMarketplaceQuery(query, wantedIds, maxPages) {
        const listingsById = new Map();
        let complete = false;
        let requests = 0;

        for (let page = 1; page <= maxPages; page += 1) {
          const json = await fetchJson(
            `/api/marketplace?page=${page}&limit=${MARKET_PAGE_SIZE}&sort=recent&q=${encodeURIComponent(query)}`,
            { credentials: 'include' }
          );
          requests += 1;

          const auctions = Array.isArray(json?.auctions) ? json.auctions : [];

          for (const auction of auctions) {
            const cardId = auction?.card_id || auction?.card?.id;
            if (
              !auction?.id ||
              !cardId ||
              !wantedIds.has(cardId) ||
              (auction.status && auction.status !== 'active')
            ) {
              continue;
            }

            listingsById.set(auction.id, auction);
          }

          if (json?.hasMore === false || auctions.length < MARKET_PAGE_SIZE) {
            complete = true;
            break;
          }
          if (page < maxPages) await wait(PAGE_GAP_MS);
        }

        return { listings: [...listingsById.values()], complete, requests };
      }

      async function searchMarketplaceQuery(query, missingIds) {
        return (await readMarketplaceQuery(query, missingIds, MAX_MARKET_PAGES_PER_CARD)).listings;
      }

      // La recherche du site est une sous-chaîne, sans accents, du titre suivi de la catégorie :
      // « metal americain » trouve « groupe de metal américain », pas « americain metal ».
      // Une carte est donc sûrement dans les résultats d'un mot-clé contenu dans ce texte.
      function marketplaceCandidates(cards) {
        const corpusById = new Map(cards.map((card) => [card.id, ownershipCorpus(card)]));
        const candidates = new Map();

        const add = (raw, kind) => {
          const keyword = normalize(raw);
          if (keyword.length < SEARCH_MIN_LENGTH || candidates.has(keyword)) return;
          const ids = new Set();
          for (const [id, corpus] of corpusById) {
            if (corpus.includes(keyword)) ids.add(id);
          }
          if (ids.size) candidates.set(keyword, { keyword, ids, kind });
        };

        for (const card of cards) {
          const titleTokens = tokenizeOwnershipText(card.title);
          const categoryTokens = tokenizeOwnershipText(card.category);
          for (const tokens of [titleTokens, categoryTokens]) {
            for (const token of tokens) add(token, 'word');
            for (let index = 0; index < tokens.length - 1; index += 1) add(`${tokens[index]} ${tokens[index + 1]}`, 'phrase');
          }
          // Le titre entier : seul recours pour « OXT » ou « .bat », et la requête la plus précise.
          add(String(card.title || '').replace(/\s*\([^)]*\)\s*$/, ''), 'title');
        }

        return [...candidates.values()];
      }

      // Le mot-clé qui vérifie le plus de cartes restantes ; à égalité, le plus précis.
      function pickMarketplaceKeyword(candidates, remainingIds, tooBroad) {
        let best = null;
        for (const candidate of candidates) {
          if (tooBroad.has(candidate.keyword)) continue;
          let gain = 0;
          for (const id of candidate.ids) if (remainingIds.has(id)) gain += 1;
          if (!gain) continue;
          const score = gain + (candidate.kind === 'title' ? 0.5 : candidate.kind === 'phrase' ? 0.25 : 0);
          if (!best || score > best.score) best = { ...candidate, score, gain };
        }
        return best;
      }

      async function searchAllMissingMarketplace(family) {
        const missingCards = (family?.cards || []).filter((card) => card.owned === false && card.id && card.title);
        if (!missingCards.length) return;

        // On reprend là où le clic précédent s'est arrêté ; tout est déjà vérifié : on recommence.
        let targets = missingCards.filter((card) => !marketCardState(card.id).searchedAt);
        if (!targets.length) {
          marketState = createEmptyMarketState(family.id);
          targets = missingCards;
        }

        const missingIds = new Set(missingCards.map((card) => card.id));
        const remainingIds = new Set(targets.map((card) => card.id));
        const candidates = marketplaceCandidates(targets);
        const tooBroad = new Set();
        const listingsByCard = new Map();
        const verified = new Set();
        let requests = 0;
        let failures = 0;
        let searches = 0;

        const listingCount = () => [...listingsByCard.values()].reduce((sum, map) => sum + map.size, 0);
        const progress = () => {
          marketState = {
            ...(marketState.familyId === family.id ? marketState : createEmptyMarketState(family.id)),
            familyId: family.id,
            batchLoading: true,
            batchProgress: `Recherche ${searches} • ${missingCards.length - remainingIds.size} / ${missingCards.length} vérifiées • ${listingCount()} annonce${listingCount() > 1 ? 's' : ''}`,
            batchError: ''
          };
          if (marketFamilyId === family.id) renderPageContent();
        };
        progress();

        while (remainingIds.size && requests < MARKET_RUN_REQUESTS && failures < MARKET_RUN_FAILURES) {
          const choice = pickMarketplaceKeyword(candidates, remainingIds, tooBroad);
          if (!choice) break;
          searches += 1;

          try {
            // Une page de plus doit pouvoir vérifier au moins deux cartes : un mot qui n'en couvre
            // que deux ou trois n'a droit qu'à une page avant d'être jugé trop large.
            const pages = Math.max(1, Math.min(MARKET_KEYWORD_PAGES, Math.floor(choice.gain / 2)));
            const result = await readMarketplaceQuery(
              choice.keyword,
              missingIds,
              Math.min(pages, MARKET_RUN_REQUESTS - requests)
            );
            requests += result.requests;

            for (const auction of result.listings) {
              const cardId = auction.card_id || auction.card?.id;
              const current = listingsByCard.get(cardId) || new Map();
              current.set(auction.id, auction);
              listingsByCard.set(cardId, current);
              if (remainingIds.delete(cardId)) verified.add(cardId);
            }

            // Toutes les pages lues : une carte couverte mais absente n'est vraiment pas en vente.
            // Sinon le mot est trop large : il ne prouve rien pour les autres cartes.
            if (result.complete) {
              for (const id of choice.ids) {
                if (remainingIds.delete(id)) verified.add(id);
              }
            } else {
              tooBroad.add(choice.keyword);
            }
          } catch (error) {
            requests += 1;
            failures += 1;
            tooBroad.add(choice.keyword);
          }

          progress();
          if (remainingIds.size && requests < MARKET_RUN_REQUESTS) await wait(PAGE_GAP_MS);
        }

        const now = Date.now();
        const nextCards = { ...(marketState.cards || {}) };
        for (const id of verified) {
          const found = listingsByCard.get(id);
          nextCards[id] = { loading: false, error: '', listings: found ? [...found.values()] : [], searchedAt: now };
        }

        const left = remainingIds.size;
        marketState = {
          familyId: family.id,
          cards: nextCards,
          batchLoading: false,
          batchProgress: '',
          batchError: failures >= MARKET_RUN_FAILURES
            ? 'Le site ne répond plus aux recherches : réessaie dans quelques minutes.'
            : '',
          batchNote: left
            ? `${left} carte${left > 1 ? 's' : ''} restent à vérifier : clique « Continuer la recherche », ou cherche-les une par une.`
            : ''
        };

        if (marketFamilyId === family.id) renderPageContent();
      }

      function marketplaceQueriesForCard(card) {
        const rawTitle = String(card?.title || '').trim();
        if (!rawTitle) return [];

        const queries = [];
        const seen = new Set();

        const add = (value) => {
          const clean = String(value || '')
            .replace(/[()[\]{}]/g, ' ')
            .replace(/[,:;!?]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();

          const key = normalize(clean);
          if (key.length < SEARCH_MIN_LENGTH || seen.has(key)) return;
          seen.add(key);
          queries.push(clean);
        };

        // Le moteur Marketplace répond mieux au titre principal qu'aux
        // qualificatifs Wikipédia entre parenthèses.
        add(
          rawTitle
            .replace(/\s*\([^)]*\)\s*$/g, '')
            .replace(/\s*\[[^\]]*\]\s*$/g, '')
            .replace(/\s*\{[^}]*\}\s*$/g, '')
            .trim()
        );

        add(rawTitle);

        const meaningful = normalize(rawTitle)
          .split(' ')
          .filter((token) =>
            token.length >= 4 &&
            !OWNERSHIP_STOPWORDS.has(token) &&
            !/^\d+$/.test(token)
          );

        // En dernier recours, tente le terme le plus distinctif. Le card_id
        // reste le filtre de vérité, donc une requête texte plus large est sûre.
        if (meaningful.length) {
          const distinctive = [...meaningful]
            .sort((a, b) => b.length - a.length)[0];
          add(distinctive);
        }

        return queries.slice(0, 3);
      }

      async function searchMarketplaceCard(family, card) {
        if (!family?.id || !card?.id || !card?.title) return;

        setMarketCardState(family.id, card.id, {
          loading: true,
          error: '',
          listings: []
        });
        renderPageContent();

        const queries = marketplaceQueriesForCard(card);
        const listingsById = new Map();
        let lastError = null;

        for (const query of queries) {
          try {
            const listings = await searchMarketplaceQuery(
              query,
              new Set([card.id])
            );

            for (const auction of listings) {
              if (auction?.id) listingsById.set(auction.id, auction);
            }

            // Dès qu'une variante retrouve cette carte par card_id, inutile
            // d'élargir davantage la recherche.
            if (listingsById.size) break;
          } catch (error) {
            lastError = error;
          }
        }

        if (listingsById.size || !lastError) {
          setMarketCardState(family.id, card.id, {
            loading: false,
            error: '',
            listings: [...listingsById.values()],
            searchedAt: Date.now()
          });
        } else {
          setMarketCardState(family.id, card.id, {
            loading: false,
            error: String(lastError?.message || lastError),
            listings: [],
            searchedAt: Date.now()
          });
        }

        if (marketFamilyId === family.id) renderPageContent();
      }

      function openMissingMarketplace(family) {
        marketFamilyId = family.id;

        if (marketState.familyId !== family.id) {
          marketState = createEmptyMarketState(family.id);
        }

        renderPageContent();
      }

      function mapOwnedEntry(entry) {
        const card = entry?.card;
        const id = entry?.card_id || card?.id;
        if (!id) return null;

        return {
          id,
          count: Math.max(1, Number(entry?.count) || 1),
          ownedCardId: entry?.id || null
        };
      }

      async function searchOwnedByKeyword(keyword, familyIds, report, index, total) {
        const found = new Map();
        let firstPageSize = 0;
        let complete = false;

        for (let page = 0; page < MAX_OWNERSHIP_PAGES_PER_KEYWORD; page += 1) {
          const json = await fetchJson(
            `/api/my-collection?sort=rarity&q=${encodeURIComponent(keyword)}&page=${page}&stats=0`,
            { credentials: 'include' }
          );
          const rows = Array.isArray(json?.collection)
            ? json.collection
            : Array.isArray(json?.cards)
              ? json.cards
              : [];

          if (page === 0) firstPageSize = rows.length;

          for (const row of rows) {
            const owned = mapOwnedEntry(row);
            if (!owned || !familyIds.has(owned.id)) continue;

            const previous = found.get(owned.id) || {
              id: owned.id,
              count: 0,
              ownedCardIds: new Set()
            };

            previous.count += owned.count;
            if (owned.ownedCardId) previous.ownedCardIds.add(owned.ownedCardId);
            found.set(owned.id, previous);
          }

          report({
            percent: 10 + Math.round(((index + (page + 1) / MAX_OWNERSHIP_PAGES_PER_KEYWORD) / Math.max(1, total)) * 82),
            title: 'Mes cartes',
            detail: `${index + 1}/${total} : “${keyword}” • ${found.size.toLocaleString('fr-FR')} retrouvée(s)`
          });

          const hasMore = typeof json?.searchHasMore === 'boolean'
            ? json.searchHasMore
            : null;

          if (!rows.length || hasMore === false) {
            complete = true;
            break;
          }

          if (hasMore == null && firstPageSize > 0 && rows.length < firstPageSize) {
            complete = true;
            break;
          }

          await wait(PAGE_GAP_MS);
        }

        return {
          cards: [...found.values()].map((item) => ({
            id: item.id,
            count: Math.max(item.count, item.ownedCardIds.size || 1),
            ownedCardIds: [...item.ownedCardIds]
          })),
          complete
        };
      }

      async function completeOwnedCards(family, report) {
        const cards = family?.cards || [];
        if (!cards.length) return family;

        const plan = buildOwnershipKeywords(cards);
        const keywords = plan.keywords;

        if (!keywords.length) {
          throw new Error('Impossible de trouver des termes utiles pour vérifier cette famille.');
        }

        const familyIds = new Set(cards.map((card) => card.id).filter(Boolean));
        const owned = new Map();
        const verifiedIds = new Set();
        let failedSearches = 0;

        report({
          percent: 5,
          title: 'Mes cartes',
          detail: `${keywords.length} recherche(s) ciblée(s) pour ${cards.length.toLocaleString('fr-FR')} cartes…`
        });

        for (let index = 0; index < keywords.length; index += 1) {
          try {
            const result = await searchOwnedByKeyword(
              keywords[index],
              familyIds,
              report,
              index,
              keywords.length
            );

            for (const item of result.cards) {
              const previous = owned.get(item.id) || {
                id: item.id,
                count: 0,
                ownedCardIds: new Set()
              };
              previous.count = Math.max(previous.count, item.count || 1);
              for (const ownedId of item.ownedCardIds || []) previous.ownedCardIds.add(ownedId);
              owned.set(item.id, previous);
            }

            if (result.complete) {
              for (const id of plan.coverageByKeyword.get(keywords[index]) || []) {
                verifiedIds.add(id);
              }
            }
          } catch (error) {
            failedSearches += 1;
            console.debug('[WM Average] vérification de possession ignorée', keywords[index], error);
          }
        }

        // Le site bloque ou ne répond pas : ne pas afficher « Terminé » sur un résultat vide.
        if (failedSearches === keywords.length) {
          throw new Error('Vérification impossible, réessaie plus tard.');
        }

        const nextCards = cards.map((card) => {
          const ownedInfo = owned.get(card.id);
          if (ownedInfo) {
            return {
              ...card,
              owned: true,
              ownedCount: Math.max(ownedInfo.count, ownedInfo.ownedCardIds.size || 1),
              ownershipCheckedAt: Date.now()
            };
          }

          if (verifiedIds.has(card.id)) {
            return {
              ...card,
              owned: false,
              ownedCount: 0,
              ownershipCheckedAt: Date.now()
            };
          }

          // Une recherche ciblée incomplète ne doit pas effacer un statut
          // exact connu lors de l'ajout manuel de la carte.
          return { ...card };
        });

        const updated = {
          ...family,
          cards: nextCards,
          ownershipUpdatedAt: Date.now(),
          updatedAt: family.updatedAt || Date.now()
        };

        saveFamily(updated);

        report({
          percent: 100,
          title: 'Terminé',
          detail: `${nextCards.filter((card) => card.owned === true).length.toLocaleString('fr-FR')} carte(s) possédée(s) retrouvée(s).`
        });

        return updated;
      }

      function createFamilyCard(family) {
        const stats = familyStats(family);
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wm-family-card';

        const representative =
          family.cards.find((card) => card.id === family.coverCardId) ||
          family.cards.find((card) => card.imageUrl) ||
          family.cards[0] ||
          null;
        const imageUrl = representative?.imageUrl || null;

        const thumb = document.createElement('span');
        thumb.className = 'wm-family-card-thumb';

        if (imageUrl) {
          const image = document.createElement('img');
          image.src = imageUrl;
          image.alt = '';
          image.loading = 'lazy';
          thumb.append(image);
        } else {
          thumb.textContent = family.builtin ? '♡' : '✦';
        }

        const body = document.createElement('span');
        body.className = 'wm-family-card-body';

        const title = document.createElement('strong');
        title.textContent = family.name;

        const numbers = document.createElement('span');
        numbers.className = 'wm-family-card-numbers';

        if (family.builtin) {
          button.classList.add('is-builtin');
          const withFriends = family.cards.filter((card) => card.friends?.length && card.owned === false).length;
          numbers.textContent = stats.total
            ? `${stats.total} souhaitée${stats.total > 1 ? 's' : ''}` +
              (withFriends ? ` • ${withFriends} chez des amis` : '')
            : 'Remplie depuis ta liste de souhaits du site';
        } else if (!stats.total) {
          numbers.textContent = 'Famille vide';
        } else if (!family.ownershipUpdatedAt) {
          numbers.textContent = `${stats.total} carte${stats.total > 1 ? 's' : ''} • collection non chargée`;
        } else {
          numbers.textContent = `${stats.owned} / ${stats.total} possédée${stats.owned > 1 ? 's' : ''}`;
        }

        const progress = document.createElement('span');
        progress.className = 'wm-family-progress';
        const fill = document.createElement('span');
        fill.style.width = `${stats.percent}%`;
        progress.append(fill);

        body.append(title, numbers, progress);
        button.append(thumb, body);
        button.setAttribute('aria-label', `Ouvrir la famille ${family.name}`);

        button.addEventListener('click', () => {
          activeFamilyId = family.id;
          editingFamilyId = null;
          marketFamilyId = null;
          marketState = createEmptyMarketState(family.id);
          currentFilter = 'all';
          visibleCount = CARD_BATCH;
          if (searchState.familyId !== family.id) {
            searchState = createEmptySearchState(family.id);
          }
          renderPageContent();
        });

        return button;
      }

      function createAddCard() {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'wm-family-add-card';
        button.innerHTML = '<span>+</span><strong>Créer une famille</strong>';
        button.addEventListener('click', openCreateModal);
        return button;
      }

      function buildHome() {
        const wrap = document.createElement('div');
        wrap.className = 'wm-family-home';

        const heading = document.createElement('div');
        heading.className = 'wm-family-page-head';

        const copy = document.createElement('div');

        const devNote = document.createElement('p');
        devNote.className = 'wm-family-dev-note';
        devNote.textContent = 'Si les devs veulent que je travaille pour eux, j’ai un Master 2 en conception logicielle et je suis très gentil.';

        const title = document.createElement('h1');
        title.textContent = 'Familles';

        const intro = document.createElement('div');
        intro.className = 'wm-family-intro';

        const introMain = document.createElement('p');
        introMain.textContent = 'Crée tes propres familles, choisis les cartes qui en font partie et charge ta collection pour voir celles que tu possèdes. ' +
          'La famille « Liste de souhaits » se remplit toute seule depuis ta liste de souhaits du site, et montre quels amis ont les cartes qui te manquent.';

        const marketHighlight = document.createElement('strong');
        marketHighlight.className = 'wm-family-market-highlight';
        marketHighlight.textContent = 'Le mode Marché te permet de rechercher en un seul clic toutes les cartes manquantes de ta famille actuellement en vente.';

        const introShare = document.createElement('p');
        introShare.textContent = 'Tu peux aussi importer ou exporter une famille pour la partager. Dans le futur, j’ajouterai sûrement des familles préfaites si des gens m’en envoient.';

        intro.append(introMain, marketHighlight, introShare);
        copy.append(devNote, title, intro);

        const homeActions = document.createElement('div');
        homeActions.className = 'wm-family-home-actions';

        const importButton = document.createElement('button');
        importButton.type = 'button';
        importButton.className = 'wm-family-secondary';
        importButton.textContent = 'Importer une famille';
        importButton.addEventListener('click', openImportModal);

        homeActions.append(importButton);
        heading.append(copy, homeActions);

        const grid = document.createElement('div');
        grid.className = 'wm-family-grid';

        const families = readFamilies();
        grid.append(createFamilyCard(readWishlistFamily()));

        if (!families.length) {
          const empty = document.createElement('div');
          empty.className = 'wm-family-empty';
          empty.innerHTML = '<strong>Aucune famille</strong><span>Crée une famille puis ajoute les cartes que tu veux.</span>';

          const emptyButton = document.createElement('button');
          emptyButton.type = 'button';
          emptyButton.className = 'wm-family-primary';
          emptyButton.textContent = 'Créer une famille';
          emptyButton.addEventListener('click', openCreateModal);

          const importEmptyButton = document.createElement('button');
          importEmptyButton.type = 'button';
          importEmptyButton.className = 'wm-family-secondary';
          importEmptyButton.textContent = 'Importer une famille';
          importEmptyButton.addEventListener('click', openImportModal);

          const emptyActions = document.createElement('div');
          emptyActions.className = 'wm-family-empty-actions';
          emptyActions.append(emptyButton, importEmptyButton);

          empty.append(emptyActions);
          grid.append(empty);
        } else {
          families.forEach((family) => grid.append(createFamilyCard(family)));
          grid.append(createAddCard());
        }

        wrap.append(heading, grid);
        return wrap;
      }

      function filteredCards(family) {
        let cards = [...family.cards];

        if (currentFilter === 'owned') cards = cards.filter((card) => card.owned === true);
        if (currentFilter === 'missing') cards = cards.filter((card) => card.owned === false);
        if (currentFilter === 'unchecked') cards = cards.filter((card) => card.owned == null);
        if (currentFilter === 'friends') cards = cards.filter((card) => card.owned === false && card.friends?.length);

        const byTitle = (a, b) => a.title.localeCompare(b.title, 'fr');
        if (currentSort === 'title') return cards.sort(byTitle);
        // Sans prix connu : en dernier, quel que soit le sens.
        const direction = currentSort === 'price-asc' ? 1 : -1;
        return cards
          .map((card) => ({ card, price: priceOf(card) }))
          .sort((a, b) => (
            (a.price == null) - (b.price == null) ||
            (a.price == null ? 0 : direction * (a.price - b.price)) ||
            byTitle(a.card, b.card)
          ))
          .map(({ card }) => card);
      }

      // Prix moyen connu de la carte, dans sa rareté ; rien n'est demandé au site ici.
      function priceOf(card) {
        const entry = runtime.core.cacheMemory.get(card.id);
        const average = entry ? runtime.priceUi.chooseAverage(entry, null, card.rarity || null) : null;
        return Number.isFinite(average) ? average : null;
      }

      function familyValue(family) {
        runtime.priceUi.hydrateCacheForCards(family.cards);
        const value = { owned: 0, missing: 0, missingPriced: 0, unpriced: 0, noSales: 0 };
        for (const card of family.cards) {
          const price = priceOf(card);
          if (price == null) {
            // Prix déjà demandé mais sans vente dans cette rareté : un clic n'y changerait rien.
            if (runtime.core.cacheMemory.get(card.id)?.ok) value.noSales += 1;
            else value.unpriced += 1;
          } else if (card.owned === true) {
            value.owned += price * Math.max(1, Number(card.ownedCount) || 1);
          } else if (card.owned === false) {
            value.missing += price;
            value.missingPriced += 1;
          }
        }
        return value;
      }

      function valueLine(family) {
        const value = familyValue(family);
        const amount = (number) => `${runtime.priceUi.formatAverage(Math.round(number))} W`;
        const missingCount = family.cards.filter((card) => card.owned === false).length;
        const parts = [];
        if (family.cards.some((card) => card.owned === true)) parts.push(`Valeur de tes cartes ≈ ${amount(value.owned)}`);
        if (missingCount) {
          const partial = value.missingPriced < missingCount ? ` (${value.missingPriced} sur ${missingCount} au prix connu)` : '';
          parts.push(`${family.builtin ? 'Tes souhaits manquants coûteraient' : 'Pour compléter'} ≈ ${amount(value.missing)}${partial}`);
        }
        if (value.unpriced) parts.push(`${value.unpriced} carte${value.unpriced > 1 ? 's' : ''} sans prix chargé : clique « Voir le prix » sur une carte`);
        if (value.noSales) parts.push(`${value.noSales} sans vente connue dans leur rareté`);
        return parts.join(' • ');
      }

      // Un prix chargé d'un clic met à jour sa carte et les totaux de la famille affichée.
      function onPriceUpdated(id) {
        if (!activeFamilyId || !isThemePage()) return;
        const page = document.getElementById(PAGE_ID);
        if (!page) return;
        for (const element of page.querySelectorAll(`[data-wm-card-id="${CSS.escape(id)}"]`)) {
          runtime.priceUi.renderCollectionCard(id, element);
        }
        const line = page.querySelector('[data-role="value"]');
        const family = getFamily(activeFamilyId);
        if (line && family) line.textContent = valueLine(family);
      }

      function createRealCard(family, card, editing) {
        const element = runtime.cardExtras.createCardElement(card, {
          owned: card.owned,
          ownedCount: card.ownedCount || 0
        });

        if (!element) return null;
        // Badge de prix de la collection : prix moyen, ou « Voir le prix » pour le charger d'un clic.
        runtime.priceUi.renderCollectionCard(card.id, element);

        const slot = document.createElement('div');
        slot.className = 'wm-family-card-slot relative isolate group';
        if (card.owned === false) slot.classList.add('is-missing');
        if (editing && family.coverCardId === card.id) slot.classList.add('is-cover-card');

        slot.append(element);

        const friends = card.owned === false ? friendsLabel(card) : '';
        if (friends) {
          const note = document.createElement('div');
          note.className = 'wm-family-friends';
          note.textContent = `Chez ${friends}`;
          note.title = 'Amis qui possèdent cette carte : de quoi leur proposer un échange';
          slot.append(note);
        }

        if (editing) {
          const controls = document.createElement('div');
          controls.className = 'wm-family-edit-controls';

          const cover = document.createElement('button');
          cover.type = 'button';
          cover.className = 'wm-family-cover-button';

          if (family.coverCardId === card.id) {
            cover.classList.add('is-selected');
            cover.textContent = '★ Image actuelle';
            cover.disabled = true;
          } else {
            cover.textContent = '☆ Utiliser comme image';
            cover.addEventListener('click', () => {
              if (!setFamilyCoverCard(family.id, card.id)) return;
              renderPageContent();
            });
          }

          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'wm-family-card-remove';
          remove.textContent = 'Retirer';
          remove.addEventListener('click', () => {
            if (!removeCardFromFamily(family.id, card.id)) return;
            visibleCount = CARD_BATCH;
            renderPageContent();
          });

          controls.append(cover, remove);
          slot.append(controls);
        }

        return slot;
      }

      function renderDetailGrid(family, container, options = {}) {
        const cards = filteredCards(family);
        const grid = container.querySelector('[data-role="cards"]');
        const count = container.querySelector('[data-role="count"]');
        const more = container.querySelector('[data-role="more"]');
        if (!grid || !count || !more) return;

        registerFamilyCards(family);

        const append = Boolean(options.append);
        const previousVisible = append
          ? Math.min(Number(grid.dataset.visibleCount) || 0, cards.length)
          : 0;
        const nextVisible = Math.min(visibleCount, cards.length);

        if (!append) grid.replaceChildren();

        const fragment = document.createDocumentFragment();
        const editing = editingFamilyId === family.id;

        for (const card of cards.slice(previousVisible, nextVisible)) {
          const element = createRealCard(family, card, editing);
          if (element) fragment.append(element);
        }

        grid.append(fragment);
        grid.dataset.visibleCount = String(nextVisible);
        count.textContent = `${cards.length.toLocaleString('fr-FR')} carte${cards.length > 1 ? 's' : ''}`;

        if (nextVisible < cards.length) {
          more.hidden = false;
          more.textContent = `Afficher ${Math.min(CARD_BATCH, cards.length - nextVisible)} de plus`;
        } else {
          more.hidden = true;
        }

        requestAnimationFrame(() => runtime.cardExtras.renderCardExtras());
      }

      function createMarketplaceOffer(auction) {
        const link = document.createElement('a');
        link.className = 'wm-family-market-offer';
        link.href = `/marketplace/${encodeURIComponent(auction.id)}`;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';

        const priceValue = marketplacePrice(auction);
        const price = document.createElement('strong');
        price.textContent = priceValue == null
          ? 'Voir l’annonce'
          : `${new Intl.NumberFormat('fr-FR').format(priceValue)} WikiBidous`;

        const meta = document.createElement('span');
        const seller = auction?.seller?.username
          ? `par ${auction.seller.username}`
          : '';
        const end = formatMarketplaceEnd(auction?.end_at);
        meta.textContent = [seller, end ? `fin ${end}` : ''].filter(Boolean).join(' • ');

        const badges = document.createElement('span');
        badges.className = 'wm-family-market-offer-badges';

        if (auction?.is_shiny || auction?.card?.is_shiny) {
          const shiny = document.createElement('em');
          shiny.textContent = 'Shiny';
          badges.append(shiny);
        }

        const arrow = document.createElement('span');
        arrow.className = 'wm-family-market-arrow';
        arrow.textContent = '↗';

        const copy = document.createElement('span');
        copy.className = 'wm-family-market-offer-copy';
        copy.append(price, meta);

        link.append(copy, badges, arrow);
        return link;
      }

      function buildMarketplacePanel(family) {
        const panel = document.createElement('section');
        panel.className = 'wm-family-market-panel';

        const header = document.createElement('div');
        header.className = 'wm-family-market-head';

        const copy = document.createElement('div');
        const title = document.createElement('h2');
        title.textContent = 'Marché des cartes manquantes';

        const subtitle = document.createElement('p');
        subtitle.textContent = 'Cherche une carte par son nom, ou toutes les manquantes d’un coup : l’extension choisit les mots-clés ' +
          'qui en couvrent le plus, lit tous leurs résultats et ne déclare « aucune annonce » que si la recherche est complète. ' +
          'Au plus 40 requêtes par clic ; « Continuer » reprend les cartes restantes.';
        copy.append(title, subtitle);

        const missingForButton = (family.cards || []).filter((card) => card.owned === false);
        const checkedForButton = missingForButton.filter((card) => marketCardState(card.id).searchedAt).length;
        const resume = checkedForButton > 0 && checkedForButton < missingForButton.length;

        const searchAll = document.createElement('button');
        searchAll.type = 'button';
        searchAll.className = 'wm-family-primary wm-family-market-all';
        searchAll.textContent = marketState.batchLoading
          ? 'Recherche en cours…'
          : resume
            ? `Continuer la recherche (${missingForButton.length - checkedForButton})`
            : checkedForButton
              ? 'Tout rechercher à nouveau'
              : 'Rechercher toutes les manquantes';
        searchAll.disabled = Boolean(marketState.batchLoading);
        searchAll.addEventListener('click', () => searchAllMissingMarketplace(family));

        header.append(copy, searchAll);
        panel.append(header);

        const missingCards = (family.cards || [])
          .filter((card) => card.owned === false)
          .sort((a, b) => a.title.localeCompare(b.title, 'fr'));

        const summary = document.createElement('div');
        summary.className = 'wm-family-market-summary';

        const searchedCount = missingCards.filter((card) => {
          const state = marketCardState(card.id);
          return state.loading || state.searchedAt;
        }).length;

        const availableCount = missingCards.filter((card) => {
          const state = marketCardState(card.id);
          return Array.isArray(state.listings) && state.listings.length > 0;
        }).length;

        if (marketState.batchLoading) {
          summary.dataset.mode = 'loading';
          summary.textContent = marketState.batchProgress || 'Recherche des cartes manquantes…';
        } else if (marketState.batchError) {
          summary.dataset.mode = 'error';
          summary.textContent = `Recherche globale interrompue : ${marketState.batchError}`;
        } else {
          summary.textContent = searchedCount
            ? `${searchedCount} / ${missingCards.length} vérifiée${searchedCount > 1 ? 's' : ''} • ${availableCount} en vente` +
              (marketState.batchNote ? ` • ${marketState.batchNote}` : '')
            : `${missingCards.length} carte${missingCards.length > 1 ? 's' : ''} manquante${missingCards.length > 1 ? 's' : ''} • aucune requête lancée pour le moment`;
        }

        panel.append(summary);

        const groups = document.createElement('div');
        groups.className = 'wm-family-market-groups';

        for (const card of missingCards) {
          const state = marketCardState(card.id);
          const offers = [...(state.listings || [])].sort((a, b) => {
            const endA = Date.parse(a?.end_at || '');
            const endB = Date.parse(b?.end_at || '');
            const validA = Number.isFinite(endA);
            const validB = Number.isFinite(endB);

            if (validA && validB && endA !== endB) {
              return endA - endB;
            }

            if (validA !== validB) {
              return validA ? -1 : 1;
            }

            return 0;
          });

          const group = document.createElement('article');
          group.className = 'wm-family-market-card';

          const identity = document.createElement('div');
          identity.className = 'wm-family-market-card-head';

          const thumb = document.createElement('div');
          thumb.className = 'wm-family-market-thumb';

          if (card.imageUrl) {
            const image = document.createElement('img');
            image.src = card.imageUrl;
            image.alt = '';
            image.loading = 'lazy';
            image.decoding = 'async';
            thumb.append(image);
          } else {
            const image = document.createElement('img');
            image.src = '/logo.png';
            image.alt = 'WikiMasters';
            image.loading = 'lazy';
            image.decoding = 'async';
            image.className = 'wm-family-market-logo';
            thumb.append(image);
          }

          const cardCopy = document.createElement('div');
          const cardTitle = document.createElement('strong');
          cardTitle.textContent = card.title;

          const cardMeta = document.createElement('span');
          const stateCopy = state.loading
            ? 'Recherche en cours…'
            : state.error
              ? 'Erreur de recherche'
              : state.searchedAt
                ? offers.length
                  ? `${offers.length} annonce${offers.length > 1 ? 's' : ''} trouvée${offers.length > 1 ? 's' : ''}`
                  : 'Aucune annonce'
                : 'Pas encore recherchée';

          cardMeta.textContent = [card.rarity, stateCopy]
            .filter(Boolean)
            .join(' • ');

          cardCopy.append(cardTitle, cardMeta);

          const search = document.createElement('button');
          search.type = 'button';
          search.className = 'wm-family-secondary wm-family-market-search';
          search.textContent = state.loading
            ? 'Recherche…'
            : state.searchedAt
              ? 'Rechercher à nouveau'
              : 'Chercher sur le marché';
          search.disabled = state.loading || Boolean(marketState.batchLoading);
          search.addEventListener('click', () => searchMarketplaceCard(family, card));

          identity.append(thumb, cardCopy, search);
          group.append(identity);

          if (state.error) {
            const error = document.createElement('div');
            error.className = 'wm-family-market-card-status is-error';
            error.textContent = `Impossible de vérifier cette carte : ${state.error}`;
            group.append(error);
          } else if (state.searchedAt && !state.loading && !offers.length) {
            const none = document.createElement('div');
            none.className = 'wm-family-market-card-status';
            none.textContent = 'Aucune annonce active trouvée pour cette carte.';
            group.append(none);
          } else if (offers.length) {
            const offerList = document.createElement('div');
            offerList.className = 'wm-family-market-offers';

            const visibleOffers = offers.slice(0, 4);
            for (const offer of visibleOffers) {
              offerList.append(createMarketplaceOffer(offer));
            }

            if (offers.length > visibleOffers.length) {
              const details = document.createElement('details');
              details.className = 'wm-family-market-more';

              const summaryMore = document.createElement('summary');
              const extraCount = offers.length - visibleOffers.length;
              summaryMore.textContent = `Voir ${extraCount} autre${extraCount > 1 ? 's' : ''} annonce${extraCount > 1 ? 's' : ''}`;

              const extra = document.createElement('div');
              for (const offer of offers.slice(visibleOffers.length)) {
                extra.append(createMarketplaceOffer(offer));
              }

              details.append(summaryMore, extra);
              offerList.append(details);
            }

            group.append(offerList);
          }

          groups.append(group);
        }

        panel.append(groups);
        return panel;
      }

      function buildDetail(family) {
        const stats = familyStats(family);
        const wrap = document.createElement('div');
        wrap.className = 'wm-family-detail';

        const top = document.createElement('div');
        top.className = 'wm-family-detail-top';

        const back = document.createElement('button');
        back.type = 'button';
        back.className = 'wm-family-link-button';
        back.textContent = '← Familles';
        back.addEventListener('click', () => {
          activeFamilyId = null;
          editingFamilyId = null;
          marketFamilyId = null;
          marketState = createEmptyMarketState();
          renderPageContent();
        });

        const actions = document.createElement('div');
        actions.className = 'wm-family-actions';

        const editing = editingFamilyId === family.id;
        const marketMode = !editing && marketFamilyId === family.id;
        wrap.classList.toggle('is-editing', editing);
        wrap.classList.toggle('is-market-mode', marketMode);

        function createMarketToggle() {
          const market = document.createElement('button');
          market.type = 'button';
          market.className = marketMode
            ? 'wm-family-primary wm-family-market-toggle'
            : 'wm-family-secondary wm-family-market-toggle';
          setMarketplaceButtonContent(
            market,
            marketMode
              ? 'Retour aux cartes'
              : `Marché des manquantes (${stats.missing})`
          );
          market.title = marketMode
            ? 'Quitter le mode Marché'
            : 'Chercher les cartes manquantes actuellement en vente';

          market.addEventListener('click', () => {
            if (marketMode) {
              marketFamilyId = null;
              renderPageContent();
            } else {
              openMissingMarketplace(family);
            }
          });
          return market;
        }

        if (editing) {
          const manage = document.createElement('button');
          manage.type = 'button';
          manage.className = 'wm-family-primary';
          manage.textContent = '+ Ajouter des cartes';
          manage.addEventListener('click', () => openCardManager(family.id));

          const done = document.createElement('button');
          done.type = 'button';
          done.className = 'wm-family-secondary';
          done.textContent = 'Terminer';
          done.addEventListener('click', () => {
            editingFamilyId = null;
            renderPageContent();
          });

          const remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'wm-family-danger';
          remove.textContent = 'Supprimer';
          remove.addEventListener('click', () => {
            if (!window.confirm(`Supprimer « ${family.name} » ?`)) return;
            removeFamily(family.id);
            activeFamilyId = null;
            editingFamilyId = null;
            renderPageContent();
          });

          actions.append(manage, done, remove);
        } else if (family.builtin) {
          // Tenue par le site : ni modification à la main ni chargement à part, la page donne déjà ce que tu possèdes.
          const refresh = document.createElement('button');
          refresh.type = 'button';
          refresh.className = 'wm-family-primary';
          refresh.textContent = 'Actualiser';
          refresh.title = 'Relit toute ta liste de souhaits sur le site (une page toutes les 1,5 s) et retire les cartes que tu en as enlevées';
          refresh.addEventListener('click', refreshWishlist);

          const exportButton = document.createElement('button');
          exportButton.type = 'button';
          exportButton.className = 'wm-family-secondary';
          exportButton.textContent = 'Exporter';
          exportButton.disabled = family.cards.length === 0;
          exportButton.addEventListener('click', () => openExportModal(family.id));

          const market = family.ownershipUpdatedAt && stats.missing > 0 ? createMarketToggle() : null;
          actions.append(...[refresh, market, exportButton].filter(Boolean));
        } else {
          const neverLoaded = !family.ownershipUpdatedAt && family.cards.length > 0;

          const complete = document.createElement('button');
          complete.type = 'button';
          complete.className = neverLoaded
            ? 'wm-family-primary wm-family-load-attention'
            : 'wm-family-secondary';
          complete.textContent = 'Charger mes cartes';
          complete.disabled = family.cards.length === 0;
          complete.title = neverLoaded
            ? 'Charge ta collection pour identifier les cartes que tu possèdes.'
            : 'Actualise les cartes que tu possèdes dans cette famille.';
          complete.addEventListener('click', () => syncOwnedFamily(family.id));

          const exportButton = document.createElement('button');
          exportButton.type = 'button';
          exportButton.className = 'wm-family-secondary';
          exportButton.textContent = 'Exporter';
          exportButton.addEventListener('click', () => openExportModal(family.id));

          const edit = document.createElement('button');
          edit.type = 'button';
          edit.className = neverLoaded ? 'wm-family-secondary' : 'wm-family-primary';
          edit.textContent = 'Modifier';
          edit.addEventListener('click', () => {
            marketFamilyId = null;
            marketState = createEmptyMarketState(family.id);
            editingFamilyId = family.id;
            renderPageContent();
          });

          if (family.ownershipUpdatedAt && stats.missing > 0) {
            actions.append(complete, createMarketToggle(), exportButton, edit);
          } else {
            actions.append(complete, exportButton, edit);
          }
        }

        top.append(back, actions);

        const editBanner = document.createElement('div');
        editBanner.className = 'wm-family-edit-banner';
        editBanner.hidden = !editing;
        editBanner.innerHTML = '<strong>Mode édition</strong><span>Ajoute, retire ou choisis la carte de couverture.</span>';

        const heading = document.createElement('div');
        heading.className = 'wm-family-detail-head';

        const copy = document.createElement('div');
        const title = document.createElement('h1');
        title.textContent = family.name;

        const info = document.createElement('p');
        if (family.builtin) {
          const parts = [`${stats.total.toLocaleString('fr-FR')} carte${stats.total > 1 ? 's' : ''} souhaitée${stats.total > 1 ? 's' : ''}`];
          parts.push(family.refreshedAt ? `relue en entier le ${formatDate(family.refreshedAt)}` : 'jamais relue en entier');
          if (family.total != null && family.total !== stats.total) {
            parts.push(`${family.total.toLocaleString('fr-FR')} sur le site : clique « Actualiser »`);
          }
          parts.push('mise à jour quand tu parcours ta liste de souhaits dans « Toutes les cartes »');
          info.textContent = parts.join(' • ');
        } else {
          const ownershipCopy = family.ownershipUpdatedAt
            ? `Collection chargée le ${formatDate(family.ownershipUpdatedAt)}`
            : 'Collection non chargée';
          info.textContent = `${stats.total.toLocaleString('fr-FR')} carte${stats.total > 1 ? 's' : ''} • ${ownershipCopy}`;
        }

        const value = document.createElement('p');
        value.className = 'wm-family-value';
        value.dataset.role = 'value';
        value.textContent = valueLine(family);
        value.title = 'Prix moyens déjà chargés, dans la rareté de chaque carte : aucune requête n’est faite pour ce calcul';

        copy.append(title, info, value);

        const progressCopy = document.createElement('strong');
        progressCopy.textContent = `${stats.percent} %`;

        heading.append(copy, progressCopy);

        const progress = document.createElement('div');
        progress.className = 'wm-family-progress is-large';
        const progressFill = document.createElement('span');
        progressFill.style.width = `${stats.percent}%`;
        progress.append(progressFill);

        const withFriends = family.cards.filter((card) => card.owned === false && card.friends?.length).length;
        if (currentFilter === 'friends' && !withFriends) currentFilter = 'all';
        const filters = document.createElement('div');
        filters.className = 'wm-family-filters';
        filters.innerHTML = `
          <button type="button" data-filter="all">Toutes <strong>${stats.total.toLocaleString('fr-FR')}</strong></button>
          <button type="button" data-filter="owned">Possédées <strong>${stats.owned.toLocaleString('fr-FR')}</strong></button>
          <button type="button" data-filter="missing">Manquantes <strong>${stats.missing.toLocaleString('fr-FR')}</strong></button>
          ${stats.unchecked ? `<button type="button" data-filter="unchecked">À vérifier <strong>${stats.unchecked.toLocaleString('fr-FR')}</strong></button>` : ''}
          ${withFriends ? `<button type="button" data-filter="friends" title="Cartes manquantes qu’un ami possède">Chez un ami <strong>${withFriends.toLocaleString('fr-FR')}</strong></button>` : ''}
        `;

        filters.querySelectorAll('[data-filter]').forEach((button) => {
          button.classList.toggle('is-active', button.dataset.filter === currentFilter);
          button.addEventListener('click', () => {
            currentFilter = button.dataset.filter || 'all';
            visibleCount = CARD_BATCH;
            filters.querySelectorAll('[data-filter]').forEach((item) => {
              item.classList.toggle('is-active', item === button);
            });
            renderDetailGrid(family, wrap);
          });
        });

        const toolbar = document.createElement('div');
        toolbar.className = 'wm-family-toolbar';
        toolbar.innerHTML = '<span data-role="count"></span>';

        const sort = document.createElement('select');
        sort.className = 'wm-family-sort';
        sort.setAttribute('aria-label', 'Trier les cartes');
        for (const [key, label] of [['title', 'Par titre'], ['price-desc', 'Prix décroissant'], ['price-asc', 'Prix croissant']]) {
          const option = document.createElement('option');
          option.value = key;
          option.textContent = label;
          sort.append(option);
        }
        sort.value = currentSort;
        sort.addEventListener('change', () => {
          currentSort = sort.value;
          visibleCount = CARD_BATCH;
          renderDetailGrid(family, wrap);
        });
        toolbar.append(sort);

        const grid = document.createElement('div');
        grid.className = 'wm-family-results';
        grid.dataset.role = 'cards';

        const empty = document.createElement('div');
        empty.className = 'wm-family-detail-empty';
        empty.hidden = family.cards.length > 0;
        empty.innerHTML = family.builtin
          ? '<strong>Ta liste de souhaits n’est pas encore chargée.</strong><span>Clique « Actualiser », ou active le filtre « Liste de souhaits » dans « Toutes les cartes ».</span>'
          : editing
            ? '<strong>Cette famille est vide.</strong><span>Utilise « Ajouter des cartes » pour commencer.</span>'
            : '<strong>Cette famille est vide.</strong><span>Passe en mode édition pour ajouter des cartes.</span>';

        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'wm-family-secondary wm-family-more';
        more.dataset.role = 'more';
        more.addEventListener('click', () => {
          visibleCount += CARD_BATCH;
          renderDetailGrid(family, wrap, { append: true });
        });

        if (marketMode) {
          const marketPanel = buildMarketplacePanel(family);
          wrap.append(top, editBanner, heading, progress, marketPanel);
          return wrap;
        }

        wrap.append(top, editBanner, heading, progress, filters, toolbar, empty, grid, more);
        requestAnimationFrame(() => renderDetailGrid(family, wrap));
        return wrap;
      }

      function createSearchResultRow(family, card, refresh) {
        const row = document.createElement('div');
        row.className = 'wm-family-picker-result';

        const image = document.createElement('div');
        image.className = 'wm-family-picker-thumb';
        const img = document.createElement('img');
        img.loading = 'lazy';
        img.decoding = 'async';

        if (card.imageUrl) {
          img.src = card.imageUrl;
          img.alt = '';
        } else {
          img.src = '/logo.png';
          img.alt = 'WikiMasters';
          img.className = 'wm-family-picker-logo';
        }

        image.append(img);

        const copy = document.createElement('div');
        copy.className = 'wm-family-picker-copy';

        const title = document.createElement('strong');
        title.textContent = card.title;

        const meta = document.createElement('span');
        const ownedCopy = card.owned
          ? `✓ Possédée${card.ownedCount > 1 ? ` ×${card.ownedCount}` : ''}`
          : '';
        meta.textContent = [card.rarity, card.category, ownedCopy].filter(Boolean).join(' • ');

        copy.append(title, meta);

        const selected = family.cards.some((item) => item.id === card.id);
        const action = document.createElement('button');
        action.type = 'button';
        action.className = selected
          ? 'wm-family-picker-remove'
          : 'wm-family-picker-add';
        action.textContent = selected ? 'Retirer' : '+ Ajouter';

        action.addEventListener('click', () => {
          if (selected) removeCardFromFamily(family.id, card.id);
          else addCardToFamily(family.id, card);

          refresh();
        });

        row.append(image, copy, action);
        return row;
      }

      function createPickerLoadingRows() {
        const fragment = document.createDocumentFragment();

        for (let index = 0; index < 6; index += 1) {
          const row = document.createElement('div');
          row.className = 'wm-family-picker-loading-row';
          row.innerHTML = `
            <span class="wm-family-picker-loading-thumb"></span>
            <span class="wm-family-picker-loading-copy">
              <span></span>
              <span></span>
            </span>
            <span class="wm-family-picker-loading-action"></span>
          `;
          fragment.append(row);
        }

        return fragment;
      }

      function pickerPageNumbers() {
        const current = searchState.page;
        const maxKnown = searchState.lastPage != null
          ? searchState.lastPage
          : Math.max(
              searchState.highestKnownPage || 0,
              current + (searchState.hasMore ? 1 : 0)
            );

        const pages = new Set([0, current]);
        const windowStart = Math.max(0, current - 2);
        const windowEnd = Math.min(maxKnown, current + 2);

        for (let page = windowStart; page <= windowEnd; page += 1) {
          pages.add(page);
        }

        if (searchState.lastPage != null) {
          pages.add(searchState.lastPage);
        }

        return [...pages]
          .filter((page) => page >= 0 && page <= maxKnown)
          .sort((a, b) => a - b);
      }

      function renderPickerPagination(familyIdValue, overlay) {
        const pagination = overlay.querySelector('[data-role="picker-pagination"]');
        if (!pagination) return;

        pagination.replaceChildren();

        if (!searchState.query || searchState.wholeWord || (wholeWord && searchState.loading)) {
          pagination.hidden = true;
          return;
        }

        pagination.hidden = false;

        const previous = document.createElement('button');
        previous.type = 'button';
        previous.className = 'wm-family-picker-page-nav';
        previous.textContent = 'Précédent';
        previous.disabled = searchState.loading || searchState.page <= 0;
        previous.addEventListener('click', () => {
          runCardSearch(
            familyIdValue,
            overlay,
            searchState.query,
            Math.max(0, searchState.page - 1)
          );
        });
        pagination.append(previous);

        const pages = pickerPageNumbers();
        let previousPage = null;

        for (const page of pages) {
          if (previousPage != null && page - previousPage > 1) {
            const ellipsis = document.createElement('span');
            ellipsis.className = 'wm-family-picker-page-ellipsis';
            ellipsis.textContent = '…';
            pagination.append(ellipsis);
          }

          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'wm-family-picker-page-number';
          button.textContent = String(page + 1);
          button.disabled = searchState.loading || page === searchState.page;
          button.classList.toggle('is-active', page === searchState.page);
          button.setAttribute('aria-current', page === searchState.page ? 'page' : 'false');
          button.addEventListener('click', () => {
            runCardSearch(familyIdValue, overlay, searchState.query, page);
          });

          pagination.append(button);
          previousPage = page;
        }

        const next = document.createElement('button');
        next.type = 'button';
        next.className = 'wm-family-picker-page-nav';
        next.textContent = 'Suivant';
        next.disabled = searchState.loading || !searchState.hasMore;
        next.addEventListener('click', () => {
          runCardSearch(
            familyIdValue,
            overlay,
            searchState.query,
            searchState.page + 1
          );
        });
        pagination.append(next);
      }

      function renderCardManagerResults(familyIdValue, overlay) {
        const family = getFamily(familyIdValue);
        if (!family || !overlay?.isConnected) return;

        const status = overlay.querySelector('[data-role="picker-status"]');
        const results = overlay.querySelector('[data-role="picker-results"]');
        const selected = overlay.querySelector('[data-role="picker-selected"]');
        if (!status || !results || !selected) return;

        selected.textContent = `${family.cards.length.toLocaleString('fr-FR')} carte${family.cards.length > 1 ? 's' : ''} dans la famille`;

        if (searchState.loading) {
          status.textContent = wholeWord
            ? 'Recherche du mot entier dans les pages du site…'
            : `Chargement de la page ${searchState.page + 1}…`;
          status.dataset.mode = 'loading';
        } else if (searchState.error) {
          status.textContent = searchState.error;
          status.dataset.mode = 'error';
        } else if (!searchState.query) {
          status.textContent = 'Recherche une carte par son nom, sa catégorie ou sa description.';
          status.dataset.mode = '';
        } else if (searchState.wholeWord) {
          const count = searchState.results.length;
          status.textContent = `${count.toLocaleString('fr-FR')} résultat${count > 1 ? 's' : ''} en mot entier` +
            (searchState.truncated ? ` (seulement les ${WHOLE_WORD_MAX_PAGES} premières pages du site, précise la recherche)` : '');
          status.dataset.mode = '';
        } else {
          status.textContent = `Page ${searchState.page + 1} • ${searchState.results.length.toLocaleString('fr-FR')} résultat${searchState.results.length > 1 ? 's' : ''}`;
          status.dataset.mode = '';
        }

        results.replaceChildren();

        if (searchState.loading) {
          results.classList.add('is-loading');
          results.append(createPickerLoadingRows());
        } else {
          results.classList.remove('is-loading');
          const fragment = document.createDocumentFragment();

          for (const card of searchState.results) {
            fragment.append(createSearchResultRow(
              family,
              card,
              () => renderCardManagerResults(familyIdValue, overlay)
            ));
          }

          results.append(fragment);

          if (searchState.query && !searchState.error && !searchState.results.length) {
            const empty = document.createElement('div');
            empty.className = 'wm-family-picker-empty';
            empty.textContent = searchState.wholeWord ? 'Aucune carte avec ce mot entier.' : 'Aucune carte sur cette page.';
            results.append(empty);
          }
        }

        renderPickerPagination(familyIdValue, overlay);
      }

      async function runCardSearch(familyIdValue, overlay, query, targetPage = 0) {
        const clean = String(query || '').trim();

        if (clean.length < SEARCH_MIN_LENGTH) {
          searchState = {
            ...createEmptySearchState(familyIdValue),
            query: clean,
            error: clean ? `Entre au moins ${SEARCH_MIN_LENGTH} caractères.` : ''
          };
          renderCardManagerResults(familyIdValue, overlay);
          return;
        }

        const token = searchState.requestToken + 1;
        const previousPage = searchState.page;
        const previousResults = searchState.results;
        const previousHasMore = searchState.hasMore;
        const previousLastPage = searchState.lastPage;
        const previousHighestKnownPage = searchState.highestKnownPage;
        const page = wholeWord ? 0 : Math.max(0, Number(targetPage) || 0);
        const sameQuery = !wholeWord && !searchState.wholeWord && normalize(searchState.query) === normalize(clean);

        searchState = {
          ...searchState,
          familyId: familyIdValue,
          query: clean,
          page,
          results: [],
          hasMore: sameQuery ? searchState.hasMore : false,
          lastPage: sameQuery ? searchState.lastPage : null,
          highestKnownPage: sameQuery
            ? Math.max(searchState.highestKnownPage || 0, page)
            : page,
          loading: true,
          error: '',
          requestToken: token
        };
        renderCardManagerResults(familyIdValue, overlay);

        try {
          if (wholeWord) {
            const result = await searchWholeWord(clean);
            if (searchState.requestToken !== token) return;

            searchState = {
              ...createEmptySearchState(familyIdValue),
              query: clean,
              results: result.cards,
              wholeWord: true,
              truncated: result.truncated,
              requestToken: token
            };
            renderCardManagerResults(familyIdValue, overlay);
            return;
          }

          const result = await searchGlobalCards(clean, page);
          if (searchState.requestToken !== token) return;

          searchState = {
            ...searchState,
            page,
            results: result.cards,
            hasMore: result.hasMore,
            lastPage: result.hasMore
              ? searchState.lastPage
              : page,
            highestKnownPage: Math.max(searchState.highestKnownPage || 0, page + (result.hasMore ? 1 : 0)),
            loading: false,
            error: '',
            wholeWord: false
          };
        } catch (error) {
          if (searchState.requestToken !== token) return;
          searchState = {
            ...searchState,
            page: previousPage,
            results: previousResults,
            hasMore: previousHasMore,
            lastPage: previousLastPage,
            highestKnownPage: previousHighestKnownPage,
            loading: false,
            error: `Erreur de recherche : ${String(error?.message || error)}`
          };
        }

        renderCardManagerResults(familyIdValue, overlay);
      }

      function openCardManager(familyIdValue) {
        const family = getFamily(familyIdValue);
        if (!family || document.querySelector('.wm-family-picker-overlay')) return;

        if (searchState.familyId !== familyIdValue) {
          searchState = createEmptySearchState(familyIdValue);
        }

        const overlay = document.createElement('div');
        overlay.className = 'wm-family-modal-overlay wm-family-picker-overlay';

        const modal = document.createElement('div');
        modal.className = 'wm-family-picker-modal';

        const head = document.createElement('div');
        head.className = 'wm-family-picker-head';

        const copy = document.createElement('div');
        const title = document.createElement('h2');
        title.textContent = `Cartes de « ${family.name} »`;
        const selected = document.createElement('span');
        selected.dataset.role = 'picker-selected';
        copy.append(title, selected);

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'wm-family-secondary';
        close.textContent = 'Fermer';

        head.append(copy, close);

        const form = document.createElement('form');
        form.className = 'wm-family-picker-search';

        const input = document.createElement('input');
        input.type = 'search';
        input.placeholder = 'Rechercher parmi toutes les cartes…';
        input.value = searchState.query;
        input.autocomplete = 'off';

        const submit = document.createElement('button');
        submit.type = 'submit';
        submit.className = 'wm-family-primary';
        submit.textContent = 'Rechercher';

        const wordToggle = document.createElement('label');
        wordToggle.className = 'wm-family-picker-word';
        wordToggle.title = 'Ne garde que les cartes dont le titre ou la catégorie contient ce mot entier (« tri » ne trouve plus « actrice »).';
        const wordCheckbox = document.createElement('input');
        wordCheckbox.type = 'checkbox';
        wordCheckbox.checked = wholeWord;
        wordToggle.append(wordCheckbox, document.createTextNode('Mot entier'));
        wordCheckbox.addEventListener('change', () => {
          wholeWord = wordCheckbox.checked;
          if (input.value.trim()) runCardSearch(familyIdValue, overlay, input.value, 0);
        });

        form.append(input, wordToggle, submit);

        const status = document.createElement('div');
        status.className = 'wm-family-picker-status';
        status.dataset.role = 'picker-status';

        const results = document.createElement('div');
        results.className = 'wm-family-picker-results';
        results.dataset.role = 'picker-results';

        const pagination = document.createElement('nav');
        pagination.className = 'wm-family-picker-pagination';
        pagination.dataset.role = 'picker-pagination';
        pagination.setAttribute('aria-label', 'Pagination des résultats');

        modal.append(head, form, status, results, pagination);
        overlay.append(modal);
        document.body.append(overlay);

        const closeManager = () => {
          overlay.remove();
          renderPageContent();
        };

        close.addEventListener('click', closeManager);
        overlay.addEventListener('click', (event) => {
          if (event.target === overlay) closeManager();
        });

        form.addEventListener('submit', (event) => {
          event.preventDefault();
          runCardSearch(familyIdValue, overlay, input.value, 0);
        });

        renderCardManagerResults(familyIdValue, overlay);
        input.focus();
      }

      function openProgressModal(titleText) {
        const overlay = document.createElement('div');
        overlay.className = 'wm-family-modal-overlay wm-family-progress-overlay';

        const modal = document.createElement('div');
        modal.className = 'wm-family-modal wm-family-progress-modal';

        const title = document.createElement('h2');
        title.textContent = titleText;

        const stage = document.createElement('strong');
        stage.className = 'wm-family-progress-stage';
        stage.textContent = 'Préparation';

        const detail = document.createElement('p');
        detail.className = 'wm-family-progress-detail';
        detail.textContent = 'Initialisation…';

        const bar = document.createElement('div');
        bar.className = 'wm-family-build-progress';
        const fill = document.createElement('span');
        bar.append(fill);

        const percent = document.createElement('span');
        percent.className = 'wm-family-build-percent';
        percent.textContent = '0 %';

        const closeButton = document.createElement('button');
        closeButton.type = 'button';
        closeButton.className = 'wm-family-secondary';
        closeButton.textContent = 'Fermer';
        closeButton.hidden = true;

        modal.append(title, stage, detail, bar, percent, closeButton);
        overlay.append(modal);
        document.body.append(overlay);

        const close = () => overlay.remove();
        closeButton.addEventListener('click', close);

        return {
          update(progress) {
            const value = Math.max(0, Math.min(100, Number(progress?.percent) || 0));
            stage.textContent = progress?.title || 'Synchronisation';
            detail.textContent = progress?.detail || '';
            fill.style.width = `${value}%`;
            percent.textContent = `${Math.round(value)}%`;
          },
          fail(message) {
            stage.textContent = 'Erreur';
            detail.textContent = message;
            modal.dataset.mode = 'error';
            fill.style.width = '100%';
            percent.textContent = 'Erreur';
            closeButton.hidden = false;
          },
          close
        };
      }

      async function syncOwnedFamily(familyIdValue) {
        const family = getFamily(familyIdValue);
        if (!family?.cards?.length) return;

        const progress = openProgressModal('Charger mes cartes');

        try {
          const updated = await completeOwnedCards(family, progress.update);
          registerFamilyCards(updated);
          marketFamilyId = null;
          marketState = createEmptyMarketState(familyIdValue);
          await wait(350);
          progress.close();
          renderPageContent();
        } catch (error) {
          progress.fail(String(error?.message || error));
        }
      }

      // Au passage : chaque page de ta liste de souhaits affichée par le site met la famille à jour.
      window.addEventListener('wm-average-wishlist-page', (event) => {
        if (!runtime.settings.isEnabled('themeTracker') || !event.detail) return;
        try {
          const cards = mapWishlistPage(event.detail);
          if (!cards.length && event.detail.total == null) return;
          const saved = readWishlistFamily();
          writeWishlistFamily(mergeWishlist(saved, cards, { total: event.detail.total }));
          // Seulement l'accueil : redessiner une famille ouverte ferait perdre la position de lecture.
          if (isThemePage() && !activeFamilyId) renderPageContent();
        } catch (error) {
          runtime.core.reportError('liste de souhaits', error);
        }
      });

      // Relecture complète, sur un clic : une page toutes les 1,5 s, comme une personne qui fait défiler sa liste.
      let wishlistRefreshing = false;
      async function refreshWishlist() {
        if (wishlistRefreshing) return;
        wishlistRefreshing = true;
        const progress = openProgressModal('Actualiser la liste de souhaits');

        try {
          const cards = [];
          let total = null;
          for (let page = 0; page < WISHLIST_MAX_PAGES; page += 1) {
            const pages = total ? Math.ceil(total / WISHLIST_PAGE_SIZE) : null;
            progress.update({
              title: 'Lecture de ta liste de souhaits',
              detail: pages ? `Page ${page + 1} sur ${pages}` : `Page ${page + 1}`,
              percent: pages ? (page / pages) * 100 : 5
            });
            const json = await fetchJson(`/api/cards?page=${page}&sort=rarity&wishlist=1`);
            if (Number.isFinite(Number(json?.total))) total = Number(json.total);
            const pageCards = mapWishlistPage(json);
            cards.push(...pageCards);
            if (pageCards.length < WISHLIST_PAGE_SIZE || (total != null && cards.length >= total)) break;
            await wait(PAGE_GAP_MS);
          }

          const updated = mergeWishlist(readWishlistFamily(), cards, { total, replace: true });
          writeWishlistFamily(updated);
          marketFamilyId = null;
          marketState = createEmptyMarketState(WISHLIST_ID);
          progress.update({
            title: 'Terminé',
            detail: `${updated.cards.length.toLocaleString('fr-FR')} carte${updated.cards.length > 1 ? 's' : ''} dans ta liste de souhaits`,
            percent: 100
          });
          await wait(350);
          progress.close();
          renderPageContent();
        } catch (error) {
          progress.fail(String(error?.message || error));
        } finally {
          wishlistRefreshing = false;
        }
      }

      function friendsLabel(card) {
        const friends = Array.isArray(card?.friends) ? card.friends : [];
        return friends
          .map((friend) => `${friend.username}${friend.rarities?.length ? ` (${friend.rarities.join('/')})` : ''}`)
          .join(', ');
      }

      function buildPage() {
        const page = document.createElement('section');
        page.id = PAGE_ID;
        page.className = 'wm-family-page';

        const shell = document.createElement('div');
        shell.className = 'wm-family-shell';

        const content = document.createElement('div');
        content.dataset.role = 'page-content';

        shell.append(content);
        page.append(shell);
        return page;
      }

      function renderPageContent() {
        const page = document.getElementById(PAGE_ID);
        const content = page?.querySelector('[data-role="page-content"]');
        if (!content) return;

        const family = activeFamilyId ? getFamily(activeFamilyId) : null;
        if (activeFamilyId && !family) activeFamilyId = null;

        content.replaceChildren(family ? buildDetail(family) : buildHome());
      }

      function ensurePage() {
        const enabled = runtime.settings.isEnabled('themeTracker');

        if (!enabled && isThemeRoute()) {
          document.documentElement.classList.remove('wm-theme-route');
          document.getElementById(PAGE_ID)?.remove();
          location.replace('/global-collection');
          return;
        }

        const active = enabled && isThemeRoute();
        document.documentElement.classList.toggle('wm-theme-route', active);

        if (!active) {
          document.getElementById(PAGE_ID)?.remove();
          return;
        }

        const main = document.querySelector('main');
        if (!main) return;

        let page = document.getElementById(PAGE_ID);

        if (!page) {
          page = buildPage();
          main.append(page);
          renderPageContent();
        } else if (page.parentElement !== main) {
          main.append(page);
        }
      }

      async function openExportModal(familyIdValue) {
        if (document.querySelector('.wm-family-modal-overlay')) return;

        const family = getFamily(familyIdValue);
        if (!family) return;

        const overlay = document.createElement('div');
        overlay.className = 'wm-family-modal-overlay';

        const modal = document.createElement('div');
        modal.className = 'wm-family-modal wm-family-share-modal';

        const title = document.createElement('h2');
        title.textContent = `Exporter « ${family.name} »`;

        const description = document.createElement('p');
        description.textContent = 'Partage ce code pour transmettre la famille. Les possessions personnelles ne sont pas incluses.';

        const status = document.createElement('div');
        status.className = 'wm-family-modal-status';
        status.textContent = 'Génération du code…';

        const textarea = document.createElement('textarea');
        textarea.className = 'wm-family-code-area';
        textarea.readOnly = true;
        textarea.spellcheck = false;
        textarea.placeholder = 'Génération…';

        const meta = document.createElement('div');
        meta.className = 'wm-family-share-meta';

        const actions = document.createElement('div');
        actions.className = 'wm-family-modal-actions';

        const close = document.createElement('button');
        close.type = 'button';
        close.className = 'wm-family-secondary';
        close.textContent = 'Fermer';

        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'wm-family-primary';
        copy.textContent = 'Copier';
        copy.disabled = true;

        close.addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', (event) => {
          if (event.target === overlay) overlay.remove();
        });

        copy.addEventListener('click', async () => {
          if (!textarea.value) return;
          const copied = await copyText(textarea.value);
          status.dataset.mode = copied ? 'success' : 'error';
          status.textContent = copied
            ? 'Code copié.'
            : 'Impossible de copier automatiquement. Sélectionne le code manuellement.';
          if (!copied) {
            textarea.focus();
            textarea.select();
          }
        });

        actions.append(close, copy);
        modal.append(title, description, textarea, meta, status, actions);
        overlay.append(modal);
        document.body.append(overlay);

        try {
          const code = await encodeFamilyCode(family);
          if (!overlay.isConnected) return;

          textarea.value = code;
          meta.textContent = `${family.cards.length.toLocaleString('fr-FR')} carte${family.cards.length > 1 ? 's' : ''} • ${code.length.toLocaleString('fr-FR')} caractères`;
          status.textContent = code.startsWith('F1.')
            ? 'Code compressé prêt à partager.'
            : 'Code prêt à partager.';
          copy.disabled = false;
          textarea.focus();
          textarea.select();
        } catch (error) {
          status.dataset.mode = 'error';
          status.textContent = `Erreur : ${String(error?.message || error)}`;
        }
      }

      function openImportModal() {
        if (document.querySelector('.wm-family-modal-overlay')) return;

        const overlay = document.createElement('div');
        overlay.className = 'wm-family-modal-overlay';

        const modal = document.createElement('div');
        modal.className = 'wm-family-modal wm-family-share-modal';

        const title = document.createElement('h2');
        title.textContent = 'Importer une famille';

        const description = document.createElement('p');
        description.textContent = 'Colle le code reçu. La famille sera ajoutée comme une nouvelle famille.';

        const textarea = document.createElement('textarea');
        textarea.className = 'wm-family-code-area';
        textarea.spellcheck = false;
        textarea.placeholder = 'F1.H4sI…';

        const status = document.createElement('div');
        status.className = 'wm-family-modal-status';
        status.textContent = 'Les possessions seront à vérifier sur ton propre compte.';

        const actions = document.createElement('div');
        actions.className = 'wm-family-modal-actions';

        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'wm-family-secondary';
        cancel.textContent = 'Annuler';

        const importButton = document.createElement('button');
        importButton.type = 'button';
        importButton.className = 'wm-family-primary';
        importButton.textContent = 'Importer';

        cancel.addEventListener('click', () => overlay.remove());
        overlay.addEventListener('click', (event) => {
          if (event.target === overlay) overlay.remove();
        });

        importButton.addEventListener('click', async () => {
          importButton.disabled = true;
          status.dataset.mode = '';
          status.textContent = 'Lecture du code…';

          try {
            const family = await decodeFamilyCode(textarea.value);
            saveFamily(family);
            registerFamilyCards(family);

            activeFamilyId = family.id;
            editingFamilyId = null;
            currentFilter = 'all';
            visibleCount = CARD_BATCH;
            searchState = createEmptySearchState(family.id);

            overlay.remove();
            renderPageContent();
          } catch (error) {
            status.dataset.mode = 'error';
            status.textContent = String(error?.message || error);
            importButton.disabled = false;
          }
        });

        actions.append(cancel, importButton);
        modal.append(title, description, textarea, status, actions);
        overlay.append(modal);
        document.body.append(overlay);
        textarea.focus();
      }

      function openCreateModal() {
        if (document.querySelector('.wm-family-modal-overlay')) return;

        const overlay = document.createElement('div');
        overlay.className = 'wm-family-modal-overlay';

        const modal = document.createElement('div');
        modal.className = 'wm-family-modal';

        const title = document.createElement('h2');
        title.textContent = 'Créer une famille';

        const description = document.createElement('p');
        description.textContent = 'Crée la famille vide, puis choisis manuellement ses cartes.';

        const label = document.createElement('label');
        label.textContent = 'Nom';

        const input = document.createElement('input');
        input.type = 'text';
        input.placeholder = 'Ex. K-pop';
        input.autocomplete = 'off';
        label.append(input);

        const status = document.createElement('div');
        status.className = 'wm-family-modal-status';

        const actions = document.createElement('div');
        actions.className = 'wm-family-modal-actions';

        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'wm-family-secondary';
        cancel.textContent = 'Annuler';

        const create = document.createElement('button');
        create.type = 'button';
        create.className = 'wm-family-primary';
        create.textContent = 'Créer';

        const submit = () => {
          const name = input.value.trim();
          if (!name) {
            status.dataset.mode = 'error';
            status.textContent = 'Entre un nom.';
            return;
          }

          const now = Date.now();
          const family = {
            id: familyId(),
            name,
            cards: [],
            createdAt: now,
            updatedAt: now,
            ownershipUpdatedAt: null,
            mode: 'manual'
          };

          try {
            saveFamily(family);
          } catch (error) {
            status.dataset.mode = 'error';
            status.textContent = String(error?.message || error);
            return;
          }

          activeFamilyId = family.id;
          editingFamilyId = family.id;
          currentFilter = 'all';
          visibleCount = CARD_BATCH;
          searchState = createEmptySearchState(family.id);
          overlay.remove();
          renderPageContent();
          requestAnimationFrame(() => openCardManager(family.id));
        };

        create.addEventListener('click', submit);
        cancel.addEventListener('click', () => overlay.remove());
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') submit();
        });

        overlay.addEventListener('click', (event) => {
          if (event.target === overlay) overlay.remove();
        });

        actions.append(cancel, create);
        modal.append(title, description, label, status, actions);
        overlay.append(modal);
        document.body.append(overlay);
        input.focus();
      }

      function render() {
        ensureNavLink();
        ensurePage();
      }

      return {
        render,
        isThemePage,
        onPriceUpdated,
        familyValue,
        searchAllMissingMarketplace,
        marketCardState
      };
    }
  };
})();