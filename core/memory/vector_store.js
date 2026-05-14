// core/memory/vector_store.js — Memoria semántica con embeddings de Ollama.
// Usa nomic-embed-text vía /api/embeddings — sin deps externas, sin ChromaDB.
// Vectores guardados en data/vectors.jsonl (append-only).
// Búsqueda por cosine similarity computada en JS puro.
// Fallback silencioso a ltmSearch léxico si Ollama embeddings no disponible.
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const OLLAMA_BASE = process.env.OLLAMA_HOST || "http://localhost:11434";
const EMBED_MODEL = process.env.APEX_EMBED_MODEL || "nomic-embed-text";
const DATA_DIR = path.resolve(process.env.APEX_DATA_DIR || "data");
const VECTORS_FILE = path.join(DATA_DIR, "vectors.jsonl");
const REQUEST_TIMEOUT_MS = 15000;

async function ensureDataDir() {
  await fs.mkdir(DATA_DIR, { recursive: true });
}

// ---------- Ollama embed -------------------------------------------------------

async function embed(text) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${OLLAMA_BASE}/api/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: String(text || "").slice(0, 2000) }),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`embed HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data.embedding) || !data.embedding.length) {
      throw new Error("embedding vacío");
    }
    return data.embedding;
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Cosine similarity --------------------------------------------------

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na  += a[i] * a[i];
    nb  += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

// ---------- CRUD ---------------------------------------------------------------

export async function vectorWrite(entry) {
  await ensureDataDir();
  const text = `${entry.objective || ""} ${entry.summary || ""} ${entry.tags || ""}`.trim();
  let embedding = null;
  try { embedding = await embed(text); } catch { /* sin embed, igual guardamos */ }

  const row = {
    id: crypto.randomBytes(6).toString("hex"),
    t: Date.now(),
    embedding,
    ...entry
  };
  await fs.appendFile(VECTORS_FILE, JSON.stringify(row) + "\n", "utf8");
  return row;
}

export async function vectorSearch(query, limit = 5) {
  await ensureDataDir();
  let raw = "";
  try { raw = await fs.readFile(VECTORS_FILE, "utf8"); } catch { return []; }

  const lines = raw.trim().split("\n").filter(Boolean);
  if (!lines.length) return [];

  // Intentar embed de query; si falla → léxico como fallback
  let queryVec = null;
  try { queryVec = await embed(query); } catch { /* fallback */ }

  const q = String(query || "").toLowerCase();
  const terms = q.split(/\s+/).filter(t => t.length > 2);

  const scored = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      let score = 0;

      if (queryVec && row.embedding) {
        score = cosine(queryVec, row.embedding);
      } else {
        // Fallback léxico
        const hay = `${row.objective || ""} ${row.summary || ""}`.toLowerCase();
        for (const t of terms) if (hay.includes(t)) score += 0.2;
      }

      // Boost de recencia (hasta +0.1)
      const ageDays = (Date.now() - (row.t || 0)) / 86400000;
      score += Math.max(0, 0.1 - ageDays * 0.01);

      if (score > 0.05) scored.push({ row, score });
    } catch {}
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(s => ({ ...s.row, _score: Math.round(s.score * 100) / 100 }));
}

export async function vectorClear() {
  await ensureDataDir();
  try { await fs.unlink(VECTORS_FILE); } catch {}
  return { ok: true };
}

// ---------- Health check -------------------------------------------------------

export async function vectorHealth() {
  try {
    const vec = await embed("test");
    return { ok: true, model: EMBED_MODEL, dims: vec.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
