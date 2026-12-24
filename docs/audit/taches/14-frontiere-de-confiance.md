# 14 Frontière de confiance des plugins

**Modèle** `opus` · **Effort** `high` · **Vague** 6 · **Dépend de** 15 **et d'une décision**

> Fiche écrite pour l'option A (« confiance explicite ») du [rapport](../README.md#décision-à-prendre-avant-la-tâche-14). Ne pas la lancer si l'option B est retenue.

## Objectif

Dire la vérité sur ce qu'un plugin peut faire, demander l'accord de l'utilisateur, et protéger les commandes natives sensibles.

## Fichiers autorisés

`src/plugins/`, `src/components/mp-store/`, `src-tauri/src/lib.rs`, `src-tauri/capabilities/default.json`, `README.md`, `docs/ARCHITECTURE.md`, `docs/ROADMAP.md`, les mots « sandboxed » dans `mplay3r-app.tsx`, de nouveaux fichiers dans `src/plugins/` et `src-tauri/src/`, et les tests correspondants.

## Constats

Issus de la lecture du code.

- **S2.** Un plugin est un module importé dans la page. Il peut utiliser `window`, `fetch`, le DOM et `__TAURI_INTERNALS__.invoke` sans passer par le contexte à permissions. README, ROADMAP et commentaires parlent pourtant de « sandbox ».
- **S3.** `resolve_audio_paths` (`lib.rs:152`) ajoute à la liste blanche tout chemin audio reçu du JavaScript. `write_audio_tags` peut ensuite modifier ces fichiers. `start_lan_share_server` (`lib.rs:212`) partage n'importe quel dossier.
- **S4.** Les permissions ne s'affichent que dans les détails dépliables, et l'installation active le plugin aussitôt.
- `getState()` donne à tout plugin les chemins des fichiers, sans permission. Sous Linux, il donne aussi le jeton du serveur local (`src` des pistes, tâche 17), qui permet de lire tout fichier déjà autorisé pendant ce lancement.
- La permission `local-server` et le champ `runtime` du manifeste sont validés mais jamais appliqués.
- **Trouvé pendant la vague 4.** La fiche d'un plugin ne dit pas de quel registre il vient. Si le registre prioritaire est lent ou en échec, le Store propose la version d'un autre registre pour le même identifiant, y compris comme mise à jour d'un plugin installé.
- **Trouvé pendant la vague 4.** Le téléchargement du code d'un plugin n'a pas de délai maximal : si le serveur se tait, le bouton reste sur « Verifying… ».
- `dialog:default` et des entrées `core:window:*` sont peut-être inutiles, l'application passant par ses propres commandes Rust.

## Lecture des addons officiels

Faite avant le lancement, sur le commit `8c33888` de `jezoock/mPlay3r-addons` (19 addons).

- **Une seule** utilisation des commandes natives : `library-share` appelle `__TAURI_INTERNALS__.invoke('start_lan_share_server', { config })` et `stop_lan_share_server`. Le dossier à partager y est **tapé dans un champ texte** : n'accepter que des dossiers choisis dans une fenêtre système casserait cet addon.
- **Aucun** addon ne lit `filePath` aujourd'hui. `scraper` est prévu pour écrire les tags du fichier (`DesktopTagWriter`), mais rien ne le branche. Il a la permission `track-metadata`.
- `live-broadcast` lit `src` de la piste en cours, et l'envoie au serveur de diffusion. Pour un fichier local, l'adresse contient son chemin (et le jeton sous Linux) et ne sert à rien aux auditeurs. Une chaîne vide y est déjà gérée.
- `podcasts` utilise directement l'élément `<mplay3r-app>` de la page.
- Tous déclarent `runtime: all`. `local-server` est déclaré par `library-share` et `live-broadcast`.
- Les permissions du registre et celles du code sont identiques pour les 19.

## À faire

1. **Documentation** : remplacer « sandboxé » par une description exacte. Une permission décrit et limite l'API fournie ; elle n'isole pas le code. N'installer que des plugins de confiance.
2. **Consentement** : avant l'activation, montrer la source, l'état de la vérification et la liste des permissions en langage clair. Rien ne s'exécute avant l'accord. Une mise à jour qui demande de nouvelles permissions redemande l'accord.
   Importer un module exécute son code : l'accord se demande après la vérification du SHA-256 et **avant** le chargement du module.
   Une mise à jour qui vient d'une autre source redemande aussi l'accord. Sans nouvelle permission ni changement de source, elle ne demande rien.
   Pour un fichier `.js` local, le manifeste n'est connu qu'en exécutant le module : l'avertir avant l'import.
   Un code qui déclare plus de permissions que celles montrées est refusé avant son activation.
3. **Commandes natives** :
   - `start_lan_share_server` : une confirmation native montre les dossiers à partager. Elle vaut pour ces dossiers jusqu'à la fermeture de l'application. Un refus renvoie une erreur claire et ne démarre rien ;
   - `resolve_audio_paths` : n'accepter que des chemins déjà autorisés par une boîte de dialogue ou une playlist choisie par l'utilisateur. Garder cette liste côté Rust, dans un fichier que le JavaScript ne peut pas écrire.
     Reprise : si ce fichier n'existe pas encore, l'initialiser une seule fois avec les pistes de l'état enregistré, **avant** que la page ne se charge. Un fichier audio absent à ce moment-là (disque débranché) garde son autorisation.
     Une playlist choisie autorise les fichiers qu'elle cite : chemins relatifs, absolus, `file://`, formats M3U et PLS, comme le fait `playlist-io.ts` ;
   - `write_audio_tags` : la première écriture sur un fichier passe par une confirmation native, qui peut aussi valoir pour tous les fichiers jusqu'à la fermeture.
   - Une page ne doit pas pouvoir lancer ces fenêtres en rafale.
4. **`getState()` et événements** : sans la permission `track-metadata`, un plugin ne reçoit ni `filePath`, ni l'adresse `src` d'un fichier local (chaîne vide). Les événements transportent aussi des pistes (`trackChange`, `playlistChange`, `stateChange`). Le coût d'une mise à jour avec 2 000 pistes ne doit pas remonter (vague 3).
5. **`runtime` et `local-server`** : les appliquer, ou les retirer de la documentation sans casser les manifestes existants.
6. **Capacités Tauri** : retirer celles qui sont inutiles, après avoir vérifié que `data-tauri-drag-region` fonctionne sans elles.

7. **Origine** : montrer le registre d'où vient un plugin, et ne pas proposer comme mise à jour une version d'un autre registre que celui d'origine sans le dire.
8. **Téléchargement** : lui donner un délai maximal, plus long que celui des catalogues.

**Budget de poids** : le graphe d'intégration est à environ 0,05 Ko de sa limite de 75 Ko. Ne pas relever les limites. Mettre l'installation et le consentement dans un module chargé à la demande (`await import()`), comme `local-archive` et `bundle-cache` : ce code ne sert qu'au moment d'installer. `minimal.css` n'a plus que 80 octets libres (56 Ko) : réutiliser les classes existantes du Store.

## Critères d'acceptation

- Test navigateur : refuser l'accord n'exécute aucun code du plugin.
- Tests Rust : dossier non confirmé refusé ; chemin inconnu refusé ; playlist enregistrée avant la mise à jour toujours lisible.
- `library-share` partage toujours un dossier tapé à la main, après confirmation.
- Le mot « sandbox » n'apparaît plus là où il est faux.
- Le compte rendu liste, pour chaque addon officiel, s'il est touché.
- Dire clairement ce qui reste possible pour un plugin malveillant.

## Reste après la tâche

Un plugin accepté garde tous les droits de la page : lire la playlist et les chemins par d'autres voies, modifier les autres plugins, envoyer des données, répondre lui-même à la fenêtre du Store. Seules les fenêtres natives lui échappent. Voir « Trust in plugins » dans `docs/ARCHITECTURE.md`.

À traiter à part :

- **Windows, antérieur à l'audit.** `resolve_audio_paths`, `write_audio_tags` et `start_lan_share_server` consultent le chemin reçu avant de le refuser ou de demander l'accord. Une adresse réseau (`\\serveur\partage`) peut alors faire envoyer les identifiants Windows à ce serveur. À corriger dans les trois commandes à la fois, avec un essai sous Windows.
- **Addon `library-share`.** Après un refus, il affiche seulement « Start failed » : il attend une `Error` et reçoit un texte.
- **Playlists `file://`.** Le côté Rust les autorise, mais la page ne les ouvre pas encore.
- **Non essayé** : Windows et macOS, dont l'aspect des fenêtres natives et le déplacement de la fenêtre avec moins de capacités.
