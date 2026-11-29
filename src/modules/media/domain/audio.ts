/**
 * Voice notes. Browsers record WebM/Opus (Chrome, Firefox, Android) or MP4/AAC (Safari, iOS).
 * We accept only those containers, identified by their magic bytes (never by name or the
 * client's content type), and serve them back with the sniffed type. Pure.
 */
export const AUDIO_POLICY = { maxBytes: 3 * 1024 * 1024, maxDurationMs: 120_000, minDurationMs: 500 } as const;

export type AudioType = 'audio/webm' | 'audio/ogg' | 'audio/mp4';

export function sniffAudio(b: Uint8Array): AudioType | null {
  if (b.length < 12) return null;
  // EBML header (Matroska/WebM)
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'audio/webm';
  // "OggS"
  if (b[0] === 0x4f && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return 'audio/ogg';
  // ISO BMFF: "ftyp" at offset 4 with an audio-capable brand
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    const brand = String.fromCharCode(b[8]!, b[9]!, b[10]!, b[11]!);
    if (['M4A ', 'mp42', 'isom', 'iso5', 'iso6', 'mp41', 'dash'].includes(brand)) return 'audio/mp4';
  }
  return null;
}

/** Clamp the recorder-reported duration; returns null when it's outside what we accept. */
export function acceptDuration(ms: number): number | null {
  if (!Number.isFinite(ms)) return null;
  const r = Math.round(ms);
  if (r < AUDIO_POLICY.minDurationMs || r > AUDIO_POLICY.maxDurationMs + 2_000) return null; // recorder timers run slightly long
  return Math.min(r, AUDIO_POLICY.maxDurationMs);
}

export const audioExtension = (t: AudioType) => (t === 'audio/mp4' ? 'm4a' : t === 'audio/ogg' ? 'ogg' : 'webm');
