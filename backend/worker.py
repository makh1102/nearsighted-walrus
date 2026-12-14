"""OCR worker: JSON lines in on stdin, JSON events out on stdout. Fully offline."""

import ast
import contextlib
import io
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import traceback
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

PROTOCOL = None  # set by claim_stdout()

ROOT = Path(__file__).resolve().parent.parent
MODEL_DIR = ROOT / "models" / "DeepSeek-OCR-2"

OFFICE_EXTENSIONS = {
    ".doc", ".docx", ".odt", ".rtf", ".ppt", ".pptx", ".odp", ".pps", ".ppsx",
    ".xls", ".xlsx", ".ods", ".csv", ".tsv", ".odg", ".vsd", ".vsdx", ".pub",
    ".html", ".htm", ".pages", ".key", ".numbers", ".wpd",
}
IMAGE_TOKEN_ID = 128815
CONTEXT_LIMIT = 8192

cancel = threading.Event()
jobs = queue.Queue()


def claim_stdout():
    """Keep the protocol on a private copy of stdout; the model code print()s a lot."""
    global PROTOCOL
    PROTOCOL = os.fdopen(os.dup(1), "w", buffering=1, encoding="utf-8")
    os.dup2(2, 1)
    sys.stdout = sys.stderr


def emit(event, **data):
    PROTOCOL.write(json.dumps({"event": event, **data}, ensure_ascii=False) + "\n")


class Cancelled(Exception):
    pass


# ---------------------------------------------------------------- input files

def parse_pages(spec, count):
    """'1-3,7,10-' -> zero-based page indexes. Empty means all pages."""
    spec = (spec or "").replace(" ", "")
    if not spec:
        return list(range(count))
    picked = []
    for part in spec.split(","):
        match = re.fullmatch(r"(\d*)(-?)(\d*)", part)
        if not match or not (match[1] or match[3]):
            raise ValueError(f"Invalid page range: {part!r}")
        start = int(match[1] or 1)
        end = int(match[3] or count) if match[2] else start
        picked += [p - 1 for p in range(start, end + 1) if 1 <= p <= count]
    if not picked:
        raise ValueError(f"Page range {spec!r} matches nothing ({count} pages).")
    return list(dict.fromkeys(picked))


def flatten(image):
    """EXIF-rotate and put transparency on white."""
    from PIL import Image, ImageOps

    image = ImageOps.exif_transpose(image)
    if image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
        rgba = image.convert("RGBA")
        white = Image.new("RGBA", rgba.size, (255, 255, 255, 255))
        return Image.alpha_composite(white, rgba).convert("RGB")
    return image.convert("RGB")


def office_to_pdf(path, workdir):
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        raise ValueError("LibreOffice is required to read office documents but was not found.")
    profile = (Path(workdir) / "lo-profile").as_uri()
    result = subprocess.run(
        [soffice, f"-env:UserInstallation={profile}", "--headless",
         "--convert-to", "pdf", "--outdir", workdir, str(path)],
        capture_output=True, text=True, timeout=300,
    )
    pdf = Path(workdir) / (path.stem + ".pdf")
    if not pdf.exists():
        raise ValueError(f"LibreOffice could not convert this file: {result.stderr.strip()}")
    return pdf


def load_pages(path, options, workdir):
    """Return (page_count_selected, iterator of (page_number, PIL image))."""
    import fitz
    from PIL import Image
    from pillow_heif import register_heif_opener

    register_heif_opener()
    Image.MAX_IMAGE_PIXELS = 300_000_000
    suffix = path.suffix.lower()
    document = None

    if suffix in OFFICE_EXTENSIONS:
        document = fitz.open(office_to_pdf(path, workdir))
    elif suffix not in (".pdf", ".svg"):
        try:
            image = Image.open(path)
        except Exception:
            image = None
        if image is not None:
            indexes = parse_pages(options.get("pages"), getattr(image, "n_frames", 1))

            def frames():
                for i in indexes:
                    image.seek(i)
                    yield i + 1, flatten(image.copy())

            return len(indexes), frames()

    if document is None:
        try:
            document = fitz.open(path)
        except Exception:
            data = path.read_bytes()
            if b"\0" in data[:8192]:
                raise ValueError(f"Unsupported file type: {path.name}")
            document = fitz.open(stream=data.decode("utf-8", "replace").encode(), filetype="txt")

    if document.needs_pass:
        raise ValueError("This document is password protected.")
    indexes = parse_pages(options.get("pages"), document.page_count)
    dpi = min(max(int(options.get("dpi", 144)), 72), 400)

    def rendered():
        for i in indexes:
            pix = document[i].get_pixmap(dpi=dpi, alpha=False)
            yield i + 1, Image.frombytes("RGB", (pix.width, pix.height), pix.samples)

    return len(indexes), rendered()


# ---------------------------------------------------------------- model

class Engine:
    def __init__(self):
        import torch
        from transformers import AutoModel, AutoTokenizer

        if not torch.cuda.is_available():
            raise RuntimeError("No CUDA GPU detected. DeepSeek-OCR-2 needs an NVIDIA GPU.")
        if not (MODEL_DIR / "model-00001-of-000001.safetensors").exists():
            raise RuntimeError(f"Model weights not found in {MODEL_DIR}. Run ./setup.sh")

        self.torch = torch
        self.tokenizer = AutoTokenizer.from_pretrained(str(MODEL_DIR), trust_remote_code=True)
        model = AutoModel.from_pretrained(
            str(MODEL_DIR), _attn_implementation="eager", trust_remote_code=True,
            use_safetensors=True, torch_dtype=torch.bfloat16,
        )
        self.model = model.eval().cuda().to(torch.bfloat16)

        # The upstream code eval()s text produced by the model, i.e. text that can
        # come from the scanned document. Only allow plain literals.
        self.module = sys.modules[type(self.model).__module__]
        self.module.eval = ast.literal_eval

        self.original_generate = self.model.generate
        self.model.generate = self._generate
        self.options = {}
        self.result = None

    def _generate(self, input_ids, **kwargs):
        from transformers import LogitsProcessor, LogitsProcessorList, StoppingCriteria, TextStreamer

        torch = self.torch
        tokenizer = self.tokenizer
        eos = tokenizer.decode([tokenizer.eos_token_id], skip_special_tokens=False)

        class Streamer(TextStreamer):
            def on_finalized_text(self, text, stream_end=False):
                if text:
                    emit("token", text=text.replace(eos, ""))

        class Stop(StoppingCriteria):
            def __call__(self, ids, scores, **_):
                return torch.full((ids.shape[0],), cancel.is_set(), device=ids.device)

        class WindowNoRepeat(LogitsProcessor):
            """Sliding-window n-gram block, as in the official vLLM scripts."""

            def __init__(self, size, window=50, allow=(128821, 128822)):  # <td>, </td>
                self.size, self.window, self.allow = size, max(window, size + 1), set(allow)

            def __call__(self, ids, scores):
                seq = ids[0, -self.window:].tolist()
                if len(seq) < self.size:
                    return scores
                prefix = seq[len(seq) - self.size + 1:]
                banned = {
                    seq[i + self.size - 1]
                    for i in range(len(seq) - self.size + 1)
                    if seq[i:i + self.size - 1] == prefix
                } - self.allow
                if banned:
                    scores[0, list(banned)] = -float("inf")
                return scores

        prompt_tokens = input_ids.shape[1]
        limit = min(int(self.options.get("maxTokens", CONTEXT_LIMIT)), CONTEXT_LIMIT - prompt_tokens)
        guard = self.options.get("repetitionGuard", "window")
        size = int(self.options.get("ngramSize", 20))

        kwargs.pop("temperature", None)
        kwargs.pop("no_repeat_ngram_size", None)
        kwargs.update(
            do_sample=False,
            max_new_tokens=max(limit, 1),
            streamer=Streamer(tokenizer, skip_prompt=True, skip_special_tokens=False),
            stopping_criteria=[Stop()],
        )
        if guard == "full" and size > 0:
            kwargs["no_repeat_ngram_size"] = size
        elif guard == "window" and size > 1:
            kwargs["logits_processor"] = LogitsProcessorList([WindowNoRepeat(size)])

        output = self.original_generate(input_ids, **kwargs)
        generated = output[0, prompt_tokens:]
        self.result = {
            "text": tokenizer.decode(generated),
            "outputTokens": int(generated.shape[0]),
            "imageTokens": int((input_ids == IMAGE_TOKEN_ID).sum()),
            "truncated": int(generated.shape[0]) >= limit,
        }
        return output

    def ocr_page(self, image, page_dir, prompt, options):
        page_dir.mkdir(parents=True, exist_ok=True)
        (page_dir / "images").mkdir(exist_ok=True)

        mode = options.get("resolution", "dynamic")
        if mode == "dynamic":
            base_size, image_size, crop = int(options.get("globalSize", 1024)), 768, True
        else:
            size = 768 if mode == "single768" else 1024
            base_size, image_size, crop = size, size, False

        self.options, self.result = options, None
        # The model wants a file; it is temporary, so no copy of the page is kept.
        with tempfile.TemporaryDirectory() as temp, contextlib.redirect_stdout(io.StringIO()):
            source = Path(temp) / "page.png"
            image.save(source)
            self.model.infer(
                self.tokenizer, prompt=prompt, image_file=str(source), output_path=str(page_dir),
                base_size=base_size, image_size=image_size, crop_mode=crop,
                save_results=False, eval_mode=False,
            )
        if cancel.is_set():
            raise Cancelled
        return self.postprocess(image, page_dir)

    def postprocess(self, image, page_dir):
        """Same clean-up as infer(save_results=True), without its eval of the whole text."""
        result = self.result
        raw = result["text"].removesuffix("<｜end▁of▁sentence｜>").strip()
        matches, images, others = self.module.re_match(raw)
        markdown = raw
        for i, match in enumerate(images):
            markdown = markdown.replace(match[0] if isinstance(match, tuple) else match,
                                        f"![](images/{i}.jpg)\n", 1)
        for match in others:
            markdown = markdown.replace(match, "")
        markdown = markdown.replace("\\coloneqq", ":=").replace("\\eqqcolon", "=:")
        markdown = re.sub(r"\n{3,}", "\n\n", markdown).strip()

        if images:
            try:
                # Saves the cropped figures; the drawn page itself is discarded.
                self.module.process_image_with_refs(image.copy(), matches, str(page_dir))
            except Exception:
                traceback.print_exc()

        (page_dir / "result.md").write_text(markdown, encoding="utf-8")
        (page_dir / "raw.txt").write_text(raw, encoding="utf-8")
        return {
            "markdown": markdown,
            "raw": raw,
            "stats": {k: result[k] for k in ("imageTokens", "outputTokens", "truncated")},
        }


# ---------------------------------------------------------------- jobs

def run_job(engine, job):
    path = Path(job["file"])
    out = Path(job["outDir"])
    out.mkdir(parents=True, exist_ok=True)
    options = job.get("options", {})
    prompt = options.get("prompt", "").strip() or "<image>\nFree OCR."
    if "<image>" not in prompt:
        prompt = "<image>\n" + prompt
    if prompt.count("<image>") != 1:
        raise ValueError("The prompt must contain <image> exactly once.")

    with tempfile.TemporaryDirectory() as workdir:
        emit("job_preparing", id=job["id"])
        total, pages = load_pages(path, options, workdir)
        emit("job_start", id=job["id"], total=total)
        combined, raws = [], []
        for index, (number, image) in enumerate(pages):
            if cancel.is_set():
                raise Cancelled
            emit("page_start", id=job["id"], index=index, page=number, total=total)
            folder = f"page_{number:03d}"
            page = engine.ocr_page(image, out / folder, prompt, options)
            markdown = page["markdown"].replace("](images/", f"]({folder}/images/")
            combined.append((number, markdown))
            raws.append((number, page["raw"]))
            # Rewritten after every page so partial results survive cancel/errors.
            for name, parts in (("result.md", combined), ("raw.txt", raws)):
                text = "\n\n".join(
                    (f"<!-- page {n} -->\n\n{t}" if total > 1 else t) for n, t in parts
                )
                (out / name).write_text(text + "\n", encoding="utf-8")
            page["markdown"] = markdown
            emit("page_done", id=job["id"], index=index, page=number, **page)
    emit("done", id=job["id"], outDir=str(out))


def read_commands():
    for line in sys.stdin:
        try:
            command = json.loads(line)
        except json.JSONDecodeError:
            continue
        if command.get("cmd") == "cancel":
            cancel.set()
        elif command.get("cmd") == "run":
            cancel.clear()
            jobs.put(command)
    cancel.set()
    jobs.put(None)


def main():
    claim_stdout()
    threading.Thread(target=read_commands, daemon=True).start()
    emit("loading")
    try:
        engine = Engine()
    except Exception as error:
        traceback.print_exc()
        emit("fatal", message=str(error))
        return
    emit("ready", gpu=engine.torch.cuda.get_device_name(0))

    while (job := jobs.get()) is not None:
        try:
            run_job(engine, job)
        except Cancelled:
            emit("cancelled", id=job["id"])
        except engine.torch.cuda.OutOfMemoryError:
            emit("error", id=job["id"], message=(
                "The GPU ran out of memory. Close other GPU-heavy apps, or choose a "
                "single-view resolution."))
        except Exception as error:
            traceback.print_exc()
            emit("error", id=job["id"], message=str(error))
        finally:
            engine.torch.cuda.empty_cache()


if __name__ == "__main__":
    main()
