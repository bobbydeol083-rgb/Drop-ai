// Drop AI — SRT caption builder from word-level timestamps.
// Copyright by Dork Industry.
//
// Pure function shared by the MCP caption tools, the Premiere one-click
// edit tools, and the launcher's CEP panel bridge.

/**
 * Build an SRT caption file from word-level timestamps.
 * Groups words into cues: new cue on gaps > 0.7s or every ~8 words.
 * @param {Array<{text,start,end}>} words
 * @returns {string} SRT file contents
 */
export function wordsToSrt(words) {
  const toSrtTime = (sec) => {
    const ms = Math.max(0, Math.round(sec * 1000));
    const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
    const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
    const s = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
    const r = String(ms % 1000).padStart(3, '0');
    return `${h}:${m}:${s},${r}`;
  };
  const cues = [];
  let cur = [];
  for (const w of words || []) {
    if (cur.length > 0) {
      const gap = w.start - cur[cur.length - 1].end;
      if (gap > 0.7 || cur.length >= 8) {
        cues.push(cur);
        cur = [];
      }
    }
    cur.push(w);
  }
  if (cur.length) cues.push(cur);
  return cues
    .map(
      (cue, i) =>
        `${i + 1}\n${toSrtTime(cue[0].start)} --> ${toSrtTime(cue[cue.length - 1].end)}\n${cue
          .map((w) => w.text)
          .join(' ')}\n`
    )
    .join('\n');
}
