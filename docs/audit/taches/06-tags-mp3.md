# 06 Écriture de tags MP3 sans perte

**Modèle** `opus` · **Effort** `high` · **Vague** 1 · **Dépend de** 01

## Objectif

Modifier un titre ne doit jamais faire disparaître une pochette, des paroles ou un autre champ. En cas de doute, refuser d'écrire.

## Fichiers autorisés

`src-tauri/src/tags.rs`.

## Constats

Tous reproduits. `extract_existing_id3v2_frames()` (ligne 81) puis `apply_id3v23_patch_to_bytes()` (ligne 159) :

| Fichier d'origine                      | Résultat actuel                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Tag avec « unsynchronisation » globale | tous les champs non modifiés sont perdus, sans message                                                              |
| Tag ID3v2.2                            | idem                                                                                                                |
| Tag ID3v2.4                            | champs recopiés tels quels dans un tag v2.3 : indicateurs v2.4 et texte UTF-8 (encodage 3), que v2.3 n'autorise pas |

À vérifier aussi, par lecture : la boucle s'arrête (`break`) au premier champ de taille nulle ou d'identifiant inattendu, et perd alors les suivants. Un tag dont la taille annoncée est incohérente est considéré comme absent, et un second tag est ajouté devant.

## À faire

1. **ID3v2.4** : convertir chaque champ vers v2.3. Texte UTF-8 ou UTF-16BE converti en UTF-16 avec BOM ; indicateurs traduits, y compris « unsynchronisation » par champ et indicateur de longueur ; `TDRC` converti en `TYER` / `TDAT` / `TIME`.
2. **Unsynchronisation globale (v2.3)** : la retirer avant l'analyse.
3. **ID3v2.2** : convertir les champs courants, dont la pochette (`PIC` vers `APIC`).
4. **Tout ce qui ne peut pas être converti sans perte** (compressé, chiffré, inconnu, incohérent) : renvoyer une erreur explicite et laisser le fichier intact.

L'autre choix possible, écrire du v2.4 pour les fichiers v2.4, est acceptable s'il est plus simple et mieux testé. Justifier le choix.

## Critères d'acceptation

- Un test par ligne du tableau, avec une pochette, un commentaire et un champ `TXXX`, relus après écriture.
- Test : pour chaque cas refusé, le fichier est identique octet par octet et aucun fichier temporaire ne reste.
- Test : les données audio sont identiques octet par octet.
- Test : des tailles absurdes ou un fichier tronqué ne provoquent ni panique ni grosse allocation.
- Relire un fichier produit avec un outil indépendant (`ffprobe` ou `mutagen`), ou dire que cela n'a pas été fait.
