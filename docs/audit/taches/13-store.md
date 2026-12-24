# 13 Affichage et chargement du Store

**Modèle** `sonnet` · **Effort** `medium` · **Vague** 4 · **Dépend de** 11

## Objectif

Le panneau s'ouvre tout de suite, même si un registre est lent ou en panne.

## Fichiers autorisés

`src/components/mp-store/`, `src/plugins/store.ts` (`refreshCatalog`), l'affichage de `<mp-store>` dans `mplay3r-app.tsx`, `scripts/check-size.mjs`, `tests/plugin-store.test.ts`, `tests/browser/store.test.mjs` (nouveau).

## Constats

- **B17, reproduit.** Registre qui répond en 3 s : le panneau reste invisible 3,04 s. `componentWillLoad()` attend `refresh()`, et Stencil n'affiche rien avant. Le texte « Loading verified catalog… » (ligne 352) ne peut donc jamais apparaître à la première ouverture.
- **P3, lu.** `refreshCatalog()` (`store.ts:112`) interroge les registres l'un après l'autre et sans délai maximal.
- **Lu.** Chaque ouverture crée un `PluginStore` et recharge tout.
- **Lu.** `mp-store` annonce « 0 KB on initial player load ». C'est vrai pour la version à chargement différé. Dans `dist/components`, `mplay3r-app.js` importe directement le morceau qui contient `mp-store`, et `check-size` ne mesure pour `mp-store.js` qu'un fichier relais de 0,10 Ko.
- **Trouvé pendant la vague 3.** Le Store ne montre pas pourquoi un plugin est en erreur (`lastError`). L'import d'un fichier dont l'activation échoue affiche seulement « Imported … », alors qu'une installation depuis le catalogue donne la raison.

## À faire

1. Afficher le panneau d'abord, charger le catalogue ensuite. Ignorer une réponse arrivée après la fermeture.
2. Interroger les registres en parallèle, avec un délai maximal (8 s par exemple) pour chacun. Garder la priorité actuelle : si deux registres proposent le même plugin, le premier de la liste l'emporte.
3. Montrer les résultats partiels et signaler les registres en échec, même si d'autres ont répondu.
4. Garder une seule instance par lecteur et réutiliser le dernier catalogue, avec le bouton de rafraîchissement existant pour le recharger.
5. Refuser un fichier `.zip` trop gros avant de le lire : `store.ts` le charge en entier, et les limites de la tâche 04 ne portent que sur le contenu décompressé.
6. Faire mesurer à `check-size` le vrai poids de `mp-store`, et corriger le commentaire.
7. Afficher la raison d'une erreur dans la fiche du plugin et dans le message d'import.

## Critères d'acceptation

- Test navigateur : registre lent, le panneau et le texte de chargement sont visibles en moins de 300 ms.
- Test : un registre sans réponse n'empêche pas l'autre de s'afficher.
- Test : la priorité entre registres ne dépend pas de l'ordre des réponses.
- Test : fermer puis rouvrir ne relance pas de requête.
