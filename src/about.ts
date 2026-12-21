// "About": the version of the web app and, inside the desktop app, of the app itself.

import { native } from "./wave/native-audio";

const REPO = "https://github.com/Tolsi/guitar-tutor";

export function initAbout() {
  const dlg = document.getElementById("about") as HTMLDialogElement | null;
  const open = document.getElementById("ab-open");
  if (!dlg || !open) return;
  const set = (id: string, text: string) => (document.getElementById(id)!.textContent = text);
  const commit = document.getElementById("ab-commit") as HTMLAnchorElement;
  set("ab-version", __APP_VERSION__);
  set("ab-date", __BUILD_DATE__);
  commit.textContent = __APP_COMMIT__ || "—";
  if (__APP_COMMIT__) commit.href = `${REPO}/commit/${__APP_COMMIT__}`;
  open.addEventListener("click", async () => {
    const row = document.getElementById("ab-native-row")!;
    row.hidden = !native;
    if (native) {
      const i = await native.info();
      set("ab-native", `${i.version}${i.commit ? ` (${i.commit})` : ""} · ${i.os} · JUCE ${i.juce}`);
    }
    dlg.showModal();
  });
  dlg.addEventListener("click", (e) => {
    if (e.target === dlg) dlg.close();
    // In the desktop app a link would open in its own window, or not at all.
    const a = (e.target as HTMLElement).closest("a");
    if (native && a?.href.startsWith("https://")) {
      e.preventDefault();
      void native.openUrl(a.href);
    }
  });
}
