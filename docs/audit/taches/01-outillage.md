# 01 Outillage

**Modèle** `sonnet` · **Effort** `low` · **Vague** 0 · **Dépend de** rien

## Objectif

Rendre les builds reproductibles et faire vérifier par la CI ce qui ne l'est pas.

## Fichiers autorisés

`package.json`, `package-lock.json`, `src-tauri/Cargo.lock`, `tsconfig*.json`, `.github/`, `tests/desktop-bridge.test.ts`, l'endroit signalé par `clippy`, et tout fichier modifié uniquement par `prettier`.

## À faire

Un commit par point, dans cet ordre :

1. **Formatage seul** : `npm run format`. 32 fichiers sont concernés. Aucun autre changement dans ce commit.
2. **Lockfiles** : générer et commiter `package-lock.json` et `src-tauri/Cargo.lock`. Remplacer `npm install` par `npm ci` dans les workflows. Vérifier que l'entrée `dot-stash` (archive GitHub) a bien un champ `integrity`.
3. **TypeScript** : activer `"strict": true`. Une seule erreur attendue : `tests/desktop-bridge.test.ts:178` (`Property 'includes' does not exist on type 'never'`). La corriger par un typage correct, sans `any`.
4. **CI** : le bloc « lancer, afficher, annoter l'erreur » est copié 9 fois dans `ci.yml`. Le remplacer par un script unique, par exemple `.github/scripts/run-annotated.sh "<titre>" <commande…>`. Garder les annotations `::error` et le code de sortie.
5. **CI** : ajouter `npm run format:check` et `cargo clippy --all-targets -- -D warnings`. Corriger l'avertissement existant (une implémentation de `Default` remplaçable par `derive`).

## Hors périmètre

Mettre à jour des dépendances, changer des règles de lint.

## Critères d'acceptation

- `npm ci` fonctionne depuis un clone propre, et toutes les vérifications passent.
- Le premier commit ne contient que du formatage : `npm run build` donne les mêmes fichiers `www/build` avant et après, ou les différences sont expliquées.
- Le script de CI, testé en local avec une commande qui échoue, renvoie le même code de sortie et affiche une annotation.
