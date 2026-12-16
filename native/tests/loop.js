// Loopback test, run by the app with GT_DEV_SCRIPT on a build machine with a virtual audio device whose
// output comes back as its input. The metronome clicks into it, the clicks are recorded, and the rhythm
// exercise reports how far they land from the grid: near 0 ms if the clock and the delay compensation
// are right. The device is given by replacing __TYPE__, __IN__, __OUT__, __CH__ (-1: auto) and __RATE__ (empty:
// the default) below. It passes when the clicks land steadily: all within ±3 ms of their median. The median
// itself is whatever delay the driver does not report, which calibration takes care of on a real card.
const DEV = { type: "__TYPE__", input: "__IN__", output: "__OUT__", channel: "__CH__", rate: "__RATE__" };
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.info("[loop]", ...a);
const set = async (id, v) => {
  const s = $(id);
  if (![...s.options].some((o) => o.value === v)) return log(`no option "${v}" in ${id}: ${[...s.options].map((o) => o.value).join(" | ")}`);
  s.value = v;
  s.dispatchEvent(new Event("change"));
  await sleep(4000);
};
(async () => {
  try {
    await sleep(5000);
    const n = window.__gtNative;
    log("bridge:", !!n, "| status:", $("wv-status").textContent);
    if (!n) return log("LOOP FAIL no bridge");
    if ($("mo-on").checked) $("mo-on").click();
    $("au-open").click();
    await sleep(2000);
    log("drivers:", [...$("au-type").options].map((o) => o.value).join(" | "));
    if (DEV.type) await set("au-type", DEV.type);
    log("devices:", [...$("au-in").options].map((o) => o.value).join(" | "));
    if (DEV.input) await set("au-in", DEV.input);
    if (DEV.output && !$("au-out-row").hidden) await set("au-out", DEV.output);
    if (DEV.channel !== "-1") await set("au-ch", DEV.channel);
    if (DEV.rate) await set("au-rate", DEV.rate);
    log("audio:", $("au-info").textContent, "|", $("wv-status").textContent);
    $("au-close").click();
    let blocks = 0;
    const o = n.onBlock;
    if (o) n.onBlock = (...a) => { blocks++; o(...a); };
    await sleep(2000);
    log("blocks in 2 s:", blocks, "(about 94 expected)");
    document.querySelector("[data-ex=pmrhythm]").click();
    await sleep(1000);
    for (const [id, v] of [["rh-note", ""], ["rh-pattern", "0"]]) { $(id).value = v; $(id).dispatchEvent(new Event("change")); }
    if ($("mt-btn").getAttribute("aria-pressed") !== "true") $("mt-btn").click();
    await sleep(1000);
    $("wv-rec").click();
    await sleep(9000);
    $("wv-rec").click();
    await sleep(2500);
    const stat = (id) => $(id).textContent;
    log(`notes ${stat("pm-count")} | in rhythm ${stat("rh-ok")} | shift ${stat("rh-shift")} | missed ${stat("rh-missed")}`);
    const marks = [...document.querySelectorAll("#pm-list .pm-note")].reverse().map((b) => [...b.querySelectorAll("span")].map((s) => s.textContent).find((t) => /«/.test(t)) ?? "");
    log("offsets:", marks.join(" ; "));
    // "«3» −10 мс — в ритм": the number, with the typographic minus.
    const ms = marks.flatMap((m) => {
      const r = /«[^»]*» ([−+±])(\d+) мс/.exec(m);
      return r ? [(r[1] === "−" ? -1 : 1) * Number(r[2])] : [];
    });
    const med = [...ms].sort((a, b) => a - b)[ms.length >> 1];
    const spread = Math.max(...ms.map((v) => Math.abs(v - med)));
    log(`clicks ${ms.length}, median ${med} ms, farthest from it ${spread} ms`);
    log(ms.length >= 8 && spread <= 3 ? "LOOP DONE" : `LOOP FAIL ${ms.length < 8 ? "too few clicks recorded" : "clicks not steady"}`);
  } catch (e) {
    log("LOOP FAIL", e && e.message);
  }
})();
