// Sound: synthesized effects (Web Audio) plus the two Artnomad typewriter samples.
import { store } from './store.js';

let ac = null;
let master = null;
let noiseBuf = null;
let enabled = store.get('neonPulse.sound') !== 'off';

const SAMPLE_URLS = { key: 'sfx/tw-key.mp3', bell: 'sfx/tw-bell.mp3' };
const raw = {};
const samples = {};

// Fetch the samples early; decoding needs an AudioContext, which needs a tap.
for (const [k, url] of Object.entries(SAMPLE_URLS)) {
    raw[k] = fetch(url).then((r) => (r.ok ? r.arrayBuffer() : null)).catch(() => null);
}

function decodeSamples() {
    for (const k of Object.keys(SAMPLE_URLS)) {
        if (samples[k] !== undefined) continue;
        samples[k] = null;
        raw[k].then((buf) => {
            if (!buf || !ac) return;
            return new Promise((resolve) => {
                ac.decodeAudioData(buf.slice(0), (b) => { samples[k] = b; resolve(); }, () => resolve());
            });
        });
    }
}

export function unlock() {
    if (!ac) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        try { ac = new AC(); } catch { return; }
        master = ac.createGain();
        master.gain.value = 0.55;
        master.connect(ac.destination);

        const len = Math.floor(ac.sampleRate * 0.7);
        noiseBuf = ac.createBuffer(1, len, ac.sampleRate);
        const d = noiseBuf.getChannelData(0);
        let last = 0;
        for (let i = 0; i < len; i++) {
            const w = Math.random() * 2 - 1;
            last = (last + 0.02 * w) / 1.02;
            d[i] = last * 3.5;
        }
        decodeSamples();
    }
    if (ac.state !== 'running') {
        const p = ac.resume();
        if (p && p.catch) p.catch(() => {});
    }
}

export const isEnabled = () => enabled;
export function setEnabled(v) {
    enabled = !!v;
    store.set('neonPulse.sound', enabled ? 'on' : 'off');
}

function tone(freq, type, dur, vol, when, slideTo) {
    const o = ac.createOscillator();
    const g = ac.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, when);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, when + dur);
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(vol, when + 0.006);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    o.connect(g);
    g.connect(master);
    o.start(when);
    o.stop(when + dur + 0.03);
}

function sample(name, vol = 1) {
    const b = samples[name];
    if (!b) return;
    const src = ac.createBufferSource();
    const g = ac.createGain();
    g.gain.value = vol;
    src.buffer = b;
    src.connect(g);
    g.connect(master);
    src.start();
}

const COMBO = [523.25, 659.25, 783.99, 987.77, 1046.5, 1318.5, 1568];

export function play(type, step = 0) {
    if (!enabled || !ac || ac.state !== 'running') return;
    try {
        const t = ac.currentTime;
        switch (type) {
            case 'jump': tone(523.25, 'triangle', 0.11, 0.2, t, 720); break;
            case 'score': tone(659.25, 'sine', 0.22, 0.24, t); break;
            case 'combo': {
                const f = COMBO[Math.max(0, Math.min(step, COMBO.length - 1))];
                tone(f, 'sine', 0.34, 0.22, t);
                tone(392, 'sine', 0.34, 0.14, t);
                tone(f * 2, 'triangle', 0.14, 0.05, t);
                break;
            }
            case 'crash': {
                const src = ac.createBufferSource();
                src.buffer = noiseBuf;
                const lp = ac.createBiquadFilter();
                lp.type = 'lowpass';
                lp.frequency.setValueAtTime(1400, t);
                lp.frequency.exponentialRampToValueAtTime(200, t + 0.5);
                const g = ac.createGain();
                g.gain.setValueAtTime(0.0001, t);
                g.gain.exponentialRampToValueAtTime(0.9, t + 0.01);
                g.gain.exponentialRampToValueAtTime(0.0001, t + 0.55);
                src.connect(lp); lp.connect(g); g.connect(master);
                src.start(t); src.stop(t + 0.6);
                tone(120, 'sine', 0.45, 0.5, t, 38);
                break;
            }
            case 'tick': tone(880, 'square', 0.08, 0.08, t); break;
            case 'go':
                tone(1046.5, 'square', 0.18, 0.08, t);
                tone(1568, 'sine', 0.3, 0.16, t + 0.02);
                break;
            case 'join':
                tone(659.25, 'sine', 0.12, 0.14, t);
                tone(987.77, 'sine', 0.18, 0.14, t + 0.08);
                break;
            case 'tap': tone(1200, 'sine', 0.05, 0.06, t); break;
            case 'win':
                [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, 'triangle', 0.35, 0.14, t + i * 0.11));
                break;
            case 'lose':
                [392, 349.23, 293.66].forEach((f, i) => tone(f, 'sine', 0.3, 0.14, t + i * 0.14));
                break;
            case 'twKey': sample('key', 0.9); break;
            case 'twBell': sample('bell', 0.8); break;
        }
    } catch { /* ignore rapid-fire errors */ }
}
