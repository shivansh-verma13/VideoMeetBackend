#!/usr/bin/env python3
"""Offline build-side materialization for the isolated, reviewed-only Render rehearsal.
No request endpoint, credential handling, shipping, or production integration.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import tempfile
import zipfile

PREFIX = "caption-model-files/vosk-en-0.15/"
ZIP_ROOT = "vosk-model-small-en-us-0.15/"
MAX_ARCHIVE = 45_000_000
MAX_ASSETS = 85 * 1024 * 1024
SHA = re.compile(r"[a-f0-9]{64}")
SAFE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*")
OTHER = ("__private-react-review/assets/", "__caption-review/", "__private-review/notices/")
TYPES = {"text/html","text/javascript","text/css","text/plain","application/json",
         "application/wasm","application/octet-stream","font/ttf","image/webp","image/png","image/x-icon"}

def fail(reason):
    raise ValueError(reason)

def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()

def safe(path):
    return isinstance(path, str) and len(path) <= 180 and all(SAFE.fullmatch(part) for part in path.split("/"))

def exact_file(p):
    return p.is_file() and not p.is_symlink() and p.resolve(strict=True) == p.absolute()

def copy_verified(source, dest, expected, size):
    dest.parent.mkdir(parents=True, exist_ok=True)
    h=hashlib.sha256()
    count=0
    with dest.open("xb") as out:
        while chunk := source.read(min(128*1024, size-count+1)):
            count+=len(chunk)
            if count>size:
                fail("Asset larger than its reviewed size")
            out.write(chunk)
            h.update(chunk)
    if count!=size or h.hexdigest()!=expected:
        fail("Asset differs from its reviewed checksum")

def materialize(manifest, manifest_sha, package, archive, archive_sha, destination):
    if not SHA.fullmatch(manifest_sha) or not SHA.fullmatch(archive_sha):
        fail("Missing exact review pins")
    if not exact_file(manifest) or not 0 < manifest.stat().st_size <= 64*1024:
        fail("Invalid manifest path or size")
    if not package.is_dir() or package.absolute()!=package.resolve():
        fail("Invalid private package directory")
    if not exact_file(archive) or not 0 < archive.stat().st_size <= MAX_ARCHIVE:
        fail("Invalid publisher archive path or size")
    if digest(manifest)!=manifest_sha or digest(archive)!=archive_sha:
        fail("Input differs from reviewed checksum")
    raw=manifest.read_bytes()
    value=json.loads(raw)
    files=value.get("files") if isinstance(value,dict) else None
    if not isinstance(value,dict) or value.get("scope")!="private-reviewed-caption-stage" or not isinstance(files,list) or not 1 <= len(files) <= 100:
        fail("Unsupported manifest")
    seen=set()
    total=0
    models=0
    for item in files:
        if not isinstance(item,dict) or set(item)!={"route","file","bytes","sha256","type"}:
            fail("Invalid manifest row")
        file=item["file"]
        size=item["bytes"]
        if (not safe(file) or file in seen or item["route"]!="/"+file or
            file!="__private-react-review/index.html" and not file.startswith((*OTHER,PREFIX)) or
            type(size) is not int or not 1 <= size <= 64*1024*1024 or
            not isinstance(item["sha256"],str) or not SHA.fullmatch(item["sha256"]) or item["type"] not in TYPES):
            fail("Invalid manifest path, checksum, size or media type")
        total+=size
        models+=file.startswith(PREFIX)
        seen.add(file)
    necessary={"__private-react-review/index.html","__caption-review/vosk-loader.wasm",
        "__private-review/notices/THIRD-PARTY-NOTICES.txt"}
    if total>MAX_ASSETS or models!=14 or not necessary.issubset(seen):
        fail("Incomplete reviewed asset set or cap exceeded")
    if destination.exists() or destination.is_symlink() or destination.parent.absolute()!=destination.parent.resolve():
        fail("Output must be new, under a real directory")
    tmp=Path(tempfile.mkdtemp(prefix=".reviewed-assets-",dir=destination.parent))
    try:
        with zipfile.ZipFile(archive) as zipped:
            names=zipped.namelist()
            if len(names)!=len(set(names)) or len(names)>100:
                fail("Unexpected publisher archive entries")
            for item in files:
                name=item["file"]
                dest=tmp/"files"/name
                if name.startswith(PREFIX):
                    approved=ZIP_ROOT+name.removeprefix(PREFIX)
                    member=zipped.getinfo(approved)
                    mode=(member.external_attr>>16)&0o170000
                    if member.is_dir() or mode not in {0,stat.S_IFREG} or member.file_size!=item["bytes"]:
                        fail("Publisher archive model entry differs from reviewed inventory")
                    stream=zipped.open(member)
                else:
                    p=package.joinpath(*PurePosixPath(name).parts)
                    if not exact_file(p) or p.stat().st_size!=item["bytes"]:
                        fail("Missing reviewed private-package file")
                    stream=p.open("rb")
                with stream:
                    copy_verified(stream,dest,item["sha256"],item["bytes"])
        (tmp/"manifest.json").write_bytes(raw)
        os.rename(tmp,destination)
    finally:
        if tmp.exists():
            shutil.rmtree(tmp)
    return {"files":len(files),"modelFiles":models,"bytes":total,"manifestSha256":manifest_sha}

def main():
    p=argparse.ArgumentParser()
    for name in ("manifest","package","archive","destination"):
        p.add_argument("--"+name,required=True,type=Path)
    p.add_argument("--manifest-sha",required=True)
    p.add_argument("--archive-sha",required=True)
    a=p.parse_args()
    try:
        print(json.dumps(materialize(a.manifest,a.manifest_sha,a.package,a.archive,a.archive_sha,a.destination)))
    except (OSError,ValueError,KeyError,TypeError,RuntimeError,zipfile.BadZipFile):
        p.exit(1,"Private assembly failed; check exact files, sizes and hashes. No output admitted.\n")

if __name__=="__main__":
    main()
