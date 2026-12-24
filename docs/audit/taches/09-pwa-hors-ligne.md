# 09 Fonctionnement hors ligne

**Modèle** `sonnet` · **Effort** `medium` · **Vague** 1 · **Dépend de** 02

## Objectif

Après une seule visite, le lecteur doit s'ouvrir sans réseau. Une mise à jour ne doit jamais mélanger deux versions.

## Fichiers autorisés

`src/sw.js`, `scripts/build-sw.mjs` (nouveau), `scripts/check-size.mjs`, `scripts/check-release.mjs`, `package.json` (scripts seulement), `tests/web-and-embed.test.ts`, `tests/browser/hors-ligne.test.mjs` (nouveau).

## Constats

- **B13, reproduit.** Après une première visite, le cache contient `/`, 2 CSS, le manifeste et l'icône. Aucun JavaScript : hors ligne, le lecteur ne s'affiche pas.
- **Lu.** `CACHE_NAME` vaut toujours `mplay3r-shell-v1`. Les anciens fichiers s'accumulent, et comme le cache est servi en premier, un ancien `mplay3r.esm.js` peut demander des morceaux qui n'existent plus.
- **Lu.** En cas d'échec réseau sans copie en cache, le gestionnaire renvoie `undefined`, ce qui produit une erreur peu claire.

## À faire

1. Après `stencil build`, un script lit `www/` et écrit dans `www/sw.js` la liste des fichiers à garder et une version tirée de leur contenu. Le brancher dans `npm run build`.
2. Mettre en cache le HTML, les CSS, l'icône, le manifeste et tous les fichiers de `www/build` nécessaires. Mesurer le poids total ; s'il est excessif, exclure les composants `ds-*` que mPlay3r n'utilise pas (liste `USED_DS_COMPONENTS` dans `check-size.mjs`) et le justifier.
3. Un nouveau service worker supprime les caches des versions précédentes **de mPlay3r uniquement** : le site GitHub Pages peut héberger d'autres caches sur la même origine.
4. Ne pas prendre le contrôle d'une page déjà ouverte avec une autre version si cela peut mélanger les fichiers. Revoir l'usage de `skipWaiting` et `clients.claim`.
5. Renvoyer une vraie réponse d'erreur quand rien n'est disponible.

Tout doit rester en chemins relatifs : le site est publié dans un sous-dossier, et `check-release` le vérifie.

## Critères d'acceptation

- Test navigateur : une visite, passage hors ligne, rechargement ; le lecteur s'affiche et le Store s'ouvre, avec son message d'erreur réseau.
- Test navigateur : passage d'une version à une autre avec des noms de fichiers différents ; aucune erreur de chargement et un seul cache restant.
- Test servi depuis un sous-dossier.
- `www/sw.js` reste dans le budget de `check-size` (4 Ko, 2 Ko compressé). Sinon, proposer un nouveau budget au lieu de le relever sans le dire.
