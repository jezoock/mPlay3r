# 11 Persistance et cycle de vie des plugins

**Modèle** `opus` · **Effort** `high` · **Vague** 3 · **Dépend de** 04, 10

## Objectif

Un plugin installé doit être encore là après un rechargement, sans affaiblir la vérification d'intégrité.

## Fichiers autorisés

`src/plugins/host.ts`, `src/plugins/store.ts`, `src/plugins/storage.ts`, un nouveau fichier `src/plugins/bundle-cache.ts`, l'initialisation des plugins dans `mplay3r-app.tsx`, `src/components/mp-store/mp-store.tsx` (abonnement seulement), `tests/plugin-host.test.ts`, `tests/plugin-store.test.ts`, `tests/browser/plugins.test.mjs` (nouveau).

## Constats

- **B2, reproduit.** Import d'un plugin, rechargement : 0 plugin. Le registre enregistré contient seulement `{ enabled, version }`. Le code n'est pas gardé, et rien ne relit le registre au démarrage.
- **B18, lu.** Dans `host.ts` :
  - deux appels simultanés à `enable()` (ligne 144) activent le plugin deux fois ;
  - `destroy()` (ligne 279) ignore un plugin en cours d'activation, qui finit de s'activer dans un lecteur détruit ;
  - une erreur d'activation enregistre `enabled: false` : une panne passagère désactive le plugin pour de bon.
- **B18, lu.** Dans `store.ts`, `installFromCatalog()` (ligne 196) et `installFromLocalFile()` retirent l'ancienne version avant d'installer la nouvelle, et forcent `enable: true` même si l'utilisateur avait désactivé le plugin.
- **Trouvé pendant la vague 2, reproduit.** Panneau Store ouvert, on déplace le lecteur dans la page : un plugin ajouté ensuite n'apparaît plus dans la liste. `mp-store` se désabonne dans `disconnectedCallback` et ne se réabonne pas.

## À faire

1. Garder le code des plugins dans IndexedDB : identifiant, version, SHA-256, origine (registre ou fichier local), octets. `localStorage` est trop petit.
2. Au démarrage, relire le registre, **revérifier le SHA-256**, puis charger. Une empreinte différente ou un code absent met le plugin en erreur, sans l'exécuter.
3. Restaurer après l'affichage du lecteur : un plugin lent ou en panne ne doit pas le retarder. Isoler chaque échec.
4. Respecter `persist = false` : ne rien enregistrer et ne rien restaurer.
5. Traiter les opérations d'un même plugin l'une après l'autre. Une activation qui se termine après `destroy()` est aussitôt annulée.
6. Mise à jour : charger et valider la nouvelle version avant de retirer l'ancienne, garder l'état activé ou désactivé, et revenir à l'ancienne en cas d'échec.
7. Distinguer « désactivé par l'utilisateur » et « en erreur » dans le registre, en continuant à lire l'ancien format.
8. Désinstaller supprime aussi le code enregistré.
9. Garder le panneau Store à jour après un déplacement du lecteur, avec un test navigateur.

## Points d'attention

- Depuis la tâche 10, `startPlayer()` crée un **nouveau** `PluginHost` quand un lecteur retiré est remis dans la page. Y brancher la restauration, et revérifier `session` après chaque attente.
- `mplay3r-app.js` pèse 9,68 Ko gzip pour un budget de 10 Ko. Mettre le code dans `src/plugins/`, chargé à la demande, et ne pas relever le budget sans le justifier.
- Un plugin ajouté par `registerPlugin()` est fourni par la page hôte : ne pas l'enregistrer.
- Plusieurs lecteurs sur une page partagent aujourd'hui le même stockage. Dire quel comportement a été retenu.
- Installer un plugin devient durable. C'est ce que l'interface promet déjà, mais cela renforce l'intérêt de la tâche 14.

## Critères d'acceptation

- Tests navigateur : import, rechargement, plugin actif ; idem désactivé ; code modifié dans IndexedDB, donc plugin refusé.
- Tests : deux `enable()` simultanés donnent une seule activation ; `destroy()` pendant une activation ne laisse aucun écouteur ; une mise à jour ratée garde l'ancienne version.
- Le premier affichage du lecteur n'attend pas les plugins.
