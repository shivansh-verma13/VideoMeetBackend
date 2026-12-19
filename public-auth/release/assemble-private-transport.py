#!/usr/bin/env python3
"""Reassemble a vetted private Git checkout, then verify the exact Render asset set."""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import re
import tempfile
import zipfile

spec=importlib.util.spec_from_file_location("reviewed_assets",Path(__file__).with_name("materialize-reviewed-assets.py"))
assets=importlib.util.module_from_spec(spec)
spec.loader.exec_module(assets)

def load(path,cap):
    if not assets.exact_file(path) or not 0 < path.stat().st_size <= cap:
        assets.fail("Missing or oversized transport input")
    return path.read_bytes()

def assemble(transport, expected, model, dest):
    if not transport.is_dir() or transport.resolve()!=transport.absolute():
        assets.fail("Private checkout must be a real local directory")
    raw=load(transport/"transport.json",16_384)
    if hashlib.sha256(raw).hexdigest()!=expected:
        assets.fail("Private transport identity mismatch")
    spec=json.loads(raw)
    required={"scope","packageBytes","packageSha256","manifestSha256","modelArchiveSha256","parts"}
    if not isinstance(spec,dict) or set(spec)!=required or spec["scope"]!="private-reviewed-only-caption-media":
        assets.fail("Not a reviewed-only artifact")
    if (type(spec["packageBytes"]) is not int or not 1 <= spec["packageBytes"] <= 5*1024*1024
        or not isinstance(spec["parts"],list) or not 1 <= len(spec["parts"]) <= 64
        or not all(isinstance(spec[k],str) and assets.SHA.fullmatch(spec[k])
                   for k in ("packageSha256","manifestSha256","modelArchiveSha256"))):
        assets.fail("Invalid private transport limits")
    manifest=transport/"manifest.json"
    raw_manifest=load(manifest,64*1024)
    if hashlib.sha256(raw_manifest).hexdigest()!=spec["manifestSha256"]:
        assets.fail("Manifest identity mismatch")
    rows=json.loads(raw_manifest)["files"]
    files={x["file"]:x for x in rows if not x["file"].startswith(assets.PREFIX)}
    if len(files)!=len(rows)-14 or len(rows)>100:
        assets.fail("Unexpected private file inventory")
    with tempfile.TemporaryDirectory(prefix=".reviewed-transport-",dir=dest.parent) as folder:
        work=Path(folder)
        zip_path=work/"private-data.zip"
        size=0
        h=hashlib.sha256()
        with zip_path.open("xb") as out:
            for i,part in enumerate(spec["parts"]):
                if (not isinstance(part,dict) or set(part)!={"file","bytes","sha256"}
                   or part["file"]!=f"part-{i:03d}.bin" or type(part["bytes"]) is not int
                   or not 1<=part["bytes"]<=80*1024):
                    assets.fail("Invalid transport part index")
                b=load(transport/part["file"],80*1024)
                if len(b)!=part["bytes"] or hashlib.sha256(b).hexdigest()!=part["sha256"]:
                    assets.fail("Private transport part differs from its pin")
                size+=len(b)
                if size>spec["packageBytes"]:
                    assets.fail("Transport expands beyond its limit")
                out.write(b)
                h.update(b)
        if size!=spec["packageBytes"] or h.hexdigest()!=spec["packageSha256"]:
            assets.fail("Reassembled private ZIP identity mismatch")
        package=work/"package"
        package.mkdir()
        with zipfile.ZipFile(zip_path) as archive:
            if len(archive.namelist())!=len(files) or set(archive.namelist())!=set(files):
                assets.fail("Private ZIP contains unexpected data")
            for name,row in files.items():
                if not assets.safe(name) or type(row["bytes"]) is not int or not 1<=row["bytes"]<=5*1024*1024:
                    assets.fail("Invalid private asset name or size")
                info=archive.getinfo(name)
                if info.is_dir() or info.file_size!=row["bytes"] or (info.external_attr>>16)&0o170000 not in (0,0o100000):
                    assets.fail("Invalid private ZIP entry")
                with archive.open(info) as stream:
                    assets.copy_verified(stream,package/name,row["sha256"],row["bytes"])
        return assets.materialize(manifest,spec["manifestSha256"],package,model,spec["modelArchiveSha256"],dest)

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--private-checkout",type=Path,required=True)
    p.add_argument("--index-sha256",required=True)
    p.add_argument("--upstream-model",type=Path,required=True)
    p.add_argument("--destination",type=Path,required=True)
    a=p.parse_args()
    try:
        print(json.dumps(assemble(a.private_checkout,a.index_sha256,a.upstream_model,a.destination)))
    except (OSError,ValueError,KeyError,TypeError,AttributeError,RuntimeError,zipfile.BadZipFile):
        p.exit(1,"Private transport preflight failed; no output admitted.\n")
if __name__=="__main__":
    main()
