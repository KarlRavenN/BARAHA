import * as store from '../core/store.js';
import { voicePlayer } from './voice-player.js';

/**
 * Custom BARAHA waveform audio player for a voice note.
 * - Recorded on this device: waveform decodes and plays immediately.
 * - Recorded on another device (synced from the cloud): downloads on Play/seek.
 *
 * @param audioRec   record from store.getAudioBlob(voiceNoteId), or null
 * @param voiceNoteId id of the voice note
 * @param opts       { style, durationMs, onUrl, onPlayer }
 * @returns an element, or null when the note has no audio at all
 */
export function renderAudio(audioRec, voiceNoteId, { style = '', durationMs = 0, onUrl = null, onPlayer = null } = {}) {
  if (!audioRec) return null;
  const player = voicePlayer({ audioRec, voiceNoteId, durationMs, onUrl });
  if (style) player.el.style.cssText += `;${style}`;
  if (onPlayer) onPlayer(player);
  return player.el;
}

/** Download-to-file helper that works for recordings that are still in the cloud. */
export async function blobFor(audioRec, voiceNoteId) {
  if (audioRec?.blob) return audioRec;
  return store.fetchAudio(voiceNoteId);
}
