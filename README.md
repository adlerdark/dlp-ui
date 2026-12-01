# dlp-ui

A self-contained web UI for [yt-dlp](https://github.com/yt-dlp/yt-dlp), packaged as a single Docker Compose service.

The image contains:
- **yt-dlp** (`yt-dlp[default]`, in its own venv so it can update itself at runtime)
- **ffmpeg / ffprobe**, the patched static builds yt-dlp recommends
- **Deno**, the JavaScript runtime yt-dlp now needs to solve YouTube's challenges

## Run

### Portainer (prebuilt image)

The image is published to `ghcr.io/adlerdark/dlp-ui` (amd64 and arm64) on every push to `main` and rebuilt weekly.

1. Create the host folders, e.g. `mkdir -p ~/docker/dlp-ui/{config,downloads}`.
2. Portainer -> **Stacks -> Add stack -> Web editor**, paste [`deploy/portainer-stack.yml`](deploy/portainer-stack.yml), and change the `/home/YOU/...` paths (and PUID/PGID) to yours.
3. Optional: add `AUTH_USER` / `AUTH_PASS` under **Environment variables**.
4. Deploy. To upgrade later: the stack -> **Update the stack** with **Re-pull image** on.

### Docker Compose (build locally)

```bash
cp .env.example .env      # set DOWNLOAD_PATH, port, PUID/PGID, optional auth
docker compose up -d --build
```

Open `http://<server>:8282`.

| Path in container | Purpose |
|---|---|
| `/downloads` | Where files are saved (`DOWNLOAD_PATH` on the host). Partial downloads go in `/downloads/.incomplete`. |
| `/config` | Settings, job history (`jobs.db`), per-job logs, `cookies.txt`, download archive, caches |

## Features

- **Paste and go.** Paste a URL and pick Video+Audio, Audio only (mp3/m4a/opus/flac/wav…), Video only, or exact formats.
- **Analyze.** See the title, thumbnail, every available format (codec, resolution, bitrate, size), subtitle languages and chapters. Pick video and audio rows to build a custom format.
- **Playlists and channels.** Analyze lists every entry. Tick the ones you want (they become `--playlist-items`). Playlists are saved to a numbered sub-folder.
- **Bulk downloads.** Put one URL per line and each becomes its own queued job with the same options.
- **Save location: Server, This computer, or Both.** The server default (in Settings) applies to everyone. Each browser can save its own defaults on top of it: destination, server folder, and download options. "This computer" files are staged in the hidden folder `/downloads/.client/` and sent to the browser that queued them (a playlist comes as a .zip), then deleted after the retention period (default 24 h). In Chrome/Edge over HTTPS or localhost you can pick a folder on your computer once, and files are written straight into it.
- **Queue.** Choose how many downloads run at once. Each job shows live progress, speed, ETA, its place in a playlist, and the post-processing stage. You can cancel, retry (partial downloads resume), or run a job again.
- **Verbose log.** Expand any job to see yt-dlp's exact command and its output as it streams. There's a `-v` toggle, and the system log is under Settings.
- **Options explorer.** Browse and search every yt-dlp option, read straight from the installed version's `--help`, then tick options to add them to a download.
- **Live command preview.** See the exact yt-dlp command your choices produce.
- **Extras.** Embed metadata, thumbnail and chapters. Download, embed and convert subtitles. SponsorBlock can mark or cut segments. Download only part of a video, or split it by chapter. Also: rate limit, proxy, a download archive (skip anything already downloaded), match filters, date filters and max downloads.
- **Cookies.** Upload a `cookies.txt` for age-restricted, members-only or private content, or to get past bot checks.
- **Auto-update.** yt-dlp is updated with pip at startup and every N hours (stable or nightly channel). Updates wait for running downloads to finish. There's also a "Check now" button.
- **Optional basic auth** through `AUTH_USER` and `AUTH_PASS`.

## Notes

- Anyone who can reach the UI can run any yt-dlp option, including `--exec`. Keep it on your LAN, or behind a reverse proxy or VPN with auth.
- The published image is rebuilt weekly to refresh ffmpeg, Deno and Python; re-pull the stack to pick that up. If you build locally, run `docker compose build --pull && docker compose up -d` now and then. yt-dlp keeps itself current between rebuilds either way.
