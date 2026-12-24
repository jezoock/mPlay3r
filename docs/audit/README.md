# Audit de code mPlay3r

Commit audité : `41b7354`. Aucun fichier de code n'a été modifié pendant l'audit.

**Avancement** : terminé. Les 17 tâches sont faites, en 8 vagues. Voir [Reste après l'audit](#reste-après-laudit).

- **Partie 1** : ce qui ne va pas, avec les preuves.
- **Partie 2** : les 17 tâches à confier à des sous-agents, avec modèle, effort et ordre de lancement.

## Résumé

Le code est lisible, typé et bien découpé côté `src/core` et `src/plugins`. Les 64 tests, le build, le typecheck et les linters passent, et `npm audit` ne signale aucune vulnérabilité.

Les défauts sont ailleurs : **dans le navigateur et sur le disque, là où aucun test ne regarde**. Les tests d'interface lisent le code source avec des expressions régulières ; ils ne lancent jamais le lecteur. C'est pourquoi 17 bugs reproduits pendant l'audit coexistent avec une suite verte.

Les cinq points les plus importants :

1. L'import d'un plugin `.zip` compressé ne se termine jamais (B1).
2. Les plugins installés disparaissent au rechargement de la page (B2).
3. Le PIN du serveur LAN se trouve par force brute : 2 000 essais en 0,5 s en local (S1).
4. L'écriture de tags MP3 efface des données existantes dans certains fichiers (B3).
5. Les plugins sont dits « sandboxés » alors qu'ils ont accès à toute la page (S2).

**Code mort : il n'y en a presque pas.** Voir la section dédiée.

## Partie 1 : constats

« Reproduit » veut dire que le défaut a été provoqué en exécutant le code (Chromium, ou les modules Rust compilés à part). « Lu » veut dire qu'il est déduit de la lecture, sans exécution.

### Bugs

| Réf. | Constat                                                                                                                                                                                           | Preuve                                      | Tâche  |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- | ------ |
| B1   | Import d'un plugin `.zip` compressé : blocage sans fin ni message. `local-archive.ts:15` attend la fin de l'écriture avant de commencer à lire.                                                   | Reproduit (1 Ko et 2 Mo)                    | 04     |
| B2   | Plugins perdus au rechargement : le registre les note `enabled`, mais leur code n'est jamais enregistré.                                                                                          | Reproduit (1 plugin avant, 0 après)         | 11     |
| B3   | Écriture de tags : les champs existants sont supprimés si le fichier est en ID3v2.2 ou utilise l'« unsynchronisation ». Les champs v2.4 sont recopiés dans un tag v2.3 non conforme. `tags.rs:81` | Reproduit                                   | 06     |
| B4   | Déplacer `<mplay3r-app>` dans la page vide la playlist. Pendant une lecture, le temps reste ensuite bloqué à 0 alors que l'état affiche `playing`.                                                | Reproduit (0 s contre 3,2 s pour le témoin) | 10     |
| B5   | Suivant pressé vite, ou Pause pendant le chargement : message d'erreur injustifié. `audio-engine.ts:176` traite `AbortError` comme une panne.                                                     | Reproduit                                   | 03     |
| B6   | Après l'ajout d'une piste sans lecture, l'état reste `loading` pour toujours.                                                                                                                     | Reproduit                                   | 03     |
| B7   | Détruire le lecteur émet une fausse erreur « format non supporté ».                                                                                                                               | Reproduit                                   | 03     |
| B8   | Un seul titre numérique dans l'attribut `tracks` (`"title": 1999`) fait perdre **toute** la playlist, sans message.                                                                               | Reproduit (0 piste contre 2)                | 08     |
| B9   | Réordonner au clavier une liste filtrée mélange l'ordre global et renvoie les pistes masquées à la fin.                                                                                           | Reproduit                                   | 08     |
| B10  | Au clavier, déplacer une piste avec ↑/↓ change aussi le volume.                                                                                                                                   | Reproduit (0,85 → 0,80)                     | 10     |
| B11  | Les tags ID3v1 ne sont jamais lus : seuls les 64 premiers Ko le sont, or ils sont en fin de fichier.                                                                                              | Reproduit                                   | 08     |
| B12  | L'export M3U web écrit des adresses `blob:` inutilisables ensuite.                                                                                                                                | Reproduit                                   | 08     |
| B13  | Hors ligne après une première visite, le lecteur ne s'affiche pas : aucun fichier JS n'est mis en cache.                                                                                          | Reproduit                                   | 09     |
| B14  | Desktop : un M3U à chemins relatifs importe des pistes injouables.                                                                                                                                | Reproduit (pont Tauri simulé)               | 07, 10 |
| B15  | Desktop : un `.m3u` en Latin-1 échoue, et l'utilisateur ne voit aucun message.                                                                                                                    | Reproduit                                   | 07, 10 |
| B16  | Liens symboliques en boucle : une boucle transforme 1 fichier en 41 entrées, deux boucles ne se terminent pas en 8 s. `streaming.rs:90`                                                           | Reproduit                                   | 07     |
| B17  | Le panneau Store reste invisible tant que le registre n'a pas répondu.                                                                                                                            | Reproduit (3 s)                             | 13     |
| B18  | `enable()` n'est pas protégé contre deux appels simultanés. Mettre à jour un plugin désactivé le réactive, et l'ancienne version est retirée avant que la nouvelle soit installée.                | Lu                                          | 11     |
| B19  | Les réglages modifiés moins de 200 ms avant la fermeture sont perdus. `state.json` n'est pas écrit de façon atomique.                                                                             | Lu                                          | 07, 10 |
| B20  | Une balance ou un volume `NaN` devient la valeur minimale (balance tout à gauche).                                                                                                                | Lu                                          | 03     |
| B21  | Desktop sous Linux : aucun fichier local n'est lu, car WebKitGTK ne sait pas lire le protocole `mplay3r://`. Trouvé pendant la vague 1, antérieur à l'audit.                                      | Reproduit (application réelle)              | 17     |

### Sécurité

| Réf. | Constat                                                                                                                                                                                       | Preuve                      | Tâche |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- | ----- |
| S1   | Serveur LAN : nombre d'essais de PIN illimité, PIN de 4 caractères accepté, réponses ouvertes à toute origine (`Access-Control-Allow-Origin: *`). Threads et connexions SSE illimités.        | PIN : reproduit. Reste : lu | 05    |
| S2   | Les plugins s'exécutent dans la page. Les permissions ne sont qu'indicatives : un plugin peut appeler `fetch`, le DOM ou les commandes Tauri directement.                                     | Lu                          | 14    |
| S3   | Desktop : `resolve_audio_paths` autorise tout chemin audio envoyé par le JavaScript, et `start_lan_share_server` accepte tout dossier. La liste blanche ne protège donc pas contre un plugin. | Lu                          | 14    |
| S4   | Les permissions demandées par un plugin ne sont visibles que dans ses détails, et l'installation l'active aussitôt.                                                                           | Lu                          | 14    |
| S5   | Aucune limite de taille décompressée à l'import `.zip`.                                                                                                                                       | Lu                          | 04    |

### Performances

Mesures sur 2 000 pistes, pendant la lecture :

| Situation                                             | Occupation du thread principal | Coût par mise à jour du temps |
| ----------------------------------------------------- | ------------------------------ | ----------------------------- |
| Playlist ouverte                                      | 37,8 %                         | 98 ms                         |
| Playlist fermée                                       | 1,7 %                          | 4 ms                          |
| Playlist ouverte, liste filtrée mise en cache (essai) | 19,8 %                         | 52 ms                         |

- **P1.** À chaque `timeupdate`, toutes les lignes sont recalculées, car `getFilteredTracks()` renvoie un nouveau tableau. L'essai montre que corriger ce seul point divise le coût par deux. La moitié restante n'est pas expliquée. → tâche 12
- **P2.** Rust charge le fichier audio entier en mémoire quand la requête n'a pas d'en-tête `Range` (`lib.rs:363`, `lan_server.rs:961`). _Lu._ → tâches 05 et 07
- **P3.** Les registres du Store sont interrogés l'un après l'autre, et le catalogue est rechargé à chaque ouverture. _Lu._ → tâche 13
- **P4.** `addFiles` lit les métadonnées fichier par fichier. _Lu._ → tâche 08

### Code mort et duplication

`knip`, `jscpd` et une recherche des exports inutilisés donnent un résultat très propre : 0,5 % de duplication, et les 7 fichiers signalés comme inutilisés par `knip` sont en fait lus par les scripts de build.

- **Rien à supprimer sans réfléchir.** Quelques méthodes ne servent qu'aux tests (`getVolume`, `getBalance`, `isShuffle`, `getRepeat`), mais elles font partie de l'API publique du paquet. Même chose pour les autres exports inutilisés en interne : vérifier d'abord `jezoock/mPlay3r-addons`, qui n'a pas été lu pendant l'audit.
- **Fonctions sans point d'entrée dans ce dépôt** : le partage LAN et l'écriture de tags existent en Rust et dans `desktop-bridge.ts`, mais ni l'application ni le SDK ne les appellent. Ils sont prévus pour les addons (ROADMAP, PR #11 et #14).
- **Déclarations sans effet** : la permission `local-server` et le champ `runtime` du manifeste sont validés mais jamais appliqués. → tâche 14
- **Petites duplications** : → tâche 15
- **`mplay3r-app.tsx`** : 1 568 lignes au moment de l'audit, 1 961 au début de la vague 7, qui mêlent rendu, clavier, persistance, MediaSession, fenêtre et montage des plugins. → tâche 16

### Outillage

- Pas de `package-lock.json` ni de `Cargo.lock` : deux builds du même commit peuvent différer.
- `npm run format:check` échoue sur 32 fichiers et n'est pas lancé en CI.
- Le mode `strict` de TypeScript est désactivé, alors qu'il ne produit qu'**une** erreur, dans un test.
- Le même bloc shell d'une dizaine de lignes est copié 9 fois dans `ci.yml`. Pas de `clippy`.

→ tâche 01

### Ce qui n'a pas été vérifié

- L'application Tauri réelle : seuls les 4 modules Rust indépendants de Tauri ont été compilés et testés à part. `lib.rs` a été lu, pas compilé.
- Windows et macOS, Safari et Firefox.
- Le dépôt des addons.

## Partie 2 : tâches pour les sous-agents

### Choix du modèle et de l'effort

| Réglage                   | Utilisé pour                                                             |
| ------------------------- | ------------------------------------------------------------------------ |
| `haiku` / `medium`        | Remplacements mécaniques, protégés par des tests existants               |
| `sonnet` / `low` à `high` | Correctifs dont la cause est connue et le résultat vérifiable            |
| `opus` / `medium`         | Correctifs où plusieurs états ou plateformes interagissent               |
| `opus` / `high`           | Sécurité, risque de perte de données, concurrence, refactorisation large |

`fable` et les efforts `xhigh` / `max` ne sont pas nécessaires : aucune tâche n'est assez ouverte pour les justifier. Si une tâche échoue deux fois à ses critères, relancer avec l'effort supérieur avant de changer de modèle.

### Liste

| Tâche                                                             | Vague | Modèle   | Effort   | Dépend de          | Constats               |
| ----------------------------------------------------------------- | ----- | -------- | -------- | ------------------ | ---------------------- |
| [01 Outillage](taches/01-outillage.md)                            | 0     | `sonnet` | `low`    | aucune             | Outillage              |
| [02 Tests navigateur](taches/02-tests-navigateur.md)              | 0     | `sonnet` | `medium` | 01                 | Cause commune des bugs |
| [03 Moteur audio](taches/03-moteur-audio.md)                      | 1     | `opus`   | `medium` | 02                 | B5, B6, B7, B20        |
| [04 Import zip](taches/04-import-zip.md)                          | 1     | `sonnet` | `medium` | 02                 | B1, S5                 |
| [05 Serveur LAN](taches/05-serveur-lan.md)                        | 1     | `opus`   | `high`   | 01                 | S1, P2                 |
| [06 Tags MP3](taches/06-tags-mp3.md)                              | 1     | `opus`   | `high`   | 01                 | B3                     |
| [07 Desktop Rust](taches/07-desktop-rust.md)                      | 1     | `opus`   | `medium` | 01                 | B14, B15, B16, B19, P2 |
| [08 Métadonnées et playlists](taches/08-metadonnees-playlists.md) | 1     | `sonnet` | `medium` | 02                 | B8, B9, B11, B12, P4   |
| [09 PWA hors ligne](taches/09-pwa-hors-ligne.md)                  | 1     | `sonnet` | `medium` | 02                 | B13                    |
| [10 Composant racine](taches/10-composant-racine.md)              | 2     | `sonnet` | `high`   | 03, 07, 08         | B4, B10, B14, B15, B19 |
| [17 Lecture locale sous Linux](taches/17-lecture-locale-linux.md) | 2     | `opus`   | `high`   | 05, 07             | B21                    |
| [11 Persistance des plugins](taches/11-persistance-plugins.md)    | 3     | `opus`   | `high`   | 04, 10             | B2, B18                |
| [12 Performance du rendu](taches/12-performance-rendu.md)         | 3     | `opus`   | `high`   | 10                 | P1                     |
| [13 Store](taches/13-store.md)                                    | 4     | `sonnet` | `medium` | 11                 | B17, P3                |
| [15 Petites duplications](taches/15-petites-duplications.md)      | 5     | `haiku`  | `medium` | 13                 | Duplication            |
| [14 Frontière de confiance](taches/14-frontiere-de-confiance.md)  | 6     | `opus`   | `high`   | 15 et une décision | S2, S3, S4             |
| [16 Découpage de `mplay3r-app`](taches/16-decoupage-app.md)       | 7     | `opus`   | `high`   | toutes             | Duplication            |

### Ordre de lancement

- **Vague 0** : 01 puis 02, l'une après l'autre. La tâche 01 reformate 32 fichiers ; la lancer plus tard créerait des conflits partout.
- **Vague 1** : 03 à 09 en parallèle. Leurs fichiers ne se recoupent pas.
- **Vague 2** : 10 et 17 en parallèle. La première touche le front, la seconde uniquement Rust.
- **Vague 3** : 11 et 12 en parallèle. Les deux touchent `mplay3r-app.tsx` à des endroits différents : fusionner 11 d'abord.
- **Vague 4** : 13 seule.
- **Vague 5** : 15 seule.
- **Vague 6** : 14 seule, une fois la décision prise.
- **Vague 7** : 16 seule, en dernier.

Entre deux vagues : fusionner, puis relancer toutes les vérifications de [00-consignes.md](taches/00-consignes.md).

### Lancer une tâche

Chaque sous-agent démarre sans contexte et travaille dans son propre worktree. Exemple pour la tâche 03 :

```js
Agent({
  description: 'Audit 03 moteur audio',
  subagent_type: 'general-purpose',
  model: 'opus',
  effort: 'medium',
  isolation: 'worktree',
  prompt:
    'Lis docs/audit/taches/00-consignes.md, puis docs/audit/taches/03-moteur-audio.md. ' +
    'Exécute cette tâche et elle seule, puis réponds avec le compte rendu demandé dans les consignes.',
});
```

### Décision prise pour la tâche 14 : option A

Que doit garantir le système de plugins ?

- **A. Confiance explicite (recommandé).** Corriger la documentation, demander l'accord de l'utilisateur sur les permissions avant l'activation, et verrouiller les commandes sensibles côté Rust. Compatible avec les addons actuels.
- **B. Isolation réelle.** Exécuter les plugins dans une iframe isolée ou un worker. Protection forte, mais le SDK change et les 19 addons officiels doivent être réécrits, puisqu'ils reçoivent aujourd'hui des éléments DOM et des nœuds audio.

La fiche 14 est écrite pour l'option A.

## Reste après l'audit

### Traité depuis

Une pull request par sujet :

- **Pistes introuvables.** Elles restent dans la playlist avec un badge « Not found », la lecture les saute, et un clic les cherche de nouveau : [#17](https://github.com/jezoock/mPlay3r/pull/17).
- **PIN du partage LAN.** Six caractères au minimum : [#18](https://github.com/jezoock/mPlay3r/pull/18).
- **Chemins réseau sous Windows.** Un chemin venu de la page ou d'une playlist ne fait plus contacter un autre ordinateur sans accord. Les tests Rust tournent aussi sous Windows en CI : [#23](https://github.com/jezoock/mPlay3r/pull/23).
- **Pistes ajoutées à un lecteur retiré de la page** : [#19](https://github.com/jezoock/mPlay3r/pull/19).
- **Thèmes de même identifiant** : [#20](https://github.com/jezoock/mPlay3r/pull/20).
- **`getAppInfo()` en échec** : [#21](https://github.com/jezoock/mPlay3r/pull/21).
- **Playlists `file://`** : [#22](https://github.com/jezoock/mPlay3r/pull/22).
- **Message de refus de l'addon `library-share`** : [mPlay3r-addons#12](https://github.com/jezoock/mPlay3r-addons/pull/12).

### Ajouté ensuite

- **Fenêtre Settings.** Demandée après l'audit, sur le même modèle de fiche : [18 Fenêtre Settings](taches/18-fenetre-settings.md) (`opus`, `medium`).

### Non essayé

Firefox, Safari, macOS, un lecteur d'écran, et l'application elle-même sous Windows : seuls ses tests Rust y tournent.
