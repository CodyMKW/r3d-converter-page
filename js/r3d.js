/*
 * r3d.js - reader and decoders for the .r3d recording format of 3DS Recorder
 * (https://github.com/BolgarMaxym97/3ds-recorder, MIT license).
 *
 * The record layout and every frame decoder in here is a JavaScript port of the format described in that
 * project's codec/include/r3d_format.h, codec.h and huff.h and of its reference decoders in
 * codec/source/codec.c and huff.c. See NOTICE.md.
 *
 * Works in a browser (global `R3D`) and in Node (`require`), no dependencies.
 *
 * File layout (little-endian, every record 16-byte aligned):
 *   FileHeader (32 bytes), then records: RecHeader (16 bytes) + payload.
 *   Frames are column-major RGB565 as the LCD stores them: column = screen x, word 0 = bottom row.
 */
(function (root, factory) {
    if (typeof module === 'object' && module.exports) module.exports = factory();
    else root.R3D = factory();
})(typeof self !== 'undefined' ? self : this, function () {
    'use strict';

    const ROWS = 240;
    const WRAP = 4294967296; // timeUs is a u32 microsecond counter

    const tag = (s) => (s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24)) >>> 0;
    const MAGIC_FILE = tag('R3DB');
    const MAGIC_RING = tag('R3DR');
    // record magic -> short type name
    const TYPES = new Map([
        [tag('R3DF'), 'F'], // raw RGB565 frame
        [tag('R3DX'), 'X'], // XOR-RLE frame
        [tag('R3DY'), 'Y'], // XR32 frame
        [tag('R3DH'), 'H'], // XR32 + Huffman
        [tag('R3DQ'), 'Q'], // Q565 (a picture on its own)
        [tag('R3DC'), 'C'], // C420 (a lossy picture on its own)
        [tag('R3DP'), 'P'], // padding (ring wrap)
        [tag('R3DA'), 'A'], // audio
        [tag('R3DM'), 'M'], // DSP memory snapshot (diagnostics)
        [tag('R3DI'), 'I'], // button presses
        [tag('R3DV'), 'V'], // the player's voice (microphone)
        [tag('R3DE'), 'E'], // end of file
    ]);
    const DELTA_TYPES = 'XYHQC'; // stored padded to 16 bytes; every other record is exactly `len` bytes
    const FILE_INPUT = 2; // header flag: the recording has button presses
    const FILE_VOICE = 4; // ... has the microphone (R3DV records)
    const FILE_MAIN_BOTTOM = 8; // ... the bottom screen is the main one (it sets the pace of the MP4)
    const VIDEO_TYPES = 'FXYHQC';

    const MODE_NAMES = { 3: 'top screen', 4: 'both screens', 5: 'bottom screen' };

    class R3DError extends Error {}

    /* ---------------------------------------------------------------------------------------- header */

    function parseHeader(u8) {
        if (u8.length < 32) throw new R3DError('That file is too short to be a recording.');
        const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
        const magic = dv.getUint32(0, true);
        if (magic === MAGIC_RING) {
            throw new R3DError('This is a replay clip (.rpl), not a finished recording. Convert it to an .r3d with 3DS Recorder first.');
        }
        if (magic !== MAGIC_FILE) throw new R3DError('This does not look like a 3DS Recorder .r3d file.');
        const hex8 = (v) => v.toString(16).padStart(8, '0');
        return {
            version: dv.getUint32(4, true),
            titleId: hex8(dv.getUint32(12, true)) + hex8(dv.getUint32(8, true)), // 0 = whole console
            isNew3ds: u8[16] !== 0,
            mode: u8[17],
            modeName: MODE_NAMES[u8[17]] || 'unknown',
            fps: (dv.getUint32(4, true) >= 3 && u8[18] > 0 && u8[18] <= 60) ? u8[18] : 30,
            flags: u8[19],
            hasInputs: (u8[19] & FILE_INPUT) !== 0,
            hasVoice: dv.getUint32(20, true) !== 0 && dv.getUint32(4, true) >= 4 && (u8[19] & FILE_VOICE) !== 0,
            mainBottom: u8[17] !== 3 && u8[17] !== 5 && (u8[19] & FILE_MAIN_BOTTOM) !== 0,
            audioRateMilli: dv.getUint32(4, true) >= 4 ? dv.getUint32(20, true) : 0, // mHz
            audioRate: (dv.getUint32(4, true) >= 4 ? dv.getUint32(20, true) : 0) / 1000, // Hz; 0 = no audio
            startTimeMs: dv.getUint32(24, true) + dv.getUint32(28, true) * WRAP,
        };
    }

    /* ----------------------------------------------------------------------- windowed random access */

    /** Reads a source (anything with `size` and async `read(offset, length) -> Uint8Array`) through a big window. */
    class WindowReader {
        constructor(source, windowSize) {
            this.source = source;
            this.size = source.size;
            this.windowSize = windowSize || 8 * 1024 * 1024;
            this.win = null;
            this.winOff = 0;
        }
        /** A view of [off, off + len), or null when the file ends first. Valid until the next call. */
        async get(off, len) {
            if (off < 0 || off + len > this.size) return null;
            const w = this.win;
            if (w && off >= this.winOff && off + len <= this.winOff + w.length) {
                return w.subarray(off - this.winOff, off - this.winOff + len);
            }
            const want = Math.min(Math.max(len, this.windowSize), this.size - off);
            this.win = await this.source.read(off, want);
            this.winOff = off;
            if (this.win.length < len) return null;
            return this.win.subarray(0, len);
        }
    }

    /* ----------------------------------------------------------------------------------------- scan */

    /**
     * Walks every record once. Video payloads are not kept (only their position, so they can be decoded later),
     * audio is copied out. Resolves to { header, video: [ [top entries], [bottom entries] ], audio, end, ... }.
     */
    async function scan(source, onProgress) {
        const reader = new WindowReader(source);
        const size = source.size;
        const head = await reader.get(0, Math.min(32, size));
        if (!head) throw new R3DError('That file is empty.');
        const header = parseHeader(head);

        const video = [[], []];
        const audio = [];
        const inputs = [];
        const voice = [];
        const counts = {};
        const bytes = {};
        let end = null;
        let truncated = true;
        let pos = 32;
        let skippedPads = 0;
        const un = { v: { last: 0, wraps: 0 }, a: { last: 0, wraps: 0 }, m: { last: 0, wraps: 0 } };
        const unwrap = (u, raw) => {
            if (raw < u.last - WRAP / 2) u.wraps++;
            u.last = raw;
            return raw + u.wraps * WRAP;
        };
        let lastProgress = 0;
        // a closed recording's length (its end record, the file's last 32 bytes): a record far past it has a damaged time
        let knownEnd = 0;
        if (size >= 64) {
            const t = await reader.get(size - 32, 32);
            if (t) {
                const d = new DataView(t.buffer, t.byteOffset, 32);
                if (d.getUint32(0, true) === tag('R3DE') && d.getUint32(4, true) === 16) knownEnd = d.getUint32(8, true);
            }
        }
        let latestRaw = 0, damaged = 0;
        const timeDamaged = (t) => knownEnd > 0 && t > latestRaw && t - latestRaw > 10000000 && t > knownEnd + 1000000;

        while (pos + 16 <= size) {
            const h = await reader.get(pos, 16);
            if (!h) break;
            const dv = new DataView(h.buffer, h.byteOffset, 16);
            const magic = dv.getUint32(0, true);
            const type = TYPES.get(magic);
            const len = dv.getUint32(4, true);
            if (!type) {
                // a record type newer than this reader is stepped over (r3d_skippable); anything else is where a
                // file that was cut off ends, with whatever the SD card held
                if ((magic & 0xffffff) === 0x443352 && (len & 15) === 0 && len <= (1 << 20) && pos + 16 + len <= size) { pos += 16 + len; continue; }
                break;
            }
            let rawT = dv.getUint32(8, true);
            const screenByte = h[12];
            const fmt = h[13];
            const cols = dv.getUint16(14, true);
            counts[type] = (counts[type] || 0) + 1;
            bytes[type] = (bytes[type] || 0) + len;

            if (type === 'E') {
                const t = rawT;
                let info = { framesTop: 0, framesBottom: 0, dropped: 0 };
                const pl = len >= 16 ? await reader.get(pos + 16, 16) : null;
                if (pl) {
                    const d2 = new DataView(pl.buffer, pl.byteOffset, 16);
                    info = { framesTop: d2.getUint32(0, true), framesBottom: d2.getUint32(4, true), dropped: d2.getUint32(8, true) };
                }
                end = { timeUs: t, ...info };
                truncated = false;
                break;
            }

            if (type === 'A' && (len < cols * 4 || len > 4096)) break; // not a real audio record: the end
            if (type === 'I' && (len < cols * 8 || cols > 64 || (len & 15))) break;
            if (type === 'V' && (len < cols * 2 || cols > 1024 || (len & 15))) break;
            // the padding record skips `len` bytes after its header; only the delta frames are stored padded
            const next = pos + 16 + (DELTA_TYPES.includes(type) ? (len + 15) & ~15 : len);
            if (pos + 16 + len > size) break; // cut off in the middle of a payload
            if (type === 'P') skippedPads++;
            if (type !== 'P' && type !== 'M') {
                if (timeDamaged(rawT)) {
                    damaged++;
                    if (!DELTA_TYPES.includes(type) && type !== 'F') { pos = next; continue; } // sound, voice, buttons: left out
                    rawT = latestRaw; // a frame stays: the next ones change its picture
                }
                if (rawT > latestRaw) latestRaw = rawT;
            }

            if (VIDEO_TYPES.includes(type)) {
                const screen = screenByte & 0x3f;
                if (screen <= 1 && cols > 0 && cols <= 800) {
                    video[screen].push({
                        type,
                        key: (screenByte & 0x40) !== 0 || type === 'Q' || type === 'C' || type === 'F',
                        t: unwrap(un.v, rawT),
                        cols,
                        off: pos + 16,
                        len,
                    });
                }
            } else if (type === 'I') {
                const pl = await reader.get(pos + 16, len);
                if (pl) inputs.push({ off: pos + 16, t: unwrap(un.v, rawT), count: cols, payload: new Uint8Array(pl.buffer.slice(pl.byteOffset, pl.byteOffset + len)) });
            } else if (type === 'V') {
                if (header.hasVoice) {
                    const pl = await reader.get(pos + 16, len);
                    if (pl) {
                        const pcm = new Int16Array(cols);
                        for (let i = 0; i < cols; i++) pcm[i] = (pl[2 * i] | (pl[2 * i + 1] << 8)) << 16 >> 16;
                        voice.push({ off: pos + 16, t: unwrap(un.m, rawT), n: cols, div: fmt + 1, pcm });
                    }
                }
            } else if (type === 'A') {
                const n = cols; // stereo samples in this frame
                if (n > 0 && len >= n * 4) {
                    const pl = await reader.get(pos + 16, len);
                    if (pl) {
                        let counter = -1;
                        let flags = 0;
                        if (len >= n * 4 + 8) {
                            const o = n * 4;
                            const c0 = pl[o] | (pl[o + 1] << 8);
                            const c1 = pl[o + 2] | (pl[o + 3] << 8);
                            counter = fmt === 0 ? c0 : c1; // each frame carries its own DSP region's frame counter
                            flags = pl[o + 6] | (pl[o + 7] << 8);
                        }
                        if (!(flags & 2)) { // 2 = diagnostics raw read, not a real frame
                            audio.push({ off: pos + 16, t: unwrap(un.a, rawT), n, region: fmt, counter, flags, pcm: new Int16Array(pl.buffer.slice(pl.byteOffset, pl.byteOffset + n * 4)) });
                        }
                    }
                }
            }

            pos = next;
            if (onProgress && pos - lastProgress > 4 * 1024 * 1024) { lastProgress = pos; onProgress(pos / size); }
        }

        // length of the recording
        let lastT = 0;
        for (const s of video) if (s.length) lastT = Math.max(lastT, s[s.length - 1].t);
        if (audio.length) lastT = Math.max(lastT, audio[audio.length - 1].t);
        let videoEndUs = 0;
        for (const s of video) if (s.length) videoEndUs = Math.max(videoEndUs, s[s.length - 1].t);
        const endUs = Math.max(videoEndUs, end ? end.timeUs + (end.timeUs < videoEndUs - WRAP / 2 ? WRAP : 0) : 0);
        const durationUs = end ? Math.max(end.timeUs, 0) + (end.timeUs < lastT - WRAP / 2 ? WRAP : 0) : lastT;
        if (onProgress) onProgress(1);
        return { header, video, audio, inputs, voice, damaged, end, endUs, truncated, counts, bytes, fileSize: size, durationUs: Math.max(durationUs, lastT), skippedPads };
    }

    /* ----------------------------------------------------------------------------- RGB565 -> RGBA */

    let LUT565 = null;
    function lut565() {
        if (LUT565) return LUT565;
        LUT565 = new Uint32Array(65536);
        for (let v = 0; v < 65536; v++) {
            const r5 = v >> 11, g6 = (v >> 5) & 63, b5 = v & 31;
            const r = Math.floor((r5 * 255) / 31), g = Math.floor((g6 * 255) / 63), b = Math.floor((b5 * 255) / 31); // as the recorder's own converter does it
            LUT565[v] = (0xff000000 | (b << 16) | (g << 8) | r) >>> 0; // R,G,B,A in memory on little-endian
        }
        return LUT565;
    }

    /** Column-major RGB565 (word 0 = bottom row) -> row-major RGBA pixels in `out32` (cols x 240). */
    function frameToRGBA(frame, cols, out32) {
        const lut = lut565();
        for (let x = 0; x < cols; x++) {
            const base = x * ROWS;
            for (let y = 0; y < ROWS; y++) out32[y * cols + x] = lut[frame[base + ROWS - 1 - y]];
        }
    }

    /* --------------------------------------------------------------------------------------- codecs */

    /** XR32: XOR-RLE over pixel pairs. Tokens: t < 0x8000 -> t+1 unchanged pairs; else (t & 0x7FFF)+1 literal pairs. */
    function xr32Decode(src, frame, n, key) {
        if (n & 1) return false;
        const len = src.length;
        let pos = 0, i = 0;
        while (pos + 2 <= len) {
            const t = src[pos] | (src[pos + 1] << 8);
            pos += 2;
            const words = ((t & 0x7fff) + 1) * 2;
            if (i + words > n) return false;
            if (t & 0x8000) {
                if (pos + words * 2 > len) return false;
                if (key) for (let k = 0; k < words; k++, pos += 2) frame[i + k] = src[pos] | (src[pos + 1] << 8);
                else for (let k = 0; k < words; k++, pos += 2) frame[i + k] ^= src[pos] | (src[pos + 1] << 8);
            } else if (key) {
                frame.fill(0, i, i + words);
            }
            i += words;
        }
        return i === n;
    }

    /** XOR-RLE over single words. */
    function xrleDecode(src, frame, n, key) {
        const len = src.length;
        let pos = 0, i = 0;
        while (pos + 2 <= len) {
            const t = src[pos] | (src[pos + 1] << 8);
            pos += 2;
            const count = (t & 0x7fff) + 1;
            if (i + count > n) return false;
            if (t & 0x8000) {
                if (pos + count * 2 > len) return false;
                if (key) for (let k = 0; k < count; k++, pos += 2) frame[i + k] = src[pos] | (src[pos + 1] << 8);
                else for (let k = 0; k < count; k++, pos += 2) frame[i + k] ^= src[pos] | (src[pos + 1] << 8);
            } else if (key) {
                frame.fill(0, i, i + count);
            }
            i += count;
        }
        return i === n;
    }

    /** Q565: a QOI-style byte format for RGB565, one picture on its own. */
    const q565Index = new Uint16Array(64);
    function q565Decode(src, frame, n) {
        q565Index.fill(0);
        const len = src.length;
        let prev = 0, pos = 0, i = 0;
        while (i < n) {
            if (pos >= len) return false;
            const b = src[pos++];
            if (b === 0xfe) { // RAW
                if (pos + 2 > len) return false;
                prev = src[pos] | (src[pos + 1] << 8);
                pos += 2;
                q565Index[Math.imul(prev, 0x9e3779b1) >>> 26] = prev;
            } else if ((b & 0xc0) === 0xc0) { // RUN
                const k = (b & 0x3f) + 1;
                if (i + k > n) return false;
                frame.fill(prev, i, i + k);
                i += k;
                continue;
            } else if ((b & 0xc0) === 0) { // INDEX
                prev = q565Index[b];
            } else { // DIFF / LUMA
                let sr, sg, sb;
                if ((b & 0xc0) === 0x40) {
                    sr = ((b >> 4) & 3) - 2;
                    sg = ((b >> 2) & 3) - 2;
                    sb = (b & 3) - 2;
                } else {
                    if (pos >= len) return false;
                    const b2 = src[pos++];
                    sg = (b & 0x3f) - 32;
                    const half = ((sg + 32) >> 1) - 16;
                    sr = (b2 >> 4) - 8 + half;
                    sb = (b2 & 15) - 8 + half;
                }
                const r = ((prev >> 11) + sr) & 31;
                const g = (((prev >> 5) & 63) + sg) & 63;
                const bl = ((prev & 31) + sb) & 31;
                prev = (r << 11) | (g << 5) | bl;
                q565Index[Math.imul(prev, 0x9e3779b1) >>> 26] = prev;
            }
            frame[i++] = prev;
        }
        return true;
    }

    /** C420: lossy 4:2:0-style picture on its own, one 32-bit word per 2x2 block (see codec.h). */
    function c420Decode(src, frame, cols, rows) {
        if (((cols | rows) & 1) || src.length !== cols * rows) return false;
        const clamp = (v, max) => (v < 0 ? 0 : v > max ? max : v);
        let pos = 0;
        for (let c = 0; c < cols; c += 2) {
            const a = c * rows, b = a + rows;
            for (let r = 0; r < rows; r += 2, pos += 4) {
                const w = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
                const co = ((w >>> 20) & 63) - 32;
                const cg = (w >>> 26) - 32;
                const A = 2 * co - 2 * cg + 2;
                const B = -2 * co - 2 * cg + 2;
                const C = 2 * cg + 1;
                // s = 4y + 2 - o with ordered-dither offsets o = 0, 2, 2, 1
                let s = 4 * (w & 31) + 2;
                frame[a + r] = (clamp((s + A) >> 2, 31) << 11) | (clamp((s + C) >> 1, 63) << 5) | clamp((s + B) >> 2, 31);
                s = 4 * ((w >>> 5) & 31);
                frame[a + r + 1] = (clamp((s + A) >> 2, 31) << 11) | (clamp((s + C) >> 1, 63) << 5) | clamp((s + B) >> 2, 31);
                s = 4 * ((w >>> 10) & 31);
                frame[b + r] = (clamp((s + A) >> 2, 31) << 11) | (clamp((s + C) >> 1, 63) << 5) | clamp((s + B) >> 2, 31);
                s = 4 * ((w >>> 15) & 31) + 1;
                frame[b + r + 1] = (clamp((s + A) >> 2, 31) << 11) | (clamp((s + C) >> 1, 63) << 5) | clamp((s + B) >> 2, 31);
            }
        }
        return true;
    }

    /* Huffman stage (R3DH): two canonical codes (even / odd bytes), max 12 bits, LSB-first in little-endian u16s. */
    const HUFF_BITS = 12;
    const HUFF_HEADER = 4 + 256;
    const huffT0 = new Uint16Array(1 << HUFF_BITS);
    const huffT1 = new Uint16Array(1 << HUFF_BITS);
    const hLen = new Uint8Array(256);

    function huffBuildTable(src, off, table) {
        let kraft = 0;
        for (let k = 0; k < 128; k++) {
            const b = src[off + k];
            hLen[2 * k] = b & 15;
            hLen[2 * k + 1] = b >> 4;
        }
        const count = new Uint32Array(HUFF_BITS + 2);
        for (let s = 0; s < 256; s++) {
            const l = hLen[s];
            if (l > HUFF_BITS) return false;
            if (l) kraft += 1 << (HUFF_BITS - l);
            count[l]++;
        }
        if (kraft > 1 << HUFF_BITS) return false;
        count[0] = 0;
        const next = new Uint32Array(HUFF_BITS + 2);
        let c = 0;
        for (let b = 1; b <= HUFF_BITS; b++) {
            c = (c + count[b - 1]) << 1;
            next[b] = c;
        }
        table.fill(0);
        for (let s = 0; s < 256; s++) {
            const l = hLen[s];
            if (!l) continue;
            let v = next[l]++, r = 0;
            for (let k = 0; k < l; k++, v >>= 1) r = (r << 1) | (v & 1);
            const e = (s << 4) | l;
            for (let x = r; x < 1 << HUFF_BITS; x += 1 << l) table[x] = e;
        }
        return true;
    }

    /** Returns the decoded bytes (an XR32 stream), or null for a malformed stream. */
    function huffDecode(src) {
        const len = src.length;
        if (len < HUFF_HEADER) return null;
        const n = (src[0] | (src[1] << 8) | (src[2] << 16) | (src[3] << 24)) >>> 0;
        if (n > 1 << 24) return null;
        if (!huffBuildTable(src, 4, huffT0) || !huffBuildTable(src, 4 + 128, huffT1)) return null;
        const out = new Uint8Array(n);
        let p = HUFF_HEADER, acc = 0, nb = 0, zf = 0;
        const pairs = n >> 1;
        const mask = (1 << HUFF_BITS) - 1;
        for (let i = 0; i < pairs; i++) {
            for (let half = 0; half < 2; half++) {
                if (nb < 16) {
                    if (p + 2 <= len) { acc |= (src[p] | (src[p + 1] << 8)) << nb; p += 2; } else zf += 16;
                    nb += 16;
                }
                const e = (half ? huffT1 : huffT0)[acc & mask];
                const l = e & 15;
                if (!l) return null;
                acc >>>= l;
                nb -= l;
                out[2 * i + half] = e >> 4;
            }
            if (zf > 32) return null; // reading far past the end
        }
        if (n & 1) {
            if (nb < 16) {
                if (p + 2 <= len) { acc |= (src[p] | (src[p + 1] << 8)) << nb; p += 2; } else zf += 16;
                nb += 16;
            }
            const e = huffT0[acc & mask];
            if (!(e & 15)) return null;
            out[n - 1] = e >> 4;
            nb -= e & 15;
        }
        return out;
    }

    /* ----------------------------------------------------------------------------- screen decoder */

    /** Keeps one screen's current picture and applies records to it, in file order. */
    class ScreenDecoder {
        constructor() {
            this.cols = 0;
            this.frame = new Uint16Array(400 * ROWS);
            this.errors = 0;
        }
        /** @returns {boolean} true when the record decoded cleanly */
        apply(entry, payload) {
            const cols = entry.cols;
            const n = cols * ROWS;
            if (cols !== this.cols) { // the screen changed size: start from black
                this.cols = cols;
                this.frame.fill(0);
            }
            const f = this.frame;
            let ok;
            switch (entry.type) {
                case 'F':
                    ok = payload.length === n * 2;
                    if (ok) for (let i = 0, p = 0; i < n; i++, p += 2) f[i] = payload[p] | (payload[p + 1] << 8);
                    break;
                case 'X': ok = xrleDecode(payload, f, n, entry.key); break;
                case 'Y': ok = xr32Decode(payload, f, n, entry.key); break;
                case 'Q': ok = q565Decode(payload, f, n); break;
                case 'C': ok = c420Decode(payload, f, cols, ROWS); break;
                case 'H': {
                    const raw = huffDecode(payload);
                    ok = !!raw && xr32Decode(raw, f, n, entry.key);
                    break;
                }
                default: ok = false;
            }
            if (!ok) this.errors++;
            return ok;
        }
    }

    /* ------------------------------------------------------------------------------------- audio */

    /*
     * Sound, placed the way the recorder's own converter (tools/r3dconv/audio_place.h and audio_eq.h) does it, so
     * the samples match the MP4 that the console makes: each 160-sample frame goes where its timestamp says,
     * gaps become silence with soft edges, lost frames are filled in, and a gentle treble cut (-8 dB shelf at
     * 4 kHz) takes the edge off the speaker mix. Silence is not stored in the file.
     */
    const AUDIO_BREAK_US = 30000;
    const AUDIO_BEHIND_FRAMES = 2;
    const AUDIO_BEHIND_HARSH_PCT = 70;
    const AUDIO_AHEAD_FRAMES = 8;
    const AUDIO_CONCEAL_MAX = 8;
    const AUDIO_EDGE_FADE = 80;
    const EQ_FREQ_HZ = 4000.0, EQ_GAIN_DB = -8.0, EQ_Q = 0.70710678;
    const PI = 3.14159265358979323846;

    function rint(y) { // C's lrint: halves go to the even neighbour
        const r = Math.round(y);
        return (r - y === 0.5 && (r & 1)) ? r - 1 : r;
    }
    const roundAway = (v) => Math.trunc(v < 0 ? v - 0.5 : v + 0.5);

    class TrebleCut {
        constructor(rateHz) {
            const A = Math.pow(10.0, EQ_GAIN_DB / 40.0), w0 = 2.0 * PI * EQ_FREQ_HZ / rateHz;
            const c = Math.cos(w0), alpha = Math.sin(w0) / (2.0 * EQ_Q), sa = 2.0 * Math.sqrt(A) * alpha;
            const a0 = (A + 1) - (A - 1) * c + sa;
            this.b0 = A * ((A + 1) + (A - 1) * c + sa) / a0;
            this.b1 = -2.0 * A * ((A - 1) + (A + 1) * c) / a0;
            this.b2 = A * ((A + 1) + (A - 1) * c - sa) / a0;
            this.a1 = 2.0 * ((A - 1) - (A + 1) * c) / a0;
            this.a2 = ((A + 1) - (A - 1) * c - sa) / a0;
            this.z1 = [0, 0];
            this.z2 = [0, 0];
        }
        run(s) { // Int16Array, stereo interleaved, in place
            const { b0, b1, b2, a1, a2, z1, z2 } = this;
            for (let i = 0; i < s.length; i += 2) {
                for (let ch = 0; ch < 2; ch++) {
                    const x = s[i + ch];
                    let y = b0 * x + z1[ch];
                    z1[ch] = b1 * x - a1 * y + z2[ch];
                    z2[ch] = b2 * x - a2 * y;
                    y = y > 32767.0 ? 32767.0 : y < -32768.0 ? -32768.0 : y;
                    s[i + ch] = rint(y);
                }
            }
        }
    }

      // voice_mix.h and voice_clean.h of the recorder, ported: the player's voice (R3DV) into the game's sound, the same
    // arithmetic, with the steady noise taken out of it first
    const VOICE = { RING: 16384, MAX_IN: 1024, JUMP: 655, STRETCH: 2, LAG_US: 200000, CUT_HZ: 90.0, BASE_Q12: 16345,
      MIC_PCT: 100, GAME_PCT: 20, MIC_MAX: 300, HOP: 256 };

    // voice_clean.h: the steady noise taken out of the voice
    const VC = { FFT: 512, BINS: 257, PARTS: 8, PART_HOPS: 12, MIN: 0.2, OVER: 2.0 };
    class VoiceClean {
      constructor() {
        const F = VC.FFT, arr = (n, v) => new Float64Array(n).fill(v);
        this.win = arr(F, 0).map((_, i) => Math.sin(Math.PI * (i + 0.5) / F));
        this.tc = arr(F / 2, 0).map((_, i) => Math.cos(2.0 * Math.PI * i / F));
        this.ts = arr(F / 2, 0).map((_, i) => -Math.sin(2.0 * Math.PI * i / F));
        this.re = arr(F, 0); this.im = arr(F, 0);
        this.prev = arr(F / 2, 0); this.ola = arr(F / 2, 0);
        this.pow = arr(VC.BINS, 0); this.low = arr(VC.BINS, 1e30); this.gp = arr(VC.BINS, 1);
        this.part = Array.from({ length: VC.PARTS }, () => arr(VC.BINS, 1e30));
        this.hops = this.at = 0;
        this.warm = false;
      }
      fft(dir) {
        const { re, im, tc, ts } = this, F = VC.FFT;
        for (let i = 1, j = 0; i < F; i++) {
          let b = F >> 1;
          for (; j & b; b >>= 1) j ^= b;
          j ^= b;
          if (i < j) {
            const r = re[i], m = im[i];
            re[i] = re[j]; im[i] = im[j];
            re[j] = r; im[j] = m;
          }
        }
        for (let len = 2; len <= F; len <<= 1) {
          const half = len >> 1, step = F / len;
          for (let k = 0; k < half; k++) {
            const wr = tc[k * step], wi = dir * ts[k * step];
            for (let i = k; i < F; i += len) {
              const j = i + half;
              const r = re[j] * wr - im[j] * wi, m = re[j] * wi + im[j] * wr;
              re[j] = re[i] - r; im[j] = im[i] - m;
              re[i] += r; im[i] += m;
            }
          }
        }
      }
      learn() {
        const { re, im, pow, low } = this;
        for (let k = 0; k < VC.BINS; k++) {
          const p = re[k] * re[k] + im[k] * im[k];
          pow[k] = this.warm ? 0.85 * pow[k] + 0.15 * p : p;
          if (pow[k] < low[k]) low[k] = pow[k];
        }
        this.warm = true;
        if (++this.hops < VC.PART_HOPS) return;
        this.hops = 0;
        this.part[this.at].set(low);
        this.at = (this.at + 1) % VC.PARTS;
        low.set(pow);
      }
      gain(k) {
        let floor = this.low[k];
        for (const p of this.part) if (p[k] < floor) floor = p[k];
        const over = (this.re[k] * this.re[k] + this.im[k] * this.im[k]) / (floor * VC.OVER + 1e-3);
        const xi = 0.96 * this.gp[k] + 0.04 * (over > 1.0 ? over - 1.0 : 0.0);
        let g = xi / (1.0 + xi);
        g = g < VC.MIN ? VC.MIN : g;
        this.gp[k] = g * g * over;
        return g;
      }
      hop(s) { // Int32Array(256) in place: in, the next samples; out, the cleaned ones before them
        const { re, im, win, prev, ola } = this, F = VC.FFT, H = F / 2;
        let sound = 0;
        for (let i = 0; i < H; i++) {
          re[i] = prev[i] * win[i];
          re[H + i] = s[i] * win[H + i];
          prev[i] = s[i];
          if (s[i] > 1 || s[i] < -1) sound++;
        }
        im.fill(0);
        this.fft(1);
        if (sound > H / 2) this.learn();
        for (let k = 0; k < VC.BINS; k++) {
          const g = this.gain(k);
          re[k] *= g; im[k] *= g;
          if (k && k < H) { re[F - k] = re[k]; im[F - k] = -im[k]; }
        }
        this.fft(-1);
        for (let i = 0; i < H; i++) {
          let y = ola[i] + re[i] / F * win[i];
          ola[i] = re[H + i] / F * win[H + i];
          y = y > 32767.0 ? 32767.0 : y < -32768.0 ? -32768.0 : y;
          s[i] = rint(y);
        }
      }
    }

    class VoiceMix {
      constructor(rateMilliHz, micPct, gamePct, clean) {
        this.clean = clean ? new VoiceClean() : null;
        this.rate = BigInt(rateMilliHz);
        this.micQ = Math.trunc(VOICE.BASE_Q12 * Math.min(VOICE.MIC_MAX, Math.max(0, micPct)) / 100);
        this.gameQ = Math.trunc(4096 * Math.min(100, Math.max(0, gamePct)) / 100);
        this.at = 0;
        this.next = 0;
        this.started = false;
        this.last = 0;
        this.ring = new Int16Array(VOICE.RING);
        const w0 = 2.0 * Math.PI * VOICE.CUT_HZ / (rateMilliHz / 2000.0);
        const c = Math.cos(w0), alpha = Math.sin(w0) / (2.0 * 0.70710678), a0 = 1.0 + alpha;
        this.b0 = this.b2 = (1.0 + c) / 2.0 / a0;
        this.b1 = -(1.0 + c) / a0;
        this.a1 = -2.0 * c / a0;
        this.a2 = (1.0 - alpha) / a0;
        this.z1 = this.z2 = 0;
      }
      sampleAt(timeUs) { return Number(BigInt(timeUs) * this.rate / 1000000000n); }
      add(timeUs, pcm, div) {
        if (pcm.length > VOICE.MAX_IN || pcm.length % VOICE.HOP || div > 4) return;
        const at = this.sampleAt(timeUs);
        for (let i = 0; i < pcm.length; i += VOICE.HOP) this.hop(at + i * div, pcm.subarray(i, i + VOICE.HOP), div);
      }
      hop(due, pcm, div) {
        const n = VOICE.HOP;
        if (this.clean) due -= n * div; // what comes out of the filter is the hop before
        let d = due - this.next;
        if (!this.started || Math.abs(d) > VOICE.JUMP) {
          this.started = true;
          this.next = due;
          this.last = 0;
          if (this.clean) { this.clean.prev.fill(0); this.clean.ola.fill(0); }
          d = 0;
        }
        const out = n * div + Math.min(VOICE.STRETCH, Math.max(-VOICE.STRETCH, d));
        const inp = new Int32Array(n + 1);
        inp[0] = this.last;
        for (let i = 0; i < n; i++) {
          const x = pcm[i];
          let y = this.b0 * x + this.z1;
          this.z1 = this.b1 * x - this.a1 * y + this.z2;
          this.z2 = this.b2 * x - this.a2 * y;
          y = y > 32767.0 ? 32767.0 : y < -32768.0 ? -32768.0 : y;
          inp[i + 1] = rint(y);
        }
        if (this.clean) this.clean.hop(inp.subarray(1));
        this.last = inp[n];
        for (let k = 0; k < out; k++) {
          const q = this.next + k;
          if (q < this.at || q - this.at >= VOICE.RING) continue;
          const p = (k + 1) * n, f = p % out, i = (p - f) / out;
          const a = inp[i], b = i < n ? inp[i + 1] : a;
          this.ring[q % VOICE.RING] = a + Math.trunc((b - a) * f / out);
        }
        this.next += out;
      }
      run(s) { // Int16Array stereo, in place
        for (let i = 0; i < s.length; i += 2) {
          const at = this.at++ % VOICE.RING, m = (this.ring[at] * this.micQ) >> 12;
          this.ring[at] = 0;
          s[i] = voiceSoft(((s[i] * this.gameQ) >> 12) + m);
          s[i + 1] = voiceSoft(((s[i + 1] * this.gameQ) >> 12) + m);
        }
      }
      // samples of silence the game's sound (`placed` so far) needs before a voice record at timeUs
      due(placed, timeUs) {
        if (timeUs < VOICE.LAG_US) return 0;
        const to = this.sampleAt(timeUs - VOICE.LAG_US);
        return to >= placed + 160 ? to - placed : 0;
      }
    }

    function voiceSoft(x) {
      const m = x < 0 ? -x : x;
      if (m <= 24576) return x;
      const d = m - 24576, y = 24576 + Math.trunc(d * 8191 / (d + 8191));
      return x < 0 ? -y : y;
    }

    class Placer {
        constructor(rateMilliHz) {
            this.rate = BigInt(rateMilliHz);
            this.out = 0n; // samples placed so far
            this.lastUs = 0;
            this.started = false;
            this.catchingUp = false;
            this.conceal = 0;
        }
        due(timeUs) { return BigInt(Math.round(timeUs)) * this.rate / 1000000000n; }
        /** Samples of silence to put before this frame, or -1 to drop it; `conceal` = frames to fill in. */
        place(timeUs, frameSamples, harshJoin) {
            const due = this.due(timeUs);
            const n = BigInt(frameSamples);
            const ahead = n * BigInt(AUDIO_AHEAD_FRAMES);
            const runStart = !this.started || timeUs - this.lastUs > AUDIO_BREAK_US;
            this.started = true;
            this.lastUs = timeUs;
            this.conceal = 0;
            let silence = 0n;
            if (runStart || this.catchingUp) {
                if (due > this.out) silence = due - this.out;
                else if (this.out > due + ahead) { this.catchingUp = true; return -1; }
                this.catchingUp = false;
            } else if (this.out > due + ahead) {
                return -1;
            } else {
                while (this.conceal < AUDIO_CONCEAL_MAX &&
                    (due > this.out + n * BigInt(AUDIO_BEHIND_FRAMES + this.conceal) ||
                    (harshJoin && due * 100n > (this.out + n * BigInt(this.conceal)) * 100n + n * BigInt(AUDIO_BEHIND_HARSH_PCT)))) {
                    this.conceal++;
                }
            }
            this.out += silence + n * BigInt(this.conceal) + n;
            return Number(silence);
        }
        padTo(timeUs) {
            const due = this.due(timeUs);
            return due > this.out ? Number(due - this.out) : 0;
        }
    }

    const iabs = (v) => (v < 0 ? -v : v);

    /** Does the join between two frames click? Then a frame that arrived late is smoothed in. */
    function joinHarsh(prev, next, n) {
        let inner = 0;
        for (let k = 1; k < n; k++) inner += iabs(next[2 * k] - next[2 * k - 2]) + iabs(next[2 * k + 1] - next[2 * k - 1]);
        const avg = inner / (2.0 * (n - 1)) + 1.0;
        let err = 0;
        for (let ch = 0; ch < 2; ch++) {
            const p1 = prev[2 * (n - 1) + ch], p2 = prev[2 * (n - 2) + ch];
            const c0 = next[ch], c1 = next[2 + ch];
            err += iabs(c0 - (2 * p1 - p2)) + iabs(p1 - (2 * c0 - c1));
        }
        return err / 4.0 / avg > 4.0;
    }

    function pingpong(i, n) {
        const q = i % (2 * n);
        return q < n ? n - 1 - q : q - n;
    }

    function concealFill(prev, next, n, frames) {
        const len = n * frames;
        const out = new Int16Array(len * 2);
        for (let j = 0; j < len; j++) {
            const w = 0.5 - 0.5 * Math.cos(PI * (j + 0.5) / len);
            const a = pingpong(j, n), b = n - 1 - pingpong(len - 1 - j, n);
            for (let ch = 0; ch < 2; ch++) out[2 * j + ch] = roundAway((1.0 - w) * prev[2 * a + ch] + w * next[2 * b + ch]);
        }
        return out;
    }

    function fadeOutTail(prev, n, silence) {
        const len = silence < n ? silence : n;
        const out = new Int16Array(len * 2);
        for (let j = 0; j < len; j++) {
            const w = 0.5 + 0.5 * Math.cos(PI * (j + 0.5) / len);
            const a = pingpong(j, n);
            for (let ch = 0; ch < 2; ch++) out[2 * j + ch] = roundAway(w * prev[2 * a + ch]);
        }
        return out;
    }

    function fadeIn(frame, n) {
        const len = n < AUDIO_EDGE_FADE ? n : AUDIO_EDGE_FADE;
        for (let j = 0; j < len; j++) {
            const w = 0.5 - 0.5 * Math.cos(PI * (j + 0.5) / len);
            for (let ch = 0; ch < 2; ch++) frame[2 * j + ch] = roundAway(w * frame[2 * j + ch]);
        }
    }

    /**
     * Places the audio frames on one continuous timeline and returns interleaved stereo Int16 samples at the
     * recording's native rate, sample 0 = time 0 of the recording.
     * @param {object[]} frames  scan().audio
     * @param {number} rateMilli sample rate in mHz (header.audioRateMilli)
     * @param {number} endUs     recording length; the end is padded with silence up to it
     * @param {{eq?:boolean, voice?:object[], mic?:number, game?:number, clean?:boolean}} opts eq: the console's treble cut
     *        (default on); voice: scan().voice with mic / game volumes in percent and the voice's noise filter
     */
    function buildAudio(frames, rateMilli, endUs, opts) {
        opts = opts || {};
        const eq = opts.eq === false ? null : new TrebleCut(rateMilli / 1000);
        const voice = opts.voice || [];
        // the voice: volumes in percent; 0 leaves it out and the game's sound as recorded
        const mix = voice.length && opts.mic !== 0
            ? new VoiceMix(rateMilli, opts.mic === undefined ? VOICE.MIC_PCT : opts.mic, opts.game === undefined ? VOICE.GAME_PCT : opts.game, opts.clean !== false) : null;
        const parts = [];
        let total = 0;
        const out = (s) => { if (eq) eq.run(s); if (mix) mix.run(s); parts.push(s); total += s.length / 2; };
        const silence = (n) => {
            while (n > 0) { // zeros too: the filter's tail carries on into the silence
                const k = n > 1024 ? 1024 : n;
                out(new Int16Array(k * 2));
                n -= k;
            }
        };
        const placer = new Placer(rateMilli);
        let last = null, dropped = 0, concealed = 0;
        // the game's sound and the voice, in the order of the file
        const events = frames.filter((f) => f.n === 160).map((f) => ({ off: f.off, f }));
        if (mix) for (const v of voice) events.push({ off: v.off, v });
        if (mix) events.sort((a, b) => a.off - b.off);
        for (const ev of events) {
            if (ev.v) { // a voice record waits in the mix for the game's sound, which gets silence when it has none
                const v = ev.v;
                const pad = mix.due(Number(placer.out), v.t);
                if (pad) {
                    let t = 0;
                    if (last !== null) {
                        const fade = fadeOutTail(last, 160, pad);
                        t = fade.length / 2;
                        out(fade);
                    }
                    silence(pad - t);
                    placer.out += BigInt(pad);
                    last = null;
                }
                mix.add(v.t, v.pcm, v.div);
                continue;
            }
            const f = ev.f;
            const pcm = f.pcm;
            const harsh = last !== null && joinHarsh(last, pcm, 160);
            const gap = placer.place(f.t, 160, harsh);
            if (gap < 0) { dropped++; continue; }
            let used = 0;
            if (gap > 0 && last !== null) {
                const fade = fadeOutTail(last, 160, gap);
                used = fade.length / 2;
                out(fade);
            }
            silence(gap - used);
            if (placer.conceal) {
                concealed += placer.conceal;
                out(concealFill(last !== null ? last : pcm, pcm, 160, placer.conceal));
            }
            const frame = pcm.slice(); // pcm stays as recorded for the next join and fill
            if (gap > 0) fadeIn(frame, 160);
            out(frame);
            last = pcm;
        }
        silence(placer.padTo(endUs));
        const pcm = new Int16Array(total * 2);
        let o = 0;
        for (const p of parts) { pcm.set(p, o); o += p.length; }
        return { pcm, samples: total, dropped, concealed };
    }

    /** Windowed-sinc resampler (Blackman window, 16 taps each side). Returns planar Float32 channels. */
    function resampleStereo(pcm, srcRate, dstRate) {
        const nIn = pcm.length >> 1;
        const nOut = Math.floor((nIn * dstRate) / srcRate);
        const K = 16, TAPS = 2 * K, PHASES = 1024;
        const fc = Math.min(1, dstRate / srcRate); // cutoff in source Nyquist units
        const table = new Float32Array((PHASES + 1) * TAPS);
        for (let p = 0; p <= PHASES; p++) {
            const frac = p / PHASES;
            let sum = 0;
            for (let t = 0; t < TAPS; t++) {
                const d = frac - (t - K + 1); // x - j
                const sinc = d === 0 ? fc : Math.sin(Math.PI * fc * d) / (Math.PI * d);
                const w = Math.abs(d) < K ? 0.42 + 0.5 * Math.cos((Math.PI * d) / K) + 0.08 * Math.cos((2 * Math.PI * d) / K) : 0;
                const v = sinc * w;
                table[p * TAPS + t] = v;
                sum += v;
            }
            for (let t = 0; t < TAPS; t++) table[p * TAPS + t] /= sum; // unity gain at DC for every phase
        }
        const padL = new Float32Array(nIn + 2 * K), padR = new Float32Array(nIn + 2 * K);
        for (let i = 0; i < nIn; i++) {
            padL[i + K] = pcm[2 * i] / 32768;
            padR[i + K] = pcm[2 * i + 1] / 32768;
        }
        const outL = new Float32Array(nOut), outR = new Float32Array(nOut);
        const step = srcRate / dstRate;
        for (let i = 0; i < nOut; i++) {
            const x = i * step;
            let i0 = Math.floor(x);
            let ph = Math.round((x - i0) * PHASES);
            const row = ph * TAPS;
            // sample j = i0 - K + 1 + t lives at pad index j + K = i0 + 1 + t
            const b = i0 + 1;
            let l = 0, r = 0;
            for (let t = 0; t < TAPS; t++) {
                const w = table[row + t];
                l += padL[b + t] * w;
                r += padR[b + t] * w;
            }
            outL[i] = l;
            outR[i] = r;
        }
        return { left: outL, right: outR, frames: nOut };
    }

    /* -------------------------------------------------------------------------------- sources */

    /** A source for a browser File / Blob. */
    function blobSource(blob) {
        return {
            size: blob.size,
            async read(off, len) {
                return new Uint8Array(await blob.slice(off, off + len).arrayBuffer());
            },
        };
    }

    /** A source for an in-memory Uint8Array / Buffer. */
    function bufferSource(buf) {
        // a plain Uint8Array view (a Node Buffer's slice() would share memory instead of copying)
        const u8 = buf instanceof Uint8Array ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : new Uint8Array(buf);
        return { size: u8.length, async read(off, len) { return u8.subarray(off, off + len); } };
    }

    /** Payload of a video entry, read through a (separate) WindowReader. */
    async function readPayload(reader, entry) {
        const p = await reader.get(entry.off, entry.len);
        if (!p) throw new R3DError('The file ended in the middle of a frame.');
        return p;
    }

    return {
        ROWS, TYPES, MODE_NAMES, R3DError,
        parseHeader, scan, WindowReader, readPayload,
        ScreenDecoder, frameToRGBA, lut565,
        xr32Decode, xrleDecode, q565Decode, c420Decode, huffDecode,
        buildAudio, VOICE, resampleStereo,
        blobSource, bufferSource,
    };
});
