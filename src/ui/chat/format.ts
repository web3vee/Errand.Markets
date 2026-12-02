/** "m:ss" for voice-note lengths. Shared by the chat (client) and admin transcripts (server). */
export const formatDuration = (ms: number) => {
  const s = Math.max(1, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
