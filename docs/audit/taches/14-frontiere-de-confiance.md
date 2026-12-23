# 14 Frontière de confiance des plugins

**Modèle** `opus` · **Effort** `high` · **Vague** 6 · **Dépend de** 15 **et d'une décision**

> Fiche écrite pour l'option A (« confiance explicite ») du [rapport](../README.md#décision-à-prendre-avant-la-tâche-14). Ne pas la lancer si l'option B est retenue.

## Objectif

Dire la vérité sur ce qu'un plugin peut faire, demander l'accord de l'utilisateur, et protéger les commandes natives sensibles.

## Fichiers autorisés

`src/plugins/`, `src/components/mp-store/`, `src-tauri/src/lib.rs`, `src-tauri/capabilities/default.json`, `README.md`, `docs/ARCHITECTURE.md`, `docs/ROADMAP.md`, le mot « sandboxed » dans `mplay3r-app.tsx`, et les tests correspondants.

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

## À faire

**Avant tout**, lire `jezoock/mPlay3r-addons` pour savoir quelles commandes natives et quelles permissions les addons utilisent. Si le dépôt n'est pas accessible, s'arrêter et le demander : cette tâche peut casser les addons officiels.

1. **Documentation** : remplacer « sandboxé » par une description exacte. Une permission décrit et limite l'API fournie ; elle n'isole pas le code. N'installer que des plugins de confiance.
2. **Consentement** : avant l'activation, montrer la source, l'état de la vérification et la liste des permissions en langage clair. Rien ne s'exécute avant l'accord. Une mise à jour qui demande de nouvelles permissions redemande l'accord.
   Pour un fichier `.js` local, le manifeste n'est connu qu'en exécutant le module : l'avertir avant l'import.
3. **Commandes natives** :
   - `start_lan_share_server` : n'accepter que des dossiers choisis dans une boîte de dialogue native ;
   - `resolve_audio_paths` : n'accepter que des chemins déjà autorisés par une boîte de dialogue, un glisser-déposer ou une playlist choisie par l'utilisateur. Garder cette liste côté Rust, dans un fichier que le JavaScript ne peut pas écrire. Prévoir la reprise des playlists déjà enregistrées ;
   - `write_audio_tags` : la première écriture sur un fichier passe par une confirmation native.
4. **`getState()`** : retirer `filePath` pour les plugins qui n'ont pas la permission adaptée.
5. **`runtime` et `local-server`** : les appliquer, ou les retirer de la documentation sans casser les manifestes existants.
6. **Capacités Tauri** : retirer celles qui sont inutiles, après avoir vérifié que `data-tauri-drag-region` fonctionne sans elles.

7. **Origine** : montrer le registre d'où vient un plugin, et ne pas proposer comme mise à jour une version d'un autre registre que celui d'origine sans le dire.
8. **Téléchargement** : lui donner un délai maximal, plus long que celui des catalogues.

**Budget de poids** : le graphe d'intégration est à environ 0,05 Ko de sa limite de 75 Ko. L'écran de consentement n'y tiendra pas sans gagner de la place ailleurs, ou sans décision de l'utilisateur.

## Critères d'acceptation

- Test navigateur : refuser l'accord n'exécute aucun code du plugin.
- Tests Rust : dossier non choisi refusé ; chemin inconnu refusé ; playlist enregistrée avant la mise à jour toujours lisible.
- Le mot « sandbox » n'apparaît plus là où il est faux.
- Le compte rendu liste, pour chaque addon officiel, s'il est touché.
- Dire clairement ce qui reste possible pour un plugin malveillant.
