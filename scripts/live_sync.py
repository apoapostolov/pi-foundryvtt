#!/usr/bin/env python3
"""Copy a Foundry module checkout into Data/modules with a size+hash gate."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path

ALLOWLIST = (
    "module.json",
    "system.json",
    "scripts",
    "styles",
    "languages",
    "lang",
    "templates",
    "packs",
    "assets",
    "data",
    "media",
)
NEVER = {".git", "node_modules", ".pi", ".cache", "__pycache__", "dev", "tests"}
NEVER_FILES = {"module.zip", "system.zip"}
DEFAULT_DATA = Path(os.environ.get("FVTT_MODULES_DIR") or Path.home() / "FoundryData.14" / "Data" / "modules")


def md5_bytes(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def read_id(src: Path) -> str:
    for name in ("module.json", "system.json"):
        manifest = src / name
        if manifest.is_file():
            data = json.loads(manifest.read_text(encoding="utf-8"))
            mid = str(data.get("id") or "").strip()
            if mid:
                return mid
    raise SystemExit(f"no module.json/system.json id in {src}")


def iter_rel(src: Path, *, full: bool, files: list[str] | None) -> list[Path]:
    if files:
        out = []
        for raw in files:
            rel = Path(raw)
            if rel.is_absolute():
                rel = rel.relative_to(src)
            path = src / rel
            if not path.exists():
                raise SystemExit(f"missing {path}")
            if path.is_dir():
                out.extend(p.relative_to(src) for p in path.rglob("*") if p.is_file())
            else:
                out.append(rel)
        return out

    out = []
    if full:
        for p in src.rglob("*"):
            if not p.is_file():
                continue
            rel = p.relative_to(src)
            if any(part in NEVER for part in rel.parts):
                continue
            if rel.name in NEVER_FILES:
                continue
            out.append(rel)
        return out

    for name in ALLOWLIST:
        root = src / name
        if root.is_file():
            out.append(Path(name))
        elif root.is_dir():
            out.extend(p.relative_to(src) for p in root.rglob("*") if p.is_file())
    return out


def copy_one(src: Path, dest: Path, rel: Path, *, dry: bool) -> dict:
    source = src / rel
    data = source.read_bytes()
    rec = {"rel": str(rel).replace("\\", "/"), "bytes": len(data), "md5": md5_bytes(data)}
    if rec["bytes"] == 0:
        rec["error"] = "empty source"
        return rec
    target = dest / rel
    if dry:
        rec["dry"] = True
        return rec
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(target.name + ".sync-tmp")
    try:
        tmp.write_bytes(data)
        if tmp.stat().st_size != rec["bytes"] or md5_bytes(tmp.read_bytes()) != rec["md5"]:
            rec["error"] = "temp write mismatch"
            return rec
        os.replace(tmp, target)
    finally:
        if tmp.exists():
            tmp.unlink()
    written = target.read_bytes()
    if len(written) == 0 or len(written) != rec["bytes"] or md5_bytes(written) != rec["md5"]:
        rec["error"] = "dest hash mismatch"
    return rec


def prune(dest: Path, keep: set[str]) -> list[str]:
    removed = []
    if not dest.is_dir():
        return removed
    for p in dest.rglob("*"):
        if not p.is_file():
            continue
        rel = str(p.relative_to(dest)).replace("\\", "/")
        if rel.endswith(".sync-tmp"):
            p.unlink()
            continue
        if rel not in keep:
            p.unlink()
            removed.append(rel)
    return removed


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("src", type=Path, help="module checkout")
    parser.add_argument("--dest", type=Path, help="override Data/modules/<id>")
    parser.add_argument(
        "--files",
        action="append",
        default=[],
        help="relative file or dir (repeatable)",
    )
    parser.add_argument("--full", action="store_true", help="whole tree minus never-copy")
    parser.add_argument("--delete", action="store_true", help="remove dest files not in this sync set")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--data-root", type=Path, default=Path(os.environ.get("FOUNDRY_MODULES", DEFAULT_DATA)))
    args = parser.parse_args()

    src = args.src.resolve()
    if not src.is_dir():
        print(f"src is not a directory: {src}", file=sys.stderr)
        return 2

    dest = (args.dest or (args.data_root / read_id(src))).resolve()
    rels = iter_rel(src, full=args.full, files=args.files)
    copied = []
    failed = []
    for rel in rels:
        rec = copy_one(src, dest, rel, dry=args.dry_run)
        if rec.get("error"):
            failed.append(rec)
        else:
            copied.append(rec)

    removed = []
    if args.delete and not args.dry_run and not failed:
        keep = {c["rel"] for c in copied}
        removed = prune(dest, keep)

    report = {
        "ok": not failed,
        "src": str(src),
        "dest": str(dest),
        "copied": copied,
        "failed": failed,
        "removed": removed,
        "count": len(copied),
    }
    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(f"{src} → {dest}")
        print(f"copied {len(copied)}  failed {len(failed)}  removed {len(removed)}")
        for rec in failed:
            print(f"FAIL {rec['rel']}: {rec['error']}", file=sys.stderr)
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
