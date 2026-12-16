import { h } from '../core/ui.js';
import { blobFor } from './audio-player.js';
import { formatDuration } from '../core/voice-library.js';

let nowPlaying = null; // only one recording plays at a time
let sharedAudioCtx = null;

const WAVE_SAMPLES = 96;
const waveformCache = new Map(); // voiceNoteId -> { peaks: number[], durationMs: number }

function getAudioContext() {
  if (sharedAudioCtx) return sharedAudioCtx;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  sharedAudioCtx = new Ctx();
  return sharedAudioCtx;
}

function fallbackPeaks(count = WAVE_SAMPLES) {
  const peaks = new Array(count);
  for (let i = 0; i < count; i++) {
    peaks[i] = 0.22 + 0.18 * Math.abs(Math.sin(i * 0.45));
  }
  return peaks;
}

async function decodeWaveform(blob, cacheKey) {
  if (cacheKey && waveformCache.has(cacheKey)) {
    return waveformCache.get(cacheKey);
  }
  const ctx = getAudioContext();
  if (!ctx || !blob) return null;
  try {
    const buf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(buf);
    const channel = audioBuf.getChannelData(0);
    const step = Math.max(1, Math.floor(channel.length / WAVE_SAMPLES));
    const raw = new Array(WAVE_SAMPLES);
    let maxPeak = 0;

    for (let i = 0; i < WAVE_SAMPLES; i++) {
      const start = i * step;
      const end = Math.min(channel.length, start + step);
      let sumSq = 0;
      let peak = 0;
      for (let j = start; j < end; j++) {
        const v = Math.abs(channel[j]);
        if (v > peak) peak = v;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, end - start));
      const val = peak * 0.55 + rms * 0.45;
      raw[i] = val;
      if (val > maxPeak) maxPeak = val;
    }

    const norm = maxPeak > 0.001 ? maxPeak : 1;
    const peaks = raw.map((v) => Math.max(0.08, Math.min(1, v / norm)));
    const result = {
      peaks,
      durationMs: isFinite(audioBuf.duration) ? Math.round(audioBuf.duration * 1000) : 0,
    };
    if (cacheKey) waveformCache.set(cacheKey, result);
    return result;
  } catch {
    return null;
  }
}

function svgIcon(paths, viewBox = '0 0 24 24') {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

const PLAY_ICON = () => svgIcon(['M8 5.14v14l11-7-11-7z']);
const PAUSE_ICON = () => svgIcon(['M6 5h4v14H6V5zm8 0h4v14h-4V5z']);
const VOL_ICON = () => svgIcon(['M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z']);
const MUTE_ICON = () => svgIcon(['M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z']);

/**
 * Custom single-line BARAHA waveform audio player.
 * Supports real audio waveform generation, smooth playhead animation, click/drag seek, and volume control.
 *
 * @returns {{ el: HTMLElement, stop: () => void, destroy: () => void }}
 */
export function voicePlayer({ audioRec, voiceNoteId, durationMs = 0, onUrl = null } = {}) {
  let audio = null;
  let url = null;
  let loading = false;
  let destroyed = false;
  let rafId = null;
  let isDragging = false;
  let dragFrac = 0;
  let decodedDurationMs = 0;
  let peaks = (voiceNoteId && waveformCache.get(voiceNoteId)?.peaks) || fallbackPeaks();
  let lastVolume = 1;

  const playBtn = h('button', { type: 'button', class: 'vp-play', 'aria-label': 'Play', title: 'Play' }, PLAY_ICON());
  const curTimeEl = h('span', { class: 'vp-time vp-cur-time' }, '0:00');
  const canvas = h('canvas', { class: 'vp-wave-canvas' });
  const waveWrap = h('div', {
    class: 'vp-wave-wrap',
    role: 'slider',
    tabindex: '0',
    'aria-label': 'Seek audio',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0',
  }, canvas);
  const durTimeEl = h('span', { class: 'vp-time vp-dur-time' }, formatDuration(durationMs));
  const muteBtn = h('button', { type: 'button', class: 'vp-mute', 'aria-label': 'Mute', title: 'Mute / Unmute' }, VOL_ICON());
  const volSlider = h('input', {
    type: 'range',
    class: 'vp-vol',
    min: '0',
    max: '1',
    step: '0.02',
    value: '1',
    'aria-label': 'Volume',
    title: 'Volume',
  });
  const volWrap = h('div', { class: 'vp-vol-wrap' }, muteBtn, volSlider);
  const msgEl = h('div', { class: 'vp-msg small muted', style: 'display:none;' });

  const rowEl = h('div', { class: 'vp-row' }, playBtn, curTimeEl, waveWrap, durTimeEl, volWrap);
  const el = h('div', { class: 'voice-player' }, rowEl, msgEl);

  function getTotalMs() {
    if (audio && isFinite(audio.duration) && audio.duration > 0) {
      return audio.duration * 1000;
    }
    if (decodedDurationMs > 0) return decodedDurationMs;
    return durationMs || 0;
  }

  function getProgress() {
    if (isDragging) return dragFrac;
    const totalMs = getTotalMs();
    if (!audio || totalMs <= 0) return 0;
    return Math.max(0, Math.min(1, (audio.currentTime * 1000) / totalMs));
  }

  function drawWaveform() {
    const rect = waveWrap.getBoundingClientRect();
    const width = Math.max(1, Math.floor(rect.width));
    const height = Math.max(24, Math.floor(rect.height || 32));
    const dpr = window.devicePixelRatio || 1;

    if (canvas.width !== width * dpr || canvas.height !== height * dpr) {
      canvas.width = width * dpr;
      canvas.height = height * dpr;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const barGap = 2;
    const barWidth = 2.5;
    const stepPx = barWidth + barGap;
    const barCount = Math.max(16, Math.floor(width / stepPx));
    const totalDrawW = barCount * stepPx - barGap;
    const offsetX = Math.max(0, (width - totalDrawW) / 2);

    const progress = getProgress();
    const playheadX = offsetX + progress * totalDrawW;
    const midY = height / 2;
    const maxBarH = height - 4;

    for (let i = 0; i < barCount; i++) {
      const sampleIdx = Math.min(peaks.length - 1, Math.floor((i / barCount) * peaks.length));
      const amp = peaks[sampleIdx] ?? 0.2;
      const barH = Math.max(3, amp * maxBarH);
      const x = offsetX + i * stepPx;
      const y = midY - barH / 2;

      const played = x + barWidth * 0.5 <= playheadX;
      ctx.fillStyle = played ? '#C41212' : '#4A4343';

      const r = Math.min(1.25, barWidth / 2, barH / 2);
      ctx.beginPath();
      ctx.roundRect(x, y, barWidth, barH, r);
      ctx.fill();
    }

    // Playhead line
    if (progress > 0 || isDragging || (audio && !audio.paused)) {
      const px = Math.max(offsetX, Math.min(offsetX + totalDrawW, playheadX));
      ctx.fillStyle = '#F5F3F2';
      ctx.fillRect(px - 1, 2, 2, height - 4);
    }
  }

  function paintTime() {
    const totalMs = getTotalMs();
    const curMs = isDragging
      ? dragFrac * totalMs
      : (audio ? audio.currentTime * 1000 : 0);

    curTimeEl.textContent = formatDuration(curMs);
    durTimeEl.textContent = formatDuration(totalMs);

    const pct = totalMs > 0 ? Math.round((curMs / totalMs) * 100) : 0;
    waveWrap.setAttribute('aria-valuenow', String(Math.max(0, Math.min(100, pct))));
    drawWaveform();
  }

  function stopRaf() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  function startRaf() {
    stopRaf();
    const tick = () => {
      if (destroyed || !audio || audio.paused) {
        rafId = null;
        return;
      }
      paintTime();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  }

  function setPlaying(on) {
    playBtn.replaceChildren(on ? PAUSE_ICON() : PLAY_ICON());
    playBtn.setAttribute('aria-label', on ? 'Pause' : 'Play');
    playBtn.setAttribute('title', on ? 'Pause' : 'Play');
    playBtn.classList.toggle('is-playing', on);
    if (on) startRaf();
    else {
      stopRaf();
      paintTime();
    }
  }

  function showMessage(text) {
    if (text) {
      msgEl.textContent = text;
      msgEl.style.display = 'block';
    } else {
      msgEl.textContent = '';
      msgEl.style.display = 'none';
    }
  }

  function updateVolumeUI() {
    const vol = audio ? (audio.muted ? 0 : audio.volume) : Number(volSlider.value);
    volSlider.value = String(vol);
    const isMuted = vol <= 0.001;
    muteBtn.replaceChildren(isMuted ? MUTE_ICON() : VOL_ICON());
    muteBtn.setAttribute('aria-label', isMuted ? 'Unmute' : 'Mute');
  }

  async function initWaveformFromBlob(blob) {
    if (!blob || destroyed) return;
    const decoded = await decodeWaveform(blob, voiceNoteId);
    if (destroyed || !decoded) return;
    peaks = decoded.peaks;
    if (decoded.durationMs > 0) decodedDurationMs = decoded.durationMs;
    paintTime();
  }

  if (audioRec?.blob) {
    initWaveformFromBlob(audioRec.blob);
  }

  async function ensureAudio() {
    if (audio) return true;
    loading = true;
    showMessage('Loading audio…');
    try {
      const rec = await blobFor(audioRec, voiceNoteId);
      if (destroyed) return false;
      if (!rec?.blob) throw new Error('missing');

      initWaveformFromBlob(rec.blob);

      url = URL.createObjectURL(rec.blob);
      if (onUrl) onUrl(url);
      audio = new Audio(url);
      audio.preload = 'metadata';
      audio.volume = Number(volSlider.value);

      audio.addEventListener('timeupdate', paintTime);
      audio.addEventListener('loadedmetadata', paintTime);
      audio.addEventListener('ended', () => {
        setPlaying(false);
        if (audio) audio.currentTime = 0;
        paintTime();
      });

      showMessage('');
      paintTime();
      return true;
    } catch {
      if (!destroyed) {
        showMessage('Audio is not on this device yet. Try again when online.');
      }
      return false;
    } finally {
      loading = false;
    }
  }

  function reset() {
    if (audio) {
      audio.pause();
      audio.currentTime = 0;
    }
    setPlaying(false);
  }

  playBtn.onclick = async () => {
    if (loading || destroyed) return;
    if (audio && !audio.paused) {
      audio.pause();
      setPlaying(false);
      return;
    }
    if (!(await ensureAudio())) return;
    if (nowPlaying && nowPlaying !== api) nowPlaying.stop();
    nowPlaying = api;
    try {
      await audio.play();
      setPlaying(true);
    } catch {
      showMessage('Could not play this recording.');
    }
  };

  function fracFromPointer(e) {
    const rect = waveWrap.getBoundingClientRect();
    if (!rect.width) return 0;
    return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  }

  async function commitSeek(frac) {
    if (destroyed) return;
    if (!audio) {
      const ok = await ensureAudio();
      if (!ok || !audio) return;
    }
    const durSec = isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : getTotalMs() / 1000;
    if (durSec > 0) {
      audio.currentTime = Math.max(0, Math.min(durSec, frac * durSec));
    }
    paintTime();
  }

  waveWrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    waveWrap.setPointerCapture(e.pointerId);
    isDragging = true;
    dragFrac = fracFromPointer(e);
    paintTime();
  });

  waveWrap.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    dragFrac = fracFromPointer(e);
    paintTime();
  });

  const endDrag = (e) => {
    if (!isDragging) return;
    isDragging = false;
    if (waveWrap.hasPointerCapture(e.pointerId)) {
      waveWrap.releasePointerCapture(e.pointerId);
    }
    commitSeek(dragFrac);
  };

  waveWrap.addEventListener('pointerup', endDrag);
  waveWrap.addEventListener('pointercancel', endDrag);

  waveWrap.addEventListener('keydown', async (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    if (!audio && !(await ensureAudio())) return;
    const durSec = isFinite(audio.duration) && audio.duration > 0 ? audio.duration : getTotalMs() / 1000;
    if (durSec <= 0) return;
    const delta = e.key === 'ArrowRight' ? 5 : -5;
    audio.currentTime = Math.max(0, Math.min(durSec, audio.currentTime + delta));
    paintTime();
  });

  volSlider.oninput = () => {
    const v = Number(volSlider.value);
    if (v > 0) lastVolume = v;
    if (audio) {
      audio.volume = v;
      audio.muted = v <= 0.001;
    }
    updateVolumeUI();
  };

  muteBtn.onclick = () => {
    const cur = Number(volSlider.value);
    if (cur > 0.001) {
      lastVolume = cur;
      volSlider.value = '0';
      if (audio) {
        audio.muted = true;
        audio.volume = 0;
      }
    } else {
      const restore = lastVolume > 0.05 ? lastVolume : 1;
      volSlider.value = String(restore);
      if (audio) {
        audio.muted = false;
        audio.volume = restore;
      }
    }
    updateVolumeUI();
  };

  let resizeObserver = null;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      if (!destroyed) drawWaveform();
    });
    resizeObserver.observe(waveWrap);
  }

  requestAnimationFrame(() => {
    if (!destroyed) drawWaveform();
  });

  const api = {
    el,
    stop: reset,
    destroy() {
      destroyed = true;
      stopRaf();
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      if (audio) {
        audio.pause();
        audio.src = '';
        audio = null;
      }
      if (url) {
        URL.revokeObjectURL(url);
        url = null;
      }
      if (nowPlaying === api) nowPlaying = null;
    },
  };
  return api;
}
