# 16 Découpage de mplay3r-app.tsx

**Modèle** `opus` · **Effort** `high` · **Vague** 7 · **Dépend de** toutes les autres

## Objectif

Ramener le composant racine à son rôle : relier l'état, les commandes et le rendu. Il comptait 1 568 lignes au moment de l'audit, et 1 961 au commit `b91a96f`, après les vagues 1 à 6.

## Fichiers autorisés

`src/components/mplay3r-app/`, avec de nouveaux fichiers à côté, et leurs tests. Aucun autre composant.

## Découpage proposé

Revu au commit `b91a96f` : les tâches précédentes ont changé le fichier.

| Nouveau module          | Contenu repris                                                                                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `desktop-tracks.ts`     | `resolveNativePaths`, `toNativePath`, `locatePlaylistTracks`, et la partie sans état de `restoreDesktopTracks`                                                                                   |
| `media-session.ts`      | la liste `livePlayers` et `joinMediaSession`, `claimMediaSession`, `releaseMediaSession`, `ownsMediaSession`, `setMediaSessionHandlers`, `updateMediaSessionMetadata`, `updateMediaSessionState` |
| `plugin-mounts.ts`      | `bindSlotElement`, `bindThemeRootElement`, `teardownAllSlots`, et le nettoyage fait par `syncPluginViews`. Emplacements et thème suivent la même logique, écrite deux fois                       |
| `keyboard.ts`           | table des touches et règles d'exclusion de `handleKeyDown`, qui lisent aussi `livePlayers`                                                                                                       |
| `player-persistence.ts` | `schedulePersist`, `flushPersist`, l'attente pendant la restauration, et le choix de ce qui est écrit                                                                                            |
| `window-autosize.ts`    | `observeWindowSize` et sa libération                                                                                                                                                             |

Dans le composant, la séquence « changer de piste, lire, mettre à jour MediaSession » est répétée dans `playTrack`, `addTracks`, `removeTrack` et `applyNavigation`. La réunir **seulement si les écarts entre ces quatre endroits sont conservés** : tous ne remettent pas la position et la durée à zéro, et une piste relancée n'annonce pas de changement.

Ce découpage est une proposition : l'adapter et expliquer les écarts. Laisser dans la classe ce dont l'extraction demanderait plus de liaisons que de code déplacé.

## Trouvé pendant la vague 3

La tâche 12 a sorti la position de lecture du rendu de la racine. Tout autre rendu de la racine (volume, changement de piste) parcourt encore toutes les lignes de la playlist, soit environ 20 à 40 ms de script avec 2 000 pistes : le moteur Stencil 4.45.7 visite tous les descendants (`markSlotContentForRelocation`). Garder ce point en tête en découpant le rendu.

## Comportements à ne pas perdre

Chacun vient d'un défaut corrigé pendant les vagues précédentes.

- **Persistance.** Rien n'est écrit pendant la restauration, et une demande faite entre-temps est reprise après. Un lecteur libéré n'écrit rien. `flushPersist` appelle l'adaptateur **avant** de rendre la main, sinon l'état est perdu à la fermeture de la page. Il n'écrit que si une écriture est en attente.
- **Retrait et retour dans la page.** `session` change à chaque départ et à chaque libération. Toute suite asynchrone vérifie qu'elle n'a pas changé. Un simple déplacement de l'élément ne libère rien.
- **MediaSession.** Le dernier de la liste est propriétaire. Un lecteur qui arrive ne prend pas la place d'un lecteur en cours ou en pause. À la libération, le propriétaire efface tout, puis passe la main au précédent.
- **Clavier.** Une touche déjà traitée, un champ de saisie ou un autre lecteur ne déclenchent rien. Les raccourcis globaux vont d'abord au lecteur propriétaire.
- **Plugins.** Un montage asynchrone qui se termine après le retrait de son emplacement est nettoyé aussitôt. Une erreur d'un plugin n'arrête ni les autres ni le rendu.
- **Position de lecture.** `showTime` écrit directement dans `mp-transport` : la position ne doit pas redevenir un `@State`.

## Contraintes

- **Aucun changement de comportement.** Un bug trouvé en route est signalé, pas corrigé ici.
- Les `@Method`, `@Prop`, `@State`, `@Event` et `@Listen` **restent dans la classe** : Stencil l'exige, et deux tests lisent ce fichier avec des expressions régulières pour y trouver les `@Method() async`, `instanceCounter` et l'attribution de l'identifiant.
- Les modules extraits n'importent pas Stencil et reçoivent leurs dépendances en paramètre.
- Un module par commit, avec toutes les vérifications à chaque fois.
- Préférer des fonctions fabriques à des classes : les noms de propriétés ne sont pas raccourcis dans le build, les variables locales le sont.

## Critères d'acceptation

- L'API publique est identique : comparer `dist/types/components.d.ts` avant et après.
- Aucun test existant modifié.
- Chaque module extrait a ses tests unitaires, dans `tests/`.
- Une même suite d'actions donne, avant et après, les mêmes événements dans le même ordre, les mêmes écritures et le même rendu.
- Le fichier principal passe sous 1 450 lignes environ. Les propriétés, les méthodes publiques et le rendu, qui restent dans la classe, en prennent déjà plus de 1 050. Ne pas créer de découpage artificiel pour atteindre ce chiffre.
- **Le graphe d'intégration reste sous 75 Ko gzip, sans relever la limite.** Il reste 70 octets. `mplay3r-app.js` reste sous 10 Ko (9,84 aujourd'hui). Mesurer après chaque module, sur un build propre.
- Les mesures de la tâche 12 sont toujours tenues (`tests/browser/performance.test.mjs`).

## Résultat

Le fichier principal compte 1 463 lignes, et sept modules le complètent : les six proposés, et `local-files.ts` pour la lecture d'un fichier choisi. Le graphe d'intégration fait 76 739 octets, pour une limite de 76 800.

- **La séquence « changer de piste, lire, MediaSession » n'est pas réunie** : une fonction commune décalait la fin de `playTrack` pour quatre lignes gagnées.
- **Un écart trouvé et corrigé à la fusion** : la playlist enregistrée était celle affichée, et non celle du lecteur. Elles diffèrent pour un lecteur remis dans la page après un ajout fait en dehors.
- **Comparaison** : 80 suites d'actions au hasard, jouées sur l'ancien et le nouveau build, donnent les mêmes événements, écritures, appels audio et rendus, dans le même ordre.
