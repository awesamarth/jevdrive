// Several spoken requests in one session, one after another (each waits for the previous to finish).
//   JEVDRIVE_VOICE_BROWSER=isolated bun spike/voice-multi.ts "go to youtube" "search for lofi music" ...
import { VoiceSession } from "../src/voice/session";
const s = new VoiceSession((e) => {
  const show: Record<string, string> = { heard: `heard ${JSON.stringify(e.text)}`, command: `#${e.id} ${JSON.stringify(e.cmd)}`, done: `#${e.id} ${e.status} ${e.ms} ms${e.note ? ` ${e.note}` : ""}`, say: `SAY ${e.text}`, error: `ERROR ${e.message}`, point: `#${e.id}   -> ${e.label}` };
  if (show[e.type]) console.log(String(e.t).padStart(6), show[e.type]);
});
await s.start();
for (const text of process.argv.slice(2)) {
  s.begin();
  const words = text.split(" ");
  for (let i = 1; i <= words.length; i++) { s.partial(words.slice(0, i).join(" ")); await new Promise((r) => setTimeout(r, 400)); }
  s.final(text);
  await s.settled();
}
await s.close();
