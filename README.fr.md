<p align="center"><a href="README.md">English</a> | <a href="README.fr.md">Français</a></p>

<p align="center">
  <img src="assets/media/enki-logo.svg" alt="Logo ENKI" width="150">
</p>

# ENKI Christmas Quest

> **70 sapins de Noël connectés. Une équipe. Une aventure collective.**

[![Licence du code source : MIT](https://img.shields.io/badge/license-MIT-555)](LICENSE)

Que se passe-t-il lorsqu'une équipe tech transforme sa fête de Noël en jeu
multijoueur grandeur nature ?

Le 8 décembre 2026, l'équipe ENKI a concrétisé cette idée avec ENKI Christmas
Quest, une aventure interactive mêlant électronique DIY, systèmes embarqués,
défis multijoueurs et maison connectée. Au cœur du projet : le **Pixel Buddy**,
un sapin de Noël personnalisable, imprimé en 3D et équipé d'une carte
Waveshare ESP32-S3. Il devient à la fois manette de jeu, compagnon connecté et
cadeau personnel à emporter.

<p align="center">
  <strong><a href="#getting-started">Pour commencer</a></strong> ·
  <a href="#experience">L'expérience</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Documentation</a>
</p>

<p align="center">
  <img src="assets/media/pixel-buddy-hero.png" alt="Un Pixel Buddy illuminé à côté d'une batterie ENKI" width="100%">
</p>
<p align="center"><em>Voici le Pixel Buddy : une création personnelle au service d'une aventure collective.</em></p>

## La quête en action

<p align="center">
  <img src="assets/media/event/event-buddies-in-action.jpg" alt="Plusieurs participants tiennent des Pixel Buddies illuminés et interagissent avec eux" width="100%">
</p>

<p align="center">
  <img src="assets/media/event/event-sleigh-race-public.webp" alt="Séquence animée de la véritable course de traîneaux de Christmas Quest sur l'écran partagé" width="49%">
  <img src="assets/media/event/event-workshop-readme.jpg" alt="Des participants préparent ensemble des pièces de sapin imprimées autour d'une table d'atelier" width="49%">
</p>
<p align="center"><em>De la fabrication de son Pixel Buddy au jeu collectif : des moments vécus le 8 décembre 2026.</em></p>

<a id="experience"></a>
## L'expérience

La quête a commencé avec quelques pièces et s'est terminée par un moment
partagé par toute la salle.

### 1. Illuminer Noël

Un cadeau de Noël est souvent personnel : on le choisit pour quelqu'un et on
l'emporte chez soi. Christmas Quest part de cette idée, puis donne au cadeau
une seconde vocation. Chaque sapin appartient à son créateur, mais chacun a
aussi un rôle à jouer dans une aventure commune.

L'idée est simple : fabriquer ensemble, découvrir les personnes autour de soi
et donner vie à une forêt de petites lumières.

<p align="center">
  <img src="assets/media/event/event-workshop-setup.jpg" alt="Rangées de boîtiers Pixel Buddy et de composants préparés pour la flotte de l'événement" width="100%">
</p>
<p align="center"><em>Soixante-dix petits sapins, prêts pour leur propre aventure.</em></p>

### 2. Construire son Buddy

Tout commence par la découverte de pièces imprimées en 3D et de décorations,
sans que les participants connaissent encore la suite. Chacun assemble son
sapin, choisit ses couleurs et le personnalise librement. Une étoile, un tronc
et quelques ornements donnent à chaque création sa propre personnalité.

<p align="center">
  <img src="assets/media/pixel-buddy-kit-readme.jpg" alt="Kit Pixel Buddy avec pièces imprimées, carte électronique, câble USB et batterie ENKI" width="34%">
  <img src="assets/media/pixel-buddy-parts-readme.jpg" alt="Sapin, tronc et étoile imprimés en 3D avant décoration" width="40%">
  <img src="assets/media/pixel-buddy-parts-decorated.png" alt="Boîtier Pixel Buddy décoré avant l'installation de l'électronique" width="22%">
</p>
<p align="center"><em>De quelques pièces à un sapin qui a sa propre personnalité.</em></p>
<p align="center">
  <img src="assets/media/event/event-customization-readme.jpg" alt="Une participante décore son Pixel Buddy avec des ornements colorés" width="49%">
  <img src="assets/media/event/event-personalized-tree-readme.jpg" alt="Un participant présente son Pixel Buddy terminé et personnalisé" width="49%">
</p>
<p align="center"><em>Chacun a ajouté ses couleurs et ses détails au modèle commun.</em></p>

### 3. Lui donner vie

Vient alors une seconde surprise : une carte **Waveshare ESP32-S3-Matrix**,
qui se glisse derrière l'ouverture. Sa matrice de 64 LED RGB en 8×8 et son
IMU à 6 axes (accéléromètre et gyroscope à trois axes) ouvrent de nouvelles
possibilités. L'animateur distribue les batteries ENKI et, au premier
branchement USB, chaque création s'illumine. Le sapin fabriqué à la main
devient un Pixel Buddy, prêt à rejoindre l'aventure.

<p align="center">
  <img src="assets/media/illustrations/insert-the-board.png" alt="Illustration montrant comment insérer la carte Waveshare à l'arrière du sapin, prise USB vers le bas" width="49%">
  <img src="assets/media/illustrations/wake-up-your-buddy.png" alt="Illustration montrant une batterie USB qui allume le Pixel Buddy" width="49%">
</p>
<p align="center"><em>Insérez la carte, prise USB vers le bas, puis alimentez la matrice en USB.</em></p>

### 4. Rejoindre la quête

L'animateur crée une session dans **Admin** et connecte la Gateway. À la mise
sous tension, les Buddies la découvrent par ESP-NOW et s'inscrivent ; le
**Control Center** montre la progression de la salle. L'animateur fige la liste
des participants et le serveur attribue les équipes et les indices avant le
lancement du jeu.

<p align="center">
  <img src="assets/media/event/event-ready-to-play-readme.jpg" alt="Un participant regarde l'écran partagé de Christmas Quest pendant l'événement" width="42%">
  <a href="assets/media/registration-waiting.png"><img src="assets/media/registration-waiting.png" alt="Exemple d'écran d'inscription du Control Center montrant le sapin collectif" width="56%"></a>
</p>
<p align="center"><em>Un instant réel de l'événement à côté d'un exemple du Control Center : chaque Buddy inscrit ajoute une lumière au sapin partagé.</em></p>

### 5. Les défis de Noël

**Un peu d'adresse.** Après le lancement par l'animateur, chacun incline son
Buddy pour guider un pixel bleu jusqu'à une cible et l'y maintenir cinq
secondes. Le sapin devient aussi bien une manette qu'un écran.

**Retrouver son équipe.** Une secousse révèle un repère d'équipe, une position
et une lettre. Les participants comparent leurs indices, retrouvent leurs
coéquipiers et reconstituent un mot secret. Une fois le QR code partagé
révélé par l'animateur, l'équipe peut proposer sa réponse sur un téléphone. Le
serveur vérifie le mot et le Control Center célèbre la réussite.

<p align="center">
  <img src="assets/media/event/event-team-challenge.jpg" alt="Des participants utilisent ensemble leurs Pixel Buddies physiques pendant un défi par équipe" width="100%">
</p>
<p align="center"><em>Pendant le véritable défi, les équipes comparaient leurs indices et jouaient avec leurs Buddies.</em></p>

<p align="center">
  <a href="assets/media/team-ui-flow.gif"><img src="assets/media/team-ui-flow.gif" alt="Démonstration de la page Team sur téléphone, du choix de l'équipe à la saisie du mot" width="20.2%"></a>
  <a href="assets/media/team-word-success.gif"><img src="assets/media/team-word-success.gif" alt="Démonstration de la réussite d'un mot et de la progression des équipes dans le Control Center" width="77.8%"></a>
</p>
<p align="center"><em>Démonstration de l'interface : du téléphone de l'équipe à l'écran partagé.</em></p>

**Faire la course ensemble.** Place ensuite aux duels de traîneaux. Chaque
équipe suit sa propre séquence de symboles personnels : les joueurs secouent
leur Buddy lorsque leur tour arrive. Le Control Center donne vie à la course,
tandis que le serveur valide les gestes et tient le classement officiel.
Le championnat se termine sur un podium partagé.

<p align="center">
  <img src="assets/media/sleigh-race-flow.gif" alt="Démonstration d'un duel de traîneaux et de son résultat dans le Control Center" width="100%">
</p>
<p align="center"><em>Démonstration de l'interface : un duel de traîneaux du départ au résultat.</em></p>

### 6. Le grand final

Après les courses, la quête redevient collective. Chacun tient son Buddy à la
verticale, pointe du sapin vers le haut et prise USB vers le bas. À mesure que
les Buddies valident leur orientation, le sapin partagé se remplit de lumière.
Le Control Center lance le compte à rebours et la célébration : un moment pour
la photo souvenir, pendant que des commandes communes coordonnent les
animations finales des Buddies.

<p align="center">
  <img src="assets/media/finale-climax.gif" alt="Démonstration dans le Control Center : sapin presque illuminé, compte à rebours et célébration finale" width="100%">
</p>
<p align="center"><em>Démonstration de l'interface : les dernières lumières se réunissent, le compte à rebours commence et l'étoile s'allume.</em></p>

### 7. Emporter l'aventure chez soi

Dernière surprise de l'événement : une démonstration dédiée a montré comment
piloter le Pixel Buddy depuis l'écosystème de maison connectée ENKI, comme une
ampoule connectée. Cette démonstration était distincte du dépôt open source :
le firmware public n'intègre pas l'eSDK ENKI.

Chaque participant est reparti avec son Pixel Buddy personnalisé. Une boucle
permet de l'accrocher au sapin ; le support imprimé en option permet de
l'exposer sur un bureau toute l'année.

<p align="center">
  <img src="assets/media/event/event-buddy-home-public.jpg" alt="Pixel Buddy illuminé d'un participant, suspendu à un sapin de Noël, avec son support imprimé visible en dessous" width="29.1%">
  <a href="assets/media/illustrations/take-your-buddy-home.png"><img src="assets/media/illustrations/take-your-buddy-home.png" alt="Illustration du Pixel Buddy personnalisé en décoration de sapin ou posé sur son support de bureau" width="68.9%"></a>
</p>
<p align="center"><em>Un Buddy réel et une idée à emporter : votre création, sur le sapin ou sur le bureau.</em></p>

## Les coulisses de l'expérience

<a id="architecture"></a>
### Architecture du système

<p align="center">
  <a href="assets/media/illustrations/system-architecture.png"><img src="assets/media/illustrations/system-architecture.png" alt="Architecture ENKI Christmas Quest : les Pixel Buddies communiquent en ESP-NOW avec la Gateway ; Admin relie le port série USB à PocketBase, source de vérité ; Team et Control Center lisent l'état du jeu ; Quest Clock surveille les opérations minutées ; Virtual Buddy Hub permet la simulation" width="100%"></a>
</p>

**PocketBase** valide les mots et les événements de jeu et fait autorité sur
les affectations, les événements acceptés, les phases de jeu et les résultats.
**Team** permet de proposer un mot sur mobile ; le **Control Center** met en
scène l'état public sur l'écran partagé. Les clients lisent les instantanés
REST, y compris après reconnexion ; les notifications SSE leur indiquent
seulement de récupérer l'état à jour. Le service distinct **Quest Clock**
surveille les opérations minutées.

Voir [Architecture](docs/Architecture.md) pour le schéma Mermaid détaillé,
les frontières des composants et les garanties de transport, et les
[contrats techniques](TECHNICAL_CONTRACTS.md) pour le format des messages.

### Pixel Buddy : un petit sapin aux multiples rôles

Le boîtier imprimé en 3D accueille une carte Waveshare ESP32-S3-Matrix, une
matrice de 64 LED RGB en 8×8 et un IMU QMI8658 à 6 axes (accéléromètre et
gyroscope à trois axes). Le firmware public utilise l'accéléromètre pour
reconnaître localement les inclinaisons, les secousses et l'orientation. Il
envoie des événements compacts plutôt qu'un flux IMU continu. L'alimentation
USB permet d'emporter le Buddy avec une batterie, tandis que la matrice
affiche retours, indices et célébrations.

Un même firmware PlatformIO/Arduino équipe tous les Buddies. Chaque appareil
possède une identité matérielle stable ; le serveur lui attribue son équipe,
sa couleur, sa position, sa lettre et son symbole personnel pour la session. La
logique de jeu et de session en C++ portable reste séparée des adaptateurs
matériels.

### Radio, Gateway et orchestration en temps réel

ESP-NOW relie les Buddies à une **Gateway ESP32**, sans nécessiter de point
d'accès Wi-Fi sur le lieu pour la radio du jeu. La Gateway transmet les
messages radio à **Admin** par liaison série USB, puis Admin les relaie vers
PocketBase.

### Application Admin

Admin est la console de régie : elle permet de préparer les sessions, de
piloter les phases de jeu et de suivre l'état de la flotte.

<p align="center">
  <img src="assets/media/admin-live-session.png" alt="Tableau de bord Admin montrant un exemple de session de championnat" width="100%">
</p>
<p align="center"><em>Exemple de session de championnat dans Admin.</em></p>

### Virtual Buddy Hub

Le **Virtual Buddy Hub** fait fonctionner plusieurs identités Buddy virtuelles
sur une seule radio ESP-NOW. Il permet de tester les échanges radio et le
déroulement des sessions sans préparer une flotte complète.

### BLE Test : un outil de débogage distinct

L'outil indépendant [BLE Test](web/ble-test/README.md) utilise un profil GATT
de développement pour explorer couleurs, animations et commandes lumineuses.
Il est distinct du firmware ESP-NOW de production et du provisioning de
l'eSDK ENKI.

### Points forts techniques

- **Fiabilité des échanges :** retransmissions limitées,
  accusés de réception, déduplication et resynchronisation facilitent la
  reprise des Buddies et du bridge. Les gestes de course sont conservés et
  traités par le serveur dans leur ordre de réception.
- **Simulation et tests :** vecteurs de protocole partagés, tests C++ sur
  ordinateur, tests backend et web, et Virtual Buddy Hub facilitent
  l'exploration des différents éléments de l'expérience.
- **Préparation d'une flotte :** compilation d'un firmware commun et station
  de programmation Windows avec garde-fous rendent la préparation des appareils
  reproductible.
- **CI/CD :** les workflows Gitea Actions exécutent une sélection de tests,
  construisent des images et exécutent des tests de validation rapides. Lorsque
  le registre est configuré, les exécutions Gitea réussies sur la branche par
  défaut publient des images taguées ; le déploiement reste une étape manuelle
  distincte.

### Développé avec une ingénierie assistée par IA

L'IA a accompagné la conception, le firmware, les applications web, les tests
et la documentation. L'électronique, le prototypage rapide et les essais en
conditions réelles ont donné forme à l'expérience.

## Le projet en chiffres

<table>
  <tr>
    <td align="center" width="33%"><strong>70</strong><br>Buddies<br>fabriqués</td>
    <td align="center" width="33%"><strong>3</strong><br>projets<br>firmware</td>
    <td align="center" width="33%"><strong>4</strong><br>applis<br>web</td>
  </tr>
  <tr>
    <td align="center"><strong>3</strong><br>services<br>Docker</td>
    <td align="center"><strong>18</strong><br>collections<br>PocketBase</td>
    <td align="center"><strong>591</strong><br>cas de test<br>auto&shy;matisés</td>
  </tr>
</table>

Le total des tests automatisés combine 422 cas Node.js et 27 cas Python issus
de validations antérieures, et 142 cas de test natifs C++ définis pour
l'exécution sur hôte. Il exclut les essais sur appareils, les rejeux de traces
et les tests de validation rapide indépendants.

<a id="getting-started"></a>
## Pour commencer

### Explorer — découvrir les interfaces

Avec **Node.js 22+**, lancez les aperçus déterministes sans matériel physique
ni PocketBase. Exécutez chaque commande dans une fenêtre PowerShell distincte :

```powershell
node tools\Preview-ControlCenter.cjs 8790
```

```powershell
node tools\Preview-TeamAdmin.cjs 8791
```

Ouvrez `http://127.0.0.1:8790/control-center/` pour le Control Center et
`http://127.0.0.1:8791/` pour Team et Admin. Ces aperçus utilisent des
scénarios d'exemple. Voir le
[guide de développement](docs/Development.md#team-and-control-center-previews).

### Construire son Pixel Buddy

**Matériel :** Waveshare ESP32-S3-Matrix et câble USB de données (pas un
câble réservé à la recharge). Boîtier imprimé, décorations et batterie USB
sont facultatifs.

#### Impression 3D

Les pièces originales à imprimer en 3D sont disponibles dans
[`hardware/3d-print/`](hardware/3d-print/) :

- [Sapin](hardware/3d-print/Sapin.stl)
- [Tronc](hardware/3d-print/buche%20tree.stl)
- [Étoile](hardware/3d-print/star.stl)
- [Support de bureau](hardware/3d-print/socle%20de%20sapin.stl)

Imprimez, assemblez et personnalisez votre propre Pixel Buddy !

Installez **PlatformIO Core/CLI** et compilez le profil de développement
distinct depuis la racine du dépôt :

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug
```

Pour flasher manuellement, remplacez `COM5` par le port de la carte visible
dans le Gestionnaire de périphériques Windows :

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug --target upload --upload-port COM5
```

La carte entre normalement automatiquement en mode bootloader. Si le flash
n'arrive pas à se connecter, maintenez **BOOT**, appuyez brièvement sur
**RESET**, relâchez **BOOT**, puis réessayez ; le port peut changer. Le profil
`quest-debug` active BLE Test : ce n'est **pas** le firmware ESP-NOW de jeu
multijoueur en production.

Depuis la racine du dépôt, servez la page BLE Test en local (Python 3 requis) :

```powershell
py -m http.server 8765 --bind 127.0.0.1 --directory web\ble-test
```

Dans Chrome sous Windows, ouvrez
[http://127.0.0.1:8765/](http://127.0.0.1:8765/), choisissez **Connecter** et
autorisez le Bluetooth. Web Bluetooth nécessite Chrome compatible et un
contexte sécurisé ; localhost en est un. La page pilote le mode lumineux, la
couleur, la luminosité, la teinte blanche, les scènes et les animations
temporaires du Buddy debug. Sous Android, servez la page en HTTPS de confiance.
Voir le [guide Pixel Buddy](firmware/pixel-buddy/README.md) et le
[guide BLE Test](web/ble-test/README.md) pour les profils et leurs limites.

### Organiser sa propre Christmas Quest

Un déploiement complet assemble Gateway, PocketBase et Quest Clock,
applications web et Buddies physiques. Commencez par le
[guide de développement](docs/Development.md) et les guides des composants.
Utilisez une instance PocketBase isolée, configurez et vérifiez explicitement
la cible d'Admin avant connexion, et respectez les précautions de sécurité et
de configuration des guides.

## Structure du dépôt

| Chemin | Contenu |
| --- | --- |
| [`firmware/`](firmware/) | Firmwares Pixel Buddy, Gateway et Virtual Buddy Hub. |
| [`hardware/`](hardware/) | Boîtier Pixel Buddy et accessoires imprimables en 3D. |
| [`backend/pocketbase/`](backend/pocketbase/) | Hooks serveur, migrations et configuration locale du backend. |
| [`web/`](web/) | Admin, Team, Control Center, utilitaire de test BLE et fichiers de déploiement. |
| [`docs/`](docs/) | Architecture, développement et guides techniques thématiques. |
| [`test/`](test/) | Vecteurs de protocole partagés et tests automatisés. |
| [`tools/`](tools/) | Aperçus locaux, serveurs de développement et outils de build/flash. |
| [`assets/media/`](assets/media/) | Photographies du projet, logo et démonstrations d'interfaces. |
| [`.gitea/workflows/`](.gitea/workflows/) | Workflows Gitea Actions. |

<a id="documentation"></a>
## Documentation

- [Architecture](docs/Architecture.md), [Développement](docs/Development.md),
  [Spécification du jeu](GAME_SPEC.md) et
  [Contrats techniques](TECHNICAL_CONTRACTS.md)
- Guides thématiques : [Course des traîneaux](docs/Race.md),
  [Transport radio ordonné](docs/Bridge-Reliability.md),
  [Cycle de vie des sessions](docs/Session-Operations.md),
  [Diagnostics radio](docs/Diagnostics.md),
  [Illumination finale](docs/Final-Illumine-Noel.md) et
  [Contrôle radio](docs/Radio-Control.md)
- Guides des composants :
  [Pixel Buddy](firmware/pixel-buddy/README.md),
  [Gateway](firmware/gateway/README.md),
  [Virtual Buddy Hub](firmware/virtual-buddy-hub/README.md),
  [PocketBase](backend/pocketbase/README.md),
  [Admin](web/admin/README.md), [Team](web/team/README.md),
  [Control Center](web/control-center/README.md) et
  [BLE Test](web/ble-test/README.md)
- [Workflow Web Gitea](.gitea/workflows/web.yaml),
  [workflow PocketBase Gitea](.gitea/workflows/pocketbase.yaml) et
  [Déploiement web](web/DEPLOYMENT.md)

## Remerciements

Merci à l'équipe ENKI d'avoir rendu l'événement possible, ainsi qu'à toutes
les personnes qui ont fabriqué un Buddy, participé aux défis et donné vie à
cette aventure collective.

Merci également à [Dagoma](https://www.dagoma3d.com/), notre partenaire en
impression 3D, pour la conception et l'impression des 70 boîtiers Pixel Buddy
ainsi que pour le partage des fichiers STL originaux avec la communauté.

## Marque et licence

Le code source est distribué sous la
[licence MIT](LICENSE). Le nom, le logo et l'identité visuelle ENKI, ainsi que
les photographies de l'événement, restent soumis à des droits distincts de
marque, d'image et de publication ; la licence du code ne confère pas ces
droits.
