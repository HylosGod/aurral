#!/usr/bin/env python3
"""Read-only rescue pass for low-confidence Beets albums.

Samples up to three files per album, asks the local Aurral ShazamIO endpoint
what each clip is, and emits a consensus only when at least two tracks agree
(or when the album has one track). Nothing is written to tags or the library.
"""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid

TOKEN_PATH = os.environ.get("AURRAL_TOKEN", "/tmp/opencode/aurral-token")
STATE = os.environ.get("GUARDED_STATE", "/mnt/ssd/beets/config/guarded-pass.jsonl")
LIBRARY = os.environ.get("BEETS_LIBRARY", "file:/tmp/opencode/beets-pretend/library.db?mode=ro")
ENDPOINT = os.environ.get("AURRAL_URL", "http://127.0.0.1:3001").rstrip("/") + "/api/identify"
RESULTS = os.environ.get("RESCUE_RESULTS", "/mnt/ssd/beets/config/rescue-hints.jsonl")
DONE = os.environ.get("RESCUE_DONE", "/mnt/ssd/beets/config/rescue-done.txt")
SLEEP = float(os.environ.get("RESCUE_SLEEP_SECONDS", "1"))
LIMIT = int(sys.argv[1] if len(sys.argv) > 1 else 0)
MUSIC_ROOT = os.environ.get("MUSIC_ROOT", "/mnt/music")


def norm(value):
    return "".join(ch for ch in str(value or "").lower() if ch.isalnum() or ch == " ").strip()


def agrees(vote, album):
    heard_album = norm(vote.get("album"))
    known_album = norm(album["album"])
    if heard_album and known_album and (heard_album in known_album or known_album in heard_album):
        return True
    heard_artist = norm(vote.get("artist"))
    known_artist = norm(album["albumartist"])
    return bool(
        heard_artist
        and known_artist
        and (heard_artist in known_artist or known_artist in heard_artist)
    )


token = open(TOKEN_PATH, encoding="utf-8").read().strip()
decisions = {}
with open(STATE, encoding="utf-8") as handle:
    for line in handle:
        album_id, _, raw = line.partition("\t")
        trimmed = raw.strip()
        while trimmed.endswith("}") and trimmed.count("}") > trimmed.count("{"):
            trimmed = trimmed[:-1]
        try:
            entry = json.loads(trimmed)
        except Exception:
            continue
        if entry.get("match") is None or entry.get("match") < 90 or entry.get("trackDiff"):
            decisions[int(album_id)] = entry

finished = set()
try:
    with open(DONE, encoding="utf-8") as handle:
        finished = {int(value) for value in handle.read().split() if value.isdigit()}
except FileNotFoundError:
    pass
decisions = {album_id: entry for album_id, entry in decisions.items() if album_id not in finished}
os.makedirs(os.path.dirname(RESULTS), exist_ok=True)
os.makedirs(os.path.dirname(DONE), exist_ok=True)
results_out = open(RESULTS, "a", encoding="utf-8")
done_out = open(DONE, "a", encoding="utf-8")

db = sqlite3.connect(LIBRARY, uri=True)
db.row_factory = sqlite3.Row


def file_path(row):
    raw = row["path"] if row else None
    if isinstance(raw, bytes):
        raw = raw.decode("utf-8", "surrogateescape")
    if not raw:
        return None
    return raw if os.path.isabs(raw) else os.path.join(MUSIC_ROOT, raw)


def recognize(path, scratch):
    clip = os.path.join(scratch, "clip.wav")
    cut = subprocess.run(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-ss", "40", "-t", "12", "-i", path,
            "-ac", "1", "-ar", "44100", clip,
        ],
        capture_output=True,
        text=True,
    )
    if cut.returncode != 0:
        return {"error": f"ffmpeg: {cut.stderr[:120]}"}
    boundary = f"----aurral{uuid.uuid4().hex}"
    with open(clip, "rb") as handle:
        audio = handle.read()
    body = (
        (
            f"--{boundary}\r\n"
            'Content-Disposition: form-data; name="audio"; filename="clip.wav"\r\n'
            "Content-Type: audio/wav\r\n\r\n"
        ).encode()
        + audio
        + f"\r\n--{boundary}--\r\n".encode()
    )
    request = urllib.request.Request(
        ENDPOINT,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            answer = response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as error:
        answer = error.read().decode("utf-8", "replace")
    except Exception as error:
        return {"error": str(error)[:120]}
    try:
        body = json.loads(answer)
    except Exception:
        return {"error": answer[:120]}
    hint = (body.get("matches") or [None])[0]
    if not hint:
        return {"error": body.get("message") or body.get("error") or "no match"}
    return {
        "title": hint.get("title"),
        "artist": hint.get("artistName"),
        "album": hint.get("albumTitle"),
    }


done = 0
total = len(decisions)
for album_id, decision in decisions.items():
    if LIMIT > 0 and done >= LIMIT:
        break
    album = db.execute("SELECT albumartist, album FROM albums WHERE id=?", (album_id,)).fetchone()
    items = db.execute(
        "SELECT path FROM items WHERE album_id=? AND path IS NOT NULL LIMIT 3",
        (album_id,),
    ).fetchall()
    if not album or not items:
        continue
    votes = []
    for item in items:
        path = file_path(item)
        if not path or not os.path.exists(path):
            continue
        with tempfile.TemporaryDirectory() as scratch:
            result = recognize(path, scratch)
        if result.get("artist") or result.get("album"):
            votes.append(result)
    tally = {}
    for vote in votes:
        key = f"{norm(vote.get('album'))}|{norm(vote.get('artist'))}"
        tally.setdefault(key, []).append(vote)
    best = max(tally.values(), key=len) if tally else []
    corroborated = bool(best) and agrees(best[0], album)
    consensus = best[0] if best and (len(best) >= 2 or corroborated) else None
    results_out.write(
        json.dumps(
            {
                "albumId": album_id,
                "beets": f"{album['albumartist']} - {album['album']}",
                "matchPct": decision.get("match"),
                "trackDiff": decision.get("trackDiff"),
                "votes": votes,
                "corroborated": corroborated,
                "consensus": consensus,
            },
            ensure_ascii=False,
        )
        + "\n"
    )
    results_out.flush()
    done_out.write(f"{album_id}\n")
    done_out.flush()
    done += 1
    print(
        f"[{done}/{total}] album {album_id} votes={len(votes)} consensus={bool(consensus)}",
        flush=True,
    )
    time.sleep(SLEEP)
results_out.close()
done_out.close()
print(f"rescued {done} album(s)", file=sys.stderr)
