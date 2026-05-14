// Si el frontend se sirve desde el mismo origen que la API (modo dev local),
// usar window.location.origin para no hardcodear el puerto.
// En producción (nginx en :3000 separado del API en :4002) se pasa window.APEX_API.
const API = window.APEX_API || window.location.origin;

let currentSession = null;
let eventSource = null;

const $ = (id) => document.getElementById(id);
function setState(txt, cls = "") {
  const s = $("state");
  s.textContent = txt;
  s.className = "tag " + cls;
}
function setLiveIndicator(active) {
  const ind = $("trace-indicator");
  if (!ind) return;
  if (active) ind.classList.add("active");
  else ind.classList.remove("active");
}
function addTrace(kind, body) {
  const div = document.createElement("div");
  div.className = "trace-line " + kind;
  div.innerHTML = `<span class="kind">${kind}</span><pre>${escapeHtml(body)}</pre>`;
  $("trace").appendChild(div);
  $("trace").scrollTop = $("trace").scrollHeight;
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;" }[c]));
}

async function loadMemory() {
  try {
    const r = await fetch(`${API}/memory/recent`);
    const j = await r.json();
    const el = $("memory");
    el.innerHTML = "";
    for (const item of (j.items || []).slice().reverse()) {
      const li = document.createElement("div");
      li.className = "mem-item";
      li.innerHTML = `<strong>${escapeHtml(item.objective || "")}</strong><br><span>${escapeHtml(item.summary || "")}</span>`;
      el.appendChild(li);
    }
  } catch {}
}

function run() {
  const objective = $("input").value.trim();
  const mode = $("mode").value;
  if (!objective) return;

  $("trace").innerHTML = "";
  $("final").textContent = "";
  $("stepcount").textContent = "Pasos: 0";
  $("btn-run").disabled = true;
  $("btn-stop").disabled = false;
  setState("Ejecutando...", "running");
  setLiveIndicator(true);

  if (mode === "autonomous") {
    const url = `${API}/run/stream?objective=${encodeURIComponent(objective)}`;
    eventSource = new EventSource(url);
    eventSource.onmessage = (ev) => handleEvent(JSON.parse(ev.data));
    eventSource.onerror = () => finishRun("error de conexión SSE");
  } else {
    fetch(`${API}/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ objective, mode })
    })
      .then(r => r.json())
      .then(j => {
        currentSession = j.sessionId;
        $("session").textContent = "Sesion: " + j.sessionId;
        $("final").textContent = JSON.stringify(j, null, 2);
        finishRun();
      })
      .catch(e => { $("final").textContent = "ERROR: " + e.message; finishRun("error"); });
  }
}

function handleEvent(ev) {
  switch (ev.type) {
    case "hello":
      currentSession = ev.sessionId;
      $("session").textContent = "Sesion: " + ev.sessionId;
      break;
    case "orchestrator":
      addTrace("start", "orchestrator: " + ev.info);
      break;
    case "plan":
      addTrace("start", "PLAN: " + JSON.stringify(ev.plan, null, 2).slice(0, 1200));
      break;
    case "tool-blocked":
      addTrace("warn", `${ev.tool} bloqueado (${ev.count} llamadas)`);
      break;
    case "start":
      addTrace("start", `objective: ${ev.objective} (max ${ev.maxSteps} steps)`);
      break;
    case "action":
      $("stepcount").textContent = `Pasos: ${ev.step}`;
      addTrace("action", `[${ev.step}] ${ev.tool} ${JSON.stringify(ev.args)}`);
      break;
    case "observation":
      addTrace("observation", `[${ev.step}] ok=${ev.ok} ${ev.preview}`);
      break;
    case "loop-break":
      addTrace("warn", `loop detectado en ${ev.tool} — forzando replan`);
      break;
    case "stopped":
      addTrace("warn", `STOP honored: ${ev.reason}`);
      break;
    case "budget-exhausted":
      addTrace("warn", "presupuesto de pasos agotado");
      break;
    case "final":
      addTrace("final", ev.final);
      break;
    case "done":
      $("final").textContent = ev.final || "(sin respuesta)";
      finishRun();
      break;
    case "error":
      addTrace("error", ev.error);
      finishRun("error");
      break;
  }
}

async function stop() {
  if (!currentSession) return;
  try {
    await fetch(`${API}/stop/${currentSession}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: "user-button" })
    });
    addTrace("warn", "STOP solicitado por usuario");
  } catch {}
}

function finishRun(tag = "done") {
  if (eventSource) { try { eventSource.close(); } catch {} eventSource = null; }
  $("btn-run").disabled = false;
  $("btn-stop").disabled = true;
  setLiveIndicator(false);
  if (tag === "error") setState("Error", "error");
  else setState("Completado", "ok");
  loadMemory();
}

async function clearMemory() {
  if (!confirm("¿Borrar toda la memoria de largo plazo?")) return;
  await fetch(`${API}/memory/clear`, { method: "POST" });
  loadMemory();
}

$("input").addEventListener("keydown", (e) => { if (e.key === "Enter") run(); });
loadMemory();
