"""Full route worker entrypoint kept separate for container composition."""

from ..worker import main

__all__ = ["main"]


if __name__ == "__main__":
    import asyncio
    import logging

    logging.basicConfig(level=logging.INFO)
    asyncio.run(main())
