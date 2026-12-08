#!/usr/bin/env python3
"""Install a standalone copy for the current user; never touches keys or existing limits."""
import os
from pathlib import Path
import shutil

root = Path(__file__).resolve().parent
target = Path.home() / ".local/share/jev"
bin_dir = Path.home() / ".local/bin"
launcher = bin_dir / "jev"
if (launcher.exists() or launcher.is_symlink()) and (not launcher.is_symlink() or launcher.resolve() != target / "jev.py"):
    raise SystemExit("Existing jev command belongs to another installation; nothing changed")
if target.is_symlink():
    raise SystemExit("Existing installation directory is a symlink; nothing changed")
if target.exists():
    signatures = {"jev.py": '#!/usr/bin/env python3\n"""Shared, dependency-free TypeSafe Jev client.', "README.md": "# Jev 公共接入\n"}
    for path in target.iterdir():
        if path.name == "__pycache__" and path.is_dir():
            continue
        signature = signatures.get(path.name)
        if not signature or path.is_symlink() or not path.is_file() or not path.read_text().startswith(signature):
            raise SystemExit("Existing installation contains unrelated files; nothing changed")
target.mkdir(parents=True, exist_ok=True)
bin_dir.mkdir(parents=True, exist_ok=True)
for name in ("jev.py", "README.md"):
    temp = target / (name + ".tmp")
    shutil.copyfile(root / name, temp)
    os.chmod(temp, 0o755 if name.endswith(".py") else 0o644)
    os.replace(temp, target / name)
if not (launcher.exists() or launcher.is_symlink()):
    launcher.symlink_to(target / "jev.py")
print("Installed " + str(launcher))
