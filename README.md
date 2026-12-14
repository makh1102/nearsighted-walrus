<img src="app/assets/logo.png" alt="Pixel-art seal wearing round glasses" width="128">

# Nearsighted Walrus

A desktop OCR app that runs [DeepSeek-OCR-2](https://github.com/deepseek-ai/DeepSeek-OCR-2) entirely on your own GPU.
Pick a file, choose the settings, press **Send**. Your documents never leave your computer.

![Demo: adding a file, choosing settings, sending it and browsing the results](docs/demo.gif)

[Watch it as an MP4](docs/demo.mp4). Recorded with the real model on the hardware listed below, using made-up sample files.

## Screenshots

**1. Add a file and choose the settings.** Nothing runs until you press Send.

![The settings panel next to a preview of the file](docs/settings.png)

**2. Read the result.** Tables stay tables, and figures are cropped out.

![Rendered result with a table and a cropped chart](docs/result.png)

**3. Check the layout.** Each block the model found is outlined on your page.

![Layout view with labelled boxes around each block](docs/layout.png)

## What you need

- Linux with an NVIDIA GPU. About 7 GB of GPU memory goes to the model, so 12 GB is comfortable.
- A recent NVIDIA driver (the CUDA libraries come with PyTorch).
- [`uv`](https://docs.astral.sh/uv/), Node.js with `npm`, and the Hugging Face CLI `hf`.
- LibreOffice, only for Word, PowerPoint, Excel and similar files.
- Around 13 GB of free disk space.

On Arch-based systems:

```sh
sudo pacman -S uv nodejs npm libreoffice-fresh
uv tool install huggingface_hub   # provides `hf`
```

## Install and run

```sh
git clone https://github.com/makh1102/nearsighted-walrus.git
cd nearsighted-walrus
./setup.sh   # once: Python environment, model download, Electron
./run.sh
```

To add it to your app launcher, run this from the project folder:

```sh
cat > ~/.local/share/applications/nearsighted-walrus.desktop <<EOF
[Desktop Entry]
Type=Application
Name=Nearsighted Walrus
Comment=Local OCR using DeepSeek-OCR-2
Exec="$PWD/app/node_modules/electron/dist/electron" "$PWD/app"
Icon=$PWD/app/assets/logo.png
Terminal=false
Categories=Office;
EOF
```

## Adding the OCR model

The OCR code and weights are not stored in this repository. `./setup.sh` downloads them from Hugging Face into
`models/DeepSeek-OCR-2/`, at the revision pinned in [`model-revision.txt`](model-revision.txt). To do only that step:

```sh
hf download deepseek-ai/DeepSeek-OCR-2 \
  --revision "$(cat model-revision.txt)" \
  --local-dir models/DeepSeek-OCR-2
```

The download is about 6.8 GB and includes the model's Python code, which the app loads with `trust_remote_code`.

### Using a different OCR engine

The app talks to [`backend/worker.py`](backend/worker.py) over standard input and output, one JSON object per line.
To plug in another model, change the `Engine` class there, or point `LOCAL_OCR_WORKER` at your own Python script
that speaks the same protocol ([`tests/fake_worker.py`](tests/fake_worker.py) is a small example).

| The app sends | The worker replies with |
| --- | --- |
| `{"cmd": "run", "id", "file", "outDir", "options"}` | `job_preparing`, `job_start {total}`, then per page `page_start`, `token {text}`, `page_done {index, page, markdown, raw, stats}`, and finally `done` |
| `{"cmd": "cancel"}` | `cancelled` |

On startup it sends `loading`, then `ready {gpu}` or `fatal {message}`. A failed job sends `error {message}`.
`stats` is `{imageTokens, outputTokens, truncated}`.

## Using it

1. Drop files on the window, or press **Add files**.
2. Set the task and other settings in the panel on the left.
3. Press **Send**, or **Send all** to apply the same settings to several files.

**Inputs:** images (PNG, JPEG, WebP, TIFF, GIF, BMP, HEIC…), PDF, XPS, EPUB, CBZ, SVG, Word, PowerPoint, Excel,
OpenDocument, HTML, CSV and plain text.

| Setting | Meaning |
| --- | --- |
| Task | Prompt preset. "Markdown + layout" and "Free OCR" are the model's documented prompts. Those marked "extra" may give mixed results. |
| Resolution | Dynamic tiling (default), or a single 1024 or 768 px view. |
| Global view size | Size of the overview image in dynamic mode. |
| Pages, Rendering DPI | Which pages to read, and how sharply to render documents. |
| Repetition guard, N-gram size | Stops the model from looping. The sliding window suits tables best. |
| Max tokens per page | Output limit per page (the model's context is 8192). |

| Shortcut | Action |
| --- | --- |
| Ctrl K | Command palette (actions, tasks, files) |
| Ctrl O | Add files |
| Ctrl Enter | Send the file |
| Ctrl . | Show or hide the settings panel |
| 1–5 | Switch view |
| ← → | Previous / next page |
| Esc | Stop |

**Results:** rendered view, Markdown, raw output, layout boxes and the page image. Text and cropped figures are
written to `output/`; **Save…** copies them elsewhere.

**History:** files, settings and results are kept in an SQLite database, `~/.config/nearsighted-walrus/history.db`. Your files
are only referenced by path, never copied. If one is moved or deleted, its text stays and the app says the file is no
longer available.

**GPU memory:** the model stays loaded while the window is open. Press **Unload** to free it; closing the window also does.

## Tested on

| | |
| --- | --- |
| GPU | NVIDIA GeForce RTX 3060, 12 GB (driver 620.85.02) |
| CPU | AMD Ryzen 7 7700X, 8 cores |
| RAM | 30 GiB |
| OS | Omarchy 4.6.1 (Arch Linux), kernel 7.3.6, Hyprland |
| Software | Python 3.12, PyTorch 2.6.0 + CUDA 11.8, Transformers 4.46.3, Electron 45, Node.js 26 |

On that machine the model loaded in about 10 seconds, used about 6.6 GB of GPU memory, and read simple one-page
samples in a few seconds or less. Dense pages take longer. No other hardware or operating system has been tried.

## Tests

```sh
./test.sh   # backend and UI tests; the model is never loaded
```

The UI tests run the app headlessly against a fake backend.

## Good to know

- **Offline:** the model is loaded with Hugging Face network access disabled, and the window blocks remote content.
- **Safety:** the model's own code calls `eval()` on its output, which comes from your documents. The app restricts that to plain values.
- **Attention:** PyTorch `eager` is used, so `flash-attn` does not need to be compiled.

## Licence

The code in this repository is released under the [MIT License](LICENSE).

## Credits

The OCR model is [DeepSeek-OCR-2](https://huggingface.co/deepseek-ai/DeepSeek-OCR-2) by DeepSeek, released under
Apache-2.0. This app is an independent project and is not affiliated with DeepSeek.
