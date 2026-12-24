# 12 Performance avec une grande playlist

**Modèle** `opus` · **Effort** `high` · **Vague** 3 · **Dépend de** 10

## Objectif

Pendant la lecture, une playlist ouverte ne doit presque rien coûter, quelle que soit sa taille.

## Fichiers autorisés

`mplay3r-app.tsx` (`render`, `onTimeUpdate` et l'état associé), `src/components/mp-playlist/`, `src/components/mp-transport/`, `tests/browser/performance.test.mjs` (nouveau).

## Mesures de départ

2 000 pistes, Chromium sans interface, 6 s de lecture, `Performance.getMetrics` / `TaskDuration` :

| Situation                            | Thread principal | Par `timeupdate` |
| ------------------------------------ | ---------------- | ---------------- |
| Playlist ouverte                     | 37,8 %           | 98 ms            |
| Playlist fermée                      | 1,7 %            | 4 ms             |
| Ouverte, liste filtrée mise en cache | 19,8 %           | 52 ms            |

Ajouter 2 000 pistes prend environ 0,8 s et crée 24 000 éléments.

Cause connue : `render()` appelle `getFilteredTracks()`, qui renvoie un nouveau tableau à chaque fois. `mp-playlist` recalcule donc toutes ses lignes environ 4 fois par seconde.

**Les 52 ms restantes ne sont pas expliquées.** Une piste à vérifier : `mp-transport` appelle `refresh()` sur ses 3 curseurs à chaque rendu (`syncRangeControls`, ligne 56), ce qui peut forcer un calcul de mise en page sur 24 000 éléments.

## À faire

1. Refaire la mesure de départ, puis **profiler** avant de modifier.
2. Garder la même référence de liste tant que les pistes et le filtre ne changent pas.
3. Supprimer la cause des 52 ms restantes, établie par le profil. Pour les curseurs : ne rafraîchir que celui dont la valeur, les bornes ou l'affichage ont changé.
4. Ne passer à une liste virtualisée **que si** l'objectif n'est pas atteint. Elle compliquerait le glisser-déposer, le clavier, les lecteurs d'écran et la recherche dans la page. Essayer d'abord `content-visibility: auto`.

Refaire une mesure après chaque étape et garder les chiffres.

## Critères d'acceptation

- 2 000 pistes, playlist ouverte : au plus 5 % du thread principal et 10 ms par `timeupdate`. Si ce n'est pas atteint, fournir le profil et l'explication.
- Test navigateur qui vérifie qu'aucune ligne n'est recalculée pendant la lecture. Compter les rendus ou les mutations, pas des millisecondes : un test de durée serait instable en CI.
- Curseurs, tampon, temps restant, survol, glisser-déposer et clavier fonctionnent comme avant.
- `mpTimeUpdate` est émis aussi souvent qu'avant.
