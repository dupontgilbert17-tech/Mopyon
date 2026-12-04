# Mòpyon — Android packaging

**App:** Mòpyon (Five in a Row / Gomoku) — infinite board, X vs O, vs computer,
2 players on one device, online play (room code + random match), Elo points +
Klasman leaderboard, profiles with photo avatars, 4 languages (Kreyòl, Français,
English, Español), color themes.

- **Package id:** `com.mopyon.game`
- **App name:** Mòpyon
- **Version:** 1.0.0 (versionCode 1)
- **Framework:** Capacitor 9.0.0 (`@capacitor/core`, `@capacitor/cli`, `@capacitor/android`)
- **minSdk:** 26 (Android 8.0) · **targetSdk / compileSdk:** 37
- **Web client:** bundled locally from `www/` (NOT loaded from a remote URL)
- **Status date:** 2026-12-03 — skeleton ready, **no APK exists yet**

## What is ready

- [x] Capacitor 9 project created (`capacitor.config.json`, `package.json`)
- [x] Native Android project generated (`android/`, `npx cap add android`)
- [x] Launcher icons wired in from `mopyon-icon-512.png` (all densities:
      mdpi/hdpi/xhdpi/xxhdpi/xxxhdpi, legacy + round + adaptive foreground,
      background `#98D3FC`)
- [x] App name "Mòpyon" + package id `com.mopyon.game` in `strings.xml`
- [x] `INTERNET` permission in `AndroidManifest.xml`
- [x] Play Store icon 512×512 PNG: `mopyon-icon-512.png`
- [x] Server spec documented: `SERVER_API.md` (all 10 server actions)
- [x] Hosting options evaluated: `HOSTING.md`

## What is NOT ready — blockers

### B1. No exportable web client (biggest blocker)
The game is a **fullstack** artifact (slug `mopyon`). The artifact system only
exports **static** artifacts (`artifact.export` refuses fullstack), and a
fullstack app has **no public link**. So there is no supported way to download
the built client files as they exist today.

`www/index.html` is currently a **placeholder** — it must be replaced before
any APK build.

**Path to unblock:** build a standalone static version of the game client
(new `web_static` artifact with the same game, wired to call the public API
base URL for online features), export it with `artifact.export`, and copy the
exported file(s) into `www/`. Local modes (vs computer, 2 players) then work
offline; online modes call the public server (B2).

### B2. No public server (biggest work item)
Online play, rooms, matchmaking, leaderboard, Elo and profile/avatar storage
currently run as server actions inside Muse's hosted runtime. That runtime is
not reachable from a phone app. The server must be **re-implemented as a
standalone service** — see `SERVER_API.md` for the exact 10 actions, request
schemas, data model and Elo rules — then deployed to public hosting.
See `HOSTING.md` for options. Until this exists, the Android app can only
offer the offline modes.

### B3. No Android SDK / JDK on this machine
Building an APK/AAB locally needs JDK 21 and the Android SDK (cmdline tools,
platform `android-37`, build-tools, platform-tools). Neither is installed here
yet (Node 24 is installed; Java and the SDK are not).

Install path (no Android Studio IDE needed):
```sh
# 1. Install JDK 21 (e.g. Temurin from adoptium.net, or: sdk install java 21-tem)
# 2. Download Android "command line tools only" from developer.android.com/studio
# 3. Set ANDROID_HOME / ANDROID_SDK_ROOT and add platform-tools + cmdline-tools to PATH
sdkmanager "platform-tools" "platforms;android-37" "build-tools"
#    (run `sdkmanager --list` to pick the build-tools version matching SDK 37)
```

**Alternative (no local SDK):** a cloud build service such as VoltBuilder
(volt.build) builds a debug APK / release AAB from this project zip. A debug
APK needs no keystore; a release AAB needs the signing key (B4). Using it
needs an account, which has not been created.

### B4. No signing key yet
A release AAB for Google Play must be signed with an upload key. Create it
once, back it up somewhere safe, and never lose it — losing the upload key
means the app can never be updated under the same Play listing. Do **not**
commit a keystore to any repo. (Play App Signing holds the final signing key;
the developer holds the upload key.)

```sh
keytool -genkeypair -v -keystore mopyon-upload.keystore -alias mopyon \
  -keyalg RSA -keysize 2048 -validity 10000
```

### B5. No Google Play developer account yet
Only Ha can create this: it needs his Google account, identity verification
and the **$25 one-time** fee. Nobody else can create it for him.

## Exact next steps, in order

1. **Re-implement the server** as a standalone Node service per `SERVER_API.md`
   (Express/Fastify + Postgres + avatar blob storage).
2. **Deploy the server** to public hosting per `HOSTING.md`
   (start: Render free tier for testing; production: Render $7/mo or
   Railway $5/mo — needs a hosting account, created by Ha or with his approval).
3. **Build the standalone static client** (new `web_static` Mòpyon artifact
   pointed at the public API URL) and **export** it; replace `www/` contents.
4. **Install JDK 21 + Android SDK** (B3) — or use VoltBuilder (needs account).
5. `npx cap sync android` — copies `www/` into the Android project.
6. **Debug APK:** `cd android && ./gradlew assembleDebug` → test on Ha's phone.
7. **Release AAB:** create the upload keystore (B4), then
   `./gradlew bundleRelease` (configure signing in `android/app/build.gradle`).
8. **Ha creates the Play developer account** ($25) and the Play Console listing
   (see checklist below); upload the AAB; closed test → production.

## Build commands (once unblocked)

```sh
cd ~/workspace/mopyon-android
npm install            # install Capacitor deps
npx cap sync android   # copy www/ into android/app/src/main/assets/public
cd android
./gradlew assembleDebug    # debug APK  -> android/app/build/outputs/apk/debug/
./gradlew bundleRelease    # release AAB (needs signing configured)
```

## Play Store checklist (for later)

- [ ] AAB (Play requires AAB for new apps; APK is only for direct install/testing)
- [ ] 512×512 app icon — done (`mopyon-icon-512.png`)
- [ ] Feature graphic 1024×500 — still to make
- [ ] Phone screenshots (min 2) — still to take from the game
- [ ] Short + full description (Kreyòl / French / English) — still to write
- [ ] Privacy policy (required — the app stores names + photos) — still to write
- [ ] Content rating questionnaire + data safety form
- [ ] App category: Board games
- [ ] New personal developer accounts: **14-day closed test with at least 12
      testers** before production access is granted
- [ ] No real-money gambling in the app (virtual coins only — already decided)

## What Ha must provide himself

1. **Google Play developer account** — $25 one-time, his Google account +
   identity verification. Only he can do this.
2. **Hosting account** (Render/Railway/…) if it will be billed to him — or
   explicit approval for someone else to create it.
3. **Decisions:** confirm the package id `com.mopyon.game` is fine, and the
   store description language(s).
4. **Testing:** install the debug APK on his phone and confirm the game,
   photo upload and online play work there.

## Project layout

```
~/workspace/mopyon-android/
├── capacitor.config.json     # appId com.mopyon.game, appName Mòpyon, webDir www
├── package.json              # Capacitor 9 deps + scripts
├── www/                      # web client — PLACEHOLDER index.html for now
│   └── index.html
├── android/                  # native Android project (generated by `cap add android`)
│   ├── app/src/main/
│   │   ├── AndroidManifest.xml
│   │   └── res/mipmap-*/     # launcher icons (legacy, round, adaptive)
│   ├── variables.gradle      # minSdk 26, targetSdk 37
│   └── gradlew
├── mopyon-icon-512.png       # Play Store icon (512×512)
├── media-generation-mopyon-icon-0-*.webp   # icon source (1600×1600)
├── README.md                 # this file
├── HOSTING.md                # server hosting evaluation
└── SERVER_API.md             # backend spec (10 actions)
```

## Notes / decisions

- The client is **bundled in the app** (`webDir: www`), not loaded from a
  remote URL. This keeps offline modes working and avoids Play Store
  "WebView wrapper around a website" rejections; the app is a real game, not
  a website frame. Online features call the public API over HTTPS.
- The client polls `getroomstate` (no WebSocket) — a plain HTTP server is
  enough; no persistent connections needed.
- Player identity is a client-generated `playerToken` (8–80 chars); there are
  no passwords or accounts in the game.
