# Third-party notices

## 3DS Recorder
The following are JavaScript ports of code in https://github.com/BolgarMaxym97/3ds-recorder (MIT License, Copyright (c) 2026 BolgarMaxym97):

- the `.r3d` decoders in `js/r3d.js` (from `codec/`),
- the sound placement and treble cut in `js/r3d.js` (from `tools/r3dconv/audio_place.h` and `audio_eq.h`, via its `web/r3d.js`), and the microphone mix and noise filter (from `voice_mix.h` and `voice_clean.h`),
- the button-press overlay in `js/inputs.js` (from its `web/inputs.js`),
- the frame timing, quality presets and Discord size rule in `js/convert.js`, which follow its `web/app.js`.

The MIT license text is in that repository's LICENSE file and applies to these parts.

## mp4-muxer
`vendor/mp4-muxer.js`, MIT License, Copyright (c) 2023 Vanilagy. Full text in `vendor/mp4-muxer.LICENSE`.

## M PLUS Rounded 1c
Files in `fonts/`, licensed under the SIL Open Font License 1.1. Full text in `fonts/OFL.txt`.

## Smooth 60
`smooth/rife417lite-400x240.onnx` is the recorder's ONNX export of RIFE 4.17 lite by hzwer (MIT, `smooth/LICENSE-RIFE.txt`).
`smooth/ort.webgpu.min.js` and the two `ort-wasm-simd-threaded.jsep.*` files are onnxruntime-web 1.22.0 by Microsoft (MIT, `smooth/LICENSE-onnxruntime.txt`), unmodified from npm.
`js/smooth.js` is ported from `web/smooth.js` of 3DS Recorder.
