# ScanVerse Android

Native Android wrapper for [ScanVerse](https://www.scanverse.online) with **Discord Rich Presence** support — same on-Discord experience as the desktop wrapper, served from a thin Capacitor WebView around the existing PWA.

## ⚠️ Avertissement Discord ToS

Le Rich Presence sur mobile passe par un **self-bot** (WebSocket directe vers `gateway.discord.gg` avec ton token utilisateur). Discord **interdit officiellement** ce procédé — c'est la même technique qu'utilise [Kizzy](https://github.com/dead8309/Kizzy) depuis 4-5 ans. Aucun ban massif documenté à ce jour, mais le risque existe : tu utilises ce mode **à tes risques et périls**.

Le token est stocké **uniquement dans le SharedPreferences Android local** (`com.scanverse.android/scanverse`), jamais transmis ailleurs que vers `gateway.discord.gg`.

## Stack

- **Capacitor 6** — WebView wrapper, charge directement `https://www.scanverse.online`
- **WebSocket Discord gateway** — push de la présence via `op 3 PRESENCE_UPDATE`
- **Android SharedPreferences** exposé en JS via `addJavascriptInterface` pour le token
- **App ID Discord** : `1500986435220541591` (mêmes assets que la version desktop)

## Layout

```
www/
  scanverse-bridge.js     Tout le runtime ScanVerse (gateway, presence, overlay réglages)
  index.html              Splash de fallback (rarement vu — la WebView charge le site distant)
android/
  app/src/main/
    java/.../MainActivity.java     Inject le bridge JS + JS interface SVPrefs natif
    AndroidManifest.xml            Deep links scanverse:// + https://scanverse.online
    res/                           Icônes + splash auto-générés depuis assets/icon.png
    scanverse.keystore             Clé de signature (dev key, OK pour distribution APK)
capacitor.config.json     server.url pointe sur www.scanverse.online
.github/workflows/release.yml      Build l'APK signé sur Ubuntu, attache au release tag v*
```

## Comment marche le RPC

1. L'utilisateur ouvre l'app → MainActivity inject `scanverse-bridge.js` dans la WebView
2. Le bridge expose `window.scanverse` avec `isElectron: true` — c'est exactement ce que regarde le hook `useDiscordPresence` du site existant
3. Quand l'user navigue (par ex. lit un chapitre), le site appelle `window.scanverse.setPresence('reader', {...})` comme sur desktop
4. Le bridge convertit en payload gateway et l'envoie via WebSocket à `wss://gateway.discord.gg`
5. Discord broadcast la présence aux amis de l'user (visible dans Discord desktop / web — Discord mobile n'affiche pas les activités des autres non plus, c'est une limite de Discord mobile)

Le token Discord se configure en tapant la roue dentée dans la title bar de l'app.

## Comment récupérer son token Discord

1. Ouvrir `https://discord.com/app` dans un navigateur desktop
2. F12 → onglet **Application** (ou **Storage**) → **Local Storage** → `https://discord.com`
3. Chercher la clé `token` (peut nécessiter d'exécuter du JS dans la console : `window.webpackChunkdiscord_app.push([[Math.random()], {}, e => Object.values(e.c).find(m => m?.exports?.default?.getToken).exports.default.getToken()])`)
4. Copier la valeur (sans les guillemets)
5. Coller dans le champ de la roue dentée de ScanVerse APK

## Run en local (dev)

```bash
# Une fois :
npm install

# À chaque changement de bridge JS / assets :
npx cap sync android

# Build debug APK (signé avec debug keystore Capacitor) :
cd android && ./gradlew assembleDebug
# → android/app/build/outputs/apk/debug/app-debug.apk

# Build release APK (signé avec scanverse.keystore) :
cd android && ./gradlew assembleRelease
# → android/app/build/outputs/apk/release/app-release.apk

# Ouvrir le projet dans Android Studio pour debug :
npx cap open android
```

Pré-requis local : **JDK 17+** + **Android SDK** (via Android Studio ou `sdkmanager`).

## Publier une mise à jour

```bash
# Bump versionName dans android/app/build.gradle ET versionCode (incrémente de 1)
# Bump version dans package.json
git commit -am "bump v0.1.1"
git tag v0.1.1 && git push origin main v0.1.1
```

Le workflow GitHub Actions build l'APK signé et l'attache automatiquement à la release `v0.1.1`. Les utilisateurs téléchargent le nouvel APK et l'installent par-dessus (même clé de signature, pas besoin de désinstaller).

> Une signature de clé partagée = mise à jour automatique. Le `versionCode` doit être strictement croissant pour qu'Android accepte la mise à jour.

## Limitations connues

- **Pas de Discord RPC en background** — la WebSocket coupe quand tu réduis l'app. Pour le maintenir en arrière-plan, il faudrait un Service Android natif (~jour de travail supplémentaire, pas dans le scope MVP).
- **Covers manga pas affichées sur Discord** — l'asset large_image utilise toujours le logo ScanVerse. Affichage des covers réels nécessite l'API `/applications/<id>/external-assets` de Discord (pré-enregistrement des URLs), TODO post-MVP.
- **Premier lancement** — Android va demander une confirmation parce que l'APK vient d'une "source inconnue" (pas Play Store). Authoriser dans Réglages → Sécurité.

## License

UNLICENSED — © 2026 Team ScanVerse.
