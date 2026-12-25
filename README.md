<div align="center">

# 🐾 pawchive-web

**Browse, monitor and archive [Pawchive](https://pawchive.pw) from your own machine.**

![Node.js](https://img.shields.io/badge/Node.js-26-339933?logo=nodedotjs&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-ready-2496ED?logo=docker&logoColor=white)
![Dependencies](https://img.shields.io/badge/npm_dependencies-0-brightgreen)
![Self-hosted](https://img.shields.io/badge/self--hosted-yes-cc9d97)
![License](https://img.shields.io/badge/license-MIT-blue)

[Screenshots](#-screenshots) • [Features](#-features) • [Quick start](#-quick-start) • [Configuration](#%EF%B8%8F-configuration) • [Monitor](#-favorites-monitor) • [Troubleshooting](#-troubleshooting)

<img src="docs/screenshots/monitor.png" alt="Favorites monitor showing a creator with a new post" width="850">

</div>

---

## 📸 Screenshots

*All screenshots use made-up demo data.*

| 🔍 Browse | 👤 Creator page |
|:---:|:---:|
| <img src="docs/screenshots/browse.png" alt="Creator search"> | <img src="docs/screenshots/creator.png" alt="Creator page with a new post marked"> |
| **🖼️ Post page** | **💾 Downloads** |
| <img src="docs/screenshots/post.png" alt="Post page with image gallery"> | <img src="docs/screenshots/downloads.png" alt="Downloads drawer"> |

## ✨ Features

| | Feature | What you get |
|---|---|---|
| 🔍 | **Browse** | Search the creator index, filter by service, or paste `service/id` or a Pawchive URL |
| ⭐ | **Favorites** | Your favorite creators and posts, newest first |
| 🔔 | **Monitor** | NEW badges for creator uploads and newly favorited posts |
| 🤖 | **Auto-download** | Save new posts from the creators you choose |
| 📣 | **Notifications** | ntfy, Discord, Slack or any JSON webhook |
| 👤 | **Creator pages** | Profile, tags, links, announcements, fan cards, searchable posts |
| 🖼️ | **Post pages** | Gallery and lightbox, video and audio players, comments, revisions, raw JSON |
| 📦 | **Browser downloads** | Single files, or streamed ZIPs of one or many posts (ZIP64-safe) |
| 💾 | **Server library** | Background jobs with resume, SHA-256 verification and live progress |
| 🔁 | **Reliable queue** | Survives restarts, with one-click retry for failed posts |
| 🗂️ | **Library manager** | Preview, download and delete what you've saved |
| #️⃣ | **Hash lookup** | Find the post a file came from |
| 🩺 | **API check** | See which endpoints match the live Swagger spec |

## 🚀 Quick start

### 🐳 Docker (recommended)

```bash
git clone https://github.com/<your-username>/pawchive-web.git
cd pawchive-web

cp .env.example .env    # optional: auth, session cookie, notifications
mkdir -p data           # make sure it exists and belongs to you
docker compose up -d --build
```

Then open **<http://127.0.0.1:3000>** 🎉

### 🟢 Without Docker

Requires Node.js 26 or newer. There is nothing to `npm install`.

```bash
node server.js          # data is stored in ./data
```

The `.env` file is read by Docker Compose only. Without Docker, set variables in your shell.

### 🔑 Add your session cookie

Favorites and the monitor need it.

1. Log in to [pawchive.pw](https://pawchive.pw)
2. Open developer tools → **Application** (Firefox: **Storage**) → **Cookies**
3. Copy the value of `session`
4. In pawchive-web, click **Session** and paste it

> [!IMPORTANT]
> Your session cookie gives access to your account. It is stored in `data/session.txt`. Never commit or share your data or `.env`.

### 🌐 Access from other devices

The app listens on localhost only by default. Set these in `.env`:

```ini
BIND=0.0.0.0
AUTH_USER=choose-a-name
AUTH_PASS=choose-a-long-password
```

> [!WARNING]
> Don't expose the app without a password. Basic auth is not encrypted over plain HTTP, so use an HTTPS reverse proxy or VPN outside your own network.

## 🔔 Favorites monitor

Turn it on from either **Favorites** tab and pick an interval from 1 minute to 7 days.

```mermaid
flowchart LR
    A[⏱️ Timer] --> B[⭐ Read favorites]
    B --> C{Anything new?}
    C -- yes --> D[🏷️ NEW badge]
    C -- yes --> E[📣 Notification]
    D --> F[🤖 Auto-download<br/>if ticked]
```

- 🏁 The first check records a baseline, so your existing favorites aren't all flagged
- 📝 Posts are recorded for up to 40 creators per check, so large lists take several checks
- 🆕 Creator pages mark which posts are new
- 🤖 Auto-download fetches only posts that appear after you tick it, while the monitor is on
- 🔒 An expired session shows a warning on every page

> [!NOTE]
> Upload detection relies on Pawchive updating a creator's `updated` time. Very old posts imported long afterwards may be missed.

## ⚙️ Configuration

| Variable | Default | Description |
|---|---|---|
| `BIND` | `127.0.0.1` | Host interface (Docker Compose) |
| `PORT` | `3000` | Port |
| `HOST` | `0.0.0.0` | Listen address (without Docker, or inside the container) |
| `AUTH_USER` / `AUTH_PASS` | – | Enable HTTP Basic auth (all routes except `/api/health`) |
| `ALLOWED_HOSTS` | – | Extra domain names allowed when auth is off, comma separated |
| `NOTIFY_URL` | – | Webhook for notifications |
| `NOTIFY_FORMAT` | auto | `ntfy`, `discord`, `slack` or `json` |
| `PAWCHIVE_SESSION` | – | Session cookie (one saved in the UI takes priority) |
| `PAWCHIVE_SITE` | `https://pawchive.pw` | API host |
| `PAWCHIVE_FILES` | `https://file.pawchive.pw` | File host |
| `PAWCHIVE_THUMBS` | `https://img.pawchive.pw` | Thumbnail host |
| `DATA_DIR` | `./data` (`/data` in Docker) | Library, cache and state |
| `DATA_PATH` | `./data` | Host folder mounted by Docker Compose |
| `PUID` / `PGID` | `1000` / `1000` | Owner of downloaded files |
| `WORKERS` | `4` | Parallel file downloads |
| `MAX_JOBS` | `2` | Jobs running at once |
| `API_DELAY_MS` | `250` | Minimum gap between API calls |
| `MAX_ZIP_POSTS` | `50` | Posts per ZIP |
| `CREATORS_TTL_HOURS` | `24` | Creator index cache lifetime (without Docker, unless added to `compose.yaml`) |

## 📁 Library layout

```text
data/library/
└── <service>/
    └── <Creator> [<id>]/
        └── <YYYY-MM-DD>_<postid>_<title>/
            ├── 001_<file>
            └── 002_<file>
```

Saved posts are checked against the files on disk, so anything you delete can be downloaded again.

## 🛠️ How it works

- 🔄 **Self-correcting endpoints:** API paths are re-matched against `/api/swagger_schema` if one moves
- 🛰️ **File proxy:** files stream through the server with `Range` support where the source allows it, and your cookie never goes to the file host
- 🧼 **Safe post HTML:** rebuilt from an allow-list, with no scripts, iframes or external images
- 🛡️ **Hardening:** CSP, host and origin checks, path-traversal guards, no open proxy

## 🧪 Tests

```bash
npm test    # uses a mock Pawchive, no network needed
```

## 🩹 Troubleshooting

<details>
<summary><b>Permission denied on <code>data/</code></b></summary>

```bash
docker compose down
sudo chown -R "$(id -u):$(id -g)" data
docker compose up -d
```

Make sure `PUID` and `PGID` in `.env` match `id -u` and `id -g`.
On SELinux systems such as Fedora, you may also need `:Z` on the volume in `compose.yaml`:

```yaml
- ${DATA_PATH:-./data}:/data:Z
```
</details>

<details>
<summary><b>"Unrecognised host name"</b></summary>

Add your domain to `ALLOWED_HOSTS`, or set `AUTH_USER` and `AUTH_PASS`.
</details>

## ⚖️ Disclaimer

This is an unofficial project, not affiliated with Pawchive. Use it responsibly, respect creators' rights and the site's rules, and keep `API_DELAY_MS` polite.

## 📄 License

MIT
