# Deploying Wildstack (Proxmox VM + Docker + Nginx Proxy Manager)

```
Players ──HTTPS──▶ Nginx Proxy Manager ──HTTP──▶ Debian VM :3000 ──▶ wildstack container
                     (TLS certificate)              (Docker)         └─ volume: accounts + avatars
```

## 1. Create the VM

A small VM is plenty: **Debian 12 or 13, 1 vCPU, 1 GB RAM, 8 GB disk**.

- Give it a fixed LAN address, either with a DHCP reservation on your router or a static IP in Debian. Nginx Proxy Manager will forward to this address.
- Install `curl` and `sudo` if the minimal install left them out: `apt install -y curl sudo` (as root).

## 2. Install and start Wildstack

SSH into the VM and run this command:

```bash
curl -fsSL https://raw.githubusercontent.com/clintkilday/skillday/ccr-dc9d88c3-e827fn/wildstack/deploy/install.sh | sudo bash
```

It:
1. installs Docker Engine and the Compose plugin from Docker's official Debian repository (skipped if already installed)
2. downloads the code to `/opt/skillday`
3. builds and starts the `wildstack` container, which restarts automatically after reboots
4. waits until the game answers, then prints the address and the Nginx Proxy Manager settings to use

Optional: if you'd rather read the script before running it:
```bash
curl -fsSLO https://raw.githubusercontent.com/clintkilday/skillday/ccr-dc9d88c3-e827fn/wildstack/deploy/install.sh
less install.sh
sudo bash install.sh
```

**Check it works:** open `http://<vm-ip>:3000` from a computer on your LAN.

To use a different port than 3000: `curl ... | sudo WILDSTACK_PORT=8085 bash`.

## 3. Add it to Nginx Proxy Manager

**Hosts → Proxy Hosts → Add Proxy Host**

| Tab | Setting | Value |
|---|---|---|
| Details | Domain Names | `wildstack.yourdomain.com` (or whatever you like) |
| | Scheme | `http` |
| | Forward Hostname / IP | the VM's LAN IP |
| | Forward Port | `3000` |
| | **Websockets Support** | **ON** (required, or the game can't connect) |
| | Block Common Exploits | ON |
| SSL | SSL Certificate | Request a new SSL Certificate (Let's Encrypt) |
| | Force SSL | ON |
| | HTTP/2 Support | ON |

DNS: add an `A` record (or a `CNAME` to your existing dynamic DNS name) for that domain, pointing to your home's public IP. Use the same setup as your other self-hosted apps, so ports 80 and 443 already reach Nginx Proxy Manager.

Then open `https://wildstack.yourdomain.com`, create a game and send the invite link to a friend.

## 4. Recommended: only let Nginx Proxy Manager reach port 3000

The container trusts the `X-Forwarded-For` header from the proxy (`TRUST_PROXY=1`) so that sign-in rate limiting sees real player IPs. Anything that connects straight to port 3000 could fake that header, so limit port 3000 to your proxy. Either:

- **Proxmox firewall** (Datacenter/VM → Firewall): allow TCP 3000 only from the Nginx Proxy Manager host's IP, plus SSH from your admin machine.
- Or, if NPM runs **on this same VM**, publish the port only on localhost. Set `WILDSTACK_PORT=127.0.0.1:3000` in `/opt/skillday/wildstack/.env`, use `127.0.0.1` or the docker host as the forward host, and run `docker compose up -d`.

**If your domain is proxied through Cloudflare (orange cloud):** every visitor arrives from a Cloudflare IP. The game still works, but rate limiting groups visitors by Cloudflare edge. That's harmless, but you can enable NPM's real-IP handling for Cloudflare if you prefer.

## Optional settings (`/opt/skillday/wildstack/.env`)

| Setting | Purpose |
|---|---|
| `WILDSTACK_PORT` | Host port NPM forwards to (default 3000) |
| `CONTACT_EMAIL` | Contact shown on `/privacy` and `/delete-account` (needed for Google Play) |
| `ANDROID_PACKAGE`, `ANDROID_SHA256` | Android app verification. See [ANDROID.md](ANDROID.md) |
| `ADMIN_USERNAMES` | Accounts that can open the admin dashboard at `/admin`, e.g. `ADMIN_USERNAMES=clint` (comma-separated) |
| `GIPHY_API_KEY` | Turns on the **GIF** button in chat. Get a free key: sign up at developers.giphy.com → Create an App → API → copy the key. Leave empty to hide GIFs. |
| `GIF_RATING` | Strictest GIF rating allowed: `g` (default, family friendly), `pg` or `pg-13` |
| `PUSH_SUBJECT` | Contact address that push notification services see, e.g. `mailto:you@example.com`. Defaults to `CONTACT_EMAIL`, then to the site's own `https://` address. |
| `ALERT_WEBHOOK_URL` | Where to send alerts about server errors and restarts (Discord or Slack webhook, or an ntfy topic URL). See Backups, health checks and alerts below. |
| `BACKUP_KEEP` | How many daily copies of the account data the game keeps in the data volume (default 14) |
| `BLOCKED_NAME_WORDS` | Extra words to refuse in player names, comma-separated (on top of the built-in list) |
| `GAME_TIMEZONE` | When a new day (daily challenge, first win of the day) and a new week (weekly leaderboard, starting Monday) begin. An IANA time zone name, e.g. `Australia/Sydney` (the default), `Australia/Perth`, `Europe/London`. |

After editing `.env`, run `sudo docker compose up -d` in that folder.

## 5. Updating

Run `sudo wildstack-update` on the VM (added by the installer), or the same install command again. It downloads the latest code and rebuilds, and accounts are kept. Running games are interrupted, so update when nobody is playing.

Once this branch is merged into `main`, deploy from `main` instead:
```bash
curl -fsSL https://raw.githubusercontent.com/clintkilday/skillday/main/wildstack/deploy/install.sh | sudo BRANCH=main bash
```

**Check the update worked:** the version next to the Wildstack logo should match the newest entry in [CHANGELOG.md](CHANGELOG.md). Tap it to see the build code, which matches `git -C /opt/skillday log --oneline -1` on the VM. Or run `curl -s http://localhost:3000/version.json` on the VM.

## 6. Backups, health checks and alerts

The installer sets all of this up (run `sudo wildstack-update` once to get it on an existing VM).

**Backups.** Accounts and avatar photos live in the Docker volume `wildstack_wildstack-data`. There are three layers:
- **Nightly copy on the VM:** at 3:17am `wildstack-backup` saves the whole data folder to `/var/backups/wildstack/` and keeps the newest 14. It also runs before every `wildstack-update`, labelled `pre-update`. Log: `/var/log/wildstack-backup.log`.
- **Daily copy inside the game:** the server keeps a gzipped copy of the account file in `backups/` in the data volume (newest 14, or `BACKUP_KEEP`). The admin dashboard shows when the last one was made.
- **Proxmox:** a backup of the VM (vzdump) covers everything, and protects against losing the VM's disk, which the other two don't.

```bash
sudo wildstack-backup                 # make a backup now
sudo wildstack-restore                # list backups
sudo wildstack-restore /var/backups/wildstack/wildstack-2026-12-01_0317.tar.gz
```
A restore asks you to type `yes`, saves the current data first (labelled `before-restore`), then restarts the game.

**Health check.** Every 5 minutes `wildstack-watchdog` checks the game is answering. After two failed checks in a row it restarts the game. It stays quiet while an update is running.

**Alerts (optional).** Add `ALERT_WEBHOOK_URL` to `.env` and run `sudo docker compose up -d`. You'll get a message when the server hits an error (at most one every 10 minutes), and when the watchdog has to restart it (and again when it's back). It accepts:
- a **Discord** channel webhook (Channel settings → Integrations → Webhooks → New → Copy URL),
- a **Slack** incoming webhook, or
- an **ntfy** topic such as `https://ntfy.sh/wildstack-<something-random>`, for free phone notifications through the ntfy app.

The admin dashboard's **🩺 Server health** panel shows uptime, the last backup, and errors from the last 24 hours.

## Useful commands

```bash
cd /opt/skillday/wildstack
sudo docker compose ps          # status (should say "healthy")
sudo docker compose logs -f     # live logs
sudo docker compose restart     # restart
sudo docker compose down        # stop (data is kept)
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| Page loads but "Create a game" does nothing / keeps reconnecting | Turn on **Websockets Support** in the NPM proxy host. |
| NPM shows 502 Bad Gateway | Check the forward IP/port, check `docker compose ps` on the VM, and make sure the VM firewall allows NPM to reach port 3000. |
| Let's Encrypt certificate request fails | DNS must point to your public IP and port 80 must reach NPM. |
| Everyone got signed out after an update | They shouldn't be. Make sure you didn't run `docker compose down -v` (the `-v` deletes the data volume). |
