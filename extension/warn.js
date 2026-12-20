const TITLE = {
  BLOCK: "Don’t sign this.",
  WARN: "Read this before you sign.",
  UNKNOWN: "This could not be checked.",
};
const id = location.hash.slice(1);
const $ = (name) => document.getElementById(name);
const tell = (message) => chrome.runtime.sendMessage({ id, ...message });

const data = await tell({ type: "read" });
if (!data) window.close();
else {
  document.querySelector(".warn").dataset.verdict = data.verdict;
  $("title").textContent = TITLE[data.verdict];
  $("host").textContent = data.host;
  $("asks").textContent = data.asks.toLowerCase() + ".";
  for (const f of data.findings) {
    const li = document.createElement("li");
    li.dataset.severity = f.severity;
    li.textContent = f.message;
    $("found").append(li);
  }
  const answer = async (go) => {
    await tell({ type: "answer", go });
    window.close();
  };
  $("stop").addEventListener("click", () => answer(false));
  $("stop").focus();
  let sure = data.verdict === "WARN";
  $("go").addEventListener("click", () => {
    if (sure) return answer(true);
    // One more press, so that nobody goes past a block with a reflex.
    sure = true;
    $("go").textContent = "I know the risk. Go on anyway";
  });
  setInterval(() => void tell({ type: "alive" }), 20_000);
}
