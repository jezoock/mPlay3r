# 05 Durcissement du serveur LAN

**Modèle** `opus` · **Effort** `high` · **Vague** 1 · **Dépend de** 01

## Objectif

Un appareil du même réseau ne doit pouvoir ni deviner le PIN, ni bloquer l'application, ni saturer sa mémoire.

## Fichiers autorisés

`src-tauri/src/lan_server.rs`. `streaming.rs` appartient à la tâche 07 : ne pas le modifier. L'utiliser tel quel, ou écrire l'aide nécessaire dans `lan_server.rs`.

## Constats

- **S1, reproduit.** PIN `1999` trouvé en 2 000 essais et 0,51 s en local. `/api/auth` (dans `handle_connection`, ligne 651) ne limite rien et renvoie le jeton d'accès.
- **S1, lu.** `start()` (ligne 351) accepte un PIN de 4 caractères. `write_response()` (ligne 613) envoie `Access-Control-Allow-Origin: *` partout : une page web ouverte sur le réseau peut donc tenter des PIN.
- **Lu.** Un thread par connexion sans plafond, et autant de connexions SSE que demandé.
- **Lu.** Une requête envoyée octet par octet garde son thread longtemps : le délai de 5 s vaut pour chaque lecture, pas pour la requête.
- **P2, lu.** `stream_audio_file()` (ligne 921) charge en mémoire tout le fichier ou toute la plage demandée.

## À faire

1. **Limiter les essais de PIN** par adresse IP **et** globalement, avec un délai croissant et une réponse `429` + `Retry-After`. Un succès remet à zéro le compteur de l'adresse. Borner la mémoire utilisée par ces compteurs.
2. **Plafonner** les connexions simultanées et les connexions SSE. Au-delà : `503`.
3. **Délai global** pour recevoir une requête complète.
4. **Envoyer les fichiers par blocs** (64 Ko par exemple), avec et sans `Range`.
5. **CORS** : le client web des addons en dépend probablement. Ne pas le supprimer ; documenter le risque dans le code et proposer une liste d'origines optionnelle dans la configuration, vide par défaut, sans changer le comportement actuel.
6. PIN minimal à 6 caractères : **ne pas l'imposer**, car cela casserait les configurations existantes. L'indiquer dans le compte rendu comme décision à prendre.

## Points d'attention

- `stop()` doit toujours se terminer rapidement, même avec des connexions SSE ouvertes.
- Une adresse bloquée ne doit pas empêcher les autres de se connecter, sauf quand la limite globale est atteinte.
- Le format des réponses existantes ne change pas : des addons externes les lisent.

## Critères d'acceptation

- Test : 2 000 essais ne permettent plus de trouver `1999`. Au plus quelques dizaines atteignent la comparaison.
- Test : le bon PIN fonctionne depuis une adresse non bloquée, et de nouveau après le délai.
- Test : le plafond de connexions est respecté, puis des connexions sont acceptées de nouveau après libération.
- Test : un fichier de 50 Mo est servi intégralement et à l'identique, avec et sans `Range`, sans tampon de la taille du fichier.
- Les tests existants passent sans modification.
