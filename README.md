<div align="center">

<img src="design/icons/icon-512.png" width="96" height="96" alt="Photo Crow icon" />

# Photo Crow

**Photo Crow - a local-first nest for your reference hoard**

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-2563eb?style=flat-square" alt="License: GPL-3.0" /></a>
  <img src="https://img.shields.io/badge/Platforms-Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-4b5563?style=flat-square" alt="Platforms: Windows · macOS · Linux" />
  <img src="https://img.shields.io/badge/Languages-EN%20%C2%B7%20RU%20%C2%B7%20JA%20%C2%B7%20ZH--CN%20%C2%B7%20KO-2ea44f?style=flat-square" alt="5 Languages" />
  <img src="https://img.shields.io/badge/Storage-Offline--First-0ea5e9?style=flat-square" alt="Offline-First" />
</p>

<p>
  Open-source offline desktop library for images, GIFs and video. Search by color, compare side by side, and keep your originals untouched in plain <code>YYYY/MM/</code> folders.
</p>

<p>
  <a href="#install-on-windows"><b>Download (Windows)</b></a> &nbsp;&middot;&nbsp;
  <a href="docs/release-kit/demo.mp4">Watch MP4</a> &nbsp;&middot;&nbsp;
  <a href="#why-zero-lock-in">Why Zero Lock-in</a> &nbsp;&middot;&nbsp;
  <a href="#connect-the-clipper">Clipper</a> &nbsp;&middot;&nbsp;
  <a href="#verify-sha-256">SHA-256</a>
</p>

<img src="docs/release-kit/demo.gif" width="100%" alt="Photo Crow demo showing the reference grid, filtering, comparison and OLED theme" />

</div>

---

## Why Zero Lock-in

| Principle | What it means |
| --- | --- |
| **Plain `YYYY/MM/` folders** | Originals stay untouched on disk - browse, back up or move them with any file manager. |
| **Open SQLite & JSON** | Local SQLite database with full JSON export. Zero accounts, zero cloud dependency. |
| **Export to real OS folders** | Mirror your virtual folders back into a real OS directory tree anytime, even from read-only snapshots. |
| **Eagle `.library` import** | Read-only preview & import of folders, tags, ratings, notes, URLs, images (`JPG`/`PNG`/`WebP`/`AVIF`/`GIF`) and video (`MP4`/`MOV`/`WebM`). Skips Eagle trash, Smart Folders, and non-media files (`PDF`/`PSD`/`BMP`/audio/docs) without touching the source library. |

<table>
  <tr>
    <td width="50%" align="center">
      <img src="design/guide/en/workspace.png" alt="Photo Crow workspace grid and folders" />
      <sub><b>Workspace</b>: Grid, Justified &amp; Masonry layouts, OKLab color search, colored folders</sub>
    </td>
    <td width="50%" align="center">
      <img src="design/guide/en/viewer.png" alt="Photo Crow Lightbox viewer" />
      <sub><b>Artist Viewer</b>: Flip H/V, grayscale value check, pixel eyedropper, up to 6-up Compare</sub>
    </td>
  </tr>
</table>

## What's in v1.0.1

| Area | Highlights |
| --- | --- |
| **Collect & Metadata** | Drag-and-drop folders, `Ctrl+V` (images & files), browser clipper, read-only Eagle `.library` import (images & video), EXIF/IPTC/XMP/PNG metadata, OneDrive hydration retries, Tumblr `.pnj`, bulk duplicate controls. |
| **Safe Move Mode** | Optional move-to-library sends verified external originals to the OS Recycle Bin only after SHA-256 check and SQLite commit. |
| **Find & Filter** | Perceptual OKLab color search (`ΔE`), visual similarity, Smart Folders (`AND`/`OR`), instant search (`Ctrl+F`). |
| **Study & Compare** | Up to 6 works side by side (`C`), Lightbox (`Space`, Fit Width for long strips), native image copy (`Ctrl+C`), eyedropper (`I`), flip (`H`/`V`), Rec.709 grayscale (`G`). |
| **Video & GIF** | Compact 2-row player with **Loop**, frame stepping (`[` / `]`), A-B loop, and frame copy (`Shift+C`). |
| **Customize** | **25+ remappable shortcuts** (`e.code`, layout-independent, conflict check), Dark / Light / OLED themes, OKLCH accents, optional card borders, 5 UI languages (`en`, `ru`, `ja`, `zh-CN`, `ko`). |

## Roadmap / In Development (v1.1)

Planned features currently being tested locally for the upcoming `v1.1` release:

- **Reference Board (mini-PureRef):** infinite canvas, dot grid, non-destructive crop, sticky notes, vector annotations, inline video, Always on Top.
- **Image Pin & Video Timecode Notes:** clickable timeline markers + **Save Frame with Source Lineage**.
- **Local Offline AI (`SigLIP 2` + `WD Tagger v3`):** semantic search & tag suggestions via WebGPU/WASM (no Python, no cloud).
- **Drop Folder**, **Zen Mode**, **Comics / Series Stacks** & **Obsidian Integration** (`photocrow://` deep links + Markdown export).

*Open-source under GPL-3.0. Mirror and optional tips are on [itch.io](https://sanr808.itch.io).*

## Install on Windows

Download `SHA256SUMS.txt` plus one Windows x64 package from **Releases** and [verify the hash](#verify-sha-256). Windows SmartScreen may warn on unsigned open-source builds.

| Package | How to start |
| --- | --- |
| `Photo-Crow-1.0.1-Setup.exe` | Run the installer and launch Photo Crow. |
| `Photo-Crow-1.0.1-Portable.zip` | Extract to a writable folder and run `Photo Crow.exe` (keep the adjacent `Data` folder). |

### Experimental macOS and Linux packages

<details>
<summary>macOS (Apple Silicon / Intel) and Linux (AppImage / DEB) - community-tested CI builds</summary>

Verify SHA-256 (`shasum -a 256 <file>` on macOS, `sha256sum <file>` on Linux) and start with a test library:

- **macOS:** `mac-arm64` (Apple Silicon) or `mac-x64` (Intel) DMG/ZIP. Ad-hoc signed without Apple notarization; if Gatekeeper blocks the app after copying to Applications, run:
  ```bash
  xattr -cr "/Applications/Photo Crow.app"
  ```
- **Linux:** `x86_64.AppImage` (`chmod +x Photo-Crow-1.0.1-linux-x86_64.AppImage`) or `amd64.deb`.

</details>

### Connect the clipper

<details>
<summary>Optional browser extension (Chrome, Edge, Brave, Firefox, Zen)</summary>

Open **Settings** (`Ctrl+,`) -> **Clipper / Extension** -> **Enable clipper**:

- **Chrome 127+ / Edge / Brave:** click **Open extension folder**, enable **Developer mode** in `chrome://extensions`, and click **Load unpacked**.
- **Firefox 140+ / Zen:** download `photo-crow.xpi` from the release and load it via `about:debugging` -> **This Firefox** -> **Load Temporary Add-on**.

Click **Get pairing code**, enter it in the extension popup within 2 minutes, and hold `Alt` + right-click any web image to save it.

</details>

### Verify SHA-256

<details>
<summary>PowerShell hash verification for Windows downloads</summary>

```powershell
$file = 'Photo-Crow-1.0.1-Setup.exe'
(Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash
Get-Content -LiteralPath .\SHA256SUMS.txt | Select-String -SimpleMatch $file
```

Compare all 64 hex characters against `SHA256SUMS.txt`.

</details>

## License & Trademarks

Photo Crow source code is licensed under the **GNU General Public License v3.0** (see [LICENSE](LICENSE)).

The **Photo Crow** name and crow logo remain the property of the author; forks or redistributions must use a distinct name and logo.

Eagle is a trademark of its respective owner. Photo Crow is an independent open-source project and is not affiliated with or endorsed by Eagle.
