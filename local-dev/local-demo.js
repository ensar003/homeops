(() => {
  const options = [
    ["normal", "Normale"],
    ["degraded", "Rete degradata"],
    ["internet-down", "Internet non raggiungibile"],
    ["blackout", "Blackout / UPS"],
    ["camera-offline", "Camera offline"],
  ];
  const style = document.createElement("style");
  style.textContent =
    "body{padding-top:48px!important}" +
    ".head{top:48px!important}" +
    "#local-demo-toolbar{position:fixed;inset:0 0 auto 0;height:48px;z-index:1000;" +
    "display:flex;align-items:center;gap:12px;padding:0 18px;" +
    "background:rgba(7,9,14,.97);border-bottom:1px solid #252a35;color:#aab1c0;" +
    "font:12px/1.2 -apple-system,'Segoe UI',sans-serif;letter-spacing:.04em}" +
    "#local-demo-toolbar .demo-brand{color:#7ee0b6;font-weight:700;letter-spacing:.12em}" +
    "#local-demo-toolbar .demo-note{margin-left:auto;color:#70798b}" +
    "#local-demo-toolbar select,#local-demo-toolbar button{background:#121620;color:#edf0f7;" +
    "border:1px solid #303747;border-radius:999px;padding:7px 12px;font:inherit}" +
    "#local-demo-toolbar button{cursor:pointer}" +
    "#local-demo-toolbar button:hover{border-color:#63718c}" +
    "#local-demo-toolbar #demo-status{min-width:72px;color:#7ee0b6}" +
    "@media(max-width:860px){body{padding-top:48px!important}" +
    "#local-demo-toolbar{gap:7px;padding:0 8px;font-size:10px}" +
    "#local-demo-toolbar .demo-note{display:none}" +
    "#local-demo-toolbar select,#local-demo-toolbar button{padding:7px 8px}}";
  document.head.appendChild(style);

  const bar = document.createElement("div");
  bar.id = "local-demo-toolbar";
  bar.innerHTML =
    '<span class="demo-brand">HOMEOPS · LOCALE</span>' +
    '<span>Scenario</span>' +
    '<select aria-label="Scenario di simulazione"></select>' +
    '<button type="button">Applica</button>' +
    '<span id="demo-status">API attiva</span>' +
    '<span class="demo-note">Dati simulati · nessuna connessione a casa o al cloud</span>';
  document.body.prepend(bar);

  const select = bar.querySelector("select");
  const button = bar.querySelector("button");
  const status = bar.querySelector("#demo-status");

  fetch("/api/demo/state")
    .then((response) => response.json())
    .then((state) => {
      for (const [value, label] of options) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        option.selected = value === state.scenario;
        select.appendChild(option);
      }
    })
    .catch(() => {
      status.textContent = "API non disponibile";
      status.style.color = "#ff7380";
    });

  button.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "aggiornamento…";
    try {
      const response = await fetch("/api/demo/state", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenario: select.value }),
      });
      if (!response.ok) throw new Error("scenario non applicato");
      location.reload();
    } catch (error) {
      status.textContent = "errore";
      status.style.color = "#ff7380";
      button.disabled = false;
    }
  });
})();
