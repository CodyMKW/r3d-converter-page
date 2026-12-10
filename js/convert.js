/*
 * convert.js - turns a scanned .r3d recording into an MP4 in the browser.
 *
 *   scan (r3d.js)  ->  RecordingPlayer (decode frames)  ->  Composer (lay the screens out)
 *     -> VideoEncoder (H.264, falling back to VP9 / AV1)   -> mp4-muxer -> .mp4 Blob
 *   audio frames   ->  timeline + resampler (r3d.js)       -> AudioEncoder (AAC, falling back to Opus) -> mp4-muxer
 *
 * Needs a browser with WebCodecs (Chrome / Edge / Safari 16.4+ / recent Firefox) and r3d.js + vendor/mp4-muxer.js loaded.
 */
(function (root) {
    'use strict';
    const R3D = root.R3D;
    const INPUTS = root.R3DInputs || null; // inputs.js: the button-press overlay
    const SMOOTH = root.R3DSmooth || null; // smooth.js: Smooth 60 (loaded only when the option is on)
    const ROWS = R3D.ROWS;

    const CODEC_INFO = {
        Y: { name: 'XR32', note: 'lossless, changed pixels only' },
        H: { name: 'XR32 + Huffman', note: 'lossless, squeezed a bit more' },
        Q: { name: 'Q565', note: 'lossless, a picture on its own' },
        C: { name: 'C420', note: 'lossy, like video, for busy scenes' },
        X: { name: 'XOR-RLE', note: 'lossless, the older format' },
        F: { name: 'Raw', note: 'uncompressed RGB565' },
    };

    const NTP_TO_UNIX_MS = 2208988800000; // the 3DS clock counts from 1900-01-01

    /* ------------------------------------------------------------------------------- facts about a file */

    function summarize(info) {
        const h = info.header;
        const counts = info.counts || {};
        const bytes = info.bytes || {};
        const codecs = [];
        for (const t of 'YHQCXF') {
            if (counts[t]) codecs.push({ type: t, ...CODEC_INFO[t], frames: counts[t], bytes: bytes[t] || 0 });
        }
        const audioSeconds = h.audioRate ? (info.audio.reduce((s, f) => s + f.n, 0) / h.audioRate) : 0;
        let date = null;
        const unixMs = h.startTimeMs - NTP_TO_UNIX_MS;
        if (unixMs > 1.3e12 && unixMs < 4.1e12) date = new Date(unixMs);
        return {
            seconds: info.durationUs / 1e6,
            fps: h.fps,
            console: h.isNew3ds ? 'New 3DS' : 'Old 3DS',
            modeName: h.modeName,
            framesTop: info.video[0].length,
            framesBottom: info.video[1].length,
            hasTop: info.video[0].length > 0,
            hasBottom: info.video[1].length > 0,
            hasAudio: info.audio.length > 0 && h.audioRate > 0,
            hasInputs: !!(info.inputs && info.inputs.length),
            hasVoice: !!(info.voice && info.voice.length),
            headerInputs: !!h.hasInputs,
            endUs: info.endUs,
            audioSeconds,
            codecs,
            audioBytes: bytes.A || 0,
            fileSize: info.fileSize,
            dropped: info.end ? info.end.dropped : 0,
            cutOff: info.truncated,
            damaged: info.damaged || 0,
            wholeConsole: /^0+$/.test(h.titleId),
            version: h.version,
            date,
        };
    }

    function formatBytes(n) {
        if (n < 1024) return n + ' B';
        if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
        if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(n < 1e7 ? 1 : 0) + ' MB';
        return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    }

    function formatDuration(sec) {
        const m = Math.floor(sec / 60);
        const s = sec - m * 60;
        return m + ':' + (s < 10 ? '0' : '') + s.toFixed(1);
    }

    /* ----------------------------------------------------------------------------------------- player */

    /**
     * Decodes a scanned recording on demand. Keeps the current picture of each screen; `advanceTo` plays forward,
     * `seek` jumps (from the nearest key frame), `render` turns changed screens into RGBA ImageData.
     */
    class RecordingPlayer {
        constructor(source, info) {
            this.info = info;
            this.reader = new R3D.WindowReader(source, 4 * 1024 * 1024);
            this.images = [null, null];
            this.px = [null, null];
            this.cols = [0, 0];
            this.rev = [0, 0]; // bumps whenever a screen's image changed
            this.reset();
        }
        reset() {
            this.dec = [new R3D.ScreenDecoder(), new R3D.ScreenDecoder()];
            this.ptr = [0, 0];
            this.shown = [-1, -1];
            this.dirty = [false, false];
            this.errors = 0;
        }
        async _decode(s, i) {
            const e = this.info.video[s][i];
            const payload = await R3D.readPayload(this.reader, e);
            if (!this.dec[s].apply(e, payload)) this.errors++;
            this.shown[s] = i;
            this.dirty[s] = true;
        }
        /** Decodes every frame up to time t (microseconds). The first frame of a screen is always shown. */
        async advanceTo(t) {
            for (let s = 0; s < 2; s++) {
                const list = this.info.video[s];
                if (!list.length) continue;
                const limit = Math.max(t, list[0].t);
                while (this.ptr[s] < list.length && list[this.ptr[s]].t <= limit) {
                    await this._decode(s, this.ptr[s]);
                    this.ptr[s]++;
                }
            }
        }
        /** Decodes every record that comes before file position `limit` (what the recorder had seen at that point). */
        async advanceToOff(limit) {
            for (let s = 0; s < 2; s++) {
                const list = this.info.video[s];
                while (this.ptr[s] < list.length && list[this.ptr[s]].off < limit) {
                    await this._decode(s, this.ptr[s]);
                    this.ptr[s]++;
                }
            }
        }
        /** Jumps to time t, decoding from the nearest key frame (or just onward if that is cheaper). */
        async seek(t) {
            for (let s = 0; s < 2; s++) {
                const list = this.info.video[s];
                if (!list.length) continue;
                const limit = Math.max(t, list[0].t);
                let lo = 0, hi = list.length - 1, target = 0;
                while (lo <= hi) {
                    const mid = (lo + hi) >> 1;
                    if (list[mid].t <= limit) { target = mid; lo = mid + 1; } else hi = mid - 1;
                }
                if (target === this.shown[s]) continue;
                let kf = target;
                while (kf > 0 && !list[kf].key) kf--;
                const shown = this.shown[s];
                const start = shown >= 0 && target > shown && kf <= shown ? shown + 1 : kf;
                for (let i = start; i <= target; i++) await this._decode(s, i);
                this.ptr[s] = target + 1;
            }
        }
        /** Converts changed screens to RGBA. Returns true when anything changed. */
        render() {
            let changed = false;
            for (let s = 0; s < 2; s++) {
                if (!this.dirty[s]) continue;
                const cols = this.dec[s].cols;
                if (!this.images[s] || this.cols[s] !== cols) {
                    this.images[s] = new ImageData(cols, ROWS);
                    this.px[s] = new Uint32Array(this.images[s].data.buffer);
                    this.cols[s] = cols;
                }
                R3D.frameToRGBA(this.dec[s].frame, cols, this.px[s]);
                this.dirty[s] = false;
                this.rev[s]++;
                changed = true;
            }
            return changed;
        }
    }

    /* --------------------------------------------------------------------------------------- composer */

    function makeCanvas(w, h) {
        if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(w, h);
        const c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    // Bits per second for a 400 x 480 picture at 1x / 2x / 3x. Upscaled pixels are flat blocks, so they need far
    // less than scale^2 times the bits. (The numbers are the recorder's own page's.)
    const SCALE_BITRATE = [0, 3500000, 8000000, 12000000];
    // sharing, YouTube (it re-encodes what it gets: more in, better out), editing (every frame a key frame), Discord
    const QUALITY = { normal: 1, high: 1.75, edit: 4, discord: 1 };
    const DISCORD_BYTES = 10 * 1000 * 1000; // what Discord takes without Nitro
    const DISCORD_AUDIO = 96000;
    const DISCORD_MIN = 250000;

    /**
     * Which screens a layout uses, how big the picture is at 1x and where each screen sits in it.
     * auto: as recorded (top above bottom, the bottom one centred); top / bottom: one screen; side: next to each other.
     */
    function layoutSize(info, layout) {
        const v = info.video;
        const hasTop = v[0].length > 0, hasBottom = v[1].length > 0;
        const topW = hasTop ? v[0][0].cols : 400, botW = hasBottom ? v[1][0].cols : 320;
        let w, h, place = {};
        if (layout === 'top' && hasTop) { w = topW; h = ROWS; place[0] = { x: 0, y: 0 }; }
        else if (layout === 'bottom' && hasBottom) { w = botW; h = ROWS; place[1] = { x: 0, y: 0 }; }
        else if (layout === 'side' && hasTop && hasBottom) { w = topW + botW; h = ROWS; place[0] = { x: 0, y: 0 }; place[1] = { x: topW, y: 0 }; }
        else {
            w = Math.max(topW, botW);
            if (hasTop && hasBottom) { h = ROWS * 2; place[0] = { x: 0, y: 0 }; place[1] = { x: Math.floor((w - botW) / 2), y: ROWS }; }
            else if (hasTop) { h = ROWS; place[0] = { x: 0, y: 0 }; }
            else { h = ROWS; place[1] = { x: Math.floor((w - botW) / 2), y: 0 }; }
        }
        const screens = [0, 1].filter((s) => place[s]);
        return { screens, w, h, place };
    }

    /** Discord: the bit rate that keeps the whole file under 10 MB for this length (with a margin for the encoder's swings). */
    const discordRate = (seconds) => Math.floor((DISCORD_BYTES * 8 * 0.85) / Math.max(1, seconds) - DISCORD_AUDIO);

    /** Video bits per second for a picture size, purpose and scale. `seconds` matters for Discord only. */
    function targetBitrate(w, h, quality, scale, seconds) {
        const base = (SCALE_BITRATE[scale] || SCALE_BITRATE[1]) * (w * h) / (400 * 480);
        const rate = Math.round(Math.max(1500000, base) * (QUALITY[quality] || 1));
        if (quality === 'discord') return Math.max(DISCORD_MIN, Math.min(rate, discordRate(seconds || 0)));
        return rate;
    }

    /**
     * Lays the chosen screens out and scales them with sharp pixels (no smoothing: players smooth a small video when
     * they stretch it). The button overlay is drawn last, at the final size.
     */
    class Composer {
        constructor(player, layout, scale, overlay) {
            const lay = layoutSize(player.info, layout);
            this.lay = lay;
            this.screens = lay.screens;
            this.scale = scale;
            this.w = lay.w;
            this.h = lay.h;
            this.outW = this.w * scale;
            this.outH = this.h * scale;
            this.base = makeCanvas(this.w, this.h);
            this.baseCtx = this.base.getContext('2d', { alpha: false });
            this.baseCtx.fillStyle = '#000';
            this.baseCtx.fillRect(0, 0, this.w, this.h);
            if (scale > 1 || overlay) {
                this.out = makeCanvas(this.outW, this.outH);
                this.outCtx = this.out.getContext('2d', { alpha: false });
                this.outCtx.imageSmoothingEnabled = false;
            } else {
                this.out = this.base;
            }
            this.seen = [-1, -1];
            this.patchKey = null;
        }
        /** Where the screens are, for the overlay: { outW, outH, topX, topY, botX, botY } (x < 0: not shown). */
        screensDesc() {
            const t = this.lay.place[0], b = this.lay.place[1];
            return { outW: this.w, outH: this.h, topX: t ? t.x : -1, topY: t ? t.y : -1, botX: b ? b.x : -1, botY: b ? b.y : -1 };
        }
        /** Draws what changed: screens whose image changed, or a new overlay (`patches`, with a key that names it). */
        draw(source, patches, patchKey) { // source: the player, or a snapshot of it ({ images, rev })
            let any = false;
            for (const s of this.screens) {
                const img = source.images[s];
                if (!img || this.seen[s] === source.rev[s]) continue;
                this.baseCtx.putImageData(img, this.lay.place[s].x, this.lay.place[s].y);
                this.seen[s] = source.rev[s];
                any = true;
            }
            if (patchKey !== this.patchKey) { this.patchKey = patchKey; any = true; }
            if (!any) return false;
            if (this.out !== this.base) this.outCtx.drawImage(this.base, 0, 0, this.outW, this.outH);
            if (patches && this.outCtx) for (const p of patches) this.outCtx.drawImage(p.c, p.x, p.y);
            return true;
        }
        get canvas() { return this.out; }
    }

    /* ----------------------------------------------------------------------------------- frame schedule */

    /**
     * When the picture changes, as the recorder's own converter works it out: a frame only when something changed,
     * stamped with the time of the first change (the console captures its two screens at different moments, and
     * both screens of one refresh share a frame, which goes out 600 / fps ms after the first change). Static scenes
     * cost nothing and nothing is repeated. Each frame also says which records it has seen (`off`: those before
     * that file position), so it can be decoded exactly.
     * @returns {{t:number, off:number}[]}
     */
    function buildSchedule(info, fps, inputsOn) {
        const h = info.header;
        const mainBits = h.mode === 5 || h.mainBottom ? 2 : 1; // the main screen: the bottom one alone or by main_screen=bottom
        const events = [];
        for (let s = 0; s < 2; s++) for (const e of info.video[s]) events.push({ off: e.off, t: e.t, sc: s });
        if (inputsOn && INPUTS) {
            for (const rec of info.inputs) {
                const tr = new INPUTS.InputTrack();
                tr.add(rec.t, rec.count, rec.payload);
                for (const smp of tr.list) events.push({ off: rec.off, t: smp.us, sc: -1 });
            }
        }
        events.sort((a, b) => a.off - b.off); // the order of the file (stable: samples of one record stay in order)
        const frameUs = 1e6 / fps;
        // The main screen sets the pace: a frame's time is its main screen's change, which it shares with the other
        // screen's change up to 600 / fps ms after; the other screen alone waits up to a frame for the main one. A
        // screen changing again sends its picture first. The buttons go with the next frame of the game and never
        // send one out. (bits of `dirty`: 1 top, 2 bottom, 4 buttons)
        const out = [];
        let dirty = 4, dirtySince = 0, lastUs = 0, lastFrameUs = 0;
        const emit = (off) => {
            // a frame's time never goes back (the MP4 writer refuses it), 1 ms on at least, so no two frames share a time
            const t = out.length && dirtySince < lastFrameUs + 1000 ? lastFrameUs + 1000 : dirtySince;
            out.push({ t, off });
            lastFrameUs = t;
            dirty = 0;
        };
        for (const ev of events) {
            if (ev.sc < 0) { // a button sample
                if (!dirty) dirtySince = Math.max(ev.t, lastFrameUs + frameUs);
                dirty |= 4;
                continue;
            }
            const bit = 1 << ev.sc, mainRec = bit & mainBits, mainDirty = dirty & mainBits;
            const wait = (dirty & mainBits ? 600000 : 1000000) / fps;
            if (dirty && ((dirty & bit) || ((mainRec ? mainDirty : true) && ev.t >= dirtySince + wait))) emit(ev.off);
            if (ev.t > lastUs) lastUs = ev.t;
            if (mainRec ? !(dirty & mainBits) : !dirty) {
                dirtySince = mainRec || !out.length || ev.t > lastFrameUs ? ev.t : lastFrameUs + frameUs; // (the other screen's change stored after a frame already out takes the next frame's time)
            }
            dirty |= bit;
        }
        if (dirty) emit(Infinity);
        const endUs = Math.max(lastUs, info.endUs || 0);
        if (out.length && endUs - frameUs > lastFrameUs + frameUs) out.push({ t: endUs - frameUs, off: Infinity }); // the last picture, held to the end
        return out;
    }

    /* ----------------------------------------------------------------------------- encoder selection */

    const AUDIO_CANDIDATES = [
        { codec: 'mp4a.40.2', mux: 'aac', name: 'AAC', bitrate: 160000 },
        { codec: 'opus', mux: 'opus', name: 'Opus', bitrate: 128000 },
    ];
    const AUDIO_RATE = 48000;

    async function pickAudio() {
        if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') return null;
        for (const c of AUDIO_CANDIDATES) {
            const config = { codec: c.codec, sampleRate: AUDIO_RATE, numberOfChannels: 2, bitrate: c.bitrate };
            try {
                const r = await AudioEncoder.isConfigSupported(config);
                if (r && r.supported) return { ...c, config };
            } catch (e) { /* try the next one */ }
        }
        return null;
    }

    /**
     * H.264 first. Level 3.1 up to 1280 x 720, 4.0 above that, 5.1 for the high bit rates of the YouTube and editing
     * purposes. Main profile may produce B-frames, whose pictures leave the encoder out of order, and the MP4 writer
     * stops at a timestamp going back (seen in Firefox on Windows). Constrained Baseline has none, so it goes first
     * where there is no AAC (the Firefox case); browsers with AAC keep Main.
     */
    async function pickVideo(width, height, fps, bitrate, aac, constant) {
        if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;
        const mbs = Math.ceil(width / 16) * Math.ceil(height / 16);
        const mbps = mbs * fps; // macroblocks a second: level 3.1 has 108000, 4.0 245760
        const lv = bitrate > 20000000 || mbps > 245760 ? '33' : mbs > 3600 || mbps > 108000 ? '28' : '1f';
        const list = (aac ? ['avc1.4d40' + lv, 'avc1.42e0' + lv, 'avc1.6400' + lv] : ['avc1.42e0' + lv, 'avc1.4d40' + lv, 'avc1.6400' + lv])
            .map((codec) => ({ codec, mux: 'avc', name: 'H.264' }));
        list.push({ codec: 'vp09.00.40.08', mux: 'vp9', name: 'VP9' }, { codec: 'av01.0.08M.08', mux: 'av1', name: 'AV1' });
        for (const c of list) {
            const config = { codec: c.codec, width, height, bitrate, framerate: fps, latencyMode: 'quality' };
            if (c.mux === 'avc') config.avc = { format: 'avc' };
            if (constant) config.bitrateMode = 'constant'; // Discord: a size to keep (a variable rate went 34% over in Chrome)
            try {
                const r = await VideoEncoder.isConfigSupported(config);
                if (r && r.supported) return { ...c, config };
            } catch (e) { /* try the next one */ }
        }
        return null;
    }

    /** What this browser will produce, for showing before the person presses Convert. */
    async function probe() {
        const a = await pickAudio();
        const v = await pickVideo(400, 480, 30, 3500000, !!(a && a.mux === 'aac'));
        return { video: v ? v.name : null, audio: a ? a.name : null };
    }

    /* ---------------------------------------------------------------------------------------- convert */

    /** 95 -> "2 min", 14100 -> "3 h 55 min" */
    function formatLong(sec) {
        sec = Math.max(1, Math.round(sec));
        if (sec < 90) return sec + ' s';
        const m = Math.round(sec / 60);
        return m < 90 ? m + ' min' : Math.floor(m / 60) + ' h ' + (m % 60) + ' min';
    }

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    function abortError() {
        const e = new Error('Cancelled');
        e.name = 'AbortError';
        return e;
    }

    /** Which frames of the schedule make a part of the recording [from, to) seconds, with times relative to the part. */
    function cutSchedule(frames, fps, fromUs, toUs) {
        let i0 = 0;
        for (let i = 0; i < frames.length; i++) { if (frames[i].t <= fromUs) i0 = i; else break; } // the picture showing at the start
        const out = [];
        for (let i = i0; i < frames.length && frames[i].t < toUs; i++) out.push({ t: Math.max(0, frames[i].t - fromUs), off: frames[i].off, at: Math.max(frames[i].t, fromUs) });
        const frameUs = 1e6 / fps, clip = toUs - fromUs;
        if (out.length && clip - frameUs > out[out.length - 1].t + frameUs) out.push({ t: clip - frameUs, off: out[out.length - 1].off, at: toUs - frameUs });
        return { frames: out, clipUs: clip };
    }

    /**
     * @param {RecordingPlayer} player
     * @param {{layout:'auto'|'top'|'bottom'|'side', scale:1|2|3, quality:'normal'|'high'|'edit'|'discord',
     *          sound:'console'|'raw'|'off', inputs:boolean, mic?:number, game?:number, clean?:boolean,
     *          trim:{from:number,to:number}|null}} opts  trim in seconds; mic / game: the voice's and the game's volume, percent
     * @param {{onStage?:Function, onProgress?:Function, onPreview?:Function, cancelled?:Function}} hooks
     */
    async function convert(player, opts, hooks) {
        hooks = hooks || {};
        const info = player.info;
        const fps = Math.min(60, Math.max(1, info.header.fps || 30));
        const inputsOn = !!(opts.inputs && INPUTS && info.inputs && info.inputs.length);
        const lay = layoutSize(info, opts.layout);
        const fullUs = Math.max(info.endUs || 0, 1);
        let frames, clipUs, fromUs = 0;
        const base = buildSchedule(info, fps, inputsOn);
        if (opts.trim) {
            fromUs = Math.max(0, opts.trim.from * 1e6);
            const cut = cutSchedule(base, fps, fromUs, Math.min(fullUs, opts.trim.to * 1e6));
            frames = cut.frames;
            clipUs = cut.clipUs;
        } else {
            frames = base.map((f) => ({ t: f.t, off: f.off, at: f.t }));
            clipUs = fullUs;
        }
        if (!frames.length) throw new Error('There is nothing to convert in that part of the recording.');
        const seconds = clipUs / 1e6;

        if (typeof Mp4Muxer === 'undefined') throw new Error('The MP4 writer did not load (vendor/mp4-muxer.js). Reload the page and try again.');
        const wantAudio = opts.sound !== 'off' && info.audio.length > 0 && info.header.audioRateMilli > 0;
        const acfg = wantAudio ? await pickAudio() : null;
        const discord = opts.quality === 'discord';
        let bitrate = targetBitrate(lay.w, lay.h, opts.quality, opts.scale, seconds);

        // the sound is mixed and resampled once, whatever the number of passes
        let rs = null;
        if (acfg) {
            hooks.onStage && hooks.onStage('Mixing the sound');
            await sleep(0);
            const placed = R3D.buildAudio(info.audio, info.header.audioRateMilli, fullUs, {
                eq: opts.sound === 'console', voice: info.voice, mic: opts.mic, game: opts.game, clean: opts.clean,
            });
            let pcm = placed.pcm;
            if (opts.trim) {
                const hz = info.header.audioRate;
                pcm = pcm.subarray(Math.min(pcm.length >> 1, Math.round((fromUs / 1e6) * hz)) * 2, Math.min(pcm.length >> 1, Math.round(((fromUs + clipUs) / 1e6) * hz)) * 2);
            }
            await sleep(0);
            rs = R3D.resampleStereo(pcm, info.header.audioRate, AUDIO_RATE);
        }

        // Smooth 60: the network (and its runtime) comes from the smooth/ folder beside the page, the first time it is wanted
        let smoothNet = null, smoothFailed = null, smoothNote = '';
        if (opts.smooth && SMOOTH && fps < 60) {
            hooks.onStage && hooks.onStage('Loading the smoothing model (33 MB)');
            try {
                smoothNet = await SMOOTH.create(new URL('smooth/', root.location.href).href, hooks.log);
                const ms = await smoothNet.speed();
                const extra = Math.max(0, Math.round(seconds * 1e6 / SMOOTH.REFRESH_US - frames.length));
                smoothNote = `smoothing: ${extra.toLocaleString()} frames to make, about ${formatLong(extra * ms / 1000)} at the speed measured on this computer (${smoothNet.ep === 'webgpu' ? 'graphics card' : 'processor, slow'})`;
            } catch (e) {
                smoothFailed = (e && e.message) || String(e);
            }
        }

        let result = await pass(bitrate);
        let squeezed = false;
        if (discord && result.blob.size > DISCORD_BYTES) { // still too big: once more, the rate cut by as much
            squeezed = true;
            hooks.onStage && hooks.onStage('Squeezing under 10 MB');
            bitrate = Math.max(DISCORD_MIN, Math.floor(bitrate * (DISCORD_BYTES / result.blob.size) * 0.9));
            result = await pass(bitrate);
        }
        result.squeezed = squeezed;
        result.smoothFailed = smoothFailed;
        result.discordBlurry = discord && discordRate(seconds) < DISCORD_MIN;
        result.overLimit = discord && result.blob.size > DISCORD_BYTES;
        return result;

        async function pass(bitrate) {
            const comp = new Composer(player, opts.layout, opts.scale, inputsOn);
            const cancelled = () => hooks.cancelled && hooks.cancelled();
            const outFps = smoothNet ? 60 : fps;
            let smoothStats = null;
            const vcfg = await pickVideo(comp.outW, comp.outH, outFps, bitrate, !!(acfg && acfg.mux === 'aac'), discord);
            if (!vcfg) {
                throw new Error('This browser cannot encode video (no WebCodecs encoder). Try a recent Chrome, Edge or Safari on a computer.');
            }
            // the MP4 in 16 MB pieces, not one buffer: Firefox makes no Blob of a buffer over 2 GB (3x for editing gets there)
            const parts = [];
            let partsEnd = 0, partsOk = true;
            const target = new Mp4Muxer.StreamTarget({ chunked: true, onData: (data, pos) => {
                if (pos !== partsEnd) partsOk = false;
                parts.push(data);
                partsEnd = pos + data.byteLength;
            } });
            const muxer = new Mp4Muxer.Muxer({
                target,
                video: { codec: vcfg.mux, width: comp.outW, height: comp.outH, frameRate: outFps },
                audio: acfg ? { codec: acfg.mux, numberOfChannels: 2, sampleRate: AUDIO_RATE } : undefined,
                fastStart: 'in-memory',
                firstTimestampBehavior: 'cross-track-offset',
            });
            let encError = null;
            let venc = null, aenc = null;
            try {
                /* ---- sound, fed to the encoder in step with the picture so the file comes out interleaved ---- */
                let audioPos = 0; // next output sample to hand to the encoder
                const AUDIO_CHUNK = 4800; // 100 ms
                const feedAudio = async (untilSec) => {
                    while (rs && audioPos < rs.frames && audioPos / AUDIO_RATE <= untilSec) {
                        const n = Math.min(AUDIO_CHUNK, rs.frames - audioPos);
                        const data = new Float32Array(n * 2);
                        data.set(rs.left.subarray(audioPos, audioPos + n), 0);
                        data.set(rs.right.subarray(audioPos, audioPos + n), n);
                        const ad = new AudioData({ format: 'f32-planar', sampleRate: AUDIO_RATE, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((audioPos / AUDIO_RATE) * 1e6), data });
                        aenc.encode(ad);
                        ad.close();
                        audioPos += n;
                        if (encError) throw encError;
                        while (aenc.encodeQueueSize > 16) await sleep(2);
                    }
                };
                if (acfg) {
                    aenc = new AudioEncoder({
                        output: (chunk, meta) => { try { muxer.addAudioChunk(chunk, meta); } catch (e) { encError = encError || e; } },
                        error: (e) => { encError = e; },
                    });
                    aenc.configure({ ...acfg.config, bitrate: discord ? DISCORD_AUDIO : acfg.bitrate });
                }

                /* ---- picture ---- */
                hooks.onStage && hooks.onStage('Converting the picture' + (smoothNote ? ' (' + smoothNote + ')' : ''));
                venc = new VideoEncoder({
                    output: (chunk, meta) => { try { muxer.addVideoChunk(chunk, meta); } catch (e) { encError = encError || e; } },
                    error: (e) => { encError = e; },
                });
                venc.configure(vcfg.config);
                player.reset();
                const frameUs = smoothNet ? SMOOTH.REFRESH_US : 1e6 / fps;
                const track = inputsOn ? new INPUTS.InputTrack() : null;
                if (track) for (const rec of info.inputs) track.add(rec.t, rec.count, rec.payload);
                const inLayout = inputsOn ? INPUTS.layout(comp.screensDesc()) : null;
                let inState = null, inPatches = null, inKey = 0;
                const allKeys = opts.quality === 'edit';
                const keyEvery = Math.max(1, Math.round(outFps * 2));
                let lastYield = performance.now(), lastPreview = 0, outIndex = 0, srcIndex = 0;

                // a picture as the player had it: the screens' images (copied only when they changed) and when it is
                const copies = [null, null], copyRev = [-1, -1];
                const snapshot = (f) => {
                    const images = [null, null], rev = [0, 0];
                    for (let s = 0; s < 2; s++) {
                        const img = player.images[s];
                        if (!img) continue;
                        if (copyRev[s] !== player.rev[s]) {
                            copies[s] = new ImageData(new Uint8ClampedArray(img.data), img.width, img.height);
                            copyRev[s] = player.rev[s];
                        }
                        images[s] = copies[s];
                        rev[s] = player.rev[s];
                    }
                    return { images, rev, t: f.t, at: f.at };
                };
                const encodeSnap = async (sn) => {
                    if (track) {
                        const st = track.at(sn.at);
                        if (!INPUTS.same(st, inState)) {
                            inState = { ...st };
                            inKey++;
                            inPatches = INPUTS.patches(inLayout, inState, comp.w, comp.h, opts.scale).map((p) => {
                                const c = makeCanvas(p.w, p.h);
                                c.getContext('2d').putImageData(new ImageData(p.data, p.w, p.h), 0, 0);
                                return { c, x: p.x, y: p.y };
                            });
                        }
                    }
                    comp.draw(sn, inPatches, inKey);
                    const vf = new VideoFrame(comp.canvas, { timestamp: Math.round(sn.t), duration: Math.round(frameUs) });
                    venc.encode(vf, { keyFrame: allKeys || outIndex % keyEvery === 0 });
                    outIndex++;
                    vf.close();
                    if (encError) throw encError;
                    while (venc.encodeQueueSize > 8) {
                        await sleep(2);
                        if (encError) throw encError;
                    }
                    await feedAudio(sn.t / 1e6 + 0.3); // keep the sound about 300 ms ahead of the picture
                };

                // Smooth 60: between two pictures, one at every refresh of the console's screen (the network makes the
                // top screen, or the bottom one of a bottom-screen recording, centred in 400 x 240; the other screen
                // keeps what it had). A pause or a scene cut gets nothing made.
                const sIdx = info.video[0].length ? 0 : 1;
                const SW = 400, SH = ROWS;
                const forNet = (sn) => { // the smoothed screen as 400 x 240 RGBA
                    const img = sn.images[sIdx];
                    if (img.width === SW) return img.data;
                    const out = new Uint8ClampedArray(SW * SH * 4);
                    for (let i = 3; i < out.length; i += 4) out[i] = 255;
                    const x0 = Math.floor((SW - img.width) / 2);
                    for (let y = 0; y < SH; y++) out.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), (y * SW + x0) * 4);
                    return out;
                };
                const fromNet = (rgba, width) => {
                    if (width === SW) return new ImageData(new Uint8ClampedArray(rgba), SW, SH);
                    const out = new Uint8ClampedArray(width * SH * 4), x0 = Math.floor((SW - width) / 2);
                    for (let y = 0; y < SH; y++) out.set(rgba.subarray((y * SW + x0) * 4, (y * SW + x0 + width) * 4), y * width * 4);
                    return new ImageData(out, width, SH);
                };
                let prev = null, made = 0, held = 0, cuts = 0, broken = null, interp = 0;
                const work = new Uint8ClampedArray(SW * SH * 4);
                const smoothStep = async (cur) => {
                    if (prev) {
                        await encodeSnap(prev);
                        const gap = cur.t - prev.t;
                        if (gap > SMOOTH.GAP_MAX_US) held++;
                        else if (gap > SMOOTH.REFRESH_US * 1.5 && SMOOTH.diff(forNet(prev), forNet(cur), 0, 0, SW) > SMOOTH.CUT_DIFF) cuts++;
                        else if (!broken) {
                            const a = forNet(prev), b = forNet(cur), width = prev.images[sIdx].width;
                            for (let T = prev.t + SMOOTH.REFRESH_US; T <= cur.t - SMOOTH.REFRESH_US / 2; T += SMOOTH.REFRESH_US) {
                                if (cancelled()) throw abortError();
                                work.set(a);
                                try {
                                    await smoothNet.between(a, b, (T - prev.t) / gap, 0, 0, work);
                                } catch (e) {
                                    broken = (e && e.message) || String(e);
                                    break;
                                }
                                const images = prev.images.slice(), rev = prev.rev.slice();
                                images[sIdx] = fromNet(work, width);
                                rev[sIdx] = 1e9 + (interp++); // a picture of its own
                                made++;
                                await encodeSnap({ images, rev, t: Math.round(T), at: prev.at + (T - prev.t) });
                            }
                        }
                    }
                    prev = cur;
                };

                for (let k = 0; k < frames.length; k++) {
                    if (cancelled()) throw abortError();
                    const f = frames[k];
                    await player.advanceToOff(f.off);
                    player.render();
                    if (smoothNet) await smoothStep(snapshot(f));
                    else await encodeSnap({ images: player.images, rev: player.rev, t: f.t, at: f.at });
                    srcIndex = k + 1;
                    const now = performance.now();
                    if (hooks.onPreview && now - lastPreview > 90) {
                        lastPreview = now;
                        hooks.onPreview(player, f.at);
                    }
                    if (now - lastYield > 40) {
                        hooks.onProgress && hooks.onProgress(Math.min(1, 0.02 + 0.96 * (srcIndex / frames.length)), { frame: srcIndex, frames: frames.length, timeUs: f.t, made });
                        await sleep(0);
                        lastYield = performance.now();
                    }
                }
                if (smoothNet && prev) await encodeSnap(prev);
                smoothStats = smoothNet ? { made, held, cuts, broken, ep: smoothNet.ep } : null;
                if (hooks.onPreview) hooks.onPreview(player, fromUs + clipUs);
                hooks.onStage && hooks.onStage('Packing the MP4');
                await feedAudio(Infinity);
                await venc.flush();
                venc.close();
                venc = null;
                if (aenc) {
                    await aenc.flush();
                    aenc.close();
                    aenc = null;
                }
                if (encError) throw encError;
                muxer.finalize();
                if (!partsOk) throw new Error('The MP4 was written out of order.');
                hooks.onProgress && hooks.onProgress(1);
                return {
                    blob: new Blob(parts, { type: 'video/mp4' }),
                    video: vcfg.name,
                    audio: acfg ? acfg.name : null,
                    soundSkipped: wantAudio && !acfg,
                    inputsMissing: !!opts.inputs && !inputsOn,
                    width: comp.outW,
                    height: comp.outH,
                    fps: outFps,
                    frames: frames.length,
                    smooth: smoothStats,
                    seconds,
                    bitrate,
                    decodeErrors: player.errors,
                };
            } finally {
                try { if (venc && venc.state !== 'closed') venc.close(); } catch (e) { /* already closed */ }
                try { if (aenc && aenc.state !== 'closed') aenc.close(); } catch (e) { /* already closed */ }
            }
        }
    }

    root.R3DConvert = { formatLong, summarize, formatBytes, formatDuration, RecordingPlayer, Composer, layoutSize, targetBitrate, buildSchedule, cutSchedule, probe, convert, CODEC_INFO, QUALITY, DISCORD_BYTES, discordRate, DISCORD_MIN };
})(typeof self !== 'undefined' ? self : this);
