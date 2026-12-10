// Ported from web/smooth.js of 3DS Recorder (https://github.com/BolgarMaxym97/3ds-recorder, MIT; see NOTICE.md); the pipeline
// that feeds it is in convert.js.
// "Smooth 60": in-between frames for the browser's video (web/app.js, the fast way). A 3DS game at 60
// frames a second is recorded at 30 at most (on an Old 3DS less where the console could not keep up);
// a small network (RIFE 4.17 lite by hzwer, MIT, our own ONNX export: tools/smooth/export.py) makes
// the missing frames from the two around them, so the video has a frame at every refresh of the
// console's screen (59.83 Hz). Only the first 240 rows of the picture: the top screen, or the bottom
// one in a bottom-screen recording (centred in 400 x 240); the bottom screen of a two-screen picture
// keeps its frames as recorded.
//
// The runtime (onnxruntime-web) and the network (~33 MB) are not in the page: they are loaded from
// `base` when the option is on (GitHub Pages; the console's phone page has no room for them).
// Nothing here is needed for a video without the option.
(function (root) {
  'use strict';
  const REFRESH_US = 16713;
  const GAP_MAX_US = 200000;  // frames further apart (a pause, a load): held, nothing made between them
  const CUT_DIFF = 48;        // mean difference (0-255) between the two pictures: a new scene, nothing made
  const WIDTH = 400, H = 240;
  const MODEL = 'rife417lite-400x240.onnx';
  // what is loaded from GitHub Pages into this page (which holds the console's key) must be what was
  // built (Subresource Integrity): onnxruntime-web 1.22.0 (tools/smooth/package-lock.json) and our model;
  // .github/workflows/pages.yml checks these against the files it publishes
  const ORT_SRI = 'sha384-XM2cMlQFAUJFJ3s2424PSr/v9zkRT4aXfi1cUz2SunZatAOwTR5GfTcIKLJIf3Ns';
  const MODEL_SRI = 'sha384-1azkpVW/S4wLXBXmjEA8snhOU3x+SeyiYNj1GtPy976ytjjKvi8EtcW2ERmNclA7';

  let ortPromise = null;
  function loadOrt(base) {
    if (root.ort) return Promise.resolve(root.ort);
    if (!ortPromise) {
      ortPromise = new Promise((ok, fail) => {
        const s = document.createElement('script');
        s.src = base + 'ort.webgpu.min.js';
        s.crossOrigin = 'anonymous';
        s.integrity = ORT_SRI;
        s.onload = () => (root.ort ? ok(root.ort) : fail(new Error('onnxruntime did not load')));
        s.onerror = () => { ortPromise = null; fail(new Error('onnxruntime: ' + s.src + ' not loaded')); };
        document.head.appendChild(s);
      });
    }
    return ortPromise;
  }

  // The interpolator (one network, the picture's first 400 x 240). One for the page: every version made
  // with Smooth 60 uses the same (each made its own before, and one that failed half way kept it).
  let made = null;
  function create(base, log) {
    if (made) {
      log && log('smooth: the network loaded before is used again');
      return made;
    }
    made = open(base, log);
    made.catch(() => { made = null; }); // a failure: tried afresh next time
    return made;
  }

  async function open(base, log) {
    const width = WIDTH;
    const ort = await loadOrt(base);
    ort.env.wasm.wasmPaths = base;
    ort.env.wasm.numThreads = root.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
    // the model's bytes, checked (fetch integrity), handed to the runtime
    const res = await fetch(base + MODEL, { integrity: MODEL_SRI, mode: 'cors' });
    if (!res.ok) throw new Error('smooth: ' + MODEL + ' ' + res.status);
    const model = new Uint8Array(await res.arrayBuffer());
    const gpu = !!(navigator.gpu && root.isSecureContext);
    let session = null, ep = '';
    for (const p of gpu ? ['webgpu', 'wasm'] : ['wasm']) {
      try {
        session = await ort.InferenceSession.create(model, { executionProviders: [p], graphOptimizationLevel: 'all' });
        ep = p;
        break;
      } catch (e) {
        log && log(`smooth: ${p} failed: ${e && e.message ? e.message : e}`);
      }
    }
    if (!session) throw new Error('smooth: no way to run the network');
    const n = width * H;
    const input = new Float32Array(7 * n);
    const tensor = new ort.Tensor('float32', input, [1, 7, H, width]);

    // planes R, G, B of a screen's region of an RGBA picture (400 wide) into input at `off`
    function planes(rgba, x0, y0, off) {
      for (let y = 0; y < H; y++) {
        let s = ((y0 + y) * 400 + x0) * 4, d = off + y * width;
        for (let x = 0; x < width; x++, s += 4, d++) {
          input[d] = rgba[s] / 255;
          input[d + n] = rgba[s + 1] / 255;
          input[d + 2 * n] = rgba[s + 2] / 255;
        }
      }
    }

    return {
      ep,
      // the in-between picture at t (0..1) of the region (x0, y0) of a and b, written into out (RGBA, 400 wide)
      async between(a, b, t, x0, y0, out) {
        planes(a, x0, y0, 0);
        planes(b, x0, y0, 3 * n);
        input.fill(t, 6 * n, 7 * n);
        const r = await session.run({ input: tensor });
        const o = r.output.data || (await r.output.getData());
        for (let y = 0; y < H; y++) {
          let d = ((y0 + y) * 400 + x0) * 4, s = y * width;
          for (let x = 0; x < width; x++, d += 4, s++) {
            out[d] = o[s] * 255 + 0.5;
            out[d + 1] = o[s + n] * 255 + 0.5;
            out[d + 2] = o[s + 2 * n] * 255 + 0.5;
          }
        }
        if (r.output.dispose) r.output.dispose();
      },
      // ms a frame, from a few runs (the first one compiles: not counted)
      async speed(runs = 3) {
        const pic = new Uint8ClampedArray(400 * 480 * 4);
        await this.between(pic, pic, 0.5, 0, 0, pic);
        const t0 = performance.now();
        for (let i = 0; i < runs; i++) await this.between(pic, pic, 0.5, 0, 0, pic);
        return (performance.now() - t0) / runs;
      },
      release() {}, // kept for the next version (dispose() frees it)
      dispose() { made = null; if (session.release) session.release(); },
    };
  }

  // Mean absolute difference of the region's green channel, every 4th pixel (a scene cut test).
  function diff(a, b, x0, y0, width) {
    let sum = 0, cnt = 0;
    for (let y = 0; y < H; y += 2) {
      let i = ((y0 + y) * 400 + x0) * 4 + 1;
      for (let x = 0; x < width; x += 4, i += 16, cnt++) sum += Math.abs(a[i] - b[i]);
    }
    return sum / cnt;
  }

  root.R3DSmooth = { create, diff, REFRESH_US, GAP_MAX_US, CUT_DIFF };
})(typeof window !== 'undefined' ? window : globalThis);
