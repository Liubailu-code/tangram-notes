"""Small, dependency-free helpers for the local Python deployment."""

from __future__ import annotations

import os
import tempfile
from pathlib import Path


def load_env(path: str | os.PathLike[str]) -> dict[str, str]:
    values = {}
    file = Path(path).expanduser()
    if not file.exists():
        return values
    for line in file.read_text(encoding="utf-8-sig").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        name, value = name.strip(), value.strip()
        if name and name.isidentifier():
            values[name] = value
    return values


def update_env_file(path: str | os.PathLike[str], updates: dict[str, str]) -> None:
    for name, value in updates.items():
        if not name or not name.isidentifier():
            raise ValueError(f"invalid env key: {name!r}")
        if "\n" in value or "\r" in value:
            raise ValueError(f"newlines are not allowed in {name}")
    file = Path(path).expanduser()
    file.parent.mkdir(parents=True, exist_ok=True)
    lines = file.read_text(encoding="utf-8-sig").splitlines() if file.exists() else []
    seen = set()
    output = []
    for line in lines:
        name = line.split("=", 1)[0].strip() if "=" in line else ""
        if name in updates:
            output.append(f"{name}={updates[name]}")
            seen.add(name)
        else:
            output.append(line)
    missing = [f"{name}={value}" for name, value in updates.items() if name not in seen]
    if missing:
        if output and output[-1] != "":
            output.append("")
        output.extend(missing)
    content = "\n".join(output) + "\n"
    fd, temporary = tempfile.mkstemp(prefix=f".{file.name}.", dir=file.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(content)
        os.replace(temporary, file)
    finally:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
