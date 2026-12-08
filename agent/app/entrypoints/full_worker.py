"""Full route worker entrypoint kept separate for container composition."""

from ..worker import cli, main

__all__ = ["main"]


if __name__ == "__main__":
    cli()
