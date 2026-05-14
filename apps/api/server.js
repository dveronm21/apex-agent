// apps/api/server.js — APEX v2: autónomo, streaming, stop, memoria, sesiones, health detallado.
import express from "express";
import cors from "cors";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSystem } from "../../core/orchestrator.js";
import { runAgent } from "../../core/runtime/react_loop.js";
import { listTools } from "../../core/tools/index.js";
import { Stop } from "../../core/safety/guard.js";
import { ltmRecent, ltmSearch, ltmClear } from "../../core/memory/store.js";
import { vectorHealth } from "../../core/memory/vector_store.js";
import { health as llmHealth, breakerState } from "../../core/llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(__dirname, "../web");

const app = express();
const PORT = process.env.PORT || 4001;
const MAX_OBJECTIVE_CHARS = 4000;

app.use(cors());
app.use(express.json({ limit: "256kb" }));

// Servir frontend estático en modo dev (en Docker lo sirve nginx en :3000;
// localmente sirve desde el mismo puerto de la API para evitar "Cannot GET /").
app.use(express.static(WEB_DIR));

// --- API key opcional (desactivada por defecto) ---
// T2: comparación timing-safe para evitar oracle de comparación por carácter.
// Si APEX_API_KEY no está seteada, emitimos un warning — la API queda abierta y
// sólo debería usarse en localhost. En cualquier despliegue expuesto, setearla
// es obligatorio.
const API_KEY = process.env.APEX_API_KEY || "";
if (!API_KEY) {
  console.warn("[APEX] APEX_API_KEY no seteada — la API está ABIERTA. Úsala sólo en localhost.");
}
const API_KEY_BUF = API_KEY ? Buffer.from(API_KEY, "utf8") : null;

function apiKeyMatches(header) {
  if (!API_KEY_BUF) return true;
  const got = Buffer.from(String(header || ""), "utf8");
  if (got.length !== API_KEY_BUF.length) {
    // timingSafeEqual exige misma longitud; comparar contra sí mismo para
    // igualar el trabajo de CPU y no leakear longitud por timing.
    try { crypto.timingSafeEqual(API_KEY_BUF, API_KEY_BUF); } catch {}
    return false;
  }
  return crypto.timingSafeEqual(got, API_KEY_BUF);
}

app.use((req, res, next) => {
  if (!API_KEY) return next();
  if (req.path === "/health") return next();
  if (!apiKeyMatches(req.header("x-api-key"))) {
    return res.status(401).json({ error: "invalid api key" });
  }
  next();
});

// --- Validación ---
function validateObjective(o) {
  if (!o || typeof o !== "string") return "objective required";
  const t = o.trim();
  if (!t) return "objective empty";
  if (t.length > MAX_OBJECTIVE_CHARS) return `objective too long (>${MAX_OBJECTIVE_CHARS})`;
  return null;
}

// --- Endpoints ---

app.get("/health", async (_req, res) => {
  const [llmOk, vectorOk] = await Promise.all([llmHealth(), vectorHealth()]);
  res.json({
    status: "ok",
    llm_reachable: llmOk,
    vector_memory: vectorOk,
    breaker: breakerState(),
    tools: listTools().map(t => t.name),
    mode_default: "autonomous"
  });
});

app.get("/tools", (_req, res) => res.json({ tools: listTools() }));

app.post("/run", async (req, res) => {
  const err = validateObjective(req.body?.objective);
  if (err) return res.status(400).json({ error: err });
  const mode = req.body?.mode === "classic" ? "classic" : "autonomous";
  try {
    const result = await runSystem(req.body.objective.trim(), { mode });
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Streaming SSE del loop autónomo
app.get("/run/stream", async (req, res) => {
  const objective = typeof req.query.objective === "string" ? req.query.objective : "";
  const err = validateObjective(objective);
  if (err) return res.status(400).json({ error: err });

  const sessionId = (req.query.sessionId && String(req.query.sessionId)) || crypto.randomBytes(5).toString("hex");

  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });

  const send = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  send({ type: "hello", sessionId });

  const heartbeat = setInterval(() => res.write(": hb\n\n"), 15000);

  req.on("close", () => {
    Stop.request(sessionId, "client-disconnect");
    clearInterval(heartbeat);
  });

  try {
    const final = await runAgent({ sessionId, objective: objective.trim(), emit: send });
    send({ type: "done", ...final });
  } catch (e) {
    send({ type: "error", error: e.message });
  } finally {
    clearInterval(heartbeat);
    res.end();
  }
});

app.post("/stop/:sessionId", (req, res) => {
  const sid = req.params.sessionId;
  Stop.request(sid, req.body?.reason || "user");
  res.json({ ok: true, sessionId: sid, stopped: true });
});

app.get("/memory/recent", async (_req, res) => {
  res.json({ items: await ltmRecent(20) });
});

app.post("/memory/clear", async (_req, res) => {
  await ltmClear();
  res.json({ ok: true });
});

app.get("/memory/search", async (req, res) => {
  const q = String(req.query.q || "");
  if (!q) return res.status(400).json({ error: "q required" });
  res.json({ items: await ltmSearch(q, 10) });
});

app.listen(PORT, () => {
  console.log(`APEX v2 API on http://localhost:${PORT}`);
});
