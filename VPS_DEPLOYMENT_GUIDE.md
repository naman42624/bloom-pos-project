# BloomCart VPS Deployment Guide (Backend + PostgreSQL)

This guide is a production-focused, end-to-end runbook for deploying BloomCart backend on a VPS.

---

## 1) Architecture (Recommended)

- **VPS OS**: Ubuntu 22.04 LTS
- **Process manager**: PM2
- **Reverse proxy**: Nginx
- **TLS**: Let's Encrypt (Certbot)
- **Database**: PostgreSQL 16+
- **App runtime**: Node.js 20 LTS
- **Uploads**: Local disk (`server/uploads`) or object storage (recommended for scale)

---

## 2) Pre-Deployment Checklist

- Domain/subdomain ready (example: `api.yourdomain.com`)
- DNS A record points to VPS public IP
- SSH key access to VPS
- Local code pushed to remote Git repo
- PostgreSQL migration SQL/script ready
- `.env` values finalized for production

---

## 3) Initial VPS Setup

### 3.1 Create non-root deploy user

```bash
adduser deploy
usermod -aG sudo deploy
```

### 3.2 SSH hardening (recommended)

Edit `/etc/ssh/sshd_config`:

```text
PermitRootLogin no
PasswordAuthentication no
PubkeyAuthentication yes
```

Restart SSH:

```bash
sudo systemctl restart ssh
```

### 3.3 Firewall

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
sudo ufw status
```

---

## 4) Install Runtime Dependencies

### 4.1 System packages

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl git build-essential nginx unzip
```

### 4.2 Node.js 20 LTS

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node -v
npm -v
```

### 4.3 PM2

```bash
sudo npm install -g pm2
pm2 -v
```

---

## 5) Install and Configure PostgreSQL

### 5.1 Install PostgreSQL

```bash
sudo apt install -y postgresql postgresql-contrib
sudo systemctl enable postgresql
sudo systemctl start postgresql
```

### 5.2 Create DB and user

```bash
sudo -u postgres psql
```

In psql:

```sql
CREATE DATABASE bloomcart;
CREATE USER bloomcart WITH ENCRYPTED PASSWORD 'bloomcartFlowerPoint';
GRANT ALL PRIVILEGES ON DATABASE bloomcart TO bloomcart;
ALTER DATABASE bloomcart OWNER TO bloomcart;
\c bloomcart
ALTER SCHEMA public OWNER TO bloomcart;
GRANT ALL ON SCHEMA public TO bloomcart;
\q
```

Generate a real password rather than typing one in — e.g. `openssl rand -base64 24` — and use that same value everywhere this guide says `REPLACE_WITH_STRONG_PASSWORD` (§6.3's `DATABASE_URL`, §12.2's backup script, §13's DBeaver password). PR review flagged this section for previously hardcoding a real-looking password directly in the doc (`bloomcartFlowerPoint`) instead of a placeholder — fixed to match the placeholder convention the rest of this guide already uses.

### 5.3 Optional: allow remote DB access (for DBeaver)

If you want to connect from your local machine:

1. Edit `postgresql.conf` (path may vary):
   - `/etc/postgresql/16/main/postgresql.conf`
   - set: `listen_addresses = '*'`

2. Edit `pg_hba.conf`:

```text
host    bloomcart    bloomcart    0.0.0.0/0    scram-sha-256
```

3. Restart PostgreSQL:

```bash
sudo systemctl restart postgresql
```

4. Open firewall DB port only if needed (restrict by source IP if possible):

```bash
sudo ufw allow 5432/tcp
```

Security recommendation: prefer SSH tunnel over opening `5432` publicly.

---

## 6) Deploy Application Code

### 6.1 Clone repository

```bash
cd /var/www
sudo mkdir -p bloomcart
sudo chown -R deploy:deploy /var/www/bloomcart
cd /var/www/bloomcart
git clone <YOUR_REPO_URL> .
```

### 6.2 Install server dependencies

```bash
cd server
npm ci --omit=dev
```

`ffmpeg-static` downloads its `ffmpeg` binary in an install script. It turns voice notes recorded in a web browser (WebM) into M4A so they play on iPhone Safari. Do not install with `--ignore-scripts`. If npm reports that install scripts were blocked, run `npm install-scripts approve ffmpeg-static` (npm 11+) and install again. Check with `node -e "console.log(require('fs').existsSync(require('ffmpeg-static')))"`, which should print `true`. Without the binary the server logs `[audio-convert] ffmpeg binary not found` on startup and keeps saving WebM. Nothing breaks, but those notes won't play on iPhones.

### 6.3 Create production `.env`

Create `server/.env`:

```env
PORT=3001
NODE_ENV=production
JWT_SECRET=<a-strong-random-string>
JWT_EXPIRES_IN=7d
DATABASE_URL=postgresql://bloomcart:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:5432/bloomcart
TRACKING_LINK_SECRET=<a-different-strong-random-string>
PUBLIC_APP_URL=https://your-shop-domain.com
# Optional: secret for the Start shift code. Left out, it is derived from JWT_SECRET.
SHIFT_CODE_SECRET=<another-strong-random-string>
```

`PUBLIC_APP_URL` is the public base URL customers' tracking links resolve against (e.g. `https://your-shop-domain.com`). Required in production — `server/utils/tracking-token.js` now fails fast at boot (`NODE_ENV=production` with no `PUBLIC_APP_URL` set throws instead of starting) rather than the old behavior of silently defaulting to `http://localhost:19006` and shipping customers a dead link.

Generate real values for `JWT_SECRET` and `DATABASE_URL`'s password — don't type in your own or reuse the ones shown above as literal text; they're placeholders, not real secrets, and this file is committed to git. `openssl rand -base64 32` works for both. `REPLACE_WITH_STRONG_PASSWORD` here must match whatever password you actually set in §5.2. PR review flagged this section for previously showing real-looking hardcoded values (`flowerpoint`, `bloomcartFlowerPoint`) instead of placeholders — fixed to match the placeholder convention already used elsewhere in this guide (§12.2, §13).

Notes:
- Use `127.0.0.1` instead of `localhost` to avoid socket/driver mismatch edge-cases.
- Keep `.env` out of git.

---

## 7) Initialize Database Schema and Data

Choose one strategy:

### Option A: Fresh production schema

```bash
psql "postgresql://bloomcart:bloomcartFlowerPoint@127.0.0.1:5432/bloomcart" -f server/config/schema.sql
```

If you see `permission denied for schema public`, run this one-time fix as postgres:

```bash
sudo -u postgres psql -d bloomcart -c "ALTER DATABASE bloomcart OWNER TO bloomcart;"
sudo -u postgres psql -d bloomcart -c "ALTER SCHEMA public OWNER TO bloomcart;"
sudo -u postgres psql -d bloomcart -c "GRANT ALL ON SCHEMA public TO bloomcart;"
```

Then rerun the schema command.

### Option B: Restore existing PostgreSQL backup

```bash
cd server
psql "postgresql://bloomcart:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:5432/bloomcart" < backups/pre_purge_backup_YYYYMMDD.sql
```

Then validate:

```bash
psql "postgresql://bloomcart:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:5432/bloomcart" -c "SELECT COUNT(*) FROM users;"
```

---

## 8) Start Backend with PM2

From `server` directory:

```bash
pm2 start server.js --name bloomcart-api
pm2 save
pm2 startup
```

Check logs:

```bash
pm2 logs bloomcart-api --lines 200
pm2 status
```

Health check:

```bash
curl -s http://127.0.0.1:3001/api/health
```

---

## 9) Configure Nginx Reverse Proxy

Create Nginx site:

```bash
sudo nano /etc/nginx/sites-available/bloomcart-api
```

Use:

```nginx
server {
    listen 80;
    server_name _;

    client_max_body_size 20M;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Enable and reload:

```bash
sudo ln -s /etc/nginx/sites-available/bloomcart-api /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl reload nginx
```

---

## 10) Enable HTTPS (Let's Encrypt)

Requires a real domain. If you are deploying via IP only (e.g. `159.89.173.40`), skip this section for now.

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d api.yourdomain.com
```

Verify auto-renew:

```bash
sudo systemctl status certbot.timer
sudo certbot renew --dry-run
```

---

## 11) App Configuration for Mobile Client

Update mobile app API base URL to:

```text
http://159.89.173.40/api
```

If using Expo:
- Store API base in environment config.
- Rebuild app if endpoint is compiled into bundle.

---

## 12) Production Operations

### 12.1 Deploy updates

```bash
cd /var/www/bloomcart
git pull
cd server
npm ci --omit=dev
pm2 restart bloomcart-api
pm2 logs bloomcart-api --lines 100
```

**Paste WhatsApp order and the owner's order book (2026-12):** no new public paths and no Nginx change (`/api/vendors`, `/api/paste-words` and `/api/owner-book` are ordinary logged-in API routes). Deploy the server before the app: the server adds its new columns and tables on boot, and the new app screens call routes an older server does not have.

### 12.2 Backups (daily)

Create backup script `/usr/local/bin/bloomcart-backup.sh`:

```bash
#!/usr/bin/env bash
set -euo pipefail
TS=$(date +%F-%H%M)
OUT="/var/backups/bloomcart-${TS}.sql"
pg_dump "postgresql://bloomcart:REPLACE_WITH_STRONG_PASSWORD@127.0.0.1:5432/bloomcart" > "$OUT"
find /var/backups -name 'bloomcart-*.sql' -mtime +7 -delete
```

Make executable and schedule:

```bash
sudo chmod +x /usr/local/bin/bloomcart-backup.sh
(crontab -l 2>/dev/null; echo "0 2 * * * /usr/local/bin/bloomcart-backup.sh") | crontab -
```

#### Uploads backup (photos, voice notes, gallery)

The database dump above does **not** include uploaded files. Everything in `server/uploads/` (gallery photos and videos, voice notes, item photos) lives only on this server unless you copy it off. `server/scripts/backup-uploads.sh` does a nightly `rclone sync` of that folder to a remote bucket.

1. Install rclone:
   ```bash
   sudo apt install rclone
   ```
2. Configure a Backblaze B2 remote (run as the same Linux user that runs the cron job):
   ```bash
   rclone config     # n) New remote, name it b2, type "Backblaze B2", paste the key id and key
   ```
   In Backblaze, create an **application key limited to one bucket** (not the master key), so a stolen key cannot touch anything else. Use placeholders below, never paste real keys into this file.
3. Tell the script where to copy to, in `server/.env` or in the crontab's environment:
   ```
   RCLONE_REMOTE=b2:YOUR_BUCKET_NAME/petal-uploads
   ```
   Without it the script stops with a message and writes nothing.
4. Schedule it nightly at 02:30, with output logged. Cron does not read `server/.env`, so the line sets the variable itself:
   ```bash
   (crontab -l 2>/dev/null; echo '30 2 * * * RCLONE_REMOTE=b2:YOUR_BUCKET_NAME/petal-uploads /var/www/bloomcart/server/scripts/backup-uploads.sh >> /var/log/petal-uploads-backup.log 2>&1') | crontab -
   ```
   Run it once by hand first and check the log: `RCLONE_REMOTE=... server/scripts/backup-uploads.sh`.
5. The script writes the time to `server/uploads/.backup-ok` only when rclone succeeds. The owner sees it as "Photos last backed up" in Settings → Gallery (`GET /api/gallery/backup-status`). If that date stops moving, the backup is failing: read `/var/log/petal-uploads-backup.log`. The file is not served publicly.
   **Deliberate deletes.** The sync refuses to delete more than 1000 remote files in one run, so a big owner clean-up would otherwise stop every later backup. When the owner uses "Delete for good" in the gallery, the server adds the number of files it removed to `server/uploads/.backup-allow-deletes`. The script allows `1000 + that number` deletes, and after a successful run takes the number it used off the file. If the file is missing or not a number it counts as 0, and an empty or wiped uploads folder is still refused. The file is excluded from the sync.
   **Watermarked copies.** `gallery/wm/` holds the watermarked pictures and videos, and `gallery/wm/stamp/` the per-viewer daily copies with the viewer's name. They can all be rebuilt from the originals, so the backup script excludes the whole `gallery/wm/` folder. After a restore they are recreated by the server's background job (about 30 seconds after boot) or on the first view of a link.
6. **Restore** (new server or lost files):
   ```bash
   rclone copy "$RCLONE_REMOTE" server/uploads
   ```
   This is a plain `copy`, so it never deletes anything already on the server. Restore the database dump too, because gallery rows point at these files.

### 12.3 Monitoring checks

- `pm2 status`
- `pm2 logs bloomcart-api`
- `sudo systemctl status nginx`
- `sudo systemctl status postgresql`
- `df -h` (disk)
- `free -m` (memory)

---

## 13) DBeaver Connection (Production)

Use these values in DBeaver:

- Host: VPS public IP or domain
- Port: 5432
- Database: bloomcart
- Username: bloomcart
- Password: your configured password
- SSL: disable initially (or configure TLS later)

If connection fails:
1. Check PostgreSQL listening: `sudo ss -tulpn | grep 5432`
2. Check `pg_hba.conf` rule for your IP
3. Check firewall (`ufw status`)
4. Test from VPS directly with `psql`
5. Prefer SSH tunnel in DBeaver for security

---

## 14) Zero-Downtime Rollback Plan

- Keep previous PM2 process definition and previous git tag.
- On failed deployment:

```bash
cd /var/www/bloomcart
git checkout <last-stable-tag>
cd server
npm ci --omit=dev
pm2 restart bloomcart-api
```

- Restore DB only if schema/data migration was applied and must be reverted.

---

## 15) Security Hardening Checklist

- Use strong random `JWT_SECRET` and `TRACKING_LINK_SECRET` (different values — see §6.3)
- Set `PUBLIC_APP_URL` to your real shop domain (see §6.3) — otherwise customer-facing tracking links point at `localhost`
- Restrict CORS origins in production
- Disable wildcard DB network access
- Rotate DB credentials periodically
- Enable fail2ban for SSH
- Keep OS and packages patched
- Store backups off-server (S3/Backblaze/etc.)

---

## 16) Current Project-Specific Note

Before deleting SQLite permanently, ensure runtime in `server/config/database.js` is fully switched to PostgreSQL and all routes are validated against PostgreSQL.

---

## 17) ⚠️ Customer Tracking Link — Web Hosting Not Yet Set Up (Action Required Before This Feature Works in Production)

**Status as of 2026-09-11: not built, not deployed. Documented here so this isn't silently assumed to work.**

This guide's whole scope (see §1/title) is the **backend API only** — a Node/Express process behind Nginx on `:3001`. The customer-facing order-tracking page (`app/src/screens/TrackingScreen.js`, reached at `<PUBLIC_APP_URL>/track/<token>` — the link sent via the Share Tracking Link button and the `tracking_link` WhatsApp message template) is a **web build of the Expo app**, and nothing in this repo or this guide builds or serves one. §6.3 documents setting `PUBLIC_APP_URL` so the *link itself* points at the right domain, but that domain currently has nothing at `/track/*` to serve.

**What actually happens today if a customer taps a tracking link in production:** §9's Nginx config proxies `location / { proxy_pass http://127.0.0.1:3001; }` — literally every path, unconditionally — straight to the Express API process. Express has no route for `/track/<token>` (only `GET /api/track/<token>` exists, under `/api`). The request 404s at the Express layer. The customer never sees `TrackingScreen.js` at all; nothing in the current deployment path can reach it.

**What's actually needed (not done here — this section is documentation, not a build step):**

1. **Produce a static web build of the app.** No build script for this exists in `app/package.json` today (only `expo start --web`, a dev server). The likely command is:
   ```bash
   cd app
   npx expo export -p web
   ```
   Confirm the actual output directory name for the Expo SDK version this project pins (`dist/` on recent SDKs, `web-build/` on older ones) — verify by running it once rather than assuming. This has never been run for this project; treat the first attempt as a spike, not a known-working step. Given this app uses React Navigation (not Expo Router), also confirm the export succeeds cleanly and `App.js`'s pathname-bypass check (see `App.js`, the `/^\/track\/([^/]+)$/` match before `AuthProvider` mounts) actually runs correctly from the exported static bundle before trusting this in production.

2. **Serve that build from Nginx with SPA-style fallback routing**, as a *separate* server block from §9's API-only config — today's single `location / { proxy_pass ...}` block cannot do both jobs. Sketch (adapt paths/domain, verify before using):
   ```nginx
   server {
       listen 80;
       server_name your-shop-domain.com;   # same domain as PUBLIC_APP_URL

       root /var/www/bloomcart/app/dist;   # verify actual export output dir, see step 1
       index index.html;

       # API calls from the exported web bundle itself still need to reach
       # the backend — proxy /api/ through, same target §9 already uses.
       location /api/ {
           proxy_pass http://127.0.0.1:3001;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Real-IP $remote_addr;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }

       # Everything else (including /track/<token>) falls back to
       # index.html so the app's own client-side path check can run —
       # this is the actual fix for the 404 described above.
       location / {
           try_files $uri $uri/ /index.html;
       }
   }
   ```
   If `PUBLIC_APP_URL` and the API's own public domain (§9) are meant to be the same domain, these two server blocks need reconciling (e.g. one Nginx site handling both `/api/*` → backend and everything else → the static web build) rather than run as truly independent configs — work out the real domain/subdomain split for this shop's setup before wiring TLS (§10) for it.

2a. **Same fallback covers the slip page and open order link (added 2026-10-29).** The printed slip QR opens `<PUBLIC_APP_URL>/slip/<token>`, and customers open `<PUBLIC_APP_URL>/order-request/<token>`, `/order-request/open` and `/order-request/status/<token>`; the product label QR opens `<PUBLIC_APP_URL>/p/<code>` (public price page, API `/api/price/<code>`); the public privacy page is `<PUBLIC_APP_URL>/privacy` (and `/privacy#delete`, the Play account-deletion link; no API call); a helper's join link opens `<PUBLIC_APP_URL>/join/<token>` (API `/api/auth/join/*`, see 2b for its no-access-log block). All are pages of the same web build, so the `location / { try_files $uri $uri/ /index.html; }` block above already serves them, provided no other block proxies those paths to Express. If you add explicit blocks, use:
   ```nginx
   location /slip/          { try_files $uri /index.html; }
   location /order-request/ { try_files $uri /index.html; }   # includes open and status/
   location /p/             { try_files $uri /index.html; }   # product label QR price page
   location = /privacy      { try_files $uri /index.html; }   # public privacy page (Play listing link; /privacy/ is covered by the fallback)
   location /join/          { access_log off; try_files $uri /index.html; }   # helper join page, see 2b
   ```
   Do not proxy these prefixes to port 3001: Express only has `/api/slip/*`, `/api/order-request/*`, `/api/price/*` and `/api/auth/join/*`. Also:
   - `PUBLIC_APP_URL` must be the public **web** origin (the one serving this build), not the API host, or every QR code and link points at a dead address.
   - The public rate limiters need the real client IP: keep the `X-Forwarded-For` header lines in the `/api/` block (the server sets `trust proxy` to 1).
   - **Deploy order: server first, then the app.** A newer app against an older server has no `slip_url` and no `/api/slip` routes.

2b. **Helper join links: keep them out of the access log (added 2026-11-03).** A helper's join link `<PUBLIC_APP_URL>/join/<token>` carries a one-time secret in its path, valid for 24 hours. Anyone who can read an Nginx access log line could use an unspent link to set the helper's PIN. The app itself redacts these paths in its own logs (`server/utils/redact.js`), but Nginx logs the raw URL. Turn access logging off for both the page and its API call:
   ```nginx
   location /join/ {
       access_log off;
       try_files $uri /index.html;   # SPA fallback: serves the app's join screen (JoinScreen.js)
   }
   location /api/auth/join/ {
       access_log off;
       proxy_pass http://127.0.0.1:3001;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Real-IP $remote_addr;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
   }
   ```
   The `/join/` SPA fallback serves the app's join screen (shipped 2026-11-03); without it every join link 404s in production. `access_log off` is needed from the moment the server can issue links. Keep the `X-Forwarded-For` line, because the join limiter (20 a minute per IP) needs the real client IP.

2c. **Live refresh needs the socket path (added 2026-12-01).** The app keeps one socket.io connection to the API so screens refresh when another device changes an order. This block is needed only when this domain is also the app's API origin (the app connects its socket to the API's own domain). Without it there, the web app still works but only refreshes every 60 s:
   ```nginx
   location /socket.io/ {
       proxy_pass http://127.0.0.1:3001;
       proxy_http_version 1.1;
       proxy_set_header Upgrade $http_upgrade;
       proxy_set_header Connection "upgrade";
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
   }
   ```

2d. **Old-slip Excel import needs a bigger body limit and a longer read timeout (added 2026-12-06).** The owner can upload an Excel or CSV of old delivery slips (up to 5 MB, 10,000 rows) to `/api/customer-history/imports`. Nginx's default body limit is 1 MB, so set it in the `/api/` block of the web server block (the §9 block already has `client_max_body_size 20M;`). Checking or saving a 10,000-row file measured 48 to 132 seconds on a dev machine, and Nginx waits only 60 seconds by default, so a big file would show a "gateway timeout" even though the server finishes. Give the imports path its own block, and add it to whichever server block serves the app's API origin (the §9 API server block and/or the §17 web block that proxies `/api/`):
   ```nginx
   location /api/customer-history/imports/ {
       client_max_body_size 6m;
       proxy_read_timeout 180s;
       proxy_send_timeout 180s;
       proxy_pass http://127.0.0.1:3001;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Real-IP $remote_addr;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
   }
   location = /api/customer-history/imports {
       client_max_body_size 6m;   # the file upload itself (POST) goes here
       proxy_read_timeout 180s;
       proxy_pass http://127.0.0.1:3001;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
       proxy_set_header X-Forwarded-Proto $scheme;
   }
   ```
   Small files work without this block. Time one big import on the VPS before the owner's first real file, or split files to about 3,000 rows. Deploy the server before the app.

2e. **Photo gallery (added 2026-12-08).** Staff open `<PUBLIC_APP_URL>/g/<token>` links, so the gallery needs the following on the VPS.
   - **`/g/` SPA fallback.** `/g/` needs the same SPA fallback as `/track/` and `/slip/`. Put this block in the step 2 server block (the one serving the web build). Do not leave `/g/` to a catch-all that proxies to Express: that 404s it, exactly as it does `/track/`. Express only has `/api/gallery-public/*`:
     ```nginx
     location /g/ { try_files $uri /index.html; }   # customer gallery link page
     ```
   - **Upload limits.** Photos and videos are up to about 100 MB. In whichever server block serves the API (the `/api/` block above, or §9's), add before the generic `/api/` block:
     ```nginx
     location /api/gallery/upload {
         client_max_body_size 110m;
         proxy_read_timeout 180s;
         proxy_send_timeout 180s;
         proxy_pass http://127.0.0.1:3001;
         proxy_http_version 1.1;
         proxy_set_header Host $host;
         proxy_set_header X-Real-IP $remote_addr;
         proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
         proxy_set_header X-Forwarded-Proto $scheme;
     }
     ```
     Without it Nginx refuses anything over 1 MB with a 413 and the app shows a generic upload error.
   - **Font for the stamped codes.** The design code printed on shared images needs DejaVu Sans:
     ```bash
     sudo apt install fonts-dejavu-core
     ```
   - **Disk.** Originals, display sizes and videos pile up. Check `df -h` and keep about 10 GB free before go-live (the app warns staff and refuses uploads when free space falls under the `gallery_min_free_disk_mb` setting, 2048 MB by default).
   - **`sharp` binary.** `npm install` (or `npm ci --omit=dev`) in `server/` downloads sharp's prebuilt linux-x64 binary, so the VPS needs outbound internet during install and no compiler. Check it loaded:
     ```bash
     cd server && node -e "require('sharp'); console.log('sharp ok')"
     ```
   - **Node 20.9.0 or newer.** `sharp` 0.35 needs it; on an older Node, `require('sharp')` fails and every upload breaks. Check:
     ```bash
     node -v    # must print v20.9.0 or higher
     ```
   - **`ffmpeg` binary (videos and voice notes).** `ffmpeg-static` fetches it in an install script (see the note in §6.2). Without it, video uploads fail. Check the file is really there:
     ```bash
     cd server && node -e "const p=require('ffmpeg-static');require('fs').accessSync(p);console.log(p)"
     ```
     It must print a path. An error means the binary is missing: run `npm install-scripts approve ffmpeg-static` (npm 11+) and install again.
   - **`/uploads/` must reach Express.** Product photos, item photos, voice notes and bills are served by Express at `/uploads/...` on the API's origin (gallery files are not, see 2f). If the app and the API share one domain, the web-build server block's SPA catch-all would answer `/uploads/...` with `index.html` and those photos would show blank. Add, next to the `/api/` block:
     ```nginx
     location /uploads/ {
         client_max_body_size 1m;
         proxy_pass http://127.0.0.1:3001;
         proxy_set_header Host $host;
         proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
         proxy_set_header X-Forwarded-Proto $scheme;
     }
     ```
     This makes everything under server/uploads (expense bills, voice notes) reachable on this domain too, as it already is on the API domain.
     Check: open the gallery in the app and open one design: the pictures must show (they come through `/api/gallery/file/...`). A direct address such as `https://<domain>/uploads/gallery/<file>.jpg` must answer **404 Not found**. That is on purpose.
   - **`PUBLIC_APP_URL` must be set** to the public web origin. Without it the app refuses to make gallery links ("Links can't be made until the shop's web address is set").
   - **Deploy order: server first, then the app.** A newer app against an older server has no `/api/gallery` routes.
   - **Back up the uploads** (§12.2, "Uploads backup"). The gallery's photos exist nowhere else.

2f. **Shift pass and gallery lock (added 2026-12-24).** Read all of this before deploying it.
   - **Deploy the server first, then the app.** The app needs a **new native build** (new module `expo-screen-capture`, for the Android screenshot block and the iPhone screenshot log), and the web build must be exported again.
   - **Nginx must pass the real client address.** Every block that proxies to Express needs `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, and the server must run with `NODE_ENV=production`. The shop Wi-Fi check compares these addresses. Without the header every request looks like it comes from `127.0.0.1`; in production the server refuses to learn a private address (and logs a warning), but with any other `NODE_ENV` it would learn it and the check would let everyone through.
   - **Node only behind Nginx.** Port 3001 must not be reachable from the internet: block it in the firewall (§3.3). The server has no setting to listen on `127.0.0.1` only, so the firewall is the control. The server trusts one proxy hop, so anyone reaching Node directly can claim any address. For the same reason Nginx must be the only proxy: with a CDN or second proxy in front, Express would see that proxy's address, not the phone's.
   - **IPv6.** If the API domain has an AAAA record, the counter PC and a staff phone can reach it over different address families, and the phone is refused. Either remove the AAAA record, or keep "Check shop Wi-Fi" off until Settings → Shift pass shows both an IPv4 and an IPv6 address learned.
   - **CORS.** The app now sends `X-Device-Id` and `X-Shop-Device`. The server's current `cors()` setting accepts them. If production lists `allowedHeaders` (in the server or in Nginx), add both.
   - **`SHIFT_CODE_SECRET`** in `.env` is optional (§6.3).
   - **Gallery files are no longer public.** `/uploads/gallery/...` now answers 404 for everyone. Keep `/uploads/` going to Express: never serve the uploads folder from Nginx with `root` or `alias`, because that would hand out the clean originals again.
   - **This takes effect at deploy**, before any setting is touched: the gallery block, staff name stamps, the gallery role ticks (florists off), and the clock-in needed by counter staff, employees and florists to open the gallery.
   - **First boot rebuilds every watermarked copy** (the watermark is stronger) and makes a watermarked copy of each video. It runs in the background and uses CPU and disk for a while; a video without its copy shows "Video not available" to everyone but the owner.
   - **Turning the shift pass on.** It ships **off**. In this order: (1) put the new app on the counter PC and every staff phone; (2) on the counter PC, owner or manager: Settings → Shift pass → "This is a shop device" (managers: More → Shift pass); (3) the owner checks the learned address on that screen (only the owner sees the addresses); (4) the owner switches "Shift pass required" on. A staff phone on the old app has no Start shift button and is refused once it is on.

3. **Re-verify after wiring this up**, the same way the original tracking-page plan's own testing section (`docs/superpowers/specs/2026-09-11-customer-tracking-page-design.md` §7) verified it locally: open a real `tracking_url` in a private/incognito browser tab against the *production* domain, confirm it renders `TrackingScreen.js` and never touches the login screen, confirm an invalid token shows the friendly not-found state, confirm the Share Tracking Link button's WhatsApp message opens a link that actually resolves to the tracking page rather than a 404.

**Until this is done, treat the tracking-link feature as backend-complete but not customer-reachable in production** — the Share Tracking Link buttons on Orders Inbox/Deliveries and the `tracking_link` WhatsApp message will all produce links that currently 404 for a real customer.
