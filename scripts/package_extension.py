"""Build a generic Chrome extension ZIP and a source snapshot from a Git checkout."""

import argparse
import json
from pathlib import Path
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile


def write_zip(root, output, prefix, paths, relative_to=None):
    with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
        for path in sorted(paths):
            source = root / path
            if source.is_symlink() or not source.is_file():
                raise ValueError(f"Expected a regular tracked file: {path}")
            name = path.relative_to(relative_to) if relative_to and path.is_relative_to(relative_to) else path
            archive.writestr(f"{prefix}/{name.as_posix()}", source.read_bytes())
    print(output)


def main():
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=root / "dist")
    args = parser.parse_args()
    args.output_dir.mkdir(parents=True, exist_ok=True)
    tracked = subprocess.check_output(["git", "ls-files", "-z"], cwd=root)
    sources = {Path(name.decode()) for name in tracked.split(b"\0") if name}
    sources.add(Path(__file__).resolve().relative_to(root))
    private = {"profile.local.mjs", ".profile.local.json"}
    if any(path.name in private for path in sources):
        raise ValueError("Remove local profile files from Git before packaging.")

    extension = Path("extension")
    manifest = json.loads((root / extension / "manifest.json").read_bytes())
    runtime_files = {path for path in sources if path.is_relative_to(extension)}
    runtime_files.update({Path("README.md"), Path("docs/slack-protocol.md")})
    version = manifest["version"]
    write_zip(root, args.output_dir / f"QueueStamp for Chrome {version}.zip", "QueueStamp", runtime_files, extension)
    write_zip(root, args.output_dir / f"QueueStamp source {version}.zip", "QueueStamp", sources)


if __name__ == "__main__":
    main()
