# Publishing Wildstack on Google Play

Wildstack ships to Android as a **Trusted Web Activity (TWA)**: a small Android app that opens your HTTPS site full-screen in Chrome, without a browser address bar. You don't build a separate native app. Game updates go live as soon as you update the server, with no new Play release needed. You only re-upload when the app's name, icon or package changes.

The game already includes everything Google asks for:

| Requirement | Where |
|---|---|
| Installable web app (manifest, icons, service worker, offline page) | `public/manifest.webmanifest`, `public/sw.js`, `public/icons/` |
| Digital Asset Links (proves you own the site, hides the address bar) | `https://wildstack.skillday.xyz/.well-known/assetlinks.json` (set with `ANDROID_PACKAGE` / `ANDROID_SHA256`) |
| Privacy policy URL | `https://wildstack.skillday.xyz/privacy` |
| In-app account deletion, plus a web page explaining it | Profile → **Delete account**, and `https://wildstack.skillday.xyz/delete-account` |
| Report & block for user chat (UGC policy) | Chat ⋯ menu → **Mute** / **Report** (reports saved to `data/reports.jsonl`) |
| No third-party tracking | Fonts are self-hosted; no ads or analytics |
| Store graphics | `store-assets/`: 512×512 icon, 1024×500 feature graphic, five 1080×2160 phone screenshots |

---

## Sharing with family and friends (no Google Play)

There are two ways, and both are on the game's **📲 Get the app** page: https://wildstack.skillday.xyz/download

### Option 1: install from the browser (easiest, nothing to build)

On Android, open the site in **Chrome** → **⋮** menu → **Add to Home screen / Install app**. Where Chrome supports it, the home screen button installs in one tap. Chrome builds a real app on the phone, with its own icon, full-screen and automatic updates. No "unknown apps" setting is needed. On iPhone, use **Safari → Share → Add to Home Screen**.

### Option 2: host your own APK file

1. **Build it:** follow *Step 2* below (PWABuilder). You only need the **`.apk`** from the zip. Keep `signing.keystore` and its password safe: future versions must be signed with the same key, or phones refuse to update.
2. **Link the app to your site** so it opens without an address bar. Add PWABuilder's fingerprint to the server's `.env` (just the one fingerprint: Google's second key only applies to Play Store installs):
   ```bash
   cd /opt/skillday/wildstack
   sudo tee -a .env <<'ENV'
   ANDROID_PACKAGE=com.yourname.wildstack
   ANDROID_SHA256=AB:CD:EF:...:12
   ENV
   sudo docker compose up -d
   ```
3. **Upload the APK to the server.** Copy the file to the VM (e.g. `scp app-release-signed.apk you@<vm-ip>:~/wildstack.apk` from your computer, or WinSCP on Windows), then on the VM run:
   ```bash
   sudo docker cp ~/wildstack.apk wildstack:/data/downloads/wildstack.apk
   ```
   It's stored in the data volume, so it survives updates. The download page now shows a **Download Wildstack.apk** button with the file size and SHA-256 checksum.
4. **Share the link:** https://wildstack.skillday.xyz/download. The page walks people through installing, including allowing "install unknown apps" and tapping **Install anyway** if Play Protect calls the app *unrecognised*. That warning is normal for apps from outside the Play Store.

**Updates:** game changes reach everyone automatically. Only rebuild the APK to change the app's name or icon. Use the **same package ID and signing key**, a higher version code, and upload it the same way, and people install it over the old one.

> If you later publish on Google Play too, the Play version is signed with Google's key, so someone with the self-hosted APK must uninstall it before installing the Play version. Their account and stats live on the server, so nothing is lost.

---

## Step 1: Update the server and set your contact email

On the VM, set the email address shown on the privacy and deletion pages. This must be a real address you check:

```bash
cd /opt/skillday/wildstack
echo 'CONTACT_EMAIL=you@example.com' | sudo tee -a .env
curl -fsSL https://raw.githubusercontent.com/clintkilday/skillday/ccr-dc9d88c3-e827fn/wildstack/deploy/install.sh | sudo bash
```

Check that `https://wildstack.skillday.xyz/privacy` shows your email.

## Step 2: Generate the Android package with PWABuilder

1. Go to **https://www.pwabuilder.com**, enter `https://wildstack.skillday.xyz` and click **Start**. It should report that the manifest and service worker are found.
2. Click **Package for stores → Android → Generate Package** and use these options:
   - **Package ID:** something you own and will never change, e.g. `com.yourname.wildstack` (lowercase, dots, no dashes)
   - **App name:** `Wildstack`, **Launcher name:** `Wildstack`
   - **App version:** `1.0.0`, **version code:** `1`
   - **Signing key:** *Create new*. Fill in your name/organisation and choose a strong password.
   - Leave the rest at the defaults (display mode *standalone*, notification delegation off).
3. Download the zip. It contains:
   - `*.aab`: the **app bundle you upload to Google Play**
   - `*.apk`: a test build you can install directly on your own phone
   - `signing.keystore` + `signing-key-info.txt`: **back these up somewhere safe** (password manager, offline backup). You need them for every future update. Never commit them to git.
   - `assetlinks.json`: contains the SHA-256 fingerprint for the next step

## Step 3: Turn on Digital Asset Links

Copy the `package_name` and the `sha256_cert_fingerprints` value out of PWABuilder's `assetlinks.json` and add them to the server's `.env`:

```bash
cd /opt/skillday/wildstack
sudo tee -a .env <<'ENV'
ANDROID_PACKAGE=com.yourname.wildstack
ANDROID_SHA256=AB:CD:EF:...:12
ENV
sudo docker compose up -d
```

Check that `https://wildstack.skillday.xyz/.well-known/assetlinks.json` shows your package and fingerprint.

> **You'll add a second fingerprint in Step 5.** Google re-signs your app with its own key (Play App Signing). Until that key's fingerprint is also listed, the Play Store version shows an address bar at the top.

## Step 4: Create the app in Google Play Console

1. Sign up at **https://play.google.com/console**. There's a one-time US$25 fee and identity verification.
2. **Create app**: name *Wildstack*, type *Game*, *Free*, then accept the declarations.
3. Fill in **App content** (Policy → App content):

   | Section | What to answer |
   |---|---|
   | Privacy policy | `https://wildstack.skillday.xyz/privacy` |
   | App access | All functionality is available without special access (guests can play everything except buying shop items). Optionally give a test account. |
   | Ads | No ads |
   | Content rating | Category *Game*. Answer **Yes** to "users can interact / exchange messages", and No to violence, gambling with real money, etc. |
   | Target audience | **13+** (not directed at children) |
   | Data safety | See below |
   | Account deletion | URL: `https://wildstack.skillday.xyz/delete-account` |
   | Government / financial / health apps | No |

   **Data safety answers:**
   - Does your app collect or share user data? **Yes, collects.** It does **not share** any data with third parties.
   - Is all data encrypted in transit? **Yes** (HTTPS).
   - Can users request deletion? **Yes** (in-app and at the deletion URL).
   - Data types collected:
     - **Personal info → Name** (display name / username): collected, *optional* (accounts are optional), purpose: *App functionality, Account management*
     - **Photos and videos → Photos** (optional profile photo): collected, optional, purpose: *App functionality*
     - **Messages → Other in-app messages** (table chat): collected, *not stored*, purpose: *App functionality*. Mark it **processed ephemerally**.
     - **App activity → Other actions** (game stats, points): collected, optional, purpose: *App functionality*

4. **Store listing** (Grow → Store presence → Main store listing):
   - **Short description** (max 80 characters): `Stack cards 1 to 12, empty your stockpile first. Play friends or the computer!`
   - **Full description:** see the suggested text below.
   - **App icon:** `store-assets/play-icon-512.png`
   - **Feature graphic:** `store-assets/feature-graphic-1024x500.png`
   - **Phone screenshots:** `store-assets/screenshot-1-home.png` … `screenshot-5-shop.png`
   - Category: *Card*. Contact email: the same as `CONTACT_EMAIL`.

## Step 5: Upload, test and fix the address bar

1. **Test and release → Testing → Internal testing → Create new release.** Accept **Play App Signing**, upload the `.aab`, and roll it out to yourself (add your Google account as a tester).
2. Go to **Test and release → Setup → App signing** (sometimes called *App integrity*) and copy the **SHA-256 certificate fingerprint** of the **App signing key**.
3. Add it to `ANDROID_SHA256` next to the first fingerprint, separated by a comma:
   ```bash
   # in /opt/skillday/wildstack/.env
   ANDROID_SHA256=AB:CD:...:12,98:76:...:FE
   ```
   Then run `sudo docker compose up -d`.
4. Install the internal test from the Play Store on your phone. It should open full-screen with **no address bar**. If you still see one, check the assetlinks URL and both fingerprints, then clear the Chrome app's storage on the phone and reopen.

## Step 6: Closed testing, then production

New **personal** developer accounts must run a **closed test with at least 12 testers who stay opted in for 14 days in a row** before Google lets you apply for production access. Organisation accounts are exempt.

1. **Testing → Closed testing → Create track**, upload the same `.aab` and add testers by email or with a Google Group.
2. Share the opt-in link with friends and family. They join, install and play.
3. After 14 days, apply for production in the Dashboard. Google reviews the app, which usually takes a few days.

## Updating later

- **Game changes** (rules, features, styles): update the server with the install command. The Android app shows the change straight away.
- **App changes** (name, icon, colours): generate a new package in PWABuilder **with the same package ID and your saved signing key**, increase the version code (2, 3, …), and upload it as a new release.

## Moderating chat reports

Reports are saved on the server, one per line:

```bash
sudo docker exec wildstack cat /data/reports.jsonl
```

Each entry has the reported text, the names of the reporter and sender (plus usernames if signed in), the table code and the time. To ban an abusive account, delete it from `users.json` (stop the container first), or contact me to add an admin tool. Clear reviewed reports with `sudo docker exec wildstack sh -c ': > /data/reports.jsonl'`.

## Rules to keep in mind

- **Points are earned, never sold.** If you ever sell points or items for real money inside the Android app, Google requires Google Play Billing for that.
- Keep the privacy policy accurate if you add features that collect more data, such as analytics or email addresses.

---

### Suggested full description

> **Wildstack** is a fast, friendly stockpile card game for 2–6 players.
>
> Race to empty your stockpile by building the four shared piles from 1 to 12. Wild cards can be any number, so use them to bridge the gap to your next stockpile card. Plan your discard piles, empty your hand to draw fresh cards, and watch out for what you set up for the next player!
>
> 🃏 **Play with friends**: create a table and share a 5-letter invite code or link. No sign-up needed.
> 🤖 **Play the computer**: 1–5 computer opponents on Easy, Normal or Hard, or mix them into games with friends.
> 🎓 **Learn in minutes**: an interactive tutorial walks you through your first game.
> ⚙️ **Your rules**: choose the number of wild cards, hand size, stockpile size and more, or keep playing after the first winner for 2nd and 3rd place.
> 💬 **Table chat**, avatars and a crown for the winner.
> ⭐ **Earn points** for every round and unlock new avatars, frames, decks, tables and music.
> 🎨 Beautiful 3D cards with seven deck styles and eight tables.
>
> No ads. No tracking. Just cards.
