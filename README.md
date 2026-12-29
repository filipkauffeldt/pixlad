# Pixlad

Offline face and area pixelation for JPEG photos on macOS, Windows, and Linux.

Downloads are on [pixlad.kauffeldt.dev](https://pixlad.kauffeldt.dev). Release packages are on [GitHub Releases](https://github.com/filipkauffeldt/pixlad/releases/latest).

## Why Pixlad

- **No whole-image re-encoding.** Re-encodes only the 8×8 JPEG blocks covered by a mosaic, with the file's own quantization tables. Every other block stays untouched.
- **Metadata kept, previews stripped.** Keeps EXIF, XMP, IPTC, ICC colour profiles, and file timestamps. Strips embedded thumbnails, MPF previews, Photoshop previews, and phone originals in XMP so unpixelated faces cannot leak. Reads each export back from disk to check none remain.
- **Crowd face detection.** Drag over part of a crowd or press `F` to scan the whole photo. Click a face to toggle it, right-click to remove it. Pick near-instant rectangles or ovals, or switch to Outlines for harder scenes.
- **Manual areas.** Draw rectangles or freehand lassos over anything else, like number plates or screens. Hold `Alt` for the other shape, `Ctrl` or `⌘` to subtract, and `B` to see the original.
- **Minimum block size.** Adjust the mosaic block size per photo. Blocks are at least 8 px wide and cap at 8 across a shape's short side, so small faces cannot stay recognisable.
- **Batch export.** Drop JPEGs or folders onto the window and export one photo or the whole session. Writes an `_edit` copy beside the original by default, or replaces the original if you choose Replace in Settings.
- **Local and offline.** Models run locally on CPU, sessions stay in memory, and nothing leaves your machine. No accounts and no telemetry. The only network call is a startup update check on GitHub, which you can turn off in Settings.

## Detection modes

Rectangles and Ovals run YuNet alone and are near-instant. They work well on clear, well-lit crowds.

Outlines is slower, but traces detailed face-and-hair outlines and works better in smoke, harsh or coloured lighting, and packed crowds. It combines YuNet, DEIMv2 head detectors, and a dehazed pass, drops raised hands and false hits, then traces faces with MediaPipe's selfie segmenter. Hats, hands, clothes, and scarves stay sharp, and faces under 100 px stay ovals.

Detection can still miss faces. Check every photo before exporting.

## Supported formats

Supports baseline, extended sequential, and progressive 8-bit YCbCr and grayscale JPEGs, and respects EXIF orientation. Refuses CMYK, direct-RGB, lossless, and arithmetic JPEGs, plus non-JPEG formats like PNG and RAW.

## Install

Download from [pixlad.kauffeldt.dev](https://pixlad.kauffeldt.dev) or [GitHub Releases](https://github.com/filipkauffeldt/pixlad/releases/latest).

| Platform             | Package               |
| -------------------- | --------------------- |
| macOS, Apple Silicon | `.dmg` disk image     |
| Windows, x64         | `.exe` installer      |
| Linux, x86_64        | `.AppImage` or `.rpm` |

Releases are unsigned.

- On Windows, SmartScreen says "Windows protected your PC". Choose **More info**, then **Run anyway**.
- On macOS, Gatekeeper blocks the first launch. Open **System Settings → Privacy & Security** and choose **Open Anyway**. Because the build is unsigned, macOS cannot auto-update. Pixlad downloads and opens the new `.dmg` so you can drag it into Applications.
- On Fedora, RHEL, and openSUSE, install the `.rpm` with `sudo dnf install ./pixlad-*.rpm`.
- On other Linux distros, run `chmod +x pixlad-*.AppImage`, then launch it.

## Opening photos from other apps

Pixlad takes photos and folders as arguments:

```sh
pixlad photo-1.jpg photo-2.jpg path/to/folder
```

If Pixlad is already running, the photos are added to the open window. File managers list Pixlad under **Open with** for JPEG files. The `.AppImage` is not installed, so it does not appear there by itself. On macOS, use `open -a Pixlad photo-1.jpg`. On Windows, pass the photos to `Pixlad.exe`.

## Building from source

Requires Node.js 24 and pnpm 12.

```sh
git clone https://github.com/filipkauffeldt/pixlad.git
cd pixlad
npm install --global pnpm@12.15.0
pnpm install
pnpm start
```

`pnpm install` downloads the ONNX models into `resources/models/` and verifies their SHA-256 hashes. Run `pnpm fetch-model` to retry if you were offline.

`pnpm dev` runs with live reload. `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm test:e2e` check the code. `pnpm package` builds an installer into `dist/`.

## Licence

Licensed under [GPL-3.0-or-later](LICENSE). Third-party licences are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) and [third_party/](third_party).
