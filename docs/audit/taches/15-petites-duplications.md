# 15 Petites duplications

**Modèle** `haiku` · **Effort** `medium` · **Vague** 5 · **Dépend de** 13

## Objectif

Supprimer quelques répétitions sans changer le comportement.

## Fichiers autorisés

Ceux du tableau, plus `src/core/constants.ts` et les tests correspondants. `mplay3r-app.tsx` : uniquement la ligne `CORE_VERSION`.

## À faire

Un commit par ligne.

| Répétition                                      | Où                                                  | Remplacement                                                                                                                                                                                    |
| ----------------------------------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expression « Artiste - Titre » (3 fois)         | `metadata.ts:44`, `playlist-io.ts:61` et `:121`     | une fonction `splitArtistTitle(text)` dans `metadata.ts`                                                                                                                                        |
| `fetcher !== globalThis.fetch ? … : …` (3 fois) | `playlist-io.ts:190`, `host.ts:413`, `store.ts:78`  | une fonction interne. Garder l'appel `globalThis.fetch(…)` écrit ainsi : détaché de son objet, `fetch` échoue dans les navigateurs                                                              |
| Limites de vitesse `0.5` et `2` en dur          | `storage.ts:75`                                     | `MIN_PLAYBACK_RATE` et `MAX_PLAYBACK_RATE`, déjà exportées                                                                                                                                      |
| Interface `RangeHostRef` (2 fois)               | `mp-transport.tsx:5`, `mp-equalizer.tsx:5`          | un type partagé dans `src/components/`                                                                                                                                                          |
| `'0.1.0'` écrit deux fois                       | `mplay3r-app.tsx:43`, `mp-store.tsx:31`             | une constante dans `constants.ts`. `scripts/check-release.mjs:29` cherche cette ligne dans `mplay3r-app.tsx` : adapter le script pour qu'il lise le nouveau fichier, sans affaiblir le contrôle |
| Commentaire inexact                             | `src/global/app.ts`                                 | Il affirme que seuls les composants `ds-*` utilisés sont inclus. Le build en déclare 37, chargés à la demande. Corriger le texte seulement                                                      |
| `C` = « Pause »                                 | `README.md:20` et le commentaire de `handleKeyDown` | La touche met en pause **et** relance. Corriger le README seulement                                                                                                                             |

## À ne pas faire

- Supprimer `getVolume`, `getBalance`, `isShuffle`, `getRepeat` ou un autre export : ils sont publics.
- Regrouper du code qui se ressemble sans être dans le tableau.
- Exporter les nouvelles fonctions internes depuis `src/index.ts`.

## Critères d'acceptation

- Aucun test modifié, sauf ajout de tests pour `splitArtistTitle`.
- Toutes les vérifications passent, et la taille des fichiers ne dépasse pas le budget.
- Si une ligne du tableau s'avère plus compliquée que prévu, la laisser et l'expliquer.
