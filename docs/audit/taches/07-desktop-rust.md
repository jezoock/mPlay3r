# 07 Fichiers et commandes desktop

**Modèle** `opus` · **Effort** `medium` · **Vague** 1 · **Dépend de** 01

## Objectif

Corriger le parcours des dossiers, l'import de playlists et la sauvegarde de l'état, et ne plus bloquer l'interface.

## Fichiers autorisés

`src-tauri/src/streaming.rs`, `src-tauri/src/lib.rs`, `src-tauri/src/portable.rs`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`. Garder les signatures publiques de `streaming.rs` : la tâche 05 les utilise.

## Constats

- **B16, reproduit.** `scan_folder_recursive()` (`streaming.rs:90`) suit les liens symboliques sans mémoire. Une boucle : 41 entrées pour 1 fichier. Deux boucles : pas terminé en 8 s.
- **B15, reproduit.** `pick_playlist_file()` (`lib.rs:160`) utilise `read_to_string`, qui refuse un `.m3u` en Latin-1. Or c'est l'encodage historique de ce format.
- **B14, reproduit côté JavaScript.** La commande ne renvoie que `name` et `content`. Sans le dossier d'origine, les chemins relatifs sont inutilisables.
- **B19, lu.** `write_state_file()` (`portable.rs:32`) écrase `state.json` directement. Une coupure pendant l'écriture perd l'état.
- **P2, lu.** `handle_stream_request()` (`lib.rs:298`) est synchrone et charge tout le fichier sans `Range`. `resolve_audio_paths`, `save_persisted_state`, `write_audio_tags` et `start_lan_share_server` sont des commandes synchrones qui font des accès disque.
- **Lu.** Sous Windows, `canonicalize` renvoie des chemins `\\?\C:\…`, qui se retrouvent dans les playlists exportées.

## À faire

1. Parcours : ne pas repasser par un dossier déjà visité (chemin canonique). Garder l'ordre trié et les liens vers des dossiers légitimes.
2. Lecture de playlist : BOM UTF-8 ou UTF-16, puis UTF-8, puis repli sur Windows-1252.
3. Ajouter un champ `dir` à la réponse de `pick_playlist_file`. **Contrat avec la tâche 10** : chaîne, dossier absolu du fichier choisi, sans préfixe `\\?\`.
4. État : fichier temporaire dans le même dossier, `sync_all`, puis `rename`.
5. Passer les commandes citées en asynchrone, travail disque hors du thread principal. Utiliser la version asynchrone du protocole `mplay3r`.
6. Requête sans `Range` : ne pas charger tout le fichier. Vérifier ce que le protocole Tauri permet ; si une réponse partielle bornée est la seule voie, s'assurer que la lecture et l'avance rapide fonctionnent.
7. Retirer `\\?\` des chemins **renvoyés** au JavaScript. La liste blanche doit continuer à comparer des chemins canoniques.

## Critères d'acceptation

- Tests : une boucle, deux boucles, un lien légitime vers un autre dossier.
- Tests : `.m3u` en UTF-8, UTF-8 avec BOM et Windows-1252 avec accents.
- Test : une écriture interrompue laisse l'ancien `state.json` lisible.
- `cargo check --all-targets` sur la crate complète. Si elle n'a pas pu être compilée, la tâche n'est pas terminée : le signaler.
- Dire clairement ce qui n'a pas été essayé dans une vraie fenêtre ou sous Windows.
