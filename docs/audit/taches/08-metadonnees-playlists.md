# 08 Métadonnées et playlists

**Modèle** `sonnet` · **Effort** `medium` · **Vague** 1 · **Dépend de** 02

## Objectif

Aucune piste perdue, aucun ordre mélangé, et des playlists exportées réutilisables.

## Fichiers autorisés

`src/core/metadata.ts`, `src/core/playlist-io.ts`, `src/core/playlist-store.ts`, `src/core/types.ts`, la **seule** méthode `addFiles` de `mplay3r-app.tsx`, `tests/metadata.test.ts`, `tests/playlist-io.test.ts`, `tests/playlist-store.test.ts`, `tests/browser/playlists.test.mjs` (nouveau).

## Constats

Tous reproduits dans le navigateur, sauf mention.

- **B8.** `tracks='[{"src":"a.wav","title":1999},{"src":"b.wav"}]'` charge 0 piste au lieu de 2. `input.title?.trim()` (`playlist-store.ts:81`) lève une erreur sur un nombre, et tout le chargement s'arrête.
- **B9.** `reorderByIds()` (`playlist-store.ts:147`) place les pistes masquées par le filtre à la fin. Ordre `hide1 ZZ1 hide2 ZZ2 hide3`, filtre `ZZ`, échange des deux pistes visibles : on obtient `ZZ2 ZZ1 hide1 hide2 hide3`.
- **B11.** `extractLocalFileMetadata()` (`metadata.ts:196`) lit 64 Ko au début du fichier. Un tag ID3v1 occupe les 128 **derniers** octets. Un tag ID3v2 plus long que 64 Ko (pochette placée avant le titre) est aussi mal lu.
- **B12.** `serializeM3u()` (`playlist-io.ts:211`) écrit `blob:http://…` pour les fichiers locaux.
- **P4, lu.** `addFiles` traite les fichiers un par un.
- **Lu.** `decodeId3TextFrame()` colle les valeurs multiples : `A\0B` devient `AB`.

## À faire

1. Valider chaque piste séparément : convertir nombres en texte, ignorer les entrées inutilisables, garder les autres.
2. Réordonner sur place : les pistes citées se répartissent dans les positions qu'elles occupaient, les autres ne bougent pas. Résultat attendu de l'exemple : `hide1 ZZ2 hide2 ZZ1 hide3`.
   **Test à remplacer** : `tests/playlist-store.test.ts`, lignes 121-127, fige l'ancien comportement. Avec `['4','2']` sur `1,2,3,4`, attendre `1,4,3,2`.
3. Lire les 128 derniers octets quand l'ID3v2 ne donne pas de titre ou d'artiste. Lire la taille réelle du tag ID3v2, avec un plafond (1 Mo par exemple).
4. Export web : écrire le nom du fichier d'origine à la place de l'adresse `blob:`. Ajouter pour cela un champ optionnel `fileName` à `TrackInput` et `Track`, rempli par `addFiles`.
5. Lire les métadonnées par lots de 4 à 8 fichiers en gardant l'ordre. Un fichier illisible ne bloque pas les autres.
6. Séparer les valeurs multiples par `; `.

## Critères d'acceptation

- Un test par point. B8 et B9 aussi dans le navigateur.
- Réordonner une liste non filtrée donne le même résultat qu'avant, et la piste en cours ne change pas.
- L'export desktop écrit toujours `filePath`.
