# 17 Lecture des fichiers locaux sous Linux

**Modèle** `opus` · **Effort** `high` · **Vague** 2 · **Dépend de** 05, 07

## Objectif

Sous Linux, l'application desktop doit lire les fichiers choisis par l'utilisateur. Aujourd'hui, elle n'en lit aucun.

## Fichiers autorisés

`src-tauri/src/lib.rs`, `src-tauri/src/streaming.rs`, `src-tauri/src/local_media.rs` (nouveau), `src-tauri/tauri.conf.json` (CSP seulement). `src-tauri/src/lan_server.rs` seulement pour le point 5.

## Constats

- **B21, reproduit** dans la vraie application (WebKitGTK sous `xvfb-run`), avant et après la vague 1. Un WAV et un MP3 servis par `mplay3r://localhost/…` donnent « Audio format or source is not supported. ». Dans la même fenêtre, le même WAV se lit en `http://127.0.0.1` et en `blob:`.
- **Cause.** WebKitGTK confie la lecture à GStreamer, qui ne connaît pas le protocole `mplay3r`. Un `fetch()` de la même adresse réussit : la liste blanche et la réponse ne sont pas en cause.
- **Rapporté par la tâche 07, à vérifier.** WebKitGTK ne demande pas toujours la suite d'une réponse `206` plus courte que ce qu'il a demandé : un WAV de 180 s a été vu comme durant 24 s. Or `parse_byte_range` limite `bytes=N-` à 512 Ko.

## À faire

1. Sous Linux seulement, servir les fichiers par un petit serveur HTTP lié à `127.0.0.1`, sur un port choisi par le système. Windows et macOS gardent `mplay3r://`.
2. **Sécurité** : n'importe quel programme ou site ouvert sur la machine peut joindre ce port.
   - Exiger dans l'adresse un jeton aléatoire d'au moins 128 bits, renouvelé à chaque lancement et comparé en temps constant.
   - Ne servir que les chemins de `AllowedPaths`.
   - Refuser un en-tête `Host` autre que `127.0.0.1:<port>`.
   - Limiter les connexions simultanées et la durée des requêtes.
3. Envoyer le fichier par blocs, sans le charger en mémoire, et honorer `Range` en entier : c'est ce que GStreamer attend.
4. Renvoyer cette adresse dans le champ `url`. L'égaliseur lit le son par Web Audio : il lui faut les bons en-têtes CORS, limités à l'origine de l'application.
5. Vérifier le point `206` ci-dessus sur le serveur LAN avec un fichier de plus de 5 Mo. Ne corriger que si le défaut est reproduit.

Réutiliser ce qui existe dans `lan_server.rs` et `streaming.rs` plutôt que de réécrire un second serveur HTTP. Si une autre voie se révèle plus simple (par exemple `blob:`), l'expliquer avant de la choisir : un `blob:` charge tout le fichier en mémoire.

## Hors périmètre

Le front et la liste blanche elle-même (tâche 14).

## Critères d'acceptation

- Essai dans la vraie application sous `xvfb-run` : WAV, MP3, FLAC et OGG se lisent, le temps avance, un saut près de la fin fonctionne, et la durée affichée d'un fichier de plus de 5 Mo est juste.
- L'analyseur audio reçoit bien un signal non nul (CORS correct).
- Tests Rust : jeton absent ou faux, chemin hors liste blanche, `Host` étranger et `..` sont refusés.
- L'arrêt de l'application ferme le serveur sans attente visible.
- Windows et macOS gardent exactement les mêmes adresses qu'avant.
