# 10 Cycle de vie, clavier et import desktop

**Modèle** `sonnet` · **Effort** `high` · **Vague** 2 · **Dépend de** 03, 07, 08

## Objectif

Le composant doit survivre à un déplacement dans la page, ne pas réagir deux fois à une touche, et dire à l'utilisateur quand un import échoue.

## Fichiers autorisés

`src/components/mplay3r-app/mplay3r-app.tsx`, `src/core/desktop-bridge.ts` et `src/core/types.ts` (champ `dir` seulement), `tests/desktop-bridge.test.ts`, `tests/browser/composant-racine.test.mjs` (nouveau).

## Constats

Reproduits, sauf mention.

- **B4.** `disconnectedCallback()` (ligne 291) détruit le moteur, la playlist et les plugins. Il est aussi appelé quand on **déplace** l'élément, et `componentWillLoad` ne se relance pas. La playlist est vide, puis la lecture affiche `playing` avec un temps bloqué à 0 et aucun nœud d'analyse audio.
- **B10.** Piste saisie avec Espace, puis ↓ : la piste bouge **et** le volume passe de 0,85 à 0,80. `handleKeyDown()` (ligne 835) ne regarde pas `event.defaultPrevented`.
- **B14.** `importPlaylistFile()` (ligne 525) ne passe aucun dossier de base : `Album/song.mp3` est ajouté tel quel et ne peut pas être lu.
- **B15.** Si la commande native échoue, la promesse est rejetée et aucun message n'apparaît.
- **B19, lu.** L'enregistrement différé de 200 ms (`schedulePersist`, ligne 1067) est annulé sans être exécuté à la destruction.
- **Lu.** Les gestionnaires MediaSession ne sont jamais retirés.

## À faire

1. **Déplacement** : déjà fait pendant la vague 1, avec ses tests (`tests/browser/move.test.mjs`). Ne pas le refaire, et garder ces tests verts.
2. **Retrait réel** : enregistrer l'état en attente, puis tout libérer, y compris MediaSession si ce lecteur en était propriétaire. Plusieurs lecteurs peuvent coexister sur une page.
3. **Rattachement tardif** : un élément retiré puis remis plus tard doit redevenir un lecteur utilisable. Sortir l'initialisation de `componentWillLoad` pour pouvoir la rejouer.
4. **Fermeture de la page** : enregistrer aussi sur `pagehide`.
5. **Clavier** : ignorer un événement déjà traité (`defaultPrevented`). Vérifier que l'ordre des écouteurs le permet avec `ds-sortable`.
6. **Import desktop** : utiliser le champ `dir` fourni par la tâche 07 pour résoudre les chemins relatifs, y compris `..` et les séparateurs Windows. Passer ensuite par `resolveAudioPaths`. Si `dir` est absent, garder le comportement actuel.
7. **Échecs** : attraper les erreurs des sélecteurs natifs (fichiers, dossier, playlist, export) et afficher un message. Signaler les pistes introuvables. Signaler aussi, dans le navigateur, les fichiers illisibles : depuis la tâche 08, ils sont ignorés sans message.

## Hors périmètre

Le découpage du fichier (tâche 16), le rendu de la playlist (tâche 12), la restauration des plugins (tâche 11).

## Critères d'acceptation

- Tests navigateur : déplacer pendant la lecture (le temps continue d'avancer et la playlist est intacte) ; retirer puis remettre une seconde plus tard ; retirer définitivement (plus aucun son ni événement).
- Test navigateur : déplacer une piste au clavier ne change pas le volume, et ↑/↓ le change toujours ailleurs.
- Test navigateur avec Tauri simulé : import relatif réussi, et message affiché en cas d'échec.
- Test : un réglage changé juste avant le retrait est bien enregistré.
