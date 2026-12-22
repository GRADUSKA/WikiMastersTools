FIN DU DEV JAI LA FLEMME HESITEZ PAS A FORK ET POSTER SUR LE STORE ETC HF !!!!


PATCH NOTE EN BAS

[Chrome Web Store](https://chromewebstore.google.com/detail/wikimasters-prix-moyen-co/pkcnhclbagpfmlmolfcgedcmbccffgci)

[firefox addons](https://addons.mozilla.org/en-US/firefox/addon/wikimasters-tools-prix-moyen/)
merci à rodrigorod pour le port firefox

# WikiMastersTools-kzfamily

Add-on créé par la kzfamily.

**100% vibecodé**

## Installation (Chrome / Chromium / Opera / Brave)

1. Télécharger ou cloner le dépôt :

```bash
git clone https://github.com/qkerman/WikiMastersTools-kzfamily.git
```

Ou télécharger en haut à droite "code" > telecharger le zip

2. Ouvrir `chrome://extensions/` dans Chrome / Chromium.
3. Activer **Mode développeur**.
4. Cliquer sur **Charger l’extension non empaquetée**.
5. Sélectionner le dossier `WikiMastersTools-kzfamily` (dézippé) qui contient `manifest.json`.
6. Refresh WikiMasters.

## Installation (Firefox)

1. Ouvrir Firefox et aller sur `about:debugging#/runtime/this-firefox`.
2. Cliquer sur **Charger un module temporaire...** (Load Temporary Add-on...).
3. Sélectionner le fichier [manifest.json](manifest.json) situé dans le dossier de l'extension.
4. Rafraîchir WikiMasters (F5).

Si rien ne s'affiche : `about:addons` > l'extension > **Autorisations**, puis activer l'accès aux données de wiki-masters.com. Firefox 140 ou plus récent est requis.

> Pour empaqueter l'extension pour Firefox (AMO ou distribution) :  
> `npx web-ext build --ignore-files "tests/**" "*.md"` (le fichier zip sera généré dans `web-ext-artifacts/`).

## Mise à jour

```bash
cd ~/Downloads/WikiMastersTools-kzfamily
git pull
```

Ou retélécharger manuellement et remplacer le dossier.

Puis cliquer sur **Recharger** dans `chrome://extensions/` et faire un F5 sur WikiMasters.

## Tests de régression

Avec Node.js 22 ou plus récent, sans dépendance à installer :

```bash
node --test tests/*.test.js
```

Les tests couvrent les prix par rareté, les exemplaires en double, le cache et la file de
chargement, les délais réseau, les limitations du serveur, l'arrêt des paquets et les
ouvertures concurrentes entre onglets. Les réponses réseau sont simulées ; aucun
paquet réel n'est consommé par ces tests.

## Patch note

*Heure de Paris*

- **22/12/2026 — v4.51.0** — « Estimation » montre les cartes de la catégorie choisie et ce qu'elles valent vraiment :
  - prix min et prix max de tes cartes dans la catégorie (les cartes sans vente depuis 30 jours ne comptent pas, comme pour le total) ;
  - liste des cartes sous les totaux : prix moyen, valeur, part du total, ventes sur 30 jours, « ↻ » par ligne, avec recherche, douze tris et export CSV. « Valeurs » charge les prix des cartes de cette liste ;
  - tendance sur 4 semaines, par carte et pour la catégorie : prix moyen des 4 dernières semaines comparé aux 4 précédentes. Elle apparaît pour les cartes dont le prix a été chargé depuis la v4.50 et qui ont au moins 2 ventes dans chaque période ;
  - plus-value : les cartes achetées sur le Marché et pas encore revendues (d'après le Bilan), comparées à leur prix moyen actuel ;
  - « Facile à vendre » : la part du total portée par des cartes vendues au moins 3 fois en 30 jours ;
  - un clic sur une case (facile à vendre, plus-value, sans vente, sans prix) ou sur une barre de rareté filtre la liste ;
  - « Comparer les étiquettes » : la valeur de chaque étiquette, un clic pour l'ouvrir.
- **22/12/2026 — v4.50.0** — Bilan au prix du moment, estimation à part, et stockage allégé :
  - Bilan : chaque achat et chaque vente est jugé d'après le prix moyen de la carte au moment de la transaction (la semaine en question), retrouvé dans l'historique du site, même pour une transaction déjà passée (il remonte à environ six mois). Sous la pastille : « moyenne du moment → aujourd'hui ». Tant que le prix du moment n'est pas connu, la comparaison se fait au prix actuel (« auj. ») ;
  - si ta transaction est la seule vente de sa semaine, la semaine d'avant sert de repère, au lieu de comparer la carte à elle-même ;
  - nouveau bouton « Valeurs », comme sur les échanges, dans le Bilan, « Estimation » et « Plus chères » : un clic charge à la suite les prix inconnus ou trop anciens des cartes de la liste filtrée (une étiquette, une rareté, une période…). Une requête toutes les 4 s, 100 prix au plus par clic, avec l'avancement et « Arrêter ». Le chargement s'arrête aussi quand la fenêtre est fermée, au premier blocage du site ou après trois échecs de suite ;
  - Bilan : « ↻ » actualise une ligne précise ;
  - ouvrir le graphique des prix d'une carte sur le site met aussi son prix à jour, sans requête de plus ;
  - l'export CSV a une colonne de plus : le prix moyen du moment ;
  - nouveau bouton « Estimation » : la valeur de ta collection a sa propre fenêtre, recalculée selon l'étiquette, la rareté, les favoris, les doublons ou les ventes choisis, avec la répartition par rareté. « Plus chères » affiche la valeur des cartes filtrées à côté de leur nombre ;
  - les prix quittent le localStorage, limité à environ 10 Mo et presque plein, pour IndexedDB. Les prix déjà chargés sont repris au premier chargement de la page.
- **09/12/2026 — v4.49.0** — Bilan : chaque achat et chaque vente est comparé au prix moyen de la carte dans sa rareté. Une pastille verte (bonne affaire : acheté sous la moyenne ou vendu au-dessus), rouge (mauvaise) ou grise (à moins de 10 % du prix du marché) montre l'écart, avec la moyenne dessous ; « Voir le prix » charge une moyenne inconnue d'un clic. Nouvelle case « Vs prix moyen » (ce que tes achats ont fait économiser et tes ventes rapporter par rapport à la moyenne, nombre de bonnes et mauvaises affaires), écart moyen des achats et des ventes, filtres « Bonnes affaires » / « Mauvaises affaires », tri « Meilleures / Pires affaires », et deux colonnes de plus dans l'export CSV. Le prix moyen utilisé est celui d'aujourd'hui, pas celui du jour de la transaction ; une pastille en pointillés signale une moyenne qui ne repose que sur une seule vente (peut-être la tienne). Sur téléphone, la date passe sous le titre et les filtres se rangent deux par ligne.
- **09/12/2026 — v4.48.0** — Familles : nouvelle famille intégrée « Liste de souhaits », en tête de la page, qui se remplit toute seule depuis ta liste de souhaits du site :
  - au passage : chaque page de ta liste de souhaits que tu parcours dans « Toutes les cartes » (filtre « Liste de souhaits ») met la famille à jour, sans requête de plus ;
  - « Actualiser » relit toute la liste (une page toutes les 1,5 s) et retire les cartes que tu en as enlevées ;
  - cartes possédées et manquantes, « Marché des manquantes » pour trouver celles en vente, export ;
  - sous chaque carte manquante, les amis qui la possèdent et dans quelle rareté, avec un filtre « Chez un ami », pour savoir à qui proposer un échange.
  La famille ne se modifie pas à la main : ajoute ou retire des cartes de ta liste de souhaits sur le site (ou avec « ♡ Souhait » depuis un profil).

  Toutes les familles affichent maintenant les prix moyens : badge de prix sur chaque carte (« Voir le prix » pour le charger d'un clic), valeur de tes cartes, coût estimé des cartes manquantes, et tri par prix.

  « Rechercher toutes les manquantes » (mode Marché) corrigée :
  - une carte n'est plus déclarée « aucune annonce » quand le mot-clé cherché donnait trop de résultats pour tous les lire : avant, une carte en vente au-delà de la 3e page de résultats passait pour introuvable ;
  - les mots-clés sont choisis au fur et à mesure parmi les cartes encore à vérifier, cherchés tels quels (« metal americain » plutôt que « americain »), et une carte au titre court est cherchée par son titre ;
  - au plus 40 requêtes par clic ; « Continuer la recherche » reprend les cartes restantes, au lieu d'en laisser une partie jamais cherchée.
- **07/12/2026 — v4.47.0** — La collection mémorisée se complète toute seule : une carte obtenue depuis le dernier chargement complet (achat au Marché, échange) y entre dès que tu la vois dans ta collection, avec ses nouveaux exemplaires et son illustration actuelle. Elle apparaît alors dans « GIFs » (si son illustration est un GIF) et dans « Plus chères ». Une carte achetée au Marché et encore possédée y entre même sans être vue dans la collection, dès ton passage sur le Marché (dans la rareté achetée). Sans requête de plus : l'extension lit les pages que le site affiche.
- **07/12/2026 — v4.46.0** — Nouveau bouton « Bilan » dans la collection, pour suivre tes WikiBidous :
  - à chaque passage sur le Marché (ou dans Mes enchères), l'extension relève tes derniers achats et ventes dans la réponse que le site charge déjà, sans requête de plus, et les garde dans un journal. Les transactions sorties de la liste du site (il n'en montre que 50 de chaque) restent dans le journal ;
  - le journal est gardé dans le navigateur et recopié dans le stockage de l'extension : effacer les données du site ne le perd pas, chaque copie complète l'autre ;
  - dépensé, gagné, solde du Marché, plus-value des reventes (une vente reprend l'achat le plus ancien de la même carte dans la même rareté, autant de fois qu'elle a été achetée), achat et vente moyens, plus gros achat et plus grosse vente, détail par rareté ;
  - solde WikiBidous lu dans l'en-tête du site sur toutes les pages, et son évolution sur la période, tout compris (paquets, boutique, échanges, Marché) ;
  - périodes 24 h, 7, 30, 90 jours ou tout ; filtres achats / ventes / reventes, rareté, recherche par titre (sans accents), tri par date, prix ou revente ; « Afficher plus » ; clic sur une carte pour ouvrir sa fiche ; export CSV des transactions filtrées. Les filtres sont retenus ;
  - si tu ne passes pas sur le Marché pendant plusieurs jours, des transactions peuvent sortir de la liste du site avant d'être relevées : le bilan signale alors la période possiblement incomplète.

  « Plus chères » : la valeur estimée ne compte plus les cartes sans aucune vente sur 30 jours (leur nombre et leur valeur écartée sont indiqués à côté). Les cartes dont le nombre de ventes est inconnu restent comptées. L'écart « sur 7 jours » repart de zéro avec ce nouveau calcul.
- **25/11/2026 — v4.45.0** — Le récap « Prix moyens du paquet » se ferme quand tu cliques « Continuer » après la dernière carte, ou quand tu quittes la page des paquets, et ne revient pas quand tu y retournes.
- **24/11/2026 — v4.44.0** — Profil d'un joueur : au survol d'une carte (vitrine ou collection), un bouton « ♡ Souhait » ouvre « Toutes les cartes » dans un nouvel onglet, cherche la carte et ouvre sa fiche : il ne reste qu'à cliquer « Ajouter à la liste de souhaits ». L'ajout reste un clic sur le bouton du site, l'extension n'écrit rien elle-même. Désactivable dans les paramètres (« Souhait depuis un profil »). « Plus chères » : les étiquettes et favoris ajoutés après le dernier chargement complet de la collection apparaissent dès que tu vois la carte dans ta collection (en la parcourant ou en la cherchant) : l'extension reprend leur état dans les pages que le site affiche, sans requête de plus.
- **24/11/2026 — v4.43.0** — Ouverture d'un paquet : le récap « Prix moyens du paquet » apparaît dès la première carte retournée, et non plus seulement à la dernière. Il ne liste que les cartes déjà dévoilées, pour ne rien gâcher : un clic sur « Voir le prix » charge le prix de la carte que tu regardes.
- **24/11/2026 — v4.42.0** — « Plus chères » retire les cartes que tu ne possèdes plus. Quand tu ouvres le Marché, le site indique pour chaque annonce (dont tes 50 dernières ventes) si tu as encore la carte : l'extension lit cette réponse, sans requête de plus, et sort les cartes vendues de la collection mémorisée.
- **23/11/2026 — v4.41.0** — Vue « GIFs » : un clic sur une carte ouvre sa fiche du site (étiquettes, favori, enchères). L'extension cherche son titre dans la collection comme si tu le tapais, ouvre la fiche, puis la liste des GIF revient quand tu la fermes. La recherche du site est remise comme avant à la fermeture de la vue.
- **23/11/2026 — v4.40.0** — « Plus chères » : sous chaque prix, le nombre de ventes sur 30 jours (en orange sous 2 ventes), pour repérer un prix qui repose sur une vente isolée. Nouvelle case « ≥ 2 ventes / 30 j » pour masquer ces cartes. Un prix chargé avant cette version affiche « ventes ? (clic) » : un clic l'actualise avec son nombre de ventes.
- **23/11/2026 — v4.39.0** — « Plus chères » : nouvelle étiquette « Sans prix » avec toutes les cartes de la collection sans prix, les plus rares d'abord : jamais chargées, ou chargées sans moyenne pour leur rareté (« — ») il y a plus d'un jour. Un clic sur « Voir le prix » d'une ligne charge son prix (une requête par clic), et la ligne se met à jour.
- **23/11/2026 — v4.38.0** — Les prix remarchent : le site ne donne plus de résumé des ventes. Le prix affiché est maintenant le même que dans l'onglet « Marché » d'une carte : la moyenne de la semaine en cours (ou de la dernière semaine avec des ventes), pour chaque rareté. Mode conforme au règlement du site (pas d'automatisation) :
  - les prix ne se chargent plus tout seuls. Un prix inconnu affiche « Voir le prix » : un clic le charge, une carte à la fois, au plus une requête toutes les 4 s. Un prix déjà chargé reste affiché pour toujours (cliquer dessus l'actualise s'il a plus d'un jour) ;
  - sur la page d'une annonce du Marché, le cadre « Prix moyen » affiche aussi « Voir le prix » quand le prix est inconnu : un clic le charge ;
  - les pages d'une annonce et des échanges ne redemandent plus elles-mêmes ce que le site vient de charger : l'extension lit seulement ses réponses ;
  - au premier blocage du site (« Trop de requêtes automatisées »), tout s'arrête au moins 10 minutes, sans relance automatique ;
  - « Tout ouvrir », l'ouverture automatique des paquets et « Charger les prix » sont retirés. À l'ouverture d'un paquet, l'extension n'envoie plus aucune requête et ne retient plus celle du site : elle lit seulement les cartes reçues ;
  - « Mes enchères » ne se rafraîchit plus en boucle : bouton « Actualiser » ;
  - une mise en vente refusée n'est plus relancée automatiquement ;
  - les chargements de pages (étiquettes, familles, recherche « Mot entier » limitée à 10 pages) vont au rythme d'une page toutes les 1,5 s et s'arrêtent dès que le site refuse.
- **16/11/2026 — v4.37.0** — Familles : nouvelle case « Mot entier » dans la recherche de cartes. « tri » trouve « Tri par tas » mais plus « actrice » ni « triangle » (titre ou catégorie, sans tenir compte des majuscules ni des accents). Les résultats arrivent sur une seule page, après parcours des 20 premières pages du site au maximum.
- **16/11/2026 — v4.36.2** — GIFs : seules les illustrations fournies par le site comptent, comme ça tout le monde voit les mêmes cartes GIF. Les images retrouvées sur Wikimedia par l'extension ne sont plus prises en compte, et le bouton de recherche des images manquantes est retiré du bouton « GIFs » (l'affichage des images manquantes dans la collection ne change pas).
- **16/11/2026 — v4.36.1** — Recherche des images manquantes (bouton « GIFs ») beaucoup plus rapide : Wikipédia est d'abord interrogé par lots de 50 titres, en français puis en anglais. Seules les cartes encore sans image passent ensuite par la recherche complète, une à une. Pour les cartes trouvées par lot, l'image de Wikipédia est retenue avant celle de Wikidata.
- **16/11/2026 — v4.36.0** — Collection : nouveau bouton « GIFs » qui affiche, sous forme de cartes, celles dont l'illustration est un GIF. Pour les cartes sans illustration du site, un bouton cherche leurs images sur Wikidata et Wikipédia en arrière-plan (une carte par seconde, pause d'une minute si ces sites refusent). Une recherche d'image en erreur n'est plus mémorisée comme « pas d'image » pendant 7 jours. Option « Cartes GIF » dans les réglages.
- **16/11/2026 — v4.35.0** — « Plus chères » : nouvelle étiquette « GIFs » dans le menu des étiquettes, qui affiche les cartes dont l'illustration est un GIF (celle du site, ou celle retrouvée sur Wikimedia). Calculée par l'extension, elle n'ajoute rien à ton compte.
- **13/11/2026 — v4.34.2** — « Plus chères » : les cartes déjà en vente sont marquées « Déjà en vente » dès l'ouverture, au lieu de l'apprendre seulement après un clic sur « Vendre » qui échoue.
- **13/11/2026 — v4.34.1** — Corrections sur les nouveautés de la v4.34.0, trouvées par une relecture :
  - Voir un prix sur le Marketplace ou miser dans « Mes enchères » ne change plus la rareté ni le nombre d'exemplaires mémorisés d'une carte déjà possédée (ça pouvait fausser le prix retenu pour « Plus chères » et sa valeur estimée).
  - Les bonnes affaires du Marketplace ne se chargent plus en arrière-plan en dehors de la page Marketplace (recherche des Familles, page « Mes enchères » qui masque le Marketplace en CSS mais le laisse actif) ; l'écart affiché utilise désormais la bonne annonce quand plusieurs portent le même titre.
  - Un prix de vente fixe est arrondi à l'entier le plus proche.
  - Une moyenne de 0 W n'est plus gardée 7 jours ni affichée comme un dépassement dans « Mes enchères ».
  - L'écart « sur 7 jours » de la valeur de la collection n'est enregistré que lorsque toutes les cartes connues ont un prix, et ne compare plus avec un jour trop ancien.
  - Les statistiques de valeur des paquets se chargent aussi quand le récapitulatif est désactivé, et ignorent un prix expiré en attendant le prix à jour.
  - Le prix d'une annonce Marketplace consultée, d'un paquet qui vient de s'ouvrir ou d'un échange affiché passe devant un chargement de fond en cours.
  - « Mes enchères » ne reconstruit plus sa liste à chaque prix reçu dans la même rafale.
- **13/11/2026 — v4.34.0** — Nouveautés :
  - **« Plus chères » :**
    - Le prix de vente se règle en « % de la moyenne » (100 % par défaut) ou en prix fixe. Chaque bouton affiche son propre montant, et les réglages sont mémorisés.
    - Nouveaux filtres « Doublons uniquement » et rareté.
    - Valeur estimée de la collection : total, détail par rareté, cartes sans prix, et écart sur 7 jours quand le classement est complet.
  - **Échanges :** l'écart de valeur s'affiche sous les deux totaux (« +340 W pour toi (+18 %) »), avec « estimation partielle » s'il manque des prix.
  - **Statistiques de tirage :** valeur moyenne par paquet, meilleur paquet et total tiré, comptés dès que les prix du paquet sont connus.
  - **Chargement des prix :** les cartes les plus chères passent en premier. Une carte qui vaut moins de 5 W reste valide 7 jours, comme les communes.
  - **Mes enchères :**
    - Le prix moyen de chaque carte est affiché, et le bouton « Miser » passe en orange quand la mise dépasse la moyenne.
    - La page interroge le site toutes les 15 s, ou toutes les 7 s quand une enchère finit dans moins de 2 min.
    - Elle tient compte des blocages du site vus par le chargement des prix, dans les deux sens.
  - **Marketplace :** chaque annonce de la liste affiche la moyenne et l'écart avec son prix actuel (« −35 % » en vert, « +20 % » et plus en rouge). Au plus 20 prix L, UR ou SR manquants sont chargés par page, en priorité. Option dans les réglages.
- **13/11/2026 — v4.33.3** — Performances :
  - **Lancement de « Charger les prix » :** la page n'est plus parcourue une fois par carte, mais une seule fois pour tout le lot. Le gel au lancement disparaît.
  - **Ouverture de paquets :** chaque paquet ouvert ne recopie plus la collection mémorisée que dans IndexedDB (une copie au lieu de trois ou quatre). Les autres onglets relisent IndexedDB au lieu de recevoir toute la collection.
  - **Prix de la collection :** les prix affichés sont formatés sans recréer un formateur à chaque fois.
  - **Démarrage :** le nettoyage quotidien du cache des prix attend 5 s après l'ouverture de la page.
  - **Infobulle des prix :** elle n'annonce plus « cache 24 h », car les communes sont gardées 7 jours.
- **13/11/2026 — v4.33.2** — Sécurité des WikiBidous :
  - **Ventes :** un double clic sur « Plus chères » n'ouvre plus deux classements. Une même carte ne peut plus être mise en vente deux fois en même temps. Une vente en cours garde son état si un filtre redessine la liste. Un exemplaire favori demande confirmation même quand son identifiant est déjà connu.
  - **Paquets :** un blocage du site (403/429) sans réponse lisible fait attendre puis réessayer, au lieu d'annoncer un paquet peut-être consommé. L'ouverture automatique ne compte plus comme « interrompu » le cycle laissé à un autre onglet.
  - **Mes enchères :** plus de surenchère sur sa propre mise quand l'identifiant du joueur n'est pas lisible dans le cookie. Au retour sur la page, plus d'anciens montants avec des boutons « Miser » actifs, et plus de bip après l'avoir quittée.
- **13/11/2026 — v4.33.1** — « Plus chères » : nouveau filtre « Sans étiquette », sélectionné par défaut à l'ouverture. Mise en vente : la durée « 24 h », qui n'existe pas sur le site, n'est plus proposée.
- **12/11/2026 — v4.33.0** — La collection mémorisée quitte localStorage (~10 Mo partagés avec les prix) pour IndexedDB, dont la limite se compte en centaines de Mo ou plus. Elle y est déplacée automatiquement au premier chargement, et les onglets ouverts se tiennent à jour entre eux. Libère environ 60 % de la place pour les prix.
- **12/11/2026 — v4.32.0** — Stockage plein (« exceeded the quota ») : la collection mémorisée, qui occupait ~70 % de la place, est enregistrée dans un format compact (valeurs par défaut omises, début commun des adresses d'images mis en commun) et réécrite automatiquement au premier chargement. Les prix n'enregistrent plus de champ inutile. Les nouveaux prix sont de nouveau sauvegardés, ce qui évite de recharger les mêmes cartes à chaque « Uniquement les cartes non chargées ».
- **10/11/2026 — v4.31.6** — Son des notifications : plus d'avertissement « AudioContext was not allowed to start » dans la console tant que la page n'a reçu aucun geste de l'utilisateur.
- **10/11/2026 — v4.31.5** — Chargement des prix en arrière-plan : les pauses de la file et de la lecture de la collection passent par un Web Worker, car Chrome ralentit les minuteurs d'un onglet masqué (jusqu'à un par minute après 5 min). Retour automatique à `setTimeout` si le Worker est indisponible.
- **09/11/2026 — v4.31.4** — Chargement des prix : l'espacement ne descend plus sous 1,8 s par carte (un prix toutes les ~2 s passe sans blocage, ~1,4 s est bloqué par le site) et ne retombe plus à « sans pause » en accélérant.
- **09/11/2026 — v4.31.3** — Chargement des prix : le temps passé sans requête (lecture de la collection, page ouverte avant le lancement) n'est plus compté dans la série réussie qui sert à calculer le rythme. Il faussait l'estimation de la limite du site (12 s par carte au lieu d'environ 1,5 s). Ancien rythme enregistré ignoré.
- **09/11/2026 — v4.31.2** — Chargement des prix : une série de requêtes trop courte pour en déduire la limite du site ne ralentit plus l'espacement à chaque blocage (il pouvait grimper jusqu'à 15 s par carte), l'espacement redescend plus vite quand tout passe, et l'ancien rythme enregistré est ignoré.
- **09/11/2026 — v4.31.1** — Suppression de la mention « bouton sponsorisé par » (lien Twitch) affichée sous les boutons et les prix.
- **09/11/2026 — v4.31.0** — Nouveau bouton « Vider le cache » dans les paramètres (section Données) : supprime les prix, la collection mémorisée, les images retrouvées et le rythme de chargement appris, sans toucher aux réglages, aux familles ni aux statistiques de tirage.
- **09/11/2026 — v4.30.3** — Quand le site est lent : délais d'attente relevés (60 s par page de collection, 25 s par prix) pour ne plus abandonner des requêtes qui allaient aboutir. « Charger les prix » réutilise la collection déjà stockée (moins de 12 h) au lieu de relire ~120 pages ; Maj + clic force la relecture complète.
- **09/11/2026 — v4.30.2** — Une requête de collection sans réponse affiche « pas de réponse en 15 s » au lieu du message technique, et elle est retentée après 3 s, 6 s… car un site qui traîne est souvent un site qui freine.
- **09/11/2026 — v4.30.1** — Après un blocage du site, la sonde repart au bout de 1 s puis 2, 3, 5, 8 s… (suite de Fibonacci, 5 min maximum) pour détecter la réouverture presque immédiatement.
- **09/11/2026 — v4.30.0** — Chargement des prix plus rapide face aux blocages du site : une seule requête de sonde après un blocage (au lieu d'une longue pause), rythme déduit de la limite observée et mémorisé 6 h, pause partagée entre les onglets, prix des communes (C, PC) gardés 7 jours, et temps restant estimé sur le bouton.
- **09/11/2026 — v4.29.5** — Quand le site bloque les requêtes de prix, les cartes concernées sont retentées après la pause au lieu d'être perdues ; la pause démarre à 1 min et double à chaque blocage consécutif (5 min maximum).
- **09/11/2026 — v4.29.4** — Le bouton « Charger les prix » affiche « · pause » quand le site limite les requêtes, et le nettoyage du stockage plein ne s'exécute plus qu'une fois par 30 s.
- **09/11/2026 — v4.29.3** — Performances : le stockage du navigateur ne sature plus (cache de collection allégé, purge automatique quand il est plein), chargement des prix et défilement plus fluides, démarrage plus rapide, moins de calculs inutiles sur les familles, et nettoyage du code inutilisé. Correction de l'état « Terminé » affiché à tort quand le site bloque, et de l'offre affichée à « 0 WikiBidous ».
- **09/11/2026 — v4.29.2** — Correction de « Collection page N : HTTP 403 » : pause entre les pages, nouvel essai après un 403/429, pages déjà lues conservées en cas d'erreur (chargement partiel signalé), pause automatique des prix quand le site bloque, et « Uniquement les cartes non chargées » retente les prix en échec. « Mes enchères » ralentit ses requêtes quand le site bloque, la recherche de copies à la mise en vente n'insiste plus indéfiniment, et les permissions inutiles ont été retirées.
- **05/10/2026 — v4.29.1** — Interface des paquets simplifiée : suppression des boutons « Arrêter » et « Revoir le dernier récap » ; compteur discret « 3/5 ouverts » pendant l’ouverture, conservé pendant les attentes.
- **05/10/2026 — v4.29** — Correction des prix sur les exemplaires en double et des moyennes d'une autre rareté ; délais réseau et limitations de requêtes gérés ; ouvertures protégées entre onglets ; bouton « Arrêter » et récapitulatif récupérable après rechargement. L'arrêt de l'ouverture automatique interrompt le lot après le paquet en cours. Les vérifications du site doivent être validées manuellement. Les anciens prix en cache seront rechargés pour éliminer les moyennes incorrectes.
- **05/10/2026** — Ajout de la page « Mes enchères » avec suivi, surenchère en un clic et alerte sonore, désactivable dans les paramètres.
- **30/09/2026** — Ajout de la page « Familles ».
- **28/09/2026** — Nouveaux outils pour les cartes, les échanges et les notifications, avec davantage de réglages pour les paquets.
- **27/09/2026** — Mise à jour du style et des performances des cartes.
- **25/09/2026** — Ajout des paramètres et amélioration des cartes sans image.
- **24/09/2026** — Ajout de l’ouverture automatique et du récapitulatif des paquets.
- **23/09/2026** — Extension disponible sur Firefox, Brave et Opera.
- **21/09/2026** — Ajout des outils de vente, de classement et d’estimation des échanges.
- **18/09/2026** — Ajout des prix moyens dans la collection, les paquets et le Marketplace.
