import { describe, expect, it } from 'vitest';
import { acceptDuration, AUDIO_POLICY, sniffAudio } from '@/modules/media/domain/audio';

const pad = (head: number[]) => new Uint8Array([...head, ...new Array(16).fill(0)]);
const ftyp = (brand: string) => pad([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, ...[...brand].map((c) => c.charCodeAt(0))]);

describe('voice notes', () => {
  it('identifies recorder containers by magic bytes', () => {
    expect(sniffAudio(pad([0x1a, 0x45, 0xdf, 0xa3]))).toBe('audio/webm');
    expect(sniffAudio(pad([0x4f, 0x67, 0x67, 0x53]))).toBe('audio/ogg');
    expect(sniffAudio(ftyp('M4A '))).toBe('audio/mp4');
    expect(sniffAudio(ftyp('iso5'))).toBe('audio/mp4');
  });
  it('rejects anything else', () => {
    expect(sniffAudio(ftyp('heic'))).toBeNull(); // an image in an ISO container
    expect(sniffAudio(pad([0x89, 0x50, 0x4e, 0x47]))).toBeNull(); // PNG
    expect(sniffAudio(new TextEncoder().encode('<html><script>alert(1)</script>'))).toBeNull();
    expect(sniffAudio(new Uint8Array([0x1a, 0x45]))).toBeNull();
  });
  it('accepts sensible durations, clamping small recorder overruns', () => {
    expect(acceptDuration(3_400.4)).toBe(3_400);
    expect(acceptDuration(AUDIO_POLICY.maxDurationMs + 900)).toBe(AUDIO_POLICY.maxDurationMs);
    expect(acceptDuration(100)).toBeNull();
    expect(acceptDuration(10 * 60_000)).toBeNull();
    expect(acceptDuration(NaN)).toBeNull();
  });
});
