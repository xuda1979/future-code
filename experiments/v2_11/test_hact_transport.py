from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
from io import BytesIO
import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
from unittest import TestCase, mock
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[2]
spec = spec_from_file_location("hact_transport", ROOT / "scripts/hact-archive-transport.py")
transport = module_from_spec(spec)
spec.loader.exec_module(transport)


def git(path, *args):
    return subprocess.check_output(["git", "-C", path, *args], text=True).strip()


class ArchiveMigrationTest(TestCase):
    def fixture(self, temp):
        repo = temp / "repo"
        paper = repo / "paper"
        paper.mkdir(parents=True)
        workflow = repo / ".github/workflows/hact-journal-evidence.yml"
        workflow.parent.mkdir(parents=True)
        workflow.write_text("OBSERVATION_RELEASE.json --require-index --parts-dir")
        (paper / "tools").mkdir()
        for name in ("hydrate_observations.py", "update_manifest.py", "verify_manifest.py"):
            shutil.copyfile(ROOT / "hact-paper/Adaptive_HACT_v5/tools" / name, paper / "tools" / name)
        (paper / "historical").mkdir()
        (paper / "historical/v5_release_manifest.json").write_text("{}")
        (paper / "RELEASE_MANIFEST.json").write_text("{}")
        (paper / "RELEASE_FILES.txt").write_text("initial")
        (paper / ".gitignore").write_text("observed/\n")
        part = paper / "obs.part"
        data = b"known observation\n"
        with ZipFile(part, "w") as archive:
            archive.writestr("observed/task.txt", data)
        digest = sha256(part.read_bytes()).hexdigest()
        index = {"schema": "hact-observation-archive-1", "archive_sha256": digest,
                 "parts": [{"path": part.name, "bytes": part.stat().st_size, "sha256": digest}],
                 "files": {"observed/task.txt": {"bytes": len(data), "sha256": sha256(data).hexdigest()}}}
        (paper / transport.INDEX).write_text(json.dumps(index))
        git(repo, "init", "-q")
        git(repo, "add", ".")
        git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-qm", "base")
        zip_path = temp / "asset.zip"
        metadata = transport.build(paper, zip_path)
        metadata.pop("parts")
        record = json.dumps({"schema": 1, "repository": "fixture/archive", "tag": "observations-1",
                             "release_id": 11, "asset_id": 12, **metadata}).encode()
        github_release = {"id": 11, "immutable": True, "draft": False,
                          "assets": [{"id": 12, "name": metadata["name"], "size": metadata["bytes"], "state": "uploaded"}]}
        return repo, paper, zip_path.read_bytes(), record, github_release

    def test_stage_transfer_and_exact_release_inventory_together(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            repo, paper, archive, record, release = self.fixture(root)
            stage = root / "stage"
            with mock.patch.object(transport, "request", side_effect=[BytesIO(json.dumps(release).encode()), BytesIO(archive)]):
                result = transport.prepare_migration(paper, stage, record)
            self.assertEqual(result["files_restored"], 1)
            self.assertEqual(result["parts_removed"], 1)
            self.assertEqual(result["tree"], git(stage, "write-tree"))
            self.assertEqual(set(git(stage, "diff", "--cached", "--name-only").splitlines()), {
                "paper/obs.part", "paper/OBSERVATION_RELEASE.json", "paper/RELEASE_FILES.txt", "paper/RELEASE_MANIFEST.json"})
            self.assertTrue((stage / "paper/observed/task.txt").is_file())
            self.assertFalse(git(repo, "status", "--porcelain"))
            git(repo, "worktree", "remove", "--force", stage)

    def test_mutable_or_corrupt_release_never_creates_a_migration_checkout(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            repo, paper, archive, record, release = self.fixture(root)
            for metadata, content, error in [
                ({**release, "immutable": False}, archive, "mutable"),
                (release, archive[:-1] + bytes([archive[-1] ^ 1]), "SHA-256"),
            ]:
                with mock.patch.object(transport, "request", side_effect=[BytesIO(json.dumps(metadata).encode()), BytesIO(content)]):
                    with self.assertRaisesRegex(ValueError, error):
                        transport.prepare_migration(paper, root / "stage", record)
                self.assertFalse((root / "stage").exists())
                self.assertFalse(git(repo, "status", "--porcelain"))
