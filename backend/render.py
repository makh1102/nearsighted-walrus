"""Write one page of a file to stdout as PNG, for previews. Never loads the model."""

import io
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from worker import load_pages  # noqa: E402

path, page, dpi = Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3])
with tempfile.TemporaryDirectory() as workdir:
    _, pages = load_pages(path, {"pages": str(page), "dpi": dpi}, workdir)
    _, image = next(pages)
    image.thumbnail((2000, 2000))
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
sys.stdout.buffer.write(buffer.getvalue())
