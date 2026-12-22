# 02 Tests dans un vrai navigateur

**Modèle** `sonnet` · **Effort** `medium` · **Vague** 0 · **Dépend de** 01

## Objectif

Mettre en place le banc de test que les tâches suivantes utiliseront. Aujourd'hui, aucun test ne charge le lecteur dans un navigateur, et c'est pour cela que les bugs de l'audit sont passés inaperçus.

## Fichiers autorisés

`tests/browser/` (nouveau), `package.json`, `package-lock.json`, `.github/workflows/ci.yml`, `tsconfig.json` et `eslint.config.mjs` si nécessaire.

## À faire

1. Ajouter `playwright` en dépendance de **développement** et un script `test:browser` qui lance `node --test` sur `tests/browser/*.test.mjs`. Si un Chromium est déjà fourni par la machine, permettre d'indiquer son chemin par une variable d'environnement.
2. Écrire `tests/browser/helpers.mjs` avec :
   - un serveur HTTP local sur un port libre, qui sert `www/` ;
   - des fichiers WAV générés en mémoire (`/wav/<nom>.wav`, 30 s, avec prise en charge de `Range`) et un délai de réponse réglable ;
   - une fonction qui ouvre une page, attend `mplay3r-app.hydrated`, bloque le service worker par défaut et répond à la place de `raw.githubusercontent.com` ;
   - une option pour simuler Tauri, en définissant `window.__TAURI_INTERNALS__.invoke` avant le chargement.
   - Lancer Chromium avec `--autoplay-policy=no-user-gesture-required`.
3. Écrire `tests/browser/smoke.test.mjs`, avec des tests qui **passent aujourd'hui** :
   - le lecteur s'affiche ;
   - ajouter 2 pistes, lire, et vérifier que `getState().currentTime` avance ;
   - Suivant change de piste ;
   - volume et palette sont restaurés après rechargement ;
   - `embed-demo.html` se charge sans erreur de page.
4. Ajouter une étape CI après le build, avec installation de Chromium.

## Hors périmètre

Corriger les bugs de l'audit, ou écrire des tests qui échouent. Chaque tâche ajoutera le sien dans son propre fichier.

## Critères d'acceptation

- `npm run test:browser` passe 5 fois de suite, en moins d'une minute à chaque fois.
- Aucune requête ne sort vers Internet pendant les tests.
- Aucun `sleep` fixe quand une condition peut être attendue.
- `npm test` ne demande toujours pas de navigateur.
