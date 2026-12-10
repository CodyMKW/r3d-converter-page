/* app.js - page logic for the R3D to MP4 converter. Needs r3d.js and convert.js. */
(function () {
    'use strict';
    const R = window.R3D;
    const C = window.R3DConvert;
    const $ = (id) => document.getElementById(id);

    const els = {
        input: $('fileInput'), pick: $('pickBtn'), idleBottom: $('idleBottom'), btnA: $('btnA'), btnHome: $('btnHome'),
        swap: $('swapBtn'), errPick: $('errPick'),
        panel: $('panel'), blkFile: $('blkFile'), blkFacts: $('blkFacts'), blkNotes: $('blkNotes'), blkOptions: $('blkOptions'),
        blkActions: $('blkActions'), blkProgress: $('blkProgress'), blkResult: $('blkResult'), blkError: $('blkError'),
        fileName: $('fileName'), fileMeta: $('fileMeta'),
        fLength: $('fLength'), fDate: $('fDate'), fConsole: $('fConsole'), fScreens: $('fScreens'), fFps: $('fFps'), fSound: $('fSound'),
        smoothSet: $('smoothSet'), voiceSet: $('voiceSet'), voiceMore: $('voiceMore'), soundHelp: $('soundHelp'), qualityHelp: $('qualityHelp'), inputsHelp: $('inputsHelp'), estimate: $('estimate'),
        trim: $('trim'), trimStart: $('trimStart'), trimEnd: $('trimEnd'), trimGo: $('trimGo'), trimRange: $('trimRange'),
        convert: $('convertBtn'), cancel: $('cancelBtn'), cancelRow: $('cancelRow'),
        progLabel: $('progLabel'), progText: $('progText'), meter: $('meter'), meterFill: $('meterFill'),
        video: $('video'), dl: $('dl'), again: $('againBtn'), resultStats: $('resultStats'), errText: $('errText'),
        led: $('led'), clock: $('clock'), veil: $('veil'), toast: $('toast'), depth: $('depth'),
        idleTop: $('idleTop'), topCanvas: $('topCanvas'), botCanvas: $('botCanvas'), topOff: $('topOff'), botOff: $('botOff'),
        scrubber: $('scrubber'), tNow: $('tNow'), tTotal: $('tTotal'),
        xbar: $('xbar'), xbarHelp: $('xbarHelp'), codecTable: $('codecTable'),
    };
    const ctx = [els.topCanvas.getContext('2d'), els.botCanvas.getContext('2d')];
    const canvases = [els.topCanvas, els.botCanvas];

    const state = { file: null, info: null, sum: null, player: null, busy: false, cancel: false, url: null, support: null, drawnRev: [-1, -1], trim: null, lastOpts: null };
    const SAVED = 'r3d-converter-options';

    /* ------------------------------------------------------------------------------------ small helpers */

    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    function tickClock() {
        const d = new Date();
        const h = d.getHours() % 12 || 12;
        els.clock.textContent = `${d.getMonth() + 1}/${d.getDate()} (${DAYS[d.getDay()]}) ${h}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    tickClock();
    setInterval(tickClock, 10000);

    let toastTimer = 0;
    function toast(msg) {
        els.toast.textContent = msg;
        els.toast.classList.add('on');
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => els.toast.classList.remove('on'), 3200);
    }

    /** The hinge light, using the recorder's own codes: ready / busy / done / error. */
    function led(mode) {
        els.led.removeAttribute('data-led');
        void els.led.offsetWidth; // restart the animation
        if (mode) els.led.setAttribute('data-led', mode);
    }

    const checked = (name) => document.querySelector(`input[name="${name}"]:checked`).value;
    const fmtTime = (ms) => C.formatDuration(ms / 1000);

    /* ------------------------------------------------------------------------------------- panel states */

    const VISIBLE = {
        empty: [],
        scanning: ['blkFile', 'blkProgress'],
        ready: ['blkFile', 'blkFacts', 'blkNotes', 'blkOptions', 'blkActions'],
        working: ['blkFile', 'blkFacts', 'blkProgress'],
        done: ['blkFile', 'blkFacts', 'blkNotes', 'blkResult'],
        error: ['blkFile', 'blkError'],
    };
    const BLOCKS = ['blkFile', 'blkFacts', 'blkNotes', 'blkOptions', 'blkActions', 'blkProgress', 'blkResult', 'blkError'];
    function setState(s) {
        els.panel.dataset.state = s;
        for (const id of BLOCKS) els[id].hidden = !VISIBLE[s].includes(id);
        if (s === 'ready' && !els.blkNotes.children.length) els.blkNotes.hidden = true;
        if (s === 'done' && !els.blkNotes.children.length) els.blkNotes.hidden = true;
        els.swap.hidden = s === 'scanning' || s === 'working';
        els.scrubber.disabled = !(s === 'ready' || s === 'done');
    }

    function setMeter(frac, label, text) {
        const pct = Math.round(frac * 100);
        els.meterFill.style.width = pct + '%';
        els.meter.setAttribute('aria-valuenow', String(pct));
        if (label) els.progLabel.textContent = label;
        els.progText.textContent = text !== undefined ? text : pct + '%';
    }

    function setNotes(list) {
        els.blkNotes.textContent = '';
        for (const n of list) {
            const li = document.createElement('li');
            li.textContent = n.text;
            if (n.bad) li.className = 'bad';
            els.blkNotes.appendChild(li);
        }
    }

    function fail(message) {
        els.errText.textContent = message;
        setState('error');
        led('error');
    }

    /* ----------------------------------------------------------------------------------------- preview */

    function showScreens(hasTop, hasBottom) {
        els.idleTop.hidden = true;
        els.idleBottom.hidden = true;
        els.topCanvas.hidden = !hasTop;
        els.topOff.hidden = hasTop;
        els.botCanvas.hidden = !hasBottom;
        els.botOff.hidden = hasBottom;
    }

    function showIdle() {
        els.idleTop.hidden = false;
        els.idleBottom.hidden = false;
        els.topCanvas.hidden = els.botCanvas.hidden = els.topOff.hidden = els.botOff.hidden = true;
    }

    function drawPreview(player) {
        player.render();
        for (let s = 0; s < 2; s++) {
            const img = player.images[s];
            if (!img || state.drawnRev[s] === player.rev[s]) continue;
            const cv = canvases[s];
            if (cv.width !== img.width) cv.width = img.width;
            ctx[s].putImageData(img, 0, 0);
            state.drawnRev[s] = player.rev[s];
        }
    }

    function setScrub(ms) {
        const max = +els.scrubber.max || 1;
        els.scrubber.value = String(Math.min(max, Math.round(ms)));
        els.scrubber.style.setProperty('--fill', (100 * ms) / max + '%');
        els.tNow.textContent = fmtTime(ms);
    }

    let seeking = false, pendingSeek = null;
    async function seekTo(ms) {
        pendingSeek = ms;
        if (seeking || !state.player) return;
        seeking = true;
        try {
            while (pendingSeek !== null) {
                const t = pendingSeek;
                pendingSeek = null;
                await state.player.seek(t * 1000);
                drawPreview(state.player);
            }
        } catch (e) {
            console.error(e);
        } finally {
            seeking = false;
        }
    }

    els.scrubber.addEventListener('input', () => {
        const ms = +els.scrubber.value;
        setScrub(ms);
        seekTo(ms);
    });

    /* --------------------------------------------------------------------------------------- open file */

    function pickFile() {
        if (state.busy) { toast('Finish or cancel the current conversion first.'); return; }
        els.input.click();
    }

    function ripple(ev, host) {
        if (!ev || !ev.clientX) return;
        const r = host.getBoundingClientRect();
        const dot = document.createElement('span');
        dot.className = 'tap';
        dot.style.left = ev.clientX - r.left + 'px';
        dot.style.top = ev.clientY - r.top + 'px';
        host.appendChild(dot);
        setTimeout(() => dot.remove(), 700);
    }

    async function openFile(file) {
        if (state.busy) { toast('Finish or cancel the current conversion first.'); return; }
        state.busy = true;
        if (state.url) { URL.revokeObjectURL(state.url); state.url = null; }
        els.video.removeAttribute('src');
        els.video.load();
        state.file = file;
        state.info = state.sum = state.player = null;
        state.drawnRev = [-1, -1];
        els.fileName.textContent = file.name;
        els.fileMeta.textContent = C.formatBytes(file.size);
        setNotes([]);
        els.cancelRow.hidden = true;
        setMeter(0, 'Reading the file', '0%');
        setState('scanning');
        led(null);
        try {
            if (!file.size) throw new R.R3DError('That file is empty.');
            const source = R.blobSource(file);
            const info = await R.scan(source, (f) => setMeter(f));
            const frames = info.video[0].length + info.video[1].length;
            if (!frames) {
                throw new R.R3DError(info.truncated
                    ? 'This recording has no picture in it. If the console lost power while recording, open 3DS Recorder on it once so it can recover the file, then copy the file again.'
                    : 'This recording has no picture in it.');
            }
            state.info = info;
            state.sum = C.summarize(info);
            state.player = new C.RecordingPlayer(source, info);
            await state.player.seek(0);
            showScreens(state.sum.hasTop, state.sum.hasBottom);
            drawPreview(state.player);
            populate();
            setState('ready');
            led('ready');
        } catch (e) {
            state.player = null;
            showIdle();
            const known = e instanceof R.R3DError;
            fail(known ? e.message : 'Could not read this file: ' + (e && e.message ? e.message : e));
        } finally {
            state.busy = false;
        }
    }

    /* ----------------------------------------------------------------------------- facts and options */

    function populate() {
        const sum = state.sum, info = state.info;
        els.fLength.textContent = C.formatDuration(sum.seconds);
        els.fDate.textContent = sum.date
            ? sum.date.toLocaleString(undefined, { timeZone: 'UTC', dateStyle: 'medium', timeStyle: 'short' }) // the 3DS clock has no time zone
            : 'Unknown';
        els.fConsole.textContent = sum.console;
        els.fScreens.textContent = sum.hasTop && sum.hasBottom ? 'Both' : sum.hasTop ? 'Top only' : 'Bottom only';
        els.fFps.textContent = sum.fps + ' fps';
        els.fSound.textContent = sum.hasAudio ? C.formatDuration(sum.audioSeconds).replace(/^0:/, '') + ' s' : 'None';

        // scrubber
        const ms = Math.max(1, Math.round(info.durationUs / 1000));
        els.scrubber.max = String(ms);
        els.tTotal.textContent = fmtTime(ms);
        setScrub(0);

        // which screens can be exported
        const radios = document.querySelectorAll('input[name="layout"]');
        radios.forEach((r) => {
            const ok = r.value === 'auto' ? true : r.value === 'top' ? sum.hasTop : r.value === 'bottom' ? sum.hasBottom : sum.hasTop && sum.hasBottom;
            r.disabled = !ok;
        });
        // buttons: only recordings from 3DS Recorder 1.6.0 on (and with Record Buttons on) have them
        document.querySelectorAll('input[name="inputs"]').forEach((r) => { if (r.value === '1') r.disabled = !sum.hasInputs; });
        els.inputsHelp.textContent = sum.hasInputs
            ? 'Shows the buttons being pressed, beside the bottom screen or in a corner.'
            : 'This recording has no button presses: it was made before 3DS Recorder 1.6.0, or with Record Buttons off.';
        els.voiceSet.hidden = !sum.hasVoice;
        // Smooth 60 needs the extra script and a recording below 60 fps (at 60 nothing is missing)
        const smoothOk = typeof R3DSmooth !== 'undefined' && (state.info.header.fps || 30) < 60;
        els.smoothSet.hidden = !smoothOk;
        if (!smoothOk) document.querySelector('input[name="smooth"][value="0"]').checked = true;
        restoreOptions();
        voiceRows();

        fillCodecTable();
        updateSupportUi();
    }

    function fillCodecTable() {
        const sum = state.sum;
        const total = sum.fileSize || 1;
        const rows = [...els.codecTable.querySelectorAll('tbody tr')];
        els.xbar.textContent = '';
        for (const tr of rows) {
            const type = tr.dataset.type;
            let frames = 0, bytes = 0, unit = 'frames';
            if (type === 'A') { frames = state.info.counts.A || 0; bytes = sum.audioBytes; unit = 'blocks'; }
            else { const c = sum.codecs.find((x) => x.type === type); if (c) { frames = c.frames; bytes = c.bytes; } }
            const cell = tr.lastElementChild;
            tr.classList.toggle('used', frames > 0);
            tr.classList.toggle('dim', frames === 0);
            cell.textContent = '';
            const a = document.createElement('span');
            a.textContent = frames ? `${frames.toLocaleString()} ${unit}` : 'none';
            cell.appendChild(a);
            if (frames) {
                const b = document.createElement('span');
                b.textContent = C.formatBytes(bytes);
                cell.appendChild(b);
            }
            if (frames) {
                const seg = document.createElement('span');
                seg.className = 'c-' + type;
                seg.style.flexGrow = String(bytes);
                seg.title = `${tr.firstElementChild.textContent}: ${C.formatBytes(bytes)}`;
                els.xbar.appendChild(seg);
            }
        }
        els.xbar.hidden = els.xbarHelp.hidden = false;
    }

    const QUALITY_HELP = {
        normal: 'A good picture at a size that is easy to send.',
        high: 'A higher bit rate for YouTube, which re-encodes what it gets: more in, better out. 3× makes 1440p, which YouTube streams in better quality.',
        edit: 'Every frame is a key frame, at a high bit rate, for DaVinci Resolve and other editors. The file is much bigger.',
        discord: 'Under 10 MB, the size Discord takes without Nitro. The sound drops to 96 kbit/s.',
    };

    function readOpts() {
        return {
            layout: checked('layout'), scale: +checked('scale'), quality: checked('quality'),
            inputs: checked('inputs') === '1', sound: checked('sound'), trim: null,
            mic: +checked('mic'), game: +checked('game'), clean: checked('clean') !== '0', smooth: checked('smooth') === '1',
        };
    }

    /** The choices are remembered in this browser (storage may be off: then the defaults). */
    function saveOptions() {
        try { localStorage.setItem(SAVED, JSON.stringify({ layout: checked('layout'), scale: checked('scale'), quality: checked('quality'), inputs: checked('inputs'), sound: checked('sound'), mic: checked('mic'), game: checked('game'), clean: checked('clean'), smooth: checked('smooth') })); } catch (e) { /* not kept */ }
    }
    function restoreOptions() {
        let saved = {};
        try { saved = JSON.parse(localStorage.getItem(SAVED) || '{}') || {}; } catch (e) { /* defaults */ }
        for (const name of ['layout', 'scale', 'quality', 'inputs', 'sound', 'mic', 'game', 'clean', 'smooth']) {
            const radios = [...document.querySelectorAll(`input[name="${name}"]`)];
            const want = radios.find((r) => r.value === String(saved[name]) && !r.disabled);
            const pick = want || radios.find((r) => r.defaultChecked && !r.disabled) || radios.find((r) => !r.disabled);
            if (pick) pick.checked = true;
        }
    }

    /** What this browser can encode, applied to the options and notes. */
    function updateSupportUi() {
        if (!state.sum) return;
        const sup = state.support;
        const sum = state.sum;
        const notes = [];
        if (sup && !sup.video) {
            notes.push({ bad: true, text: 'This browser cannot encode video, so it cannot make an MP4. Try a recent Chrome, Edge or Safari on a computer. You can still preview the recording here.' });
        }
        els.convert.disabled = !!(sup && !sup.video);

        const canSound = sum.hasAudio && !(sup && !sup.audio);
        document.querySelectorAll('input[name="sound"]').forEach((r) => { r.disabled = !canSound && r.value !== 'off'; });
        if (!canSound) document.querySelector('input[name="sound"][value="off"]').checked = true;
        if (!sum.hasAudio) els.soundHelp.textContent = 'This recording has no sound.';
        else if (sup && !sup.audio) els.soundHelp.textContent = 'This browser cannot encode sound, so the MP4 will be silent.';
        else els.soundHelp.textContent = "Like the console takes the edge off the treble, the way the app's own MP4s sound. As recorded leaves it as the 3DS mixed it.";
        if (canSound && sup && sup.audio === 'Opus' && checked('sound') !== 'off') {
            notes.push({ text: 'This browser cannot encode AAC, so the sound will be saved as Opus. Most modern players handle it, but a few older ones will play the video without sound.' });
        }
        if (sup && sup.video && sup.video !== 'H.264') {
            notes.push({ text: `This browser cannot encode H.264, so the video will be ${sup.video}. It plays in browsers and most modern players, but not everywhere.` });
        }
        if (sum.damaged) notes.push({ text: `${sum.damaged} record${sum.damaged === 1 ? ' has' : 's have'} a damaged time stamp (the SD card or the copy). Sound, voice and buttons among them are left out; damaged frames are kept in place.` });
        if (sum.cutOff) notes.push({ text: 'This recording was cut off before it was closed properly (power loss, a full SD card, or a copy that stopped early). It will convert as far as it goes.' });
        if (sum.dropped > 0) notes.push({ text: `The recorder reports ${sum.dropped} dropped frame${sum.dropped === 1 ? '' : 's'}, so some moments may look choppy.` });
        if (sum.version > 6) notes.push({ text: `This file is from a newer 3DS Recorder (format version ${sum.version}) than this page was written for. It may not convert correctly.` });
        setNotes(notes);
        els.blkNotes.hidden = !notes.length || !VISIBLE[els.panel.dataset.state].includes('blkNotes');
        updateEstimate();
    }

    function updateEstimate() {
        if (!state.info) return;
        const o = readOpts();
        const lay = C.layoutSize(state.info, o.layout);
        const w = lay.w * o.scale, h = lay.h * o.scale;
        const seconds = state.sum.seconds;
        const vbr = C.targetBitrate(lay.w, lay.h, o.quality, o.scale, seconds);
        const sup = state.support;
        const hasSound = o.sound !== 'off' && state.sum.hasAudio;
        const abr = hasSound ? (o.quality === 'discord' ? 96000 : sup && sup.audio === 'Opus' ? 128000 : 160000) : 0;
        const bytes = ((vbr + abr) * seconds) / 8;
        const fmt = sup ? (sup.video ? sup.video + (hasSound && sup.audio ? ' + ' + sup.audio : '') : 'no encoder') : 'MP4';
        els.estimate.innerHTML = '';
        const s = document.createElement('span');
        s.textContent = `${w} × ${h}, ${fmt}, `;
        const b = document.createElement('strong');
        b.textContent = 'up to about ' + C.formatBytes(Math.max(bytes, 1)).replace(/^0 /, '1 ');
        els.estimate.append(s, b);
        els.qualityHelp.textContent = QUALITY_HELP[o.quality];
        if (o.quality === 'discord' && C.discordRate(seconds) < C.DISCORD_MIN) {
            els.qualityHelp.textContent += ' This is too long for 10 MB, so the picture will be blurry. Convert it, then cut a shorter part.';
        }
    }

    function voiceRows() { els.voiceMore.classList.toggle('off', checked('mic') === '0'); }
    els.blkOptions.addEventListener('change', () => { saveOptions(); voiceRows(); updateSupportUi(); });

    /* ------------------------------------------------------------------------------------------ convert */

    function clearResult() {
        if (state.url) { URL.revokeObjectURL(state.url); state.url = null; }
        els.video.removeAttribute('src');
        els.video.load();
    }

    async function startConvert(trim) {
        if (state.busy || !state.player) return;
        state.busy = true;
        state.cancel = false;
        clearResult();
        const opts = readOpts();
        opts.trim = trim || null;
        state.trim = opts.trim;
        state.lastOpts = opts;
        const t0 = performance.now();
        els.cancelRow.hidden = false;
        setMeter(0, 'Starting', '0%');
        setState('working');
        led('busy');
        let result = null;
        try {
            const startedAt = performance.now();
            result = await C.convert(state.player, opts, {
                cancelled: () => state.cancel,
                onStage: (s) => { els.progLabel.textContent = s; },
                log: (m) => { try { console.debug(m); } catch (e) { /* no console */ } },
                onProgress: (f, x) => {
                    const secs = (performance.now() - startedAt) / 1000;
                    const eta = f > 0.03 && secs > 8 ? ' · about ' + C.formatLong(secs * (1 - f) / f) + ' left' : '';
                    setMeter(f, null, x && x.frames ? `${Math.round(f * 100)}%  (frame ${x.frame} of ${x.frames}${x.made ? ', ' + x.made.toLocaleString() + ' made between' : ''})${eta}` : undefined);
                },
                onPreview: (p, tUs) => { drawPreview(p); setScrub(Math.min(tUs / 1000, +els.scrubber.max)); },
            });
        } catch (e) {
            if (e && e.name === 'AbortError') {
                toast('Cancelled');
                state.trim = null;
                setState(state.trim && state.url ? 'done' : 'ready');
                led(null);
            } else {
                fail('The conversion stopped: ' + (e && e.message ? e.message : e));
            }
        }
        // the player ran to the end; go back to the start so the preview and scrubber are usable again
        try { state.player.reset(); await state.player.seek(0); drawPreview(state.player); setScrub(0); } catch (e) { /* preview only */ }
        state.busy = false;
        if (!result) return;

        state.url = URL.createObjectURL(result.blob);
        els.video.src = state.url;
        const base = state.file.name.replace(/\.[^.]*$/, '') || 'recording';
        els.dl.href = state.url;
        els.dl.download = base + '.mp4';
        const smaller = Math.max(0, Math.round(100 * (1 - result.blob.size / state.file.size)));
        const secs = ((performance.now() - t0) / 1000).toFixed(1);
        const parts = [];
        parts.push(`<strong>${C.formatBytes(result.blob.size)}</strong> from a ${C.formatBytes(state.file.size)} recording (${smaller}% smaller).`);
        parts.push(`${result.width} × ${result.height}, ${result.video}${result.audio ? ' + ' + result.audio : ', no sound'}, up to ${result.fps} fps. Took ${secs} s.`);
        if (state.trim) parts.push(`Part ${C.formatDuration(state.trim.from)} to ${C.formatDuration(state.trim.to)} of the recording.`);
        els.resultStats.innerHTML = parts.join('<br>');
        const notes = [];
        if (result.decodeErrors) notes.push({ bad: true, text: `${result.decodeErrors} frame${result.decodeErrors === 1 ? ' was' : 's were'} damaged in the recording and could not be decoded; those moments may show an old picture.` });
        if (result.soundSkipped) notes.push({ text: 'The MP4 has no sound because this browser cannot encode it.' });
        if (result.smoothFailed) notes.push({ bad: true, text: 'Smooth 60 could not start (' + result.smoothFailed + '), so the video has the frames as recorded.' });
        else if (result.smooth) {
            const sm = result.smooth;
            notes.push({ text: `Smooth 60 made ${sm.made.toLocaleString()} frames between the recorded ones (${sm.ep === 'webgpu' ? 'on the graphics card' : 'on the processor'})` + (sm.held ? `, left ${sm.held} pause${sm.held === 1 ? '' : 's'} alone` : '') + (sm.cuts ? ` and ${sm.cuts} scene cut${sm.cuts === 1 ? '' : 's'}` : '') + '.' });
            if (sm.broken) notes.push({ bad: true, text: 'The network stopped part-way (' + sm.broken + '); the rest has the frames as recorded.' });
        }
        if (result.inputsMissing) notes.push({ text: 'This recording has no button presses, so there is nothing to show.' });
        if (result.discordBlurry) notes.push({ text: 'This is too long to fit in 10 MB without going blurry. Cut a shorter part below for a sharper one.' });
        else if (result.overLimit) notes.push({ bad: true, text: `Still over 10 MB (${C.formatBytes(result.blob.size)}) after squeezing it. Cut a shorter part below.` });
        else if (result.squeezed) notes.push({ text: 'The first try came out over 10 MB, so it was made again at a lower bit rate.' });
        setNotes(notes);
        setState('done');
        els.blkNotes.hidden = !notes.length;
        led('done');
        trimReset();
    }

    /* ------------------------------------------------------------------------------------------- trim */

    // Cutting a part: play the video, mark the start and the end, make it again from the recording. The times are the
    // recording's (the video on the page may be a part already).
    let tA = 0, tB = 0;
    const trimBase = () => (state.trim ? state.trim.from : 0);
    function trimShow() {
        const base = trimBase();
        const end = tB || base + (els.video.duration || 0);
        els.trimRange.textContent = C.formatDuration(tA) + ' – ' + C.formatDuration(end);
        const unchanged = state.trim ? tA === state.trim.from && end === state.trim.to : tA === 0 && !tB;
        els.trimGo.disabled = !(end > tA + 0.2) || unchanged;
    }
    function trimReset() {
        tA = trimBase();
        tB = state.trim ? state.trim.to : 0;
        trimShow();
    }
    els.video.addEventListener('loadedmetadata', trimShow);
    els.trimStart.addEventListener('click', () => { tA = trimBase() + els.video.currentTime; if (tB && tB <= tA) tB = 0; trimShow(); });
    els.trimEnd.addEventListener('click', () => { const e = trimBase() + els.video.currentTime; if (e > tA + 0.2) tB = e; trimShow(); });
    els.trimGo.addEventListener('click', () => {
        const to = tB || trimBase() + els.video.duration;
        startConvert({ from: tA, to });
    });

    /* ----------------------------------------------------------------------------------------- wiring */

    els.pick.addEventListener('click', pickFile);
    els.swap.addEventListener('click', pickFile);
    els.errPick.addEventListener('click', pickFile);
    els.btnA.addEventListener('click', pickFile);
    els.idleBottom.addEventListener('click', (e) => { ripple(e, document.getElementById('bottomScreen')); pickFile(); });
    els.btnHome.addEventListener('click', () => {
        const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
        window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
    });
    els.input.addEventListener('change', () => {
        const f = els.input.files && els.input.files[0];
        els.input.value = '';
        if (f) openFile(f);
    });
    els.convert.addEventListener('click', () => startConvert(null));
    els.cancel.addEventListener('click', () => { state.cancel = true; els.cancel.disabled = true; setTimeout(() => { els.cancel.disabled = false; }, 800); });
    els.again.addEventListener('click', () => { state.trim = null; setState('ready'); els.blkNotes.hidden = !els.blkNotes.children.length; updateSupportUi(); });

    // drop a file anywhere
    let dragDepth = 0;
    const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
    window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); dragDepth++; els.veil.classList.add('on'); } });
    window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) els.veil.classList.remove('on'); });
    window.addEventListener('drop', (e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepth = 0;
        els.veil.classList.remove('on');
        const f = e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) openFile(f);
    });

    // the depth slider only moves the title
    let joked = false;
    els.depth.addEventListener('input', () => {
        const v = +els.depth.value / 100;
        document.documentElement.style.setProperty('--depth', String(v));
        if (v > 0.96 && !joked) { joked = true; toast('Recordings are flat. This slider is for morale.'); }
    });

    // the recorder's "ready" blink, once, when the page opens
    setTimeout(() => led('ready'), 500);

    setState('empty');
    showIdle();
    if (C && C.probe) {
        C.probe().then((s) => { state.support = s; updateSupportUi(); }).catch(() => { state.support = { video: null, audio: null }; updateSupportUi(); });
    }
})();
