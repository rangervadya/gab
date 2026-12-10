from pathlib import Path

from fastapi.staticfiles import StaticFiles

PROJECT_ROOT = Path(__file__).resolve().parents[2]
FRONTEND = PROJECT_ROOT / "frontend"
STATIC_GROUPS = ("crm", "mailings", "techsense", "registry", "workspace")


class FrontendStaticFiles(StaticFiles):
    """Serve the existing flat URLs from the feature directories."""

    def __init__(self):
        super().__init__(directory=FRONTEND)
        self.all_directories = [FRONTEND / group for group in STATIC_GROUPS]
