import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FORBIDDEN = re.compile(
    r"(^|/)(data|backups|node_modules|dist|\.tmp|\.cache|repository-records)(/|$)"
    r"|(^|/)(feishu|gateway|processing)\.json$"
    r"|\.(db(?:-[^/]*)?|sqlite3?(?:-[^/]*)?|pem|key|p12|pfx|log|zip|tar\.gz)$"
    r"|(^|/)\.env(?:\.(?!(?:example|(?:lite|full)\.example)$).*)?$"
    r"|^(?:evolution_plan\.md|AGENTS\.md|\.workbuddy(?:/.*)?)$",
    re.I,
)
TOKEN_PATTERNS = {
    "private key": rb"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----",
    "GitHub token": rb"\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{40,})\b",
    "provider token": rb"\bsk-(?:ant-)?[A-Za-z0-9_-]{30,}\b",
    "Memos token": rb"\bmemos_pat_[A-Za-z0-9_-]{20,}\b",
    "credential URL": rb"https?://[^\s/@:]+:[^\s/@]+@",
}


def main():
    listing = subprocess.check_output(["git", "ls-files", "-z"], cwd=ROOT)
    paths = [path.decode("utf-8") for path in listing.split(b"\0") if path]
    problems = []
    if not paths:
        problems.append("No tracked files")
    for name in paths:
        if FORBIDDEN.search(name):
            problems.append(f"{name}: tracked local-only or credential file")
        content = (ROOT / name).read_bytes()
        if content.startswith(b"SQLite format 3\0"):
            problems.append(f"{name}: SQLite database content")
        if b"\0" not in content:
            for label, pattern in TOKEN_PATTERNS.items():
                if re.search(pattern, content):
                    problems.append(f"{name}: possible {label}")
    for source in (ROOT / "README.md", ROOT / "CONTRIBUTING.md", *sorted((ROOT / "docs").glob("*.md"))):
        for link in re.findall(r"\]\(([^)]+)\)", source.read_text(encoding="utf-8")):
            target = link.split("#", 1)[0]
            if target and not re.match(r"^[a-z]+:", target, re.I) and not (source.parent / target).exists():
                problems.append(f"{source.relative_to(ROOT)}: missing link {target}")
    if problems:
        raise SystemExit("\n".join(problems))
    print(f"Checked {len(paths)} tracked files and local documentation links.")


if __name__ == "__main__":
    main()
