# r3d-converter-page

A companion web page for [3DS Recorder](https://github.com/BolgarMaxym97/3ds-recorder).
Drop in a `.r3d` recording and get an MP4 back, the same job the 3DS does on the console.

Everything runs in the browser. The file is never uploaded anywhere.

## Using it

1. Copy the `.r3d` file from your 3DS SD card.
2. Open the page, then choose the file or drop it anywhere on the page.
3. Pick the options, then press Convert.
4. Download the MP4. To keep only a part, play it, mark the start and the end, and press Make this part.

## Options

These follow the page that 3DS Recorder serves itself, so the MP4s come out the way the app's own do.

| Option | Choices |
| --- | --- |
| Screens | As recorded, Top, Bottom, Side by side |
| Size | 1×, 2×, 3× (sharp pixels, no smoothing) |
| Made for | Sharing, YouTube (higher bit rate), Editing (every frame a key frame), Discord (under 10 MB) |
| Buttons | Draws the buttons being pressed (recordings from 3DS Recorder 1.6.0 on, with Record Buttons on) |
| Sound | Like the console (treble cut), As recorded, None |
| Smoothness | As recorded, or Smooth 60: the missing frames of a 60 fps game are made between the recorded ones (RIFE, running in your browser; the model downloads the first time) |
| Your voice | For recordings made with the microphone on: voice volume, game volume under it, noise filter |

Like the app's own MP4s, the video has a frame only when the picture changed, stamped with the time it changed, so the frame rate varies up to the recording's. The sound is placed the same way too. The frame times, pixels, sound and voice mix were checked sample for sample against the web converter in the 3DS Recorder repo (`web/r3d.js`, as of its 2.0.3). Records with a damaged time stamp are left out, as it does.

Not included: its translations.

## Browser support

Conversion uses WebCodecs (`VideoEncoder` and `AudioEncoder`) and needs a secure context (HTTPS or localhost).
Current Chrome, Edge and Safari work. Firefox support depends on its version. The page checks what your browser can encode and tells you what it picked: H.264 if available, otherwise VP9 or AV1, and AAC audio if available, otherwise Opus.

## Hosting

It is a static site with no build step. Serve the folder as it is.

- **GitHub Pages:** Settings, Pages, deploy from branch `main`, folder `/ (root)`.
- **Nekoweb:** upload the folder contents.
- **Local:** `python3 -m http.server`, then open http://localhost:8000.

Opening `index.html` straight from disk will not work, because WebCodecs needs a secure context.

## Layout

- `js/r3d.js` parses the format, decodes all six video codecs and places the sound (works in browsers and Node).
- `js/inputs.js` draws the button-press overlay.
- `js/convert.js` plans the frames, lays out the screens, resamples audio and encodes the MP4.
- `js/app.js` is the page logic.
- `js/smooth.js` and `smooth/` hold Smooth 60: the network (`rife417lite-400x240.onnx`) and onnxruntime-web 1.22.0. They load only when the option is used, with Subresource Integrity hashes. `smooth/` is about 33 MB; keep it when hosting.
- `vendor/` holds mp4-muxer. `fonts/` holds the self-hosted typeface.

## Credits

The decoders are ported from 3DS Recorder by BolgarMaxym97. See [NOTICE.md](NOTICE.md) for third-party licenses.
This is an unofficial fan page and is not affiliated with Nintendo.
