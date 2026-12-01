"""dlp-ui: a self-contained web UI for yt-dlp."""
import asyncio
import base64
import json
import mimetypes
import os
import re
import secrets
import shlex
import shutil
import signal
import sqlite3
import time
import uuid
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

CONFIG = Path(os.environ.get("CONFIG_DIR", "/config"))
DOWNLOADS = Path(os.environ.get("DOWNLOAD_DIR", "/downloads")).resolve()
VENV = Path(os.environ.get("YTDLP_VENV", "/opt/venv"))
YTDLP = str(VENV / "bin" / "yt-dlp")
VENV_PY = str(VENV / "bin" / "python")
LOGDIR = CONFIG / "logs"
TMPDIR = CONFIG / "tmp"
SETTINGS_FILE = CONFIG / "settings.json"
STATE_FILE = CONFIG / "state.json"
COOKIES_FILE = CONFIG / "cookies.txt"
ARCHIVE_FILE = CONFIG / "archive.txt"
DB_FILE = CONFIG / "jobs.db"
AUTH_USER = os.environ.get("AUTH_USER", "")
AUTH_PASS = os.environ.get("AUTH_PASS", "")
MAX_LOG_LINES = 20000

# Real media types make browsers treat downloads like normal video/audio files
# (Firefox's per-type "Always ask" setting is keyed on these).
for _ext, _type in ((".mkv", "video/x-matroska"), (".webm", "video/webm"), (".mp4", "video/mp4"),
                    (".m4v", "video/mp4"), (".mov", "video/quicktime"), (".m4a", "audio/mp4"),
                    (".mp3", "audio/mpeg"), (".opus", "audio/ogg"), (".ogg", "audio/ogg"),
                    (".flac", "audio/flac"), (".wav", "audio/wav"), (".aac", "audio/aac"),
                    (".srt", "application/x-subrip"), (".vtt", "text/vtt")):
    mimetypes.add_type(_type, _ext)

DEFAULT_SETTINGS = {
    "default_folder": "",
    "output_template": "%(title)s [%(id)s].%(ext)s",
    "playlist_prefix": "%(playlist_title|.)s/%(playlist_index&{:03d} - |)s",
    "concurrency": 2,
    "auto_update": True,
    "update_interval_hours": 6,
    "update_channel": "stable",  # stable | nightly
    "verbose": False,
    "use_archive": False,
    "use_cookies": True,
    "proxy": "",
    "rate_limit": "",
    "restrict_filenames": False,
    "default_extra_args": "",
    "client_retention_hours": 24,
    # defaults for the download form
    "form": {
        "mode": "av",
        "quality": "best",
        "container": "auto",
        "compat": False,
        "audio_format": "mp3",
        "audio_quality": "0",
        "embed_metadata": True,
        "embed_thumbnail": True,
        "embed_chapters": True,
        "playlist_folder": True,
        "subs": False,
        "sub_langs": "en.*",
        "auto_subs": False,
        "embed_subs": True,
        "sponsorblock": "off",
        "sponsorblock_cats": "sponsor,selfpromo,interaction",
        "split_chapters": False,
        "write_info_json": False,
        "write_thumbnail": False,
        "write_description": False,
        "keep_original": False,
        "sub_format": "",
        "force_keyframes": False,
        "playlist_reverse": False,
        "playlist_random": False,
        "deliver": "server",
    },
}

PROGRESS_TEMPLATE = (
    "download:DLPUI %(progress)j %(info.playlist_index)j %(info.n_entries)j %(info.title)j %(info.playlist_title)j"
)


# --------------------------------------------------------------------------- utils

def now() -> float:
    return time.time()


def load_json(path: Path, default):
    try:
        return json.loads(path.read_text())
    except Exception:
        return default


def save_json(path: Path, data):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(data, indent=2))
    tmp.replace(path)


def deep_merge(base: dict, over: dict) -> dict:
    out = dict(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = deep_merge(out[k], v)
        elif k in base or k == "form":
            out[k] = v
    return out


def safe_rel(rel: str) -> Path:
    """Resolve a path relative to the downloads root; refuse anything escaping it."""
    rel = (rel or "").strip().lstrip("/")
    p = (DOWNLOADS / rel).resolve()
    if p != DOWNLOADS and DOWNLOADS not in p.parents:
        raise HTTPException(400, "Path escapes the downloads folder")
    return p


def rel_of(p: Path) -> str:
    try:
        return str(p.resolve().relative_to(DOWNLOADS))
    except ValueError:
        return str(p)


def parse_tokens(s: str):
    """Parse space-separated JSON values where yt-dlp may emit bare NA."""
    dec = json.JSONDecoder()
    out, i = [], 0
    while i < len(s):
        while i < len(s) and s[i] == " ":
            i += 1
        if i >= len(s):
            break
        if s.startswith("NA", i):
            out.append(None)
            i += 2
            continue
        try:
            val, j = dec.raw_decode(s, i)
        except json.JSONDecodeError:
            break
        out.append(val)
        i = j
    return out


# --------------------------------------------------------------------------- state

class Hub:
    """Fan-out of server-sent events to connected browsers."""

    def __init__(self):
        self.subs: set[asyncio.Queue] = set()

    def publish(self, ev: dict):
        for q in list(self.subs):
            try:
                q.put_nowait(ev)
            except asyncio.QueueFull:
                pass


hub = Hub()
settings: dict = {}
state: dict = {}
syslog: list[str] = []


def log_sys(msg: str):
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')}  {msg}"
    syslog.append(line)
    del syslog[:-3000]
    hub.publish({"type": "syslog", "lines": [line]})
    print(line, flush=True)


def save_settings():
    save_json(SETTINGS_FILE, settings)


def save_state():
    save_json(STATE_FILE, {k: state[k] for k in ("last_update_check", "last_update_result") if k in state})


# --------------------------------------------------------------------------- db

def db():
    con = sqlite3.connect(DB_FILE)
    con.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, created REAL, data TEXT)")
    return con


class Job:
    FIELDS = ("id", "url", "title", "status", "created", "started", "finished", "opts",
              "cmd", "files", "error", "warning", "percent", "speed", "eta", "size",
              "stage", "item", "items", "item_title", "folder", "deliver", "client_id")

    def __init__(self, **kw):
        self.id = kw.get("id") or uuid.uuid4().hex[:12]
        self.url = kw.get("url", "")
        self.title = kw.get("title") or ""
        self.status = kw.get("status", "queued")
        self.created = kw.get("created") or now()
        self.started = kw.get("started")
        self.finished = kw.get("finished")
        self.opts = kw.get("opts") or {}
        self.cmd = kw.get("cmd", "")
        self.files = kw.get("files") or []
        self.error = kw.get("error", "")
        self.warning = kw.get("warning", "")
        self.percent = kw.get("percent", 0.0)
        self.speed = kw.get("speed", "")
        self.eta = kw.get("eta", "")
        self.size = kw.get("size", "")
        self.stage = kw.get("stage", "")
        self.item = kw.get("item")
        self.items = kw.get("items")
        self.item_title = kw.get("item_title", "")
        self.folder = kw.get("folder", "")
        self.deliver = kw.get("deliver", "server")
        self.client_id = kw.get("client_id", "")
        self.proc: asyncio.subprocess.Process | None = None
        self.pending: list[str] = []
        self.dirty = False
        self.cancel_requested = False

    def to_dict(self):
        return {f: getattr(self, f) for f in self.FIELDS}

    @property
    def log_path(self):
        return LOGDIR / f"{self.id}.log"

    def persist(self):
        with db() as con:
            con.execute("INSERT OR REPLACE INTO jobs VALUES (?,?,?)",
                        (self.id, self.created, json.dumps(self.to_dict())))


jobs: dict[str, Job] = {}


def publish_job(job: Job):
    job.dirty = False
    hub.publish({"type": "job", "job": job.to_dict()})


def load_jobs():
    with db() as con:
        for (data,) in con.execute("SELECT data FROM jobs ORDER BY created"):
            d = json.loads(data)
            j = Job(**d)
            if j.status in ("running", "queued"):
                if j.status == "running":
                    j.status = "interrupted"
                    j.error = "Server restarted while downloading (use Retry to resume)"
                j.persist()
            jobs[j.id] = j


# --------------------------------------------------------------------------- yt-dlp args

def base_args() -> list[str]:
    a = [YTDLP, "--color", "never", "--newline"]
    if settings.get("use_cookies") and COOKIES_FILE.exists():
        a += ["--cookies", str(COOKIES_FILE)]
    if settings.get("proxy"):
        a += ["--proxy", settings["proxy"]]
    return a


def check_template(t: str):
    if t.startswith("/") or ".." in Path(t).parts:
        raise HTTPException(400, "Output template must be relative and may not contain '..'")


def build_args(opts: dict, url: str, job: Job | None = None) -> list[str]:
    o = {**DEFAULT_SETTINGS["form"], **settings.get("form", {}), **(opts or {})}
    a = base_args()
    if job is not None:
        a += ["--progress-template", PROGRESS_TEMPLATE,
              "--print-to-file", "after_move:%(filepath)s", str(TMPDIR / f"{job.id}.files")]
    if settings.get("verbose") or o.get("verbose"):
        a.append("-v")

    # ---- destination
    if o.get("deliver") == "client":
        # browser-only delivery: stage in a hidden per-job folder, cleaned up later
        dest = DOWNLOADS / ".client" / (job.id if job else "<job-id>")
    else:
        folder = o.get("folder") if o.get("folder") is not None else settings.get("default_folder", "")
        dest = safe_rel(folder or "")
    a += ["-P", f"home:{dest}", "-P", f"temp:{DOWNLOADS / '.incomplete'}"]
    tmpl = (o.get("template") or settings.get("output_template") or DEFAULT_SETTINGS["output_template"]).strip()
    check_template(tmpl)
    if o.get("playlist_folder") and not o.get("no_playlist"):
        tmpl = (settings.get("playlist_prefix") or "") + tmpl
    a += ["-o", tmpl]
    if settings.get("restrict_filenames"):
        a.append("--restrict-filenames")

    # ---- format selection
    mode = o.get("mode", "av")
    q = str(o.get("quality", "best"))
    hf = f"[height<={q}]" if q.isdigit() else ""
    container = o.get("container", "auto")
    if mode == "audio":
        a += ["-f", o.get("format") or "ba/b", "-x"]
        af = o.get("audio_format", "best")
        if af and af != "best":
            a += ["--audio-format", af]
        if o.get("audio_quality") not in (None, ""):
            a += ["--audio-quality", str(o["audio_quality"])]
    else:
        if mode == "custom" and o.get("format"):
            fmt = o["format"]
        elif mode == "video":
            fmt = f"bv*{hf}/b{hf}" if hf else "bv*/b"
        else:
            fmt = f"bv*{hf}+ba/b{hf}/bv*+ba/b" if hf else "bv*+ba/b"
        a += ["-f", fmt]
        if o.get("compat"):
            a += ["-S", "vcodec:h264,lang,quality,res,fps,hdr:12,acodec:aac"]
        if container != "auto":
            a += ["--merge-output-format", container, "--remux-video", container]

    # ---- embedding / metadata
    if o.get("embed_metadata"):
        a.append("--embed-metadata")
    if o.get("embed_thumbnail"):
        a.append("--embed-thumbnail")
        if mode == "audio":
            a += ["--convert-thumbnails", "jpg"]
    if o.get("embed_chapters") and mode != "audio":
        a.append("--embed-chapters")
    if o.get("write_info_json"):
        a.append("--write-info-json")
    if o.get("write_thumbnail"):
        a.append("--write-thumbnail")
    if o.get("write_description"):
        a.append("--write-description")

    # ---- subtitles
    if o.get("subs") and mode != "audio":
        a += ["--write-subs", "--sub-langs", o.get("sub_langs") or "en.*"]
        if o.get("auto_subs"):
            a.append("--write-auto-subs")
        if o.get("embed_subs"):
            a.append("--embed-subs")
        if o.get("sub_format"):
            a += ["--convert-subs", o["sub_format"]]

    # ---- sponsorblock
    sb = o.get("sponsorblock", "off")
    cats = o.get("sponsorblock_cats") or "sponsor"
    if sb == "remove":
        a += ["--sponsorblock-remove", cats]
    elif sb == "mark":
        a += ["--sponsorblock-mark", cats]

    # ---- trimming / chapters
    if o.get("sections"):
        for sec in str(o["sections"]).split(","):
            sec = sec.strip()
            if sec:
                a += ["--download-sections", sec if sec.startswith("*") or sec.startswith("^") else "*" + sec]
        if o.get("force_keyframes"):
            a.append("--force-keyframes-at-cuts")
    if o.get("split_chapters"):
        a.append("--split-chapters")

    # ---- playlist
    if o.get("no_playlist"):
        a.append("--no-playlist")
    elif o.get("yes_playlist"):
        a.append("--yes-playlist")
    if o.get("playlist_items"):
        a += ["-I", str(o["playlist_items"])]
    if o.get("playlist_reverse"):
        a.append("--playlist-reverse")
    if o.get("playlist_random"):
        a.append("--playlist-random")
    if o.get("max_downloads"):
        a += ["--max-downloads", str(o["max_downloads"])]
    if o.get("date_after"):
        a += ["--dateafter", str(o["date_after"]).replace("-", "")]
    if o.get("match_filter"):
        a += ["--match-filters", o["match_filter"]]

    # ---- network / misc
    if o.get("rate_limit") or settings.get("rate_limit"):
        a += ["-r", o.get("rate_limit") or settings["rate_limit"]]
    if o.get("use_archive", settings.get("use_archive")):
        a += ["--download-archive", str(ARCHIVE_FILE)]
    if o.get("keep_original"):
        a.append("-k")

    extra = " ".join(x for x in (settings.get("default_extra_args", ""), o.get("extra_args", "")) if x)
    if extra.strip():
        try:
            a += shlex.split(extra)
        except ValueError as e:
            raise HTTPException(400, f"Could not parse extra arguments: {e}")

    a += ["--", url]
    return a


def display_cmd(args: list[str]) -> str:
    shown = ["yt-dlp"] + args[1:]
    # hide the internal plumbing from the preview
    out, skip = [], 0
    for i, x in enumerate(shown):
        if skip:
            skip -= 1
            continue
        if x == "--progress-template":
            skip = 1
            continue
        if x == "--print-to-file":
            skip = 2
            continue
        out.append(x)
    return shlex.join(out)


# --------------------------------------------------------------------------- job runner

active: set[str] = set()


def kick():
    """Start queued jobs while there's capacity."""
    if state.get("updating"):
        return
    limit = max(1, int(settings.get("concurrency", 2)))
    queued = sorted((j for j in jobs.values() if j.status == "queued"), key=lambda j: j.created)
    for j in queued:
        if len(active) >= limit:
            break
        active.add(j.id)
        j.status = "running"
        asyncio.create_task(run_job(j))


def append_log(job: Job, line: str, fh):
    fh.write(line + "\n")
    job.pending.append(line)


STAGE_RE = re.compile(r"^\[(\w+)\]\s*(.*)")


async def run_job(job: Job):
    TMPDIR.mkdir(parents=True, exist_ok=True)
    files_txt = TMPDIR / f"{job.id}.files"
    files_txt.unlink(missing_ok=True)
    job.started = now()
    job.finished = None
    job.error = job.warning = ""
    job.percent = 0.0
    job.files = []
    errors: list[str] = []
    archived = False
    rc = -1
    with open(job.log_path, "a", encoding="utf-8", errors="replace") as fh:
        try:
            args = build_args(job.opts, job.url, job)
            job.cmd = display_cmd(args)
            job.folder = rel_of(Path(args[args.index("-P") + 1][5:]))
            job.persist()
            publish_job(job)
            append_log(job, f"$ {job.cmd}", fh)
            env = {**os.environ, "PYTHONUNBUFFERED": "1"}
            job.proc = await asyncio.create_subprocess_exec(
                *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
                stdin=asyncio.subprocess.DEVNULL, cwd=str(DOWNLOADS), env=env,
                start_new_session=True, limit=1 << 20)
            buf = ""
            while True:
                chunk = await job.proc.stdout.read(65536)
                if not chunk:
                    break
                buf += chunk.decode("utf-8", "replace")
                parts = re.split(r"[\r\n]", buf)
                buf = parts.pop()
                for line in parts:
                    if not line.strip():
                        continue
                    if line.startswith("DLPUI "):
                        handle_progress(job, line[6:])
                        continue
                    append_log(job, line, fh)
                    if line.startswith("ERROR:"):
                        errors.append(line[6:].strip())
                    elif "has already been recorded in the archive" in line:
                        archived = True
                    m = STAGE_RE.match(line)
                    if m and m.group(1) not in ("download", "debug", "info"):
                        job.stage = m.group(1)
                        job.dirty = True
                    elif m and m.group(1) == "download" and "Destination:" in line:
                        job.stage = "download"
                        job.dirty = True
            if buf.strip():
                append_log(job, buf, fh)
            rc = await job.proc.wait()
        except HTTPException as e:
            errors.append(str(e.detail))
            append_log(job, f"ERROR: {e.detail}", fh)
        except Exception as e:  # noqa: BLE001
            errors.append(repr(e))
            append_log(job, f"ERROR (dlp-ui): {e!r}", fh)
        finally:
            job.proc = None

        if files_txt.exists():
            seen = []
            for p in files_txt.read_text(errors="replace").splitlines():
                if p.strip() and p not in seen:
                    seen.append(p)
            job.files = [rel_of(Path(p)) for p in seen]
            files_txt.unlink(missing_ok=True)

        job.finished = now()
        if job.cancel_requested:
            job.status = "cancelled"
        elif rc in (0, 101):  # 101 = --max-downloads / --break-on-* reached
            job.status = "done"
            job.percent = 100.0
            if not job.files and archived:
                job.warning = "Nothing new: already in download archive"
        elif job.files:
            job.status = "done"
            job.percent = 100.0
            job.warning = f"Finished with {len(errors) or 'some'} error(s): " + (errors[-1] if errors else f"exit code {rc}")
        else:
            job.status = "error"
            job.error = errors[-1] if errors else f"yt-dlp exited with code {rc}"
        job.stage = ""
        append_log(job, f"--- {job.status} (exit code {rc}) in {job.finished - job.started:.1f}s", fh)
    active.discard(job.id)
    flush_logs()
    job.persist()
    publish_job(job)
    kick()


def handle_progress(job: Job, payload: str):
    toks = parse_tokens(payload)
    if not toks or not isinstance(toks[0], dict):
        return
    p = toks[0]
    idx = toks[1] if len(toks) > 1 else None
    n = toks[2] if len(toks) > 2 else None
    title = toks[3] if len(toks) > 3 else None
    pl_title = toks[4] if len(toks) > 4 else None
    if isinstance(pl_title, str) and pl_title and not job.title:
        job.title = pl_title
    try:
        job.percent = round(float(p.get("_percent") or 0), 1)
    except (TypeError, ValueError):
        pass
    job.speed = (p.get("_speed_str") or "").strip()
    job.eta = (p.get("_eta_str") or "").strip()
    job.size = (p.get("_total_bytes_str") or p.get("_total_bytes_estimate_str") or "").strip()
    if job.size == "N/A":
        job.size = (p.get("_downloaded_bytes_str") or "").strip()
    job.item = idx if isinstance(idx, int) else None
    job.items = n if isinstance(n, int) else None
    if isinstance(title, str):
        job.item_title = title
        if not job.title:
            job.title = title
    job.stage = "download"
    job.dirty = True


def flush_logs():
    for j in list(jobs.values()):
        if j.pending:
            lines, j.pending = j.pending, []
            hub.publish({"type": "log", "id": j.id, "lines": lines})
        if j.dirty:
            publish_job(j)


async def flusher():
    while True:
        await asyncio.sleep(0.4)
        try:
            flush_logs()
        except Exception as e:  # noqa: BLE001
            print("flush error", e)


async def cancel_job(job: Job):
    if job.status == "queued":
        job.status = "cancelled"
        job.finished = now()
        job.persist()
        publish_job(job)
        return
    if job.status != "running" or not job.proc:
        return
    job.cancel_requested = True
    pid = job.proc.pid
    try:
        os.killpg(pid, signal.SIGINT)
    except ProcessLookupError:
        return
    for _ in range(40):
        await asyncio.sleep(0.25)
        if job.proc is None:
            return
    try:
        os.killpg(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


# --------------------------------------------------------------------------- updater

async def run_capture(args: list[str], timeout: float = 120, on_line=None) -> tuple[int, str]:
    proc = await asyncio.create_subprocess_exec(
        *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT,
        stdin=asyncio.subprocess.DEVNULL, limit=1 << 24)
    out = []

    async def reader():
        while True:
            line = await proc.stdout.readline()
            if not line:
                break
            s = line.decode("utf-8", "replace").rstrip()
            out.append(s)
            if on_line:
                on_line(s)

    try:
        await asyncio.wait_for(reader(), timeout)
        rc = await proc.wait()
    except asyncio.TimeoutError:
        proc.kill()
        await proc.wait()
        return -1, "\n".join(out) + "\n(timed out)"
    return rc, "\n".join(out)


async def tool_versions():
    vers = {}
    rc, out = await run_capture([YTDLP, "--version"], 30)
    vers["yt_dlp"] = out.strip().splitlines()[-1] if rc == 0 and out.strip() else "unknown"
    rc, out = await run_capture(["ffmpeg", "-hide_banner", "-version"], 15)
    vers["ffmpeg"] = out.splitlines()[0].replace("ffmpeg version ", "").split(" Copyright")[0] if rc == 0 else "missing"
    rc, out = await run_capture(["deno", "--version"], 15)
    vers["deno"] = out.splitlines()[0].replace("deno ", "") if rc == 0 else "missing"
    state["versions"] = vers
    return vers


def publish_status():
    hub.publish({"type": "status", "status": status_dict()})


def status_dict():
    return {
        "versions": state.get("versions", {}),
        "updating": state.get("updating", False),
        "last_update_check": state.get("last_update_check"),
        "last_update_result": state.get("last_update_result", ""),
        "cookies": COOKIES_FILE.exists(),
        "archive_entries": sum(1 for _ in open(ARCHIVE_FILE)) if ARCHIVE_FILE.exists() else 0,
        "active": len(active),
        "queued": sum(1 for j in jobs.values() if j.status == "queued"),
        "auth": bool(AUTH_USER and AUTH_PASS),
        "downloads_root": str(DOWNLOADS),
        "disk": disk_info(),
    }


def disk_info():
    try:
        u = shutil.disk_usage(DOWNLOADS)
        return {"total": u.total, "free": u.free}
    except OSError:
        return {}


update_lock = asyncio.Lock()


async def update_ytdlp(reason="scheduled"):
    if update_lock.locked():
        return
    async with update_lock:
        state["updating"] = True
        publish_status()
        try:
            waited = 0
            while active and waited < 3600:
                if waited == 0:
                    log_sys(f"Update ({reason}) waiting for {len(active)} running download(s) to finish...")
                await asyncio.sleep(5)
                waited += 5
            before = state.get("versions", {}).get("yt_dlp", "?")
            channel = settings.get("update_channel", "stable")
            log_sys(f"Checking for yt-dlp updates ({channel} channel, {reason})...")
            cmd = [VENV_PY, "-m", "pip", "install", "--no-cache-dir", "-U", "yt-dlp[default]"]
            if channel == "nightly":
                cmd.insert(-1, "--pre")
            rc, out = await run_capture(cmd, 600, on_line=lambda s: (
                log_sys("pip: " + s) if not s.startswith("Requirement already satisfied") else None))
            await tool_versions()
            after = state["versions"].get("yt_dlp")
            if rc != 0:
                res = f"Update failed (pip exit {rc}); still on {after}"
            elif before != after:
                res = f"Updated yt-dlp {before} -> {after}"
            else:
                res = f"yt-dlp {after} is up to date"
            log_sys(res)
            state["last_update_check"] = now()
            state["last_update_result"] = res
            save_state()
            options_cache.clear()
        finally:
            state["updating"] = False
            publish_status()
            kick()


async def update_loop():
    await asyncio.sleep(3)
    first = True
    while True:
        try:
            if settings.get("auto_update", True):
                interval = float(settings.get("update_interval_hours", 6)) * 3600
                last = state.get("last_update_check") or 0
                if first or now() - last >= interval:
                    await update_ytdlp("startup" if first else "scheduled")
        except Exception as e:  # noqa: BLE001
            log_sys(f"Updater error: {e!r}")
        first = False
        await asyncio.sleep(300)


# --------------------------------------------------------------------------- options explorer

options_cache: dict = {}
OPT_LINE = re.compile(r"^    (-\S.*?)(?:\s{2,}(\S.*))?$")


async def parse_help():
    ver = state.get("versions", {}).get("yt_dlp", "")
    if options_cache.get("ver") == ver and options_cache.get("data"):
        return options_cache["data"]
    rc, out = await run_capture([YTDLP, "--help"], 30)
    groups, cur, opt = [], None, None
    for line in out.splitlines():
        if re.match(r"^  \S.*:$", line):
            cur = {"name": line.strip()[:-1], "desc": "", "options": []}
            groups.append(cur)
            opt = None
            continue
        if cur is None:
            continue
        if cur["name"] == "Preset Aliases":
            continue
        m = OPT_LINE.match(line)
        if m:
            spec, desc = m.group(1).strip(), (m.group(2) or "")
            parts = [p.strip() for p in spec.split(", ")]
            flags, metavar = [], ""
            for p in parts:
                w = p.split(" ", 1)
                flags.append(w[0])
                if len(w) > 1:
                    metavar = w[1]
            long = next((f for f in flags if f.startswith("--")), flags[0])
            opt = {"flags": flags, "flag": long, "metavar": metavar, "desc": desc}
            cur["options"].append(opt)
            continue
        if line.startswith(" " * 20) and opt is not None:
            opt["desc"] = (opt["desc"] + " " + line.strip()).strip()
        elif line.startswith("    ") and opt is None:
            cur["desc"] = (cur["desc"] + " " + line.strip()).strip()
    groups = [g for g in groups if g["options"]]
    options_cache.update(ver=ver, data=groups)
    return groups


# --------------------------------------------------------------------------- app

@asynccontextmanager
async def lifespan(app):
    for d in (CONFIG, LOGDIR, TMPDIR, DOWNLOADS):
        d.mkdir(parents=True, exist_ok=True)
    settings.clear()
    settings.update(deep_merge(DEFAULT_SETTINGS, load_json(SETTINGS_FILE, {})))
    if settings.get("playlist_prefix") == "%(playlist_title&{}/|)s%(playlist_index&{:03d} - |)s":
        settings["playlist_prefix"] = DEFAULT_SETTINGS["playlist_prefix"]
    save_settings()
    state.update(load_json(STATE_FILE, {}))
    load_jobs()
    await tool_versions()
    log_sys(f"dlp-ui started. yt-dlp {state['versions'].get('yt_dlp')}, "
            f"ffmpeg {state['versions'].get('ffmpeg')}, deno {state['versions'].get('deno')}")
    tasks = [asyncio.create_task(flusher()), asyncio.create_task(update_loop()),
             asyncio.create_task(cleanup_loop())]
    kick()
    yield
    for t in tasks:
        t.cancel()
    for j in list(jobs.values()):
        if j.proc:
            try:
                os.killpg(j.proc.pid, signal.SIGTERM)
            except ProcessLookupError:
                pass


app = FastAPI(lifespan=lifespan, title="dlp-ui")


@app.middleware("http")
async def basic_auth(request: Request, call_next):
    if AUTH_USER and AUTH_PASS and request.url.path != "/healthz":
        ok = False
        h = request.headers.get("authorization", "")
        if h.lower().startswith("basic "):
            try:
                u, _, p = base64.b64decode(h[6:]).decode().partition(":")
                ok = secrets.compare_digest(u, AUTH_USER) and secrets.compare_digest(p, AUTH_PASS)
            except Exception:  # noqa: BLE001
                ok = False
        if not ok:
            return Response("Authentication required", 401, {"WWW-Authenticate": 'Basic realm="dlp-ui"'})
    return await call_next(request)


@app.get("/healthz")
async def healthz():
    return {"ok": True}


@app.get("/api/status")
async def api_status():
    return status_dict()


@app.get("/api/settings")
async def get_settings():
    return settings


@app.put("/api/settings")
async def put_settings(request: Request):
    body = await request.json()
    new = deep_merge(DEFAULT_SETTINGS, deep_merge(settings, body))
    check_template(new.get("output_template", ""))
    safe_rel(new.get("default_folder", ""))
    new["concurrency"] = max(1, min(10, int(new.get("concurrency", 2))))
    new["update_interval_hours"] = max(0.5, float(new.get("update_interval_hours", 6)))
    new["client_retention_hours"] = max(1, float(new.get("client_retention_hours", 24)))
    if new["update_channel"] not in ("stable", "nightly"):
        new["update_channel"] = "stable"
    settings.clear()
    settings.update(new)
    save_settings()
    log_sys("Settings saved")
    kick()
    return settings


@app.post("/api/update")
async def api_update():
    if update_lock.locked():
        return {"ok": False, "msg": "Update already in progress"}
    asyncio.create_task(update_ytdlp("manual"))
    return {"ok": True}


@app.get("/api/syslog")
async def api_syslog():
    return {"lines": syslog[-1500:]}


@app.post("/api/cookies")
async def upload_cookies(file: UploadFile = File(...)):
    data = await file.read()
    if len(data) > 5_000_000:
        raise HTTPException(400, "Cookie file too large")
    COOKIES_FILE.write_bytes(data)
    os.chmod(COOKIES_FILE, 0o600)
    log_sys(f"Cookies file uploaded ({len(data)} bytes)")
    publish_status()
    return {"ok": True}


@app.delete("/api/cookies")
async def delete_cookies():
    COOKIES_FILE.unlink(missing_ok=True)
    log_sys("Cookies file removed")
    publish_status()
    return {"ok": True}


@app.delete("/api/archive")
async def clear_archive():
    ARCHIVE_FILE.unlink(missing_ok=True)
    log_sys("Download archive cleared")
    publish_status()
    return {"ok": True}


@app.get("/api/options")
async def api_options():
    return await parse_help()


def _fmt(f: dict) -> dict:
    keys = ("format_id", "ext", "resolution", "height", "width", "fps", "vcodec", "acodec", "abr", "vbr",
            "tbr", "asr", "audio_channels", "filesize", "filesize_approx", "format_note", "dynamic_range",
            "language", "protocol", "container")
    return {k: f.get(k) for k in keys}


@app.post("/api/analyze")
async def api_analyze(request: Request):
    body = await request.json()
    url = (body.get("url") or "").strip()
    if not url:
        raise HTTPException(400, "No URL")
    args = base_args() + ["-J", "--flat-playlist", "--no-warnings"]
    if body.get("no_playlist"):
        args.append("--no-playlist")
    args += ["--", url]
    rc, out = await run_capture(args, 180)
    start = out.find("{")
    if rc != 0 or start < 0:
        errs = [l for l in out.splitlines() if l.startswith("ERROR")] or out.splitlines()[-3:]
        raise HTTPException(422, "\n".join(errs) or "yt-dlp could not read this URL")
    try:
        info = json.loads(out[start:])
    except json.JSONDecodeError:
        raise HTTPException(422, "Could not parse yt-dlp output")
    res = {k: info.get(k) for k in ("id", "title", "uploader", "channel", "duration", "thumbnail",
                                    "webpage_url", "extractor_key", "upload_date", "view_count",
                                    "description", "playlist_count", "live_status", "_type")}
    res["description"] = (res["description"] or "")[:1500]
    if info.get("_type") == "playlist":
        res["entries"] = [{
            "index": i + 1, "id": e.get("id"), "title": e.get("title") or e.get("url"),
            "duration": e.get("duration"), "url": e.get("url"), "uploader": e.get("uploader") or e.get("channel"),
        } for i, e in enumerate(info.get("entries") or []) if e]
        thumbs = info.get("thumbnails") or []
        res["thumbnail"] = res["thumbnail"] or (thumbs[-1]["url"] if thumbs else None)
    else:
        res["formats"] = [_fmt(f) for f in info.get("formats") or [] if f.get("format_id")]
        res["subtitles"] = sorted((info.get("subtitles") or {}).keys())
        res["auto_captions"] = sorted((info.get("automatic_captions") or {}).keys())
        res["chapters"] = [{"title": c.get("title"), "start": c.get("start_time")} for c in info.get("chapters") or []]
    return res


@app.post("/api/preview")
async def api_preview(request: Request):
    body = await request.json()
    return {"cmd": display_cmd(build_args(body.get("opts") or {}, body.get("url") or "URL"))}


URL_RE = re.compile(r"^\S+$")


@app.post("/api/jobs")
async def create_jobs(request: Request):
    body = await request.json()
    opts = body.get("opts") or {}
    urls = []
    for u in body.get("urls") or []:
        u = u.strip()
        if u and not u.startswith("#") and URL_RE.match(u) and u not in urls:
            urls.append(u)
    if not urls:
        raise HTTPException(400, "No valid URLs")
    if opts.get("deliver") not in ("server", "client", "both"):
        opts["deliver"] = "server"
    build_args(opts, urls[0])  # validate before queueing
    created = []
    for u in urls:
        j = Job(url=u, title=body.get("title") if len(urls) == 1 else "", opts=opts,
                deliver=opts["deliver"], client_id=str(body.get("client_id") or "")[:64])
        jobs[j.id] = j
        j.persist()
        publish_job(j)
        created.append(j.id)
    log_sys(f"Queued {len(created)} download(s)")
    kick()
    return {"ids": created}


@app.get("/api/jobs")
async def list_jobs():
    return sorted((j.to_dict() for j in jobs.values()), key=lambda d: d["created"], reverse=True)


def get_job(jid) -> Job:
    j = jobs.get(jid)
    if not j:
        raise HTTPException(404, "No such job")
    return j


@app.get("/api/jobs/{jid}/log")
async def job_log(jid: str):
    j = get_job(jid)
    try:
        lines = j.log_path.read_text(errors="replace").splitlines()
    except FileNotFoundError:
        lines = []
    return {"lines": lines[-MAX_LOG_LINES:], "truncated": len(lines) > MAX_LOG_LINES}


class _ZipSink:
    """Write-only, unseekable sink so zipfile streams with data descriptors."""

    def __init__(self):
        self.chunks: list[bytes] = []

    def write(self, b):
        self.chunks.append(bytes(b))
        return len(b)

    def flush(self):
        pass

    def take(self) -> bytes:
        out, self.chunks = b"".join(self.chunks), []
        return out


@app.get("/api/jobs/{jid}/zip")
async def job_zip(jid: str):
    j = get_job(jid)
    paths = [safe_rel(f) for f in j.files]
    paths = [p for p in paths if p.is_file()]
    if not paths:
        raise HTTPException(404, "No files left for this job")
    base = safe_rel(j.folder) if j.folder else DOWNLOADS

    def gen():
        sink = _ZipSink()
        with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True) as zf:
            for p in paths:
                try:
                    arc = str(p.relative_to(base))
                except ValueError:
                    arc = p.name
                with open(p, "rb") as src, zf.open(arc, "w", force_zip64=True) as dst:
                    while chunk := src.read(1 << 20):
                        dst.write(chunk)
                        yield sink.take()
                yield sink.take()
        yield sink.take()

    staged = [p for p in paths if staged_job(p) == j.id]
    loop = asyncio.get_running_loop()
    inner = gen

    def gen():  # noqa: F811
        yield from inner()
        if staged:
            loop.call_soon_threadsafe(schedule_unstage, j.id, staged)

    name = re.sub(r'[\\/:*?"<>|]+', "_", j.title or j.id)[:120] + ".zip"
    return StreamingResponse(gen(), media_type="application/zip",
                             headers={"Content-Disposition": f"attachment; filename*=UTF-8''{quote(name)}"})


async def cleanup_loop():
    """Remove browser-delivery staging copies after the retention period."""
    while True:
        try:
            root = DOWNLOADS / ".client"
            keep = float(settings.get("client_retention_hours", 24)) * 3600
            if root.is_dir():
                for d in root.iterdir():
                    if d.is_dir() and d.name not in active and now() - d.stat().st_mtime > keep:
                        shutil.rmtree(d, ignore_errors=True)
                        j = jobs.get(d.name)
                        if j and j.status == "done":
                            j.warning = "Temporary copy for browser download has expired"
                            j.files = []
                            j.persist()
                            publish_job(j)
                        log_sys(f"Removed expired browser-download staging folder {d.name}")
        except Exception as e:  # noqa: BLE001
            log_sys(f"Cleanup error: {e!r}")
        await asyncio.sleep(1800)


@app.post("/api/jobs/{jid}/cancel")
async def job_cancel(jid: str):
    await cancel_job(get_job(jid))
    return {"ok": True}


@app.post("/api/jobs/{jid}/retry")
async def job_retry(jid: str):
    j = get_job(jid)
    if j.status in ("running", "queued"):
        raise HTTPException(400, "Job is active")
    j.status, j.error, j.warning, j.percent, j.cancel_requested = "queued", "", "", 0.0, False
    j.created = now()
    j.persist()
    publish_job(j)
    kick()
    return {"ok": True}


@app.delete("/api/jobs/{jid}")
async def job_delete(jid: str):
    j = get_job(jid)
    if j.status in ("running",):
        raise HTTPException(400, "Cancel the job first")
    jobs.pop(jid, None)
    with db() as con:
        con.execute("DELETE FROM jobs WHERE id=?", (jid,))
    j.log_path.unlink(missing_ok=True)
    shutil.rmtree(DOWNLOADS / ".client" / jid, ignore_errors=True)
    hub.publish({"type": "job_removed", "id": jid})
    return {"ok": True}


@app.post("/api/jobs/clear")
async def jobs_clear(request: Request):
    body = await request.json()
    which = body.get("which", "finished")
    statuses = {"finished": ("done", "cancelled"), "failed": ("error", "interrupted"),
                "all": ("done", "cancelled", "error", "interrupted")}[which]
    for jid in [j.id for j in jobs.values() if j.status in statuses]:
        await job_delete(jid)
    return {"ok": True}


@app.get("/api/events")
async def events(request: Request):
    q: asyncio.Queue = asyncio.Queue(maxsize=5000)
    hub.subs.add(q)

    async def gen():
        try:
            yield f"data: {json.dumps({'type': 'status', 'status': status_dict()})}\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    ev = await asyncio.wait_for(q.get(), 15)
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
                    continue
                yield f"data: {json.dumps(ev)}\n\n"
        finally:
            hub.subs.discard(q)

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ---- filesystem

@app.get("/api/dirs")
async def list_dirs(path: str = ""):
    p = safe_rel(path)
    if not p.is_dir():
        raise HTTPException(404, "Not a folder")
    dirs = sorted((d.name for d in p.iterdir() if d.is_dir() and not d.name.startswith(".")), key=str.lower)
    return {"path": rel_of(p) if p != DOWNLOADS else "", "dirs": dirs}


@app.post("/api/dirs")
async def make_dir(request: Request):
    body = await request.json()
    p = safe_rel(body.get("path", ""))
    p.mkdir(parents=True, exist_ok=True)
    return {"path": rel_of(p)}


@app.get("/api/files")
async def list_files(path: str = ""):
    p = safe_rel(path)
    if not p.is_dir():
        raise HTTPException(404, "Not a folder")
    entries = []
    for e in p.iterdir():
        if e.name.startswith("."):
            continue
        try:
            st = e.stat()
        except OSError:
            continue
        entries.append({"name": e.name, "dir": e.is_dir(), "size": st.st_size if e.is_file() else None,
                        "mtime": st.st_mtime, "path": rel_of(e)})
    entries.sort(key=lambda x: (not x["dir"], -x["mtime"] if not x["dir"] else 0, x["name"].lower()))
    return {"path": rel_of(p) if p != DOWNLOADS else "", "entries": entries}


@app.get("/api/files/download")
async def download_file(path: str, inline: int = 0):
    p = safe_rel(path)
    if not p.is_file():
        raise HTTPException(404, "File not found")
    jid = staged_job(p)
    if jid and not inline:
        # Temporary "This computer" copy: stream it, then delete once fully sent.
        loop = asyncio.get_running_loop()
        size = p.stat().st_size

        def gen():
            with open(p, "rb") as f:
                while chunk := f.read(1 << 20):
                    yield chunk
            loop.call_soon_threadsafe(schedule_unstage, jid, [p])

        return StreamingResponse(gen(), media_type=mimetypes.guess_type(p.name)[0] or "application/octet-stream", headers={
            "Content-Length": str(size),
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(p.name)}"})
    return FileResponse(p, filename=p.name, content_disposition_type="inline" if inline else "attachment")


STAGE = DOWNLOADS / ".client"
UNSTAGE_GRACE = 60  # seconds after a completed transfer before the server copy is removed


def staged_job(p: Path) -> str | None:
    try:
        rel = p.resolve().relative_to(STAGE)
    except ValueError:
        return None
    return rel.parts[0] if len(rel.parts) > 1 else None


def schedule_unstage(jid: str, paths: list[Path]):
    asyncio.get_running_loop().call_later(UNSTAGE_GRACE, unstage, jid, paths)


def unstage(jid: str, paths: list[Path]):
    """Delete delivered temporary files; drop the job folder once nothing it produced is left."""
    try:
        for p in paths:
            p.unlink(missing_ok=True)
        j = jobs.get(jid)
        jobdir = STAGE / jid
        if j:
            j.files = [f for f in j.files if (DOWNLOADS / f).exists()]
        if not j or not j.files:
            shutil.rmtree(jobdir, ignore_errors=True)
        if j:
            if not j.files:
                j.warning = "Saved to your computer; the temporary server copy was deleted"
            j.persist()
            publish_job(j)
        log_sys(f"Removed {len(paths)} delivered temporary file(s) for job {jid}")
    except Exception as e:  # noqa: BLE001
        log_sys(f"Unstage error for {jid}: {e!r}")


@app.delete("/api/files")
async def delete_file(path: str):
    p = safe_rel(path)
    if p == DOWNLOADS:
        raise HTTPException(400, "Refusing to delete the downloads root")
    if p.is_dir():
        try:
            p.rmdir()
        except OSError:
            raise HTTPException(400, "Folder is not empty")
    elif p.exists():
        p.unlink()
    else:
        raise HTTPException(404, "Not found")
    return {"ok": True}


@app.exception_handler(HTTPException)
async def http_exc(request: Request, exc: HTTPException):
    return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)


app.mount("/", StaticFiles(directory=Path(__file__).parent / "static", html=True), name="static")
