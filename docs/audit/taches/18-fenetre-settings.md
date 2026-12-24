# 18 Fenêtre Settings

**Modèle** `opus` · **Effort** `medium`

## Objectif

Un bouton « Settings » remplace le bouton « Store » dans l'en-tête. Il ouvre une seule fenêtre où se règlent l'application, le thème et les plugins, et où se trouve le Store. Les cinq pastilles de couleur quittent l'en-tête et vont dans les réglages du thème.

```text
Avant   mPlay3r   (o)(o)(o)(o)(o)      [EQ] [PL] [Store] [EXT] [^]
Après   mPlay3r                        [EQ] [PL] [EXT] [Settings] [^]

+-- Settings ------------------------------- [x] --+
|  General   Theme   Plugins   Store               |
|--------------------------------------------------|
|  Interface   (•) Default  ( ) Winamp Classic     |
|  Colors      (o) Obsidian  (o) Slate  (o) Amber  |
|              (o) Emerald   (o) Sand              |
+--------------------------------------------------+
```

## Fichiers autorisés

- Nouveau : `src/components/mp-settings/`, `tests/browser/settings.test.mjs`.
- `src/components/mp-header/`, `src/components/mp-store/`, `src/components/mplay3r-app/`, `src/components.d.ts` (généré).
- `src/plugins/types.ts`, `src/plugins/host.ts`, `src/plugins/storage.ts`, `src/core/types.ts`, `src/core/storage.ts`.
- `scss/themes/minimal/`, `scripts/check-size.mjs` (point 8 seulement), les tests existants concernés, `README.md`, `docs/ARCHITECTURE.md`.

## Constats

Faits sur le commit `0be24ce`.

- **Reproduit dans Chromium.** Quand un thème de plugin fournit sa propre interface (`mountLayout`), l'en-tête, le Store et les panneaux ne sont plus rendus. `toggleStore` met `showStore` à `true`, mais rien ne s'affiche. Le bouton « ADDONS » de `theme-classic` ne fait donc rien, et seul le thème lui-même peut proposer d'en sortir.
- **Lu.** `PluginHost.getThemes()` et `setActiveTheme()` existent, mais aucun écran du lecteur ne les utilise. Le choix du thème n'est pas gardé : au démarrage, le thème du dernier plugin installé l'emporte.
- **Lu.** Un plugin n'a aucun endroit prévu pour ses réglages : il les mélange à son panneau « EXT ». Quatre addons (`radio-bbox`, `radio-freebox`, `radio-livebox`, `radio-sfr`) lisent une adresse personnalisée qu'aucun écran ne permet de saisir.
- **Reproduit.** `registerSlot({ slot: 'settings' })` est déjà accepté sans erreur par la version actuelle, qui l'ignore. Un addon peut donc l'utiliser sans exiger une version récente du lecteur.
- **Mesuré.** Playlist fermée, le lecteur fait 252 px de haut. Sur desktop, la fenêtre native prend la taille du lecteur : une boîte de dialogue y serait coupée.
- **Mesuré.** Budgets presque pleins : il reste environ 120 octets sur « embed JS graph » (75 Ko) et 80 octets sur `minimal.css` (56 Ko bruts).

## À faire

1. **La fenêtre.** Nouveau composant `mp-settings`, dans un `<dialog>` modal, comme la demande d'accord des plugins (`plugin-consent.ts`). Fermeture par la croix, Échap ou un clic à côté. Le focus revient ensuite au bouton Settings.
2. **L'en-tête.** Retirer le bouton « Store » et les pastilles. Ajouter « Settings » (icône `cog` de `dot-stash`), visible aussi en mode compact.
3. **Quatre onglets**, utilisables au clavier (flèches, `role="tab"`, `tabpanel`) :
   - **General** : temps écoulé ou restant (`toggleTimeDisplay`), vitesse de lecture de 0,5 à 2 (`setPlaybackRate`), liste des raccourcis clavier, et « À propos » : version, licence, dossier des données sur desktop.
   - **Theme** : le choix de l'interface (« Default » et les thèmes des plugins actifs), puis les cinq couleurs, avec leur nom. Le changement se voit tout de suite.
   - **Plugins** : les plugins installés, avec leur interrupteur, leur erreur éventuelle et leurs réglages (point 5). Si aucun n'est installé, un bouton mène au Store.
   - **Store** : `mp-store` tel quel, sans son bouton de fermeture.
4. **Accessible partout.** La fenêtre s'ouvre aussi quand un thème de plugin remplace l'interface. En mode `headless`, rien ne change : le lecteur ne rend que le contenu de la page hôte.
5. **Réglages des plugins.** Ajouter `'settings'` à `PluginSlotName`. Un plugin y monte ses réglages comme il monte un panneau, avec la permission `ui-slot` existante. Une erreur dans ce montage reste dans la carte du plugin.
6. **Se souvenir du thème.** Garder l'interface choisie et la remettre au démarrage, « Default » compris. Si son plugin a disparu ou est désactivé, revenir à « Default » sans message. Le choix fait dans Settings l'emporte sur celui que `theme-classic` enregistre de son côté.
7. **Compatibilité.** `showStore`, l'attribut `show-store` et `toggleStore()` sont publics et utilisés par `theme-classic` : ils ouvrent Settings sur l'onglet Store. Ajouter `showSettings` et `toggleSettings(tab?)`. `setPalette`, `cyclePalette` et l'attribut `palette` ne changent pas.
8. **Poids.** Déplacer les styles des pastilles de `minimal.css` vers le composant. Le budget « embed JS graph » peut passer de 75 à 80 Ko au plus, et aucun autre. Donner la valeur mesurée dans le compte rendu.

## Tests à remplacer

`tests/plugin-store.test.ts`, « wires Store button via ds-trigger to toggleStore() » : l'en-tête doit appeler `toggleSettings`, et `toggleStore` doit rester une méthode publique. Tous les autres tests passent sans être affaiblis.

## Hors périmètre

- Modifier les addons (voir « Suite »), l'installation d'un plugin ou la demande d'accord.
- Inventer de nouveaux réglages : seulement ceux qui existent déjà dans le code.
- Le bouton « EXT » et les panneaux des plugins, qui servent à utiliser un plugin et non à le régler.

## Critères d'acceptation

- L'en-tête n'a plus ni « Store » ni pastilles. À 360 px de large, il tient sans débordement.
- Avec un thème de plugin qui remplace l'interface, `toggleStore` et `toggleSettings` affichent la fenêtre, et « Default » ramène l'interface d'origine. Ce test échoue avant la tâche.
- Le thème et la couleur choisis sont toujours là après un rechargement, avec deux plugins de thème installés.
- Ouvrir, fermer et rouvrir ne laisse aucun montage de plugin en double. Désactiver un plugin retire ses réglages de la fenêtre ouverte.
- Au clavier seul : ouvrir, changer d'onglet, choisir une couleur, fermer. Les raccourcis du lecteur ne se déclenchent pas pendant ce temps.
- Deux lecteurs dans la même page ont chacun leur fenêtre et leur thème.
- Dans la vraie application sous `xvfb-run`, playlist fermée et en mode compact, la fenêtre s'affiche en entier, puis l'application reprend sa taille.
- La demande d'accord d'un plugin s'affiche au-dessus de Settings et fonctionne comme avant.
- Captures d'écran des quatre onglets, en `obsidian` et en `sand`, jointes au compte rendu.
- Toutes les vérifications de `docs/audit/taches/00-consignes.md` passent.

## Suite, dans `mPlay3r-addons`

Une seconde tâche, après la publication de celle-ci : déplacer les réglages des addons dans leur emplacement `settings` (serveur Subsonic, partage LAN, paroles, adresse des quatre radios de box), et remplacer « ADDONS » par « SETTINGS » dans `theme-classic`.
