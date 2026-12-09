"""Enable ``python3 -m qrag ...`` as a convenience alias for ``qrag.cli``."""
from .cli import main

if __name__ == "__main__":
    raise SystemExit(main())
