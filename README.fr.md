<p align="center"><a href="README.md">English</a> | <a href="README.fr.md">Français</a></p>

<p align="center">
  <img src="assets/media/enki-logo.svg" alt="Logo ENKI" width="150">
</p>

# ENKI Christmas Quest

[![Licence : MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> **70 participants. 70 sapins connectés. Une aventure collective.**

ENKI Christmas Quest transforme la soirée de Noël des équipes Enki en une
aventure interactive, entre électronique DIY, défis multijoueurs et univers
de la maison connectée. Chaque participant construit, personnalise et donne
vie à son **Pixel Buddy** : un petit sapin qui devient compagnon de jeu,
objet connecté et cadeau à conserver.

<p align="center">
  <img src="assets/media/pixel-buddy-hero.png" alt="Un Pixel Buddy illuminé à côté d'une batterie ENKI" width="800">
</p>
<p align="center"><em>Voici le Pixel Buddy : une création personnelle au service d'une aventure collective.</em></p>

## L'expérience

Imaginée pour une soirée de Noël réunissant 70 collègues et leurs Buddies, la
quête commence avec quelques pièces et se termine avec toute une salle réunie.

### 1. Illuminer Noël

Un cadeau de Noël est souvent personnel : on le choisit pour quelqu'un et on
l'emporte chez soi. Christmas Quest part de cette idée, puis donne au cadeau
une seconde vocation. Chaque sapin appartient à son créateur, mais chacun a
aussi un rôle à jouer dans une aventure commune.

L'idée est simple : fabriquer ensemble, découvrir les personnes autour de soi
et donner vie à une forêt de petites lumières.

### 2. Construire son Buddy

Tout commence par la découverte de pièces imprimées en 3D et de décorations,
sans que les participants connaissent encore la suite. Chacun assemble son
sapin, choisit ses couleurs et le personnalise librement. Une étoile, un tronc
et quelques ornements donnent à chaque création sa propre personnalité.

<p align="center">
  <img src="assets/media/pixel-buddy-kit.jpg" alt="Kit Pixel Buddy avec pièces imprimées, carte électronique, câble USB et batterie ENKI" width="33%">
  <img src="assets/media/pixel-buddy-parts.jpg" alt="Sapin, tronc et étoile imprimés en 3D avant décoration" width="39%">
  <img src="assets/media/pixel-buddy-parts-decorated.png" alt="Boîtier Pixel Buddy décoré avant l'installation de l'électronique" width="22%">
</p>
<p align="center"><em>De quelques pièces à un sapin qui a sa propre personnalité.</em></p>

### 3. Lui donner vie

Vient alors une seconde surprise : une carte **Waveshare ESP32-S3-Matrix**,
qui se glisse derrière l'ouverture. Son écran RGB 8×8 et son capteur de
mouvement ouvrent de nouvelles possibilités. L'animateur distribue les
batteries ENKI et, au premier branchement USB, chaque création s'illumine. Le
sapin fabriqué à la main devient un Pixel Buddy, prêt à rejoindre l'aventure.

<p align="center">
  <img src="assets/media/pixel-buddy-board.jpg" alt="Carte Waveshare installée au dos du sapin imprimé" width="24%">
  <img src="assets/media/pixel-buddy-rear.jpg" alt="Vue arrière du Pixel Buddy assemblé avec sa carte électronique" width="17%">
  <img src="assets/media/pixel-buddy-decorated.png" alt="Pixel Buddy décoré et terminé, avec sa matrice LED allumée" width="53%">
</p>
<p align="center"><em>La carte prend place dans le sapin ; la matrice lui donne vie.</em></p>

### 4. Rejoindre la quête

L'animateur crée une session dans **Admin** et connecte la Gateway. À la mise
sous tension, les Buddies la découvrent par ESP-NOW et s'inscrivent ; le
**Control Center** montre la progression de la salle. L'animateur fige la liste
des participants et le serveur attribue les équipes et les indices avant le
lancement du jeu.

<p align="center">
  <img src="assets/media/registration-waiting.png" alt="Écran d'inscription du Control Center montrant le sapin collectif" width="700">
</p>
<p align="center"><em>Chaque Buddy connecté ajoute une lumière au sapin partagé.</em></p>

### 5. Les défis de Noël

**Un peu d'adresse.** Après le lancement par l'animateur, chacun incline son
Buddy pour guider un pixel bleu jusqu'à une cible et l'y maintenir cinq
secondes. Le sapin devient aussi bien une manette qu'un écran.

<p align="center">
  <img src="assets/media/pixel-buddy-handheld.png" alt="Pixel Buddy illuminé tenu dans une main" width="360">
</p>
<p align="center"><em>Un compagnon connecté qui tient dans la main pour jouer.</em></p>

**Retrouver son équipe.** Une secousse révèle un repère d'équipe, une position
et une lettre. Les participants comparent leurs indices, retrouvent leurs
coéquipiers et reconstituent un mot secret. Une fois le QR code partagé
révélé par l'animateur, l'équipe peut proposer sa réponse sur un téléphone. Le
serveur vérifie le mot et le Control Center célèbre la réussite.

<p align="center">
  <img src="assets/media/team-ui-flow.gif" alt="Démonstration de la page Team sur téléphone, du choix de l'équipe à la saisie du mot" width="19%">
  <img src="assets/media/team-word-success.gif" alt="Démonstration de la réussite d'un mot et de la progression des équipes dans le Control Center" width="74%">
</p>
<p align="center"><em>Du téléphone de l'équipe à un moment partagé sur grand écran.</em></p>

<p align="center">
  <img src="assets/media/challenge1-ranking.png" alt="Exemple de progression des équipes dans l'épreuve du mot sur le Control Center" width="700">
</p>
<p align="center"><em>Les équipes suivent leur progression à mesure que les mots sont trouvés.</em></p>

**Faire la course ensemble.** Place ensuite aux duels de traîneaux. Chaque
équipe suit sa propre séquence de symboles personnels : les joueurs secouent
leur Buddy lorsque leur tour arrive. Le Control Center donne vie à la course,
tandis que le serveur valide les gestes et tient le classement officiel.

<p align="center">
  <img src="assets/media/sleigh-race-flow.gif" alt="Démonstration d'un duel de traîneaux et de son résultat dans le Control Center" width="700">
</p>
<p align="center"><em>Un duel se déroule sur l'écran partagé.</em></p>

<p align="center">
  <img src="assets/media/championship-ranking.png" alt="Exemple de classement et de podium du championnat de traîneaux" width="700">
</p>
<p align="center"><em>Le championnat rassemble les équipes autour du podium.</em></p>

### 6. Le grand final

Après les courses, la quête redevient collective. Chacun tient son Buddy à la
verticale, pointe du sapin vers le haut et prise USB vers le bas. À mesure que
les Buddies valident leur orientation, le sapin partagé se remplit de lumière.
Le Control Center lance le compte à rebours et la célébration : un moment pour
la photo souvenir, pendant que des commandes communes coordonnent les
animations finales des Buddies.

<p align="center">
  <img src="assets/media/finale-progress.png" alt="Démonstration de la progression collective du final dans le Control Center" width="700">
</p>
<p align="center"><em>Les gestes individuels illuminent un même sapin collectif.</em></p>

<p align="center">
  <img src="assets/media/finale-climax.gif" alt="Démonstration du compte à rebours et du final illuminé dans le Control Center" width="700">
</p>
<p align="center"><em>Un compte à rebours, une salle, un final illuminé.</em></p>

À la fin, chacun repart avec son Pixel Buddy : un objet unique, construit de
ses mains, et le souvenir d'une aventure partagée avec toute la salle.

## Les coulisses de l'expérience

### Pixel Buddy : un petit sapin aux multiples rôles

Le boîtier imprimé en 3D accueille une carte Waveshare ESP32-S3-Matrix, une
matrice LED RGB 8×8 et un accéléromètre. L'alimentation USB permet de
l'emporter avec une batterie. Incliner, secouer et redresser le sapin deviennent
des gestes de jeu naturels ; la matrice transforme les retours, indices et
célébrations en pixels.

Un même firmware PlatformIO/Arduino équipe tous les Buddies. Chaque appareil
possède une identité matérielle stable ; le serveur lui attribue son équipe,
sa couleur, sa position, sa lettre et son symbole personnel pour la session. La
logique de jeu et de session en C++ portable reste séparée des adaptateurs
matériels.

### Radio, Gateway et orchestration en temps réel

ESP-NOW relie les Buddies à une **Gateway**, sans nécessiter de point d'accès
Wi-Fi sur le lieu pour la radio du jeu. La Gateway transmet les messages par
liaison série USB à **Admin**, la console de régie. Admin prépare les sessions,
pilote les actions et relaie les messages vers **PocketBase**, le backend qui
fait autorité.

PocketBase conserve les affectations, les événements acceptés, les résultats
et les phases de jeu. **Team** offre aux participants une page mobile pour
proposer leur mot ; le **Control Center** transforme l'état public en spectacle
partagé. Les instantanés REST maintiennent la cohérence des interfaces, tandis
que les notifications temps réel/SSE déclenchent leur actualisation.

<p align="center">
  <img src="assets/media/admin-live-session.png" alt="Tableau de bord Admin montrant un exemple de session de championnat" width="700">
</p>
<p align="center"><em>Admin réunit le pilotage de la session et les informations opérationnelles en direct.</em></p>

### Virtual Buddy Hub et écosystème Enki

Le **Virtual Buddy Hub** fait fonctionner plusieurs identités Buddy virtuelles
sur une seule radio ESP-NOW. Il permet de tester les échanges radio et le
déroulement des sessions sans préparer une flotte complète.

Le projet s'inspire de l'écosystème Enki de la maison connectée. L'outil
indépendant [BLE Test](web/ble-test/README.md) explore les couleurs, animations
et commandes lumineuses simulées. À terme, une intégration de l'eSDK ENKI
pourrait relier le Buddy à cet écosystème ; elle n'est pas implémentée dans le
firmware actuel.

## Architecture du système

```mermaid
flowchart LR
    P[Pixel Buddies] <-->|ESP-NOW| G[Gateway]
    G <-->|USB série / JSONL| A[Bridge Admin]
    A <-->|API authentifiée| B[PocketBase]
    T[Team] <-->|REST| B
    C[Control Center] -->|Instantanés REST| B
    B -->|SSE invalidation| C
    B -->|SSE invalidation| T
    V[Virtual Buddy Hub<br/>outil de test] -. trafic de test sur une radio .-> G
```

Par exemple, une secousse passe du Buddy à la Gateway, traverse le bridge
Admin, puis arrive à PocketBase pour validation. Le Control Center actualise
l'instantané de référence et affiche le résultat. Les détails sont dans
[Architecture](docs/Architecture.md) et les
[contrats techniques](TECHNICAL_CONTRACTS.md).

## Points forts techniques

- **Orchestration multi-appareils :** conçus pour un événement de
  70 participants, les Buddies disposent chacun d'une identité matérielle
  stable, découvrent la Gateway et reçoivent une affectation d'équipe
  dynamique. Ensemble, ils permettent des interactions en temps réel et des
  scènes collectives coordonnées.
- **Mouvement sans flux continu :** l'inclinaison, les secousses et
  l'orientation sont reconnues localement ; ESP-NOW transporte des événements
  compacts plutôt qu'un flux permanent de mesures IMU.
- **Fiabilité des échanges :** retransmissions limitées,
  accusés de réception, déduplication et resynchronisation facilitent la
  reprise des Buddies et du bridge. Le traitement ordonné des gestes de course
  préserve leur séquence d'origine pour leur traitement par le serveur.
- **Une source de vérité :** PocketBase valide mots et événements, maîtrise
  progression et résultats, et permet aux navigateurs de retrouver l'état
  courant après reconnexion.
- **Simulation et tests :** vecteurs de protocole partagés, tests C++ sur
  ordinateur, tests backend et web, et Virtual Buddy Hub facilitent
  l'exploration des différents éléments de l'expérience.
- **Préparation d'une flotte :** compilation d'un firmware commun et station
  de programmation Windows avec garde-fous rendent la préparation des appareils
  reproductible.
- **CI/CD :** les workflows Gitea Actions exécutent une sélection de tests,
  construisent des images et les vérifient ; leur publication facultative est
  distincte du déploiement.

## Pour commencer

### Explorer — découvrir les interfaces

Avec **Node.js 22+**, lancez les aperçus déterministes sans matériel ni
PocketBase :

```powershell
node tools\Preview-ControlCenter.cjs 8790
node tools\Preview-TeamAdmin.cjs 8791
```

Ouvrez `http://127.0.0.1:8790/control-center/` pour le Control Center et
`http://127.0.0.1:8791/` pour Team et Admin. Ces aperçus utilisent des
scénarios d'exemple. Voir le
[guide de développement](docs/Development.md#choose-a-reproducible-path).

### Expérimenter — essayer un Pixel Buddy

Munissez-vous d'une **Waveshare ESP32-S3-Matrix** compatible, de PlatformIO CLI
et de Chrome sous Windows ou Android. Compilez le profil distinct de test BLE :

```powershell
pio run --project-dir firmware\pixel-buddy -e quest-debug
```

Cette commande compile sans flasher la carte. Pour le flash manuel et la
configuration du navigateur, notamment HTTPS sous Android, consultez le
[guide Pixel Buddy](firmware/pixel-buddy/README.md) et
[BLE Test](web/ble-test/README.md). BLE Test est un outil de développement
distinct du transport du jeu en production.

### Reproduire — lancer l'ensemble du système

Suivez le [guide de développement](docs/Development.md) et les guides des
composants pour configurer PocketBase en local, les interfaces web et les
builds de firmware. Le parcours logiciel utilise Node.js 22+, PlatformIO, un
compilateur C++ hôte et Docker Compose ; le jeu physique nécessite aussi des
Buddies compatibles et une Gateway. Utilisez une instance PocketBase isolée et
vérifiez explicitement la cible d'Admin avant de vous connecter.

## Structure du dépôt

| Chemin | Contenu |
| --- | --- |
| [`firmware/`](firmware/) | Firmwares Pixel Buddy, Gateway et Virtual Buddy Hub. |
| [`backend/pocketbase/`](backend/pocketbase/) | Hooks serveur, migrations et configuration locale du backend. |
| [`web/`](web/) | Admin, Team, Control Center, utilitaire de test BLE et fichiers de déploiement. |
| [`docs/`](docs/) | Architecture, développement et guides techniques thématiques. |
| [`test/`](test/) | Vecteurs de protocole partagés et tests automatisés. |
| [`tools/`](tools/) | Aperçus locaux, serveurs de développement et outils de build/flash. |
| [`assets/media/`](assets/media/) | Photographies du projet, logo et démonstrations d'interfaces. |
| [`.gitea/workflows/`](.gitea/workflows/) | Workflows Gitea Actions. |

## Documentation

- [Architecture](docs/Architecture.md), [Développement](docs/Development.md),
  [Spécification du jeu](GAME_SPEC.md) et
  [Contrats techniques](TECHNICAL_CONTRACTS.md)
- Guides thématiques : [Course](docs/Race.md),
  [Fiabilité du bridge](docs/Bridge-Reliability.md),
  [Opérations de session](docs/Session-Operations.md),
  [Diagnostic](docs/Diagnostics.md),
  [Final](docs/Final-Illumine-Noel.md) et
  [Contrôle radio](docs/Radio-Control.md)
- Guides des composants :
  [Pixel Buddy](firmware/pixel-buddy/README.md),
  [Gateway](firmware/gateway/README.md),
  [Virtual Buddy Hub](firmware/virtual-buddy-hub/README.md),
  [PocketBase](backend/pocketbase/README.md),
  [Admin](web/admin/README.md), [Team](web/team/README.md),
  [Control Center](web/control-center/README.md) et
  [BLE Test](web/ble-test/README.md)
- [CI/CD Gitea](docs/Gitea-CI-CD.md) et
  [Déploiement web](web/DEPLOYMENT.md)

## Marque et licence

Le code source est distribué sous licence [MIT](LICENSE),
copyright 2026 Sébastien Warin.

Le nom ENKI et son identité visuelle sont soumis aux droits
de marque applicables et ne sont pas couverts par la licence MIT.

Les composants tiers et les médias restent soumis à leurs
droits, licences et obligations d'attribution respectifs.
