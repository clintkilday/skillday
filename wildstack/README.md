# Wildstack

A multiplayer browser card game for 2–6 players. Create a game, share the invite code or link, and race to empty your stockpile.

## Run it

```bash
cd wildstack
npm install
npm start          # http://localhost:3000  (set PORT to change)
npm test
```

Want it on phones? Players can install it from **/download**, which offers a browser install or a self-hosted APK. To publish on Google Play, see **[ANDROID.md](ANDROID.md)**.

To play with friends on other machines, deploy it with Docker. **[DEPLOY.md](DEPLOY.md)** has a one-command install for a Debian server behind Nginx Proxy Manager. Any host that runs Node 18+ or Docker and supports WebSockets will also work.

## Inviting players

1. Enter your name and click **Create a game**. You get a 5-character code (e.g. `K7QPM`).
2. Friends either type the code into **Join**, or open the invite link `https://<your-host>/join/K7QPM` (the **Copy invite link** button).
3. While everyone is in the waiting room, the host can change the rules on the **Game setup** panel (see below). Other players can see the settings but can't change them.
4. The host clicks **Start game** once 2–6 players are in.

Anyone can change the name other players see at any time, including mid-game. Use **Change name** in the waiting room or the ✏️ button in the top bar.

## Playing more rounds

When a round ends, everyone sees the results and is asked **Play another round?**

- **Yes, deal me in**: you stay at the table for the next round.
- **Quit**: you leave the table and go back to the home screen.

The next round starts automatically, with the same rules, once everyone still connected has answered and at least 2 players have said yes. A disconnected player doesn't hold up the others. The host can also click **Start now with ready players**. Anyone who hasn't answered yet watches that round and is asked again when it ends. New players can join with the invite code between rounds (but not during one), and they watch until the next round starts. The end-of-round screen also shows the round number and how many rounds each player has won. The host can still take everyone back to the waiting room with **Change setup** to adjust the rules.

## Game setup options

| Setting | Default | Range |
|---|---|---|
| Wild cards in the deck | 18 | 0–60 |
| Copies of each number (1–12) | 12 | 4–24 |
| Hand size | 5 | 3–10 |
| Stockpile size | auto (30, or 20 with 5–6 players) | 5–50 |
| Discard piles per player | 4 | 1–6 |
| Keep playing after a winner | off | on / off |
| 💣 Bomb cards | off | on / off |
| Number of bombs | 2 | 1–10 (when bombs are on) |
| Reuse bombs | on | on: used bombs are shuffled back into the draw pile; off: each bomb is used once and removed from play |

With **Keep playing after a winner** off, the game ends as soon as one player empties their stockpile. With it on, that player takes 1st place and drops out of the turn order, and everyone else keeps playing for 2nd, 3rd and so on. When only one player is left, they take last place and the game ends with a standings screen.

With **💣 Bomb cards** on, the chosen number of bombs (2 by default) are shuffled into the deck. Play a bomb (from your hand, stockpile or a discard pile) onto any build pile that has cards on it: the whole pile is shuffled back into the draw pile (and so is the bomb, unless **Reuse bombs** is off, in which case it's removed from play), and your turn carries on. Bombs can't go on empty piles, and you can discard them like any other card. A bomb on top of your stockpile counts as a stockpile play. Computer players use bombs too: to stop the next player when they're close to winning, or to restart a pile so they can reach their own stockpile card.

If nobody can play at all (with very few wilds, the cards everyone needs can end up buried in stockpiles), the discard piles are reshuffled into a new draw pile. If that happens four times in a row without a single card going onto a build pile, the game ends and the player with the fewest stockpile cards left wins (the rest are ranked the same way).

There are presets for Standard, Quick game (10-card stockpiles), Long game and Wild chaos (48 wilds, 7-card hands). If the deck is too small for the number of players and stockpile size, the setup panel says so and Start is disabled.

If you refresh or lose your connection, your browser reconnects you to your seat automatically. Seats are kept for the whole game.

## Computer players and tutorial

- **Play solo:** on the home screen, choose 1–5 computer opponents and a difficulty, then click **Play vs computer**. The game starts straight away.
- **Mixed games:** in the waiting room, the host can add computer players to a game with friends (**🤖 Add computer player**), change each one's difficulty, or remove them. Up to 6 players in total.
- **Difficulty:** Easy plays its stockpile card when it can, but otherwise plays fairly randomly. Normal plays steadily and sometimes uses a wild to reach its stockpile card. Hard always looks for wild bridges, plans with the cards under its discard piles, empties its hand to draw fresh cards, and avoids setting up the next player. In simulations of 600 games, Normal beats Easy about 99% of the time and Hard beats Normal about 70% of the time.
- Computer players pause briefly before each card so you can follow along, and they always join the next round.
- **Nudge and takeover:** in games with friends, if it's been someone's turn for 30 seconds the others can tap **👋 Nudge** (a sound, vibration and flashing banner for that player). After 3 unanswered nudges, or 30 seconds offline, a computer player takes over their seat (**🤖 auto**) until they tap **Take back control** or reconnect. Rounds played partly by the computer earn no XP. Timings can be changed with `NUDGE_AFTER_MS`, `NUDGE_COOLDOWN_MS`, `NUDGE_LIMIT`, `NUDGE_GRACE_MS` and `OFFLINE_GRACE_MS`.
- **Learn to play:** a guided first game against an Easy computer player. A coach explains the stockpile, build piles, wild cards and discard piles, highlighting exactly what to click at each step, and then you finish the game on your own.

If no one can play and there's nothing left to draw, all discard piles are shuffled into a new draw pile so the game never gets stuck.

## Sound, music, chat and celebrations

- **Sound effects** for shuffling, placing and discarding cards, completed piles, your turn, chat messages and buying items. Toggle them with 🔊 in the header. Every sound is generated in the browser with the Web Audio API, so there are no audio files.
- **Background music** is off by default. Turn it on in **🎨 Style → Music**. Chill is free, and Arcade, Jazz club and Zen garden can be unlocked in the shop.
- **Chat:** the 💬 button (bottom-left) opens the table chat. It works in the waiting room and during games, and shows an unread count. Messages also pop up briefly over the sender's seat. Messages are plain text, up to 200 characters, and limited to 5 every 10 seconds per player. The last 50 messages are kept while the table exists and are never saved to disk. Computer players say "gg" at the end of a round.
- **Spectating and rejoining:** people who join with the code while a round is being played watch it, then get asked to play the next round. Leaving mid-round keeps your seat (a computer player plays for you) and the home screen shows a **▶ Resume** card; seats of players who don't come back are freed when the next round starts.
- **Resuming after closing the app:** if you close the app (or the browser tab) during a game and open it again, the home screen asks the server whether your seat is still in a live game (`/api/resume`, which needs the private seat token saved on your device) and, if it is, shows a **▶ Resume** card with the game code, who's playing and whether it's your turn. Tap it to take your seat back; ✕ forgets the game on this device. When you come back to the app after it's been in the background, it reconnects straight away (checking a quiet connection with a ping first) instead of waiting for the old connection to time out. The table closes once every person has left.
- **Who can chat:** only signed-in players (and computer players) can send messages. Guests can read the chat and mute or report messages, and see a Sign in button instead of the message box.
- **Emoji and GIFs in chat:** the 😊 button opens an emoji picker. The **GIF** button searches GIPHY (shown only when `GIPHY_API_KEY` is set in `.env`, see DEPLOY.md). GIF searches go through the server, results are limited to G-rated GIFs by default (`GIF_RATING`), and players can only send GIFs from those search results. GIF messages can be muted and reported like any other message.
- **Game log** sits behind the 📜 button in the header.
- **Winning** plays a fanfare and shows a crown over the winner's avatar, with twinkling stars and confetti.

## Leaderboard and admin dashboard

- **🏆 Leaderboard** (home screen): signed-in players ranked by wins, win rate (5+ rounds) or best streak. Players can switch off "Show me on the leaderboard" in their profile.
- **Names:** guests type any name. Signed-in players are shown by their **username**, or, if they choose *My first name (if everyone is signed in)* in their profile, by their **first name** at tables where every other person is signed in too. First names are optional (asked for at sign-up, editable in the profile), visible to the admin, and never shown on the leaderboard.
- **🛠 Admin dashboard** at `/admin`: set `ADMIN_USERNAMES=yourusername` in the server's `.env`, run `sudo docker compose up -d`, sign in with that account, and open **Profile → Admin dashboard**. It shows every registered account (username, first name, joined, last seen, rounds, wins, level), who's online right now (including guests), and chat reports, and lets you clear reports, delete accounts and download a CSV. Guests aren't stored, so they only appear while they're online.

## Gameplay settings

Open **⚙️ Settings** (in the header, or the ☰ menu on phones). Quick play and drag and drop are off by default; zoom is on. Settings are saved on each device:

- **⚡ Quick play:** tapping a card that fits a build pile plays it straight away. Wilds still ask which pile when more than one would work, and cards that don't fit are simply picked up so you can discard them.
- **✋ Drag and drop:** drag a card onto a glowing pile instead of tapping card then pile. Works with a mouse or a finger; tapping still works too.
- **🔍 Zoom cards:** the selected card (and, with a mouse, the card you point at) gets bigger so it's easier to read.
- **🎨 Colour-blind friendly** (off): every numbered card, in every deck including the picture decks, gets a high-contrast shape badge for its colour group (◆ 1–4, ● 5–8, ▲ 9–12), and numbers get a darker outline, so nothing depends on telling colours apart.
- **🔎 Large cards** (off): bigger cards and numbers everywhere at the table, sized so a phone still fits the draw pile and all four build piles on one row.

## What's new popup

After you update the server, players see a **✨ What's new** popup the next time they open the game, listing every changelog entry since the version they last played (never shown to first-time visitors, and never in the middle of a game). Tapping the version number next to the logo shows it again. The text comes straight from `CHANGELOG.md`: each `- ` line under a `## x.y.z` heading is one bullet, and `**bold**`, `*italics*` and `` `code` `` are supported. Remember to bump the version in `package.json` and add a matching changelog entry with each update.

## Daily challenges, achievements and events

Signed-in players also get:

- **📅 A daily challenge**, the same for everyone each day (e.g. "Play 3 stockpile cards in one turn"), worth +75 XP. It's shown on the home screen.
- **🌅 First win of the day**: your first win each day earns double win XP.
- **🏅 Achievements**: 19 badges for milestones (first win, beating a Hard computer, hot streaks, winning without wilds, bombs, win streaks, rounds played, collecting every deck…), each with bonus XP. *Legendary* unlocks the Crown ring frame and *Champion* (5 wins in a row) the Champion ring. Pin a badge in your profile to show it next to your name at the table and on the leaderboard.
- **🗓️ This week** leaderboard (resets every Monday), and a **👑 Player of the Week**: whoever won the most rounds last week gets a crown next to their name for the week.
- **Seasonal events**: finish a round while an event is on to keep its items for good: 🎄 Festive season (1 Dec – 6 Jan: Snowfall ring, Festive table), 💘 Valentine's (7–21 Feb: Hearts ring), 🎃 Halloween (15 Oct – 5 Nov: Pumpkin ring, Haunted table). Events are listed in `server/progress.js`, easy to add to.
- Players also see each other's **level** next to their names.

Days and weeks follow `GAME_TIMEZONE` in `.env` (default `Australia/Sydney`). Rounds a computer player had to finish for you don't count.

## Seasonal events

Finishing a round while an event is on unlocks its items for good. While an event is on, the main menu and logo are decorated (players can switch this off with **Seasonal decorations** in Settings, which only appears during an event). Dates are in the game's time zone, and events never overlap:

| Event | When | Decorations | Unlocks |
|---|---|---|---|
| ☀️ Summer holidays | 10 Jan – 2 Feb | rising bubbles, sunglasses on the logo | Sunshine ring, Beach table |
| 💘 Valentine's | 7 – 21 Feb | floating hearts, heart on the logo | Hearts ring |
| 🐣 Easter | Good Friday – the Monday after Easter Monday (moves every year) | spring blossom, bunny ears on the logo | Bunny ears, Spring meadow table |
| 🎃 Halloween | 15 Oct – 5 Nov | falling leaves and bats, pumpkin on the logo | Pumpkin ring, Haunted table |
| 🎂 Wildstack birthday week | 24 – 30 Nov | confetti, party hat on the logo; **double XP on every round** | Party hat, Birthday table |
| 🎄 Festive season | 1 Dec – 6 Jan | snow, Santa hat, fairy lights; a present after every round | Festive deck, Festive table, Santa hat, Snowfall ring |

## Festive season

From 1 December to 6 January (game time zone), Wildstack dresses up: snow falls on the main menu (not during play) and settles along the bottom, the logo wears a Santa hat, and fairy lights twinkle along the top bar. Players can switch this off with **🎄 Festive decorations** in Settings, which only appears during the season; motion is reduced for players who ask their device for less motion. Finishing a round during the season unlocks four items for good: the **Festive deck** (Scandi Christmas picture cards: stars, reindeer, felt ornaments, gingerbread, Dala horses, gnomes and more, with a folk-pattern wild, a Nordic knit back and a bauble bomb), the **Festive table** (with holly), the **Santa hat** avatar ring and the **Snowfall ring**.

**Presents:** during the festive season, signed-in players get a wrapped present after every round they finish (not the tutorial, and not rounds a computer player finished for them). Tap it to unwrap it for bonus XP. The server picks the tier at random when the round ends: a red **Small present** (60%, 20–35 XP), a green **Big present** (30%, 60–90 XP) or a glowing **Golden present** (10%, 150–220 XP). The XP is added when the present is opened. An unopened present waits on the home screen, and if it's still wrapped when the next round ends, its XP is added automatically so it's never lost.

## Turn-based games

Play over hours or days. Start one with **⏳** next to a friend in the Friends screen (it opens a turn-based table and invites them), or switch on **⏳ Turn-based** in any waiting room and invite people as usual. Everyone needs to be signed in. The host picks 12, 24 or 48 hours per turn and starts when everyone's there.

Take your turn whenever suits, then tap **🏠 Your games** to go back to the home screen without giving up your seat. Each player's turns show under **⏳ Your turn-based games** on the home screen (your turn first, with the time left), and you get a notification when it's your turn, a reminder 4 hours before time runs out, and the result at the end. If time runs out, a computer player takes that one turn; miss 3 turns in a row and it keeps your seat (you can still come back and take over, but that round earns no XP). Your seat follows your account, so you can carry on from any device. There's no nudging in turn-based games.

Turn-based games are saved in `turn-games.json` in the data folder (so they survive restarts and updates, and are in the backups). A player can be in 10 at once. Waiting rooms and finished games are cleared after 3 quiet days, games in play after 14.

## Teams (2v2)

Turn on **🤝 Teams (2v2)** under 🏆 Winning in the game setup (it needs exactly 4 players; computer players can fill seats). Players are split into 🔵 Blue and 🟠 Orange automatically, and the host taps a player's team badge to move them (someone swaps back so it stays two v two). Partners sit opposite, so turns alternate between the teams.

On your turn you can also play from your **partner's stockpile and discard piles** (shown first, with a 🤝 Partner tag and glowing cards). Hands stay private, and you only discard your own cards. Stockpiles are 20 cards each by default. A team wins when **both** partners' stockpiles are empty; whoever runs out first keeps playing to help. Both winners get the win, the XP for it (your opponents are the other team) and the round on the scoreboard. Computer players play as good partners too: they play your stockpile card when they can and use your discards. If a game gets stuck, the team with fewer stockpile cards left wins.

## Safety: name filter and blocking

**Names.** Usernames, first names and the names people use at a table (guests included) are checked against a list of offensive words. The check sees through common disguises (`sh1t`, `F.U.C.K`, `biiitch`), but short words only count on their own so ordinary names like Scunthorpe, Dickens or Cassandra are fine. Add extra words with `BLOCKED_NAME_WORDS` in `.env` (comma-separated).

**Blocking.** Signed-in players can block another signed-in player from the chat message menu (⋯ → ⛔ Block) or the Friends screen (⛔). Blocking ends any friendship and pending requests, and from then on, in both directions: no chat messages or reactions are delivered, game invites and friend requests are refused (the other person just sees "isn't taking invites/requests"), they disappear from Recent players, and Find a game never seats them at the same table. Blocked players are listed in the profile with **Unblock**. Guests can't be blocked, but anyone can mute them in chat.

## Quick match

**🌍 Find a game** on the home screen seats you at a public table that's waiting for players (the fullest one first), or opens a new public table if there isn't one. The button shows how many people are waiting. Public tables start by themselves 30 seconds after a second person sits down, so strangers aren't stuck waiting for someone to press Start; the host can start sooner, or add computer players and start straight away. Hosts can make any table public or private with the **🌍 Public table** switch in the waiting room. Games in progress aren't joined by Find a game. Chat is still for signed-in players only.

## Round recap

When a round ends, everyone sees a **📊 Round recap**: each player's stockpile progress, cards played, best turn, piles taken to 12, wilds and bombs, plus up to three highlights (biggest turn, closest call, biggest bomb, piles finished, or a win without wilds) and how long the round took. **📤 Share** turns it into a picture (names and emoji avatars only, never photos) to send through the phone's share sheet, or downloads it on computers.

## Quick reactions

During a game, the **😀** button above the chat button opens eight one-tap reactions (👏 😂 😮 😱 🔥 😤 🎉 👋). The emoji floats up from your avatar on everyone's screen; spectators' reactions show with their name. Guests can react too (it's a fixed set, so there's nothing to moderate), but it's rate-limited, and muting someone in chat hides their reactions as well.

## Notifications

Signed-in players can turn on notifications in their profile (**🔔 Notifications**), or from a one-time prompt on the home screen after their first round. They choose which kinds they want (saved on their account for all their devices):
- **Game invites** (on by default): also reaches friends who are offline, so inviting them works even when the app is closed.
- **Friend requests** (on).
- **It's your turn** (on): sent 5 seconds into your turn if the game isn't on your screen, at most every 2 minutes.
- **A friend starts a game** (off): tap it to watch. At most once every 30 minutes per friend, and only if that friend allows watching.

Notifications only go out while Wildstack isn't on the player's screen, and tapping one opens the right place (the table, the invite, or the friend requests). They use standard web push, sent straight to the browser's push service, with no third-party account. They work on Android and desktop browsers, and on iPhone/iPad (iOS 16.4+) once Wildstack is added to the Home Screen. The server makes its key pair on first start (`vapid.json` in the data folder). Push services need a contact address: `CONTACT_EMAIL` (or `PUSH_SUBJECT`) if set, otherwise the site's own address.

## Friends

Signed-in players can add friends from **👥 Friends** (in the top bar, or the ☰ menu on phones). Send a request by username, or tap **➕** next to someone in your Recent players. They get a live notification and a red badge, and can accept or decline under **Requests**. If you both ask each other, you become friends straight away. Friends appear at the top of the home screen (online first) and of the waiting room's invite list, and you can invite them to your table even if you've never played together. Remove a friend with **✕** on the Friends tab. Anyone can stop new requests with **Friend requests** in their profile. Up to 100 friends each.

**Watching friends:** when a friend is playing a round, they appear under **🎮 Friends playing now** at the top of the home screen, and in the Friends screen, with a **👀 Watch** button. Watching joins their table as a spectator (the same as joining with the code mid-round), and you're asked whether to play when the round ends. Only friends see the button, it's hidden while you're at a table yourself or theirs is full, and anyone can turn it off with **Friends can watch** in their profile.

**Invites during a game:** if you're in the middle of a round, an invite shows as a small banner at the top instead of a pop-up, so play carries on. Tap **View** to see it, or **✕** to ignore it. If you leave it, the full invite pops up when the round ends (invites older than 10 minutes are dropped).

## Recent players and invites

Signed-in players who finish a round together appear in each other's **👥 Recent players** list (on the home screen, and in the waiting room as **Invite recent players**). It shows who's online or in a game. Tap **Invite** and, if they're online, they get a pop-up to join your table with one tap (from the home screen this starts a new table for you first). If they're offline, **Send link** opens the usual invite options. You can only invite friends or people you've finished a round with, at most 8 invites a minute, and anyone can turn invites off in their profile (**Game invites**). Guests aren't listed.

## Levels and unlocks

There's nothing to buy. Signed-in players earn XP at the end of every round they finish, and new things unlock automatically as they level up:

| | XP |
|---|---|
| Finishing a round | 30 |
| Winning against at least one person | +120 |
| Winning against only computer players | +45 (Easy), +75 (Normal), +120 (Hard), based on the toughest opponent |
| 2nd place (keep playing after a winner, 3+ players) | +40% of the win award |
| Finishing the tutorial game (once) | +75 |

Levels need 60, 150, 270, 420, 600… total XP (each level takes a little longer; level 15, where the last level unlocks are, is 3,570 XP, about 50 rounds). Rounds where a computer player had to take over your seat earn no XP.

| Level | Unlocks |
|---|---|
| 2 | Cat deck, Wizard avatar, Gold background, Party music |
| 3 | Arcade and 90s pop music, Ninja avatar, Sunset background, Kitchen bench table |
| 4 | Animal deck, Royal velvet table, Dance music |
| 5 | Dino avatar, Gold ring frame, 80s rock music, Dining table |
| 6 | Racing deck, Deep sea background, Rap beat music, Computer desk table |
| 7 | Jazz club music, Hero avatar, Car dashboard table |
| 8 | Scary deck, Aurora table |
| 9 | Vampire avatar, Neon ring frame, Techno music, Spaceship table |
| 10 | Meme deck, Rainbow background, Meme music, Meme table |
| 11 | Royal deck, Zen garden music |
| 12 | Astronaut avatar, Marble table |
| 13 | Candy deck, Flame ring frame |
| 14 | Galaxy background, Phoenix avatar |
| 15 | Galaxy deck, Rainbow ring frame, Royalty avatar |

Tap the **⭐ Lv** button in the header (or **🎁 Unlocks** in your profile) to see your progress and what's next. The original decks and tables stay free for everyone. Accounts from the old points shop keep everything they bought, and their points (plus what they spent) became XP. The unlock list is in `server/shop.js`, so it's easy to change.

## Accounts, avatars and stats

Anyone can play as a guest. Click your avatar (on the home screen or in the top bar) to build an avatar from an emoji and a background colour. For guests, it's saved in that browser only.

To keep your name, avatar and stats across devices, **create an account** with just a username and password. No email or other personal details are collected. Signed-in players can also upload a profile photo, which the browser shrinks to 128×128 before uploading. Their stats are saved at the end of every round they play to the finish: rounds played, wins, win rate, current and best win streak, cards played, and stockpile cards played.

Avatars appear in the waiting room, on each player's seat, in the end-of-round standings, and in the turn banner. The player whose turn it is has a glowing ring around their avatar.

### How account data is stored

- Everything lives in `wildstack/data/` (change the location with the `DATA_DIR` environment variable). There's `users.json` for accounts and sessions, and `avatars/` for uploaded photos. Back this folder up if you deploy the game. It's git-ignored.
- Passwords are hashed with scrypt and a random per-user salt, and are never stored or logged in plain text. Session tokens are random, stored only as SHA-256 hashes, and expire after 30 days. Changing your password signs out your other devices.
- Sign-in and sign-up are limited to 10 attempts per minute per IP address. Uploaded photos must be JPEGs under 80 KB and are served with `nosniff`.
- When deployed, serve the game over **HTTPS** so passwords aren't sent in the clear. Render, Fly.io, Railway and Cloudflare tunnels all do this for you.

## Rules

- **Deck:** 12 copies of each number 1–12 plus 18 ★ wild cards (162 cards).
- **Stockpile:** each player gets 30 cards (20 with 5–6 players). Only the top card is face up. **Empty yours first to win.**
- **Build piles:** four shared piles, built up in order from 1 to 12. A wild counts as whatever number comes next. A pile that reaches 12 is cleared, and those cards are reshuffled into the draw pile when it runs out.
- **Your turn:** draw up to 5 cards. Play cards onto build piles from your hand, the top of your stockpile, or the top of any of your four discard piles. If you empty your hand mid-turn, draw 5 more.
- **End of turn:** put one card from your hand onto one of your discard piles.

Controls: click a card to pick it up (valid targets glow), then click where it goes. Press Esc to cancel.

## Styles

Click **🎨 Style** (top right) to change how the game looks. Your choice is saved in your browser, and each player can pick their own.

- **Decks:** Classic, Neon, Vintage, Pastel
- **Tables:** Emerald felt, Walnut, Midnight, Crimson felt, Ocean

Themes are just CSS custom properties keyed on `data-deck` / `data-table` in `public/style.css`. To add one, copy an existing block, then add it to the `DECKS` or `TABLES` list in `public/client.js`.

## Layout

```
server/game.js    rules engine (pure functions, unit-tested)
server/index.js   HTTP static server + WebSocket rooms/invite codes
server/store.js   account storage (users.json + avatars/), password hashing, sessions, stats
server/accounts.js  /api/* endpoints: register, login, logout, profile, avatar upload, password
server/bot.js     computer player strategy (easy / normal / hard)
server/tutorial.js  scripted opening deal for tutorial mode
server/shop.js    unlock list, XP rules and levels
server/progress.js  daily challenges, achievements, weekly stats, seasonal events
server/gifs.js    GIF search for chat (GIPHY), rating filter and allowed-GIF list
public/decks/     card images for picture decks (one 300x425 .webp per card: 1-12, wild, back)
public/audio.js   synthesised sound effects and music (Web Audio API)
public/           browser client (vanilla HTML/CSS/JS, no build step)
test/             node:test unit + end-to-end WebSocket tests
```

The server holds all game state and checks every move. Each client only gets its own hand, plus what is visible to everyone at the table.

Games are kept in memory, so restarting the server ends all games. Rooms left idle for 2 hours are removed.
