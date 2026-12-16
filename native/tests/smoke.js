// Run by the app with GT_DEV_SCRIPT after the page loads: reports the bridge, the page and the sound card
// to the log, then "SMOKE DONE". Used by the Linux build on GitHub (GT_MUTE=1, a virtual screen).
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.info("[smoke]", ...a);
(async () => {
  await sleep(4000);
  const n = window.__gtNative;
  log("bridge:", !!n, "| tab:", location.hash, "| title:", document.title);
  log("input:", $("wv-start").textContent, "|", $("wv-status").textContent);
  if (n) {
    const s = await n.setup();
    log("drivers:", s.types.join(", "), "| open:", s.open, "| in:", s.input, "| out:", s.output, "| rate:", s.sampleRate, "| buffer:", s.bufferSize);
    let c = 0;
    const o = n.onBlock;
    if (o) n.onBlock = (...a) => { c++; o(...a); };
    await sleep(2000);
    log("blocks in 2 s:", c);
  }
  log("amp:", $("mo-status").textContent);
  log("SMOKE DONE");
})();
