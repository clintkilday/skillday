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
| `GAME_TIMEZONE` | When a new day (daily challenge, first win of the day) and a new week (weekly leaderboard, starting Monday) begin. An IANA time zone name, e.g. `Australia/Sydney` (the default), `Australia/Perth`, `Europe/London`. |

After editing `.env`, run `sudo docker compose up -d` in that folder.

## 5. Updating

Run `sudo wildstack-update` on the VM (added by the installer), or the same install command again. It downloads the latest code and rebuilds, and accounts are kept. Running games are interrupted, so update when nobody is playing.

Once this branch is merged into `main`, deploy from `main` instead:
```bash
curl -fsSL https://raw.githubusercontent.com/clintkilday/skillday/main/wildstack/deploy/install.sh | sudo BRANCH=main bash
```

**Check the update worked:** the version next to the Wildstack logo should match the newest entry in [CHANGELOG.md](CHANGELOG.md). Tap it to see the build code, which matches `git -C /opt/skillday log --oneline -1` on the VM. Or run `curl -s http://localhost:3000/version.json` on the VM.

## 6. Backups

Accounts and avatar photos live in the Docker volume `wildstack_wildstack-data`. A Proxmox backup of the VM (vzdump) covers it. To make a separate copy:

```bash
cd /opt/skillday/wildstack
# back up
sudo docker run --rm -v wildstack_wildstack-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/wildstack-data-$(date +%F).tar.gz -C /data .
# restore (stop the game first)
sudo docker compose stop
sudo docker run --rm -v wildstack_wildstack-data:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/wildstack-data-YYYY-MM-DD.tar.gz -C /data'
sudo docker compose start
```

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
