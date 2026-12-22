# 04 Import de plugins .zip

**Modèle** `sonnet` · **Effort** `medium` · **Vague** 1 · **Dépend de** 02

## Objectif

L'import d'un `.zip` compressé doit aboutir, et une archive piégée doit être refusée.

## Fichiers autorisés

`src/plugins/local-archive.ts`, `tests/plugin-store.test.ts`, `tests/browser/import-zip.test.mjs` (nouveau).

## Constats

- **B1.** `inflateRawBytes()` (ligne 15) attend `writer.write()` et `writer.close()` avant de lire la sortie du `DecompressionStream`. Dans Chromium, l'écriture attend qu'on lise : le blocage est total, même pour 23 octets. Node ne se comporte pas ainsi, donc les tests actuels passent.
- **S5.** Rien ne limite la taille décompressée.

## À faire

1. Lire pendant l'écriture. Forme vérifiée dans Chromium pendant l'audit :

   ```ts
   new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
   ```

2. Compter les octets **pendant** la lecture et interrompre le flux au-delà d'une limite. Proposition : 10 Mo par fichier, 20 Mo par archive, 200 entrées. Ne pas se fier à la taille annoncée dans l'en-tête : elle peut mentir.
3. Refuser aussi une archive dont la taille réelle diffère de la taille annoncée.
4. Messages d'erreur clairs : le Store les affiche tels quels.

## Hors périmètre

`src/plugins/store.ts` et l'interface du Store.

## Critères d'acceptation

- Test navigateur : un plugin `.zip` compressé s'importe et s'active depuis `<mp-store>`. Ce test échoue sur le code actuel.
- Test : une archive très compressible qui dépasse la limite est refusée vite, sans allouer toute sa taille.
- Test : une archive tronquée ou corrompue renvoie une erreur au lieu de bloquer.
- Les archives non compressées fonctionnent toujours.
