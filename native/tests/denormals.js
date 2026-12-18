// Run by the app with GT_DEV_SCRIPT: the amp chain with distortion at the smallest buffer, the input silent
// (as with the gate closed between notes), and the load of the sound thread read every few seconds.
// With denormal numbers left alone (GT_DENORMALS=1) the load creeps up as the filters decay into them.
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.info("[denorm]", ...a);
const set = async (id, v) => { const s = $(id); if (![...s.options].some((o) => o.value === v)) return log(`no "${v}" in ${id}`); s.value = v; s.dispatchEvent(new Event("change")); await sleep(4000); };
(async () => {
  await sleep(5000);
  const n = window.__gtNative;
  $("au-open").click(); await sleep(2000);
  await set("au-in", "BlackHole 2ch");
  await set("au-out", "Null Audio Device");
  const sizes = [...$("au-buf").options].map((o) => Number(o.value)).sort((a, b) => a - b);
  await set("au-buf", String(sizes[0]));
  $("au-close").click();
  if (!$("mo-on").checked) $("mo-on").click();
  if (!$("mo-dist").checked) $("mo-dist").click();
  await sleep(1000);
  for (let t = 0; t <= 40; t += 5) {
    const s = await n.setup();
    log(`t=${t}s buffer ${s.bufferSize} cpu ${(s.cpu * 100).toFixed(1)}% xruns ${s.xruns}`);
    await sleep(5000);
  }
  log("DENORM DONE");
})();
