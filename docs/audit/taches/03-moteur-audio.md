# 03 États et erreurs du moteur audio

**Modèle** `opus` · **Effort** `medium` · **Vague** 1 · **Dépend de** 02

## Objectif

L'état de lecture doit toujours dire la vérité, et une erreur ne doit s'afficher que s'il y en a une.

## Fichiers autorisés

`src/core/audio-engine.ts`, `src/core/format.ts` (fonction `clamp`), `tests/audio-engine.test.ts`, `tests/format.test.ts`, `tests/browser/audio-engine.test.mjs` (nouveau).

## Constats

|     | Scénario                                              | Obtenu                                              | Attendu                     |
| --- | ----------------------------------------------------- | --------------------------------------------------- | --------------------------- |
| B5  | Suivant 3 fois de suite, rapidement                   | 2 messages d'erreur, puis `playing`                 | aucune erreur, `playing`    |
| B5  | Lecture, puis Pause avant la fin du chargement        | `error`                                             | `paused`                    |
| B6  | Ajouter une piste sans lancer la lecture              | `loading` pour toujours                             | un état de repos            |
| B7  | `destroy()`                                           | erreur « Audio format or source is not supported. » | aucun événement             |
| B20 | `setBalance(NaN)`, `setVolume(NaN)` (lu, non exécuté) | valeur minimale                                     | valeur précédente conservée |

Causes :

- `play()` (lignes 155-181) : tout rejet de `audio.play()` devient une erreur. Un `AbortError` signifie seulement qu'un autre `load()` ou `pause()` a interrompu l'appel.
- `loadSource()` (ligne 152) passe à `loading`, et rien n'en sort au `loadedmetadata`.
- `destroy()` (ligne 301) vide `audio.src` alors que les écouteurs sont encore attachés.

## À faire

1. Donner un numéro à chaque demande de lecture. La fin d'un appel périmé ne modifie plus l'état et n'émet rien. L'attente de `audioContext.resume()` est concernée aussi.
2. Ignorer `AbortError`. Garder l'erreur pour les vrais échecs, dont `NotAllowedError` (lecture automatique refusée).
3. Au `loadedmetadata`, si aucune lecture n'est demandée, repasser à `stopped`.
4. Dans `destroy()`, détacher les écouteurs avant de vider la source. Un second appel ne doit rien faire.
5. Traiter les valeurs non finies dans les setters de volume, balance, préampli et bandes.

## Hors périmètre

`mplay3r-app.tsx`. La relance sans CORS des flux qui ne l'autorisent pas : seulement la signaler.

## Critères d'acceptation

- Un test par ligne du tableau. B5 et B6 sont testés dans le navigateur avec un serveur lent.
- Une vraie source invalide produit toujours **un seul** message d'erreur.
- Le passage automatique à la piste suivante, la répétition et l'arrêt fonctionnent comme avant.
