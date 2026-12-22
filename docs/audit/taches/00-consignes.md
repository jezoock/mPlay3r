# Consignes communes à toutes les tâches

À lire avant la fiche de la tâche.

## Règles

1. **Reproduire d'abord.** Écrire un test qui échoue à cause du défaut, puis corriger. Si le défaut ne se reproduit pas, s'arrêter et le signaler.
2. **Rester dans les fichiers autorisés** par la fiche. D'autres agents travaillent en parallèle. Si un autre fichier doit changer, ne pas le modifier : le noter dans le compte rendu.
3. **Ne jamais désactiver, supprimer ou affaiblir un test** pour obtenir du vert. Exception : une fiche peut demander de remplacer un test précis, en le nommant.
4. **Pas de nouvelle dépendance d'exécution.** Le projet ne dépend que de `dot-stash`, et c'est un choix (`docs/ROADMAP.md`).
5. **Tout ce que `src/index.ts` exporte est public.** Ne rien supprimer ni renommer. Ajouter des champs optionnels est permis.
6. Des tests lisent le code source avec des expressions régulières (`ui-and-theme`, `web-and-embed`, `plugin-store`, `release-readiness`, `desktop-bridge`). Un simple déplacement de code peut les casser : lire le test avant de conclure à une régression.
7. Code et commentaires en anglais, comme l'existant. Textes affichés dans l'interface en anglais.
8. Ne pas modifier `CHANGELOG.md` : proposer la ligne dans le compte rendu.
9. Commiter dans le worktree. Ne pas pousser, ne pas ouvrir de PR.

Les numéros de ligne des fiches correspondent au commit `41b7354`. Ils auront bougé après la tâche 01 : se repérer aux noms de fonctions.

## Vérifications

Front :

```bash
npm ci && npm run build && npm run typecheck && npm run lint && npm run lint:css && npm run format:check && npm test && npm run check:size && npm run check:release
```

Navigateur (disponible après la tâche 02) :

```bash
npm run test:browser
```

Rust :

```bash
cargo test --manifest-path src-tauri/Cargo.toml && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
```

La compilation Tauri demande les bibliothèques système listées dans `.github/workflows/ci.yml` et un fichier `www/index.html`. Si elles ne s'installent pas, `lan_server.rs`, `streaming.rs`, `tags.rs` et `portable.rs` ne dépendent pas de Tauri et se testent dans une crate temporaire hors du dépôt. Le dire alors dans le compte rendu : `lib.rs` n'aura pas été compilé.

## Compte rendu attendu

- Ce qui a changé, fichier par fichier, en une phrase chacun.
- Le test qui échouait avant et passe maintenant.
- Le résultat de chaque commande de vérification, y compris les échecs et les commandes non lancées.
- Ce qui reste à faire ou à décider, et les modifications nécessaires hors du périmètre.
- La ligne proposée pour `CHANGELOG.md`.
