#!/usr/bin/env python3
"""Build or stage the exact release transport for the pinned HACT observations."""
from __future__ import annotations

import argparse
from hashlib import file_digest, sha256
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import quote
from urllib.request import Request, urlopen
from zipfile import ZIP_STORED, ZipFile, ZipInfo

INDEX = "OBSERVATION_ARCHIVE.json"
RELEASE = "OBSERVATION_RELEASE.json"
API = "https://api.github.com/repos/"
MAX_ASSET = 64 * 1024**2


def git_blob(root: Path, name: str) -> bytes:
    prefix = subprocess.check_output(["git", "-C", root, "rev-parse", "--show-prefix"], text=True).strip()
    blob = subprocess.check_output(["git", "-C", root, "show", "HEAD:" + prefix + name])
    local = root / name
    if local.is_symlink() or not local.is_file() or local.read_bytes() != blob:
        raise ValueError(f"{name} differs from the pinned Git blob")
    return blob


def files(index: bytes) -> dict[str, tuple[int, str]]:
    spec = json.loads(index)
    if spec.get("schema") != "hact-observation-archive-1":
        raise ValueError("unsupported observation archive index")
    parts = {}
    for item in spec["parts"]:
        path = item["path"]
        parsed = PurePosixPath(path)
        if parsed.as_posix() != path or parsed.is_absolute() or ".." in parsed.parts or "\\" in path:
            raise ValueError("unsafe archive part path")
        if path in parts or not 0 < item["bytes"] <= MAX_ASSET or not re.fullmatch("[a-f0-9]{64}", item["sha256"]):
            raise ValueError("invalid archive part identity")
        parts[path] = item["bytes"], item["sha256"]
    if not parts or sum(size for size, _ in parts.values()) > MAX_ASSET:
        raise ValueError("invalid observation payload size")
    return parts


def exact_file(base: Path, path: str) -> Path:
    target = base
    for part in PurePosixPath(path).parts:
        target = target / part
        if target.is_symlink():
            raise ValueError("archive path contains a symlink")
    return target


def build(root: Path, asset: Path) -> dict:
    index = git_blob(root, INDEX)
    parts = files(index)
    with ZipFile(asset, "x", compression=ZIP_STORED) as out:
        for path, (size, expected) in sorted(parts.items()):
            data = exact_file(root, path).read_bytes()
            if len(data) != size or sha256(data).hexdigest() != expected:
                raise ValueError(f"source part changed: {path}")
            item = ZipInfo(path)
            item.create_system = 3
            item.external_attr = 0o100644 << 16
            out.writestr(item, data)
    with asset.open("rb") as stream:
        digest = file_digest(stream, "sha256").hexdigest()
    return {"name": asset.name, "bytes": asset.stat().st_size, "sha256": digest,
            "index_sha256": sha256(index).hexdigest(), "parts": len(parts)}


def release_metadata(root: Path, index: bytes) -> dict:
    release = json.loads(git_blob(root, RELEASE))
    if (release.get("schema") != 1 or release.get("index_sha256") != sha256(index).hexdigest()
            or not re.fullmatch(r"[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+", release.get("repository", ""))
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", release.get("tag", ""))
            or not re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", release.get("name", ""))
            or not re.fullmatch(r"[a-f0-9]{64}", release.get("sha256", ""))):
        raise ValueError("invalid pinned observation release contract")
    for key in ("release_id", "asset_id", "bytes"):
        if type(release.get(key)) is not int or release[key] <= 0:
            raise ValueError("invalid pinned observation release identity")
    if release["bytes"] > MAX_ASSET:
        raise ValueError("observation asset exceeds size budget")
    return release


def request(url: str, accept: str):
    return urlopen(Request(url, headers={"User-Agent": "future-code-hact", "Accept": accept}), timeout=60)


def verify_release(release: dict) -> None:
    url = API + release["repository"] + "/releases/tags/" + quote(release["tag"], safe="")
    with request(url, "application/vnd.github+json") as response:
        data = json.loads(response.read(2 * 1024**2))
    if data.get("id") != release["release_id"] or data.get("immutable") is not True or data.get("draft") is not False:
        raise ValueError("observation release is absent, changed, or mutable")
    asset = next((row for row in data.get("assets", []) if row.get("id") == release["asset_id"]), {})
    if asset.get("name") != release["name"] or asset.get("size") != release["bytes"] or asset.get("state") != "uploaded":
        raise ValueError("observation release asset identity changed")


def unpack(asset: Path, cache: Path, parts: dict, release: dict) -> None:
    if asset.stat().st_size != release["bytes"]:
        raise ValueError("observation release asset size mismatch")
    with asset.open("rb") as stream:
        if file_digest(stream, "sha256").hexdigest() != release["sha256"]:
            raise ValueError("observation release asset SHA-256 mismatch")
    with ZipFile(asset) as evidence:
        names = evidence.namelist()
        if len(names) != len(parts) or set(names) != set(parts):
            raise ValueError("observation release inventory mismatch")
        reports = []
        for path, (size, expected) in parts.items():
            item = evidence.getinfo(path)
            if item.file_size != size or (item.external_attr >> 16) & 0o170000 == 0o120000:
                raise ValueError("invalid observation release member")
            data = evidence.read(item)
            if sha256(data).hexdigest() != expected:
                raise ValueError("observation release part mismatch")
            reports.append((exact_file(cache, path), data))
        for target, data in reports:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)


def stage(root: Path, cache: Path, archive: Path | None = None) -> dict:
    if cache.resolve().is_relative_to(root) or ".." in cache.parts or any(p.is_symlink() for p in [cache, *cache.parents]):
        raise ValueError("cache must be an external regular directory")
    index = git_blob(root, INDEX)
    release = release_metadata(root, index)
    if archive is not None:
        unpack(archive, cache, files(index), release)
    else:
        verify_release(release)
        with TemporaryDirectory(prefix="hact-release-") as scratch:
            local = Path(scratch) / "archive.zip"
            url = API + release["repository"] + "/releases/assets/" + str(release["asset_id"])
            with request(url, "application/octet-stream") as response, local.open("xb") as out:
                remaining = release["bytes"] + 1
                while remaining and (data := response.read(min(1024**2, remaining))):
                    out.write(data)
                    remaining -= len(data)
            unpack(local, cache, files(index), release)
    return {"status": "PASS", "asset_id": release["asset_id"], "bytes": release["bytes"]}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--build", type=Path)
    mode.add_argument("--cache", type=Path)
    parser.add_argument("--offline-asset", type=Path)
    args = parser.parse_args()
    root = args.root.resolve()
    result = build(root, args.build) if args.build else stage(root, args.cache.absolute(), args.offline_asset)
    print(json.dumps(result, indent=2))
