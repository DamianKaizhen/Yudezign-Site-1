"""Trade-show lead drop: www.yudezign.com -> Google Drive, per LEADS-SPEC.md.

Runs on UFS-DAMIAN (the only writer of leads-*.*). Pulls every lead from the
site's master list and writes, per show (event code):

    00_ADMIN/SYNC/LEADS/leads-<EVENT>.jsonl          append-only, one line per new or changed lead
    00_ADMIN/SYNC/LEADS/leads-<EVENT>.csv            one row per lead (latest version), Excel-ready
    00_ADMIN/SYNC/LEADS/leads-<EVENT>.manifest.json  written LAST: record count + sha256 of the jsonl

Each file is written to *.tmp and os.replace()d into place. A run with nothing
new touches no files, so it is safe to schedule every two hours. It also reads
_ingested/<EVENT>.ack.json (written by COLFAX) and reports how far ingest got.

Follow-up cadence (the rest of the "lead engine" in the spec) is not built yet.

Usage:
    python lead_engine.py                 # write the drop
    python lead_engine.py --dry-run       # show what would change, write nothing
    python lead_engine.py --set-pass X    # store the sync pass (once per PC)

The sync pass is HMAC-SHA256(BOOTH_ENC_KEY, 'leads-drop-v1') in base64url (see
api/_lib/leadStore.ts). It is stored in %LOCALAPPDATA%\\yudezign-leads\\config.json,
never in the repo.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import io
import json
import os
import sys
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

SITE = "https://www.yudezign.com"
DROP_DIR = Path(r"G:\My Drive\PROJECTS-YUDEZIGN\00_ADMIN\SYNC\LEADS")
CONFIG = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "yudezign-leads" / "config.json"
LOG = CONFIG.parent / "lead_engine.log"
HOST = os.environ.get("COMPUTERNAME", "UFS-DAMIAN")

# LEADS-SPEC §3 field order. The CSV drops the fields listed in §4.
SPEC_FIELDS = [
    "schema_version", "lead_id", "captured_at", "received_at", "event_code", "event_name",
    "booth_day", "capture_mode", "staff_initials", "name", "company", "title", "email",
    "phone", "phone_raw", "zip", "segment", "interests", "timeline", "scope_note", "source",
    "source_note", "consent_email", "card_photo_urls", "photo_dropped", "ack_sent_at",
    "ack_error", "disposition", "last_touch_at", "touch_count", "notes_internal",
    "possible_duplicate_of", "spam_reason", "client_meta",
]
CSV_EXCLUDED = {"schema_version", "event_name", "ack_error", "spam_reason", "client_meta"}
CSV_FIELDS = [f for f in SPEC_FIELDS if f not in CSV_EXCLUDED]


def log(msg: str) -> None:
    line = f"{datetime.now().isoformat(timespec='seconds')} {msg}"
    print(line)
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with LOG.open("a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass


def load_pass() -> str:
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8"))["sync_pass"]
    except (OSError, KeyError, ValueError):
        sys.exit(f"No sync pass stored. Run: python lead_engine.py --set-pass <pass>  ({CONFIG})")


def fetch_leads(site: str, sync_pass: str) -> list[dict]:
    req = urllib.request.Request(
        f"{site}/api/admin/leads?resource=leads",
        headers={"X-Leads-Sync": sync_pass, "User-Agent": "lead-drop/1.0", "Cache-Control": "no-cache"},
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            body = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        sys.exit(f"Site refused the export ({e.code}). Check the sync pass and that BOOTH_ENC_KEY is unchanged.")
    except (urllib.error.URLError, TimeoutError) as e:
        sys.exit(f"Could not reach {site}: {e}")
    for err in body.get("errors") or []:
        log(f"WARNING: site could not read a lead: {err}")
    return body.get("data") or []


def canon(lead: dict) -> str:
    return json.dumps(lead, sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def atomic_write(path: Path, data: bytes) -> None:
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def csv_cell(value) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list):
        value = "|".join(str(v) for v in value)
    text = str(value)
    # Stop Excel treating typed text as a formula. Phone numbers (+1713...) are left alone.
    if text[:1] in ("=", "@", "\t", "\r") or (text[:1] in ("+", "-") and not text[1:].replace(" ", "").isdigit()):
        text = "'" + text
    return text


def build_csv(leads: list[dict]) -> bytes:
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\r\n")
    w.writerow(CSV_FIELDS)
    for lead in leads:
        w.writerow([csv_cell(lead.get(f)) for f in CSV_FIELDS])
    return ("\ufeff" + buf.getvalue()).encode("utf-8")


def read_existing(jsonl: Path) -> tuple[bytes, dict[str, dict]]:
    """Existing file bytes and the last version of each lead in it (last line wins)."""
    if not jsonl.exists():
        return b"", {}
    raw = jsonl.read_bytes()
    latest: dict[str, dict] = {}
    for line in raw.decode("utf-8").splitlines():
        if line.strip():
            rec = json.loads(line)
            latest[rec["lead_id"]] = rec
    return raw, latest


def write_event(event: str, leads: list[dict], drop: Path, dry_run: bool) -> None:
    jsonl = drop / f"leads-{event}.jsonl"
    csv_path = drop / f"leads-{event}.csv"
    manifest = drop / f"leads-{event}.manifest.json"

    conflicted = [p.name for p in drop.glob(f"leads-{event}*") if "(" in p.name or "conflict" in p.name.lower()]
    if conflicted:
        log(f"WARNING {event}: Drive conflicted copies present, review by hand: {conflicted}")

    raw, latest = read_existing(jsonl)
    changed = sorted(
        (l for l in leads if canon(l) != canon(latest.get(l["lead_id"], {}))),
        key=lambda l: (l.get("received_at") or "", l["lead_id"]),
    )
    files_present = jsonl.exists() and csv_path.exists() and manifest.exists()
    if not changed and files_present:
        log(f"{event}: up to date ({len(latest)} leads)")
        return

    new_lines = "".join(json.dumps(l, ensure_ascii=False, separators=(",", ":")) + "\n" for l in changed)
    if raw and not raw.endswith(b"\n"):
        raw += b"\n"
    jsonl_bytes = raw + new_lines.encode("utf-8")

    for l in changed:
        latest[l["lead_id"]] = l
    rows = sorted(latest.values(), key=lambda l: (l.get("received_at") or "", l["lead_id"]))
    record_count = sum(1 for ln in jsonl_bytes.splitlines() if ln.strip())

    log(f"{event}: {len(changed)} new or changed -> {record_count} lines, {len(rows)} leads")
    if dry_run:
        return

    atomic_write(jsonl, jsonl_bytes)
    atomic_write(csv_path, build_csv(rows))
    received = [l.get("received_at") for l in rows if l.get("received_at")]
    meta = {
        "schema_version": 1,
        "event_code": event,
        "generated_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "generator": "lead_engine.py",
        "host": HOST,
        "record_count": record_count,
        "content_sha256": hashlib.sha256(jsonl_bytes).hexdigest(),
        "first_received_at": min(received) if received else None,
        "last_received_at": max(received) if received else None,
    }
    atomic_write(manifest, (json.dumps(meta, indent=2) + "\n").encode("utf-8"))  # commit marker, always last


def report_acks(drop: Path, events: list[str]) -> None:
    for event in events:
        ack = drop / "_ingested" / f"{event}.ack.json"
        manifest = drop / f"leads-{event}.manifest.json"
        if not ack.exists():
            log(f"{event}: not ingested by the CRM yet")
            continue
        try:
            a = json.loads(ack.read_text(encoding="utf-8"))
            total = json.loads(manifest.read_text(encoding="utf-8")).get("record_count") if manifest.exists() else "?"
            errs = len(a.get("errors") or [])
            log(f"{event}: CRM ingested {a.get('record_count')} of {total} at {a.get('ingested_at')}"
                + (f", {errs} errors" if errs else ""))
        except (OSError, ValueError) as e:
            log(f"{event}: ack file unreadable: {e}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--site", default=SITE)
    ap.add_argument("--drop-dir", type=Path, default=DROP_DIR)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--set-pass", metavar="PASS")
    args = ap.parse_args()

    if args.set_pass:
        CONFIG.parent.mkdir(parents=True, exist_ok=True)
        CONFIG.write_text(json.dumps({"sync_pass": args.set_pass.strip()}), encoding="utf-8")
        print(f"Stored in {CONFIG}")
        return

    if not args.drop_dir.parent.exists():
        sys.exit(f"Drive folder not available: {args.drop_dir.parent} (is Google Drive running?)")
    args.drop_dir.mkdir(exist_ok=True)

    leads = fetch_leads(args.site.rstrip("/"), load_pass())
    by_event: dict[str, list[dict]] = {}
    for lead in leads:
        by_event.setdefault(lead.get("event_code") or "UNKNOWN", []).append(lead)

    if not by_event:
        log("no leads on the site yet")
    for event in sorted(by_event):
        write_event(event, by_event[event], args.drop_dir, args.dry_run)
    report_acks(args.drop_dir, sorted(by_event))


if __name__ == "__main__":
    main()
