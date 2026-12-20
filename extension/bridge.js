// Carries requests from page.js, which lives with the site's own scripts, to the extension.
// The port is handed over before any script of the site runs, so the site never gets hold of it.
(() => {
  let port = null;
  addEventListener(
    "message",
    (e) => {
      if (port || e.source !== window || e.data !== "noderune:port" || !e.ports[0]) return;
      e.stopImmediatePropagation();
      port = e.ports[0];
      port.onmessage = async ({ data }) => {
        let go = false;
        let lost = false;
        try {
          go = (await chrome.runtime.sendMessage({ type: "ask", request: data.request }))?.go === true;
        } catch {
          lost = true;
        }
        port.postMessage({ id: data.id, go, lost });
      };
    },
    true,
  );
})();
