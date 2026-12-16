"""Run the note agent suite without loading the user's local profile or vault."""

import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    sys.path.insert(0, str(ROOT / "agent"))
    # Lite initializes paths at import time, before unittest has collected tests.
    # Leave TEST_POSTGRES and POSTGRES_* intact for the opt-in integration suite.
    with TemporaryDirectory(prefix="tangram-tests-") as directory:
        root = Path(directory)
        os.environ.update(
            CONFIG_FILE=str(root / ".env"),
            SQLITE_PATH=str(root / "agent.sqlite3"),
            ASSET_SPOOL_PATH=str(root / "spool"),
            MARKDOWN_VAULT_PATH=str(root / "vault"),
        )
        unittest.main(module=None, argv=[
            sys.argv[0], "discover", "-s", str(ROOT / "agent" / "tests"), *sys.argv[1:],
        ])


if __name__ == "__main__":
    main()
