# 16 Découpage de mplay3r-app.tsx

**Modèle** `opus` · **Effort** `high` · **Vague** 7 · **Dépend de** toutes les autres

## Objectif

Ramener le composant racine à son rôle : relier l'état, les commandes et le rendu. Il compte 1 568 lignes au moment de l'audit.

## Fichiers autorisés

`src/components/mplay3r-app/`, avec de nouveaux fichiers à côté, et leurs tests. Aucun autre composant.

## Découpage proposé

| Nouveau module          | Contenu repris                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `media-session.ts`      | `registerMediaSessionHandlers`, `updateMediaSessionMetadata`, `updateMediaSessionState`                                        |
| `plugin-mounts.ts`      | `bindSlotElement`, `bindThemeRootElement`, `teardownAllSlots`. Emplacements et thème suivent la même logique, écrite deux fois |
| `keyboard.ts`           | table des touches et règles d'exclusion de `handleKeyDown`                                                                     |
| `player-persistence.ts` | `schedulePersist`, `restorePersistedState`                                                                                     |
| `window-autosize.ts`    | observateur de taille de `componentDidLoad`                                                                                    |
| `desktop-tracks.ts`     | association chemin et adresse, écrite dans `importPlaylistFile` et dans `restorePersistedState`                                |

Dans le composant, réunir aussi la séquence « changer de piste, lire, mettre à jour MediaSession », répétée dans `playTrack`, `addTracks`, `removeTrack` et `applyNavigation`.

Ce découpage est une proposition : les tâches précédentes auront changé le fichier. L'adapter et expliquer les écarts.

## Trouvé pendant la vague 3

La tâche 12 a sorti la position de lecture du rendu de la racine. Tout autre rendu de la racine (volume, changement de piste) parcourt encore toutes les lignes de la playlist, soit environ 20 à 40 ms de script avec 2 000 pistes : le moteur Stencil 4.45.7 visite tous les descendants (`markSlotContentForRelocation`). Garder ce point en tête en découpant le rendu.

## Contraintes

- **Aucun changement de comportement.** Un bug trouvé en route est signalé, pas corrigé ici.
- Les `@Method`, `@Prop`, `@State`, `@Event` et `@Listen` **restent dans la classe** : Stencil l'exige, et deux tests lisent ce fichier avec des expressions régulières pour y trouver les `@Method() async`, `instanceCounter` et l'attribution de l'identifiant.
- Les modules extraits n'importent pas Stencil et reçoivent leurs dépendances en paramètre.
- Un module par commit, avec toutes les vérifications à chaque fois.

## Critères d'acceptation

- L'API publique est identique : comparer `dist/types/components.d.ts` avant et après.
- Aucun test existant modifié.
- Chaque module extrait a ses tests unitaires.
- Le fichier principal passe sous 900 lignes environ, dont le rendu. Ne pas créer de découpage artificiel pour atteindre ce chiffre.
- Le poids du build n'augmente pas de plus de 1 %, et les mesures de la tâche 12 sont toujours tenues.
