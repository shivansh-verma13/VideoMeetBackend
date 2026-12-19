import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import zipfile

spec=importlib.util.spec_from_file_location("assets",Path(__file__).with_name("materialize-reviewed-assets.py"))
mod=importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class Materializer(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name).resolve()
        self.source=self.root/"source"
        self.source.mkdir()
        self.out=self.root/"output"
        self.zip=self.root/"upstream.zip"
        self.manifest=self.root/"manifest.json"
        self.items=[]
        fixed={"__private-react-review/index.html":b"test page",
               "__caption-review/vosk-loader.wasm":b"fictional wasm stand-in",
               "__private-review/notices/THIRD-PARTY-NOTICES.txt":b"fixture notices"}
        model={f"test{i}.bin":f"fictional sample {i}".encode() for i in range(14)}
        with zipfile.ZipFile(self.zip,"w",zipfile.ZIP_DEFLATED) as archive:
            for name,value in model.items():
                archive.writestr(mod.ZIP_ROOT+name,value)
                self.add(mod.PREFIX+name,value)
        for name,value in fixed.items():
            p=self.source/name
            p.parent.mkdir(parents=True,exist_ok=True)
            p.write_bytes(value)
            self.add(name,value)

    def add(self,name,data):
        self.items.append(dict(route="/"+name,file=name,type="application/octet-stream",bytes=len(data),
                               sha256=hashlib.sha256(data).hexdigest()))

    def run_assembly(self, archive_sha=None, manifest_sha=None):
        self.manifest.write_text(json.dumps(dict(scope="private-reviewed-caption-stage",files=self.items)))
        return mod.materialize(self.manifest,manifest_sha or mod.digest(self.manifest),self.source,
                               self.zip,archive_sha or mod.digest(self.zip),self.out)

    def test_joins_exact_bytes_and_preserves_manifest(self):
        result=self.run_assembly()
        self.assertEqual(result["files"],17)
        self.assertEqual(result["modelFiles"],14)
        self.assertEqual((self.out/"manifest.json").read_bytes(),self.manifest.read_bytes())
        self.assertEqual((self.out/"files"/mod.PREFIX/"test4.bin").read_bytes(),b"fictional sample 4")

    def test_refuses_changed_manifest_or_archive_before_unpacking(self):
        for bad in (dict(manifest_sha="0"*64),dict(archive_sha="0"*64)):
            self.assertRaises(ValueError,self.run_assembly,**bad)
            self.assertFalse(self.out.exists())

    def test_refuses_a_traversal_row_and_preserves_existing_files(self):
        self.items[0]["file"]="../outside"
        self.items[0]["route"]="/../outside"
        self.assertRaises(ValueError,self.run_assembly)
        self.assertFalse(self.out.exists())
        self.assertFalse((self.root/"outside").exists())

    def test_refuses_changed_content_and_cleans_partial_output(self):
        p=self.source/"__private-react-review/index.html"
        p.write_bytes(b"bad page!")
        self.assertRaises(ValueError,self.run_assembly)
        self.assertFalse(self.out.exists())
        self.assertEqual(list(self.root.glob(".reviewed-assets-*")),[])

    def test_refuses_overwriting_existing_private_output(self):
        self.out.mkdir()
        sentinel=self.out/"keep"
        sentinel.write_text("preserved")
        self.assertRaises(ValueError,self.run_assembly)
        self.assertEqual(sentinel.read_text(),"preserved")

if __name__=="__main__":
    unittest.main()
