// core/memory/store.js — Memoria persistente: short-term (scratchpad) + long-term (JSONL)
import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { safeResolve } from "../safety/guard.js";

const DATA_DIR = path.resolve(process.env.APEX_DATA_DIR || "data");
const LTM_FILE = path.join(DATA_DIR, "ltm.jsonl");
const ARTIFACTS_DIR = path.join(DATA_DIR, "artifacts");

async function ensureDirs() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(ARTIFACTS_DIR, { recursive: true });
}

export class Scratchpad {
  constructor(sessionId, maxChars = 12000) {
    this.sessionId = sessionId;
    this.entries = [];
    this.maxChars = maxChars;
  }
  add(kind, content) {
    this.entries.push({ t: Date.now(), kind, content: String(content ?? "") });
    this.trim();
  }
  trim() {
    let total = this.entries.reduce((s, e) => s + e.content.length, 0);
    while (total > this.maxChars && this.entries.length > 2) {
      const removed = this.entries.shift();
      total -= removed.content.length;
    }
  }
  render() {
    return this.entries.map(e => `[${e.kind.toUpperCase()}]\n${e.content}`).join("\n\n");
  }
  toJSON() { return { sessionId: this.sessionId, entries: this.entries }; }
}

// Memory Pointer Pattern: outputs grandes se guardan en disco y el LLM recibe un ref
export async function saveArtifact(sessionId, label, content) {
  await ensureDirs();
  const id = crypto.randomBytes(4).toString("hex");
  const safeSession = String(sessionId || "nosession").replace(/[^a-z0-9_-]/gi, "_").slice(0, 40);
  const safeLabel = String(label || "artifact").replace(/[^a-z0-9_-]/gi, "_").slice(0, 40);
  const file = path.join(ARTIFACTS_DIR, `${safeSession}_${safeLabel}_${id}.txt`);
  await fs.writeFile(file, String(content ?? ""), "utf8");
  return { ref: path.relative(DATA_DIR, file), size: Buffer.byteLength(String(content || "")) };
}

export async function readArtifact(relPath) {
  const full = await safeResolve(DATA_DIR, relPath);
  return fs.readFile(full, "utf8");
}

// Long-term memory: dual-write a JSONL léxico Y al vector store.
// ltmSearch usa vectorSearch (semántico) con fallback léxico automático.
import { vectorWrite, vectorSearch } from "./vector_store.js";

export async function ltmWrite(entry) {
  await ensureDirs();
  const row = { id: crypto.randomBytes(6).toString("hex"), t: Date.now(), ...entry };
  // Escribir en JSONL local (source of truth)
  await fs.appendFile(LTM_FILE, JSON.stringify(row) + "\n", "utf8");
  // Escribir en vector store (best-effort, no bloquea si Ollama no está disponible)
  vectorWrite(row).catch(() => {});
  return row;
}

export async function ltmSearch(query, limit = 5) {
  // Intentar búsqueda semántica; si falla, caer a léxico sobre JSONL
  try {
    const results = await vectorSearch(query, limit);
    if (results.length) return results;
  } catch {}

  // Fallback léxico
  await ensureDirs();
  let raw = "";
  try { raw = await fs.readFile(LTM_FILE, "utf8"); } catch { return []; }
  const lines = raw.split("\n").filter(Boolean);
  const q = String(query || "").toLowerCase();
  const terms = q.split(/\s+/).filter(t => t.length > 2);
  const scored = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      const hay = `${row.objective || ""} ${row.summary || ""} ${row.tags || ""}`.toLowerCase();
      let score = 0;
      for (const t of terms) if (hay.includes(t)) score += 1;
      score += Math.min(2, (Date.now() - row.t) > 7 * 86400000 ? 0 : 1);
      if (score > 0) scored.push({ row, score });
    } catch {}
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(s => s.row);
}

export async function ltmClear() {
  await ensureDirs();
  try { await fs.unlink(LTM_FILE); } catch {}
  return { ok: true };
}

// ---------- Auto-evolución: lecciones persistentes entre sesiones ----------
const EVOLUTION_DIR = path.join(DATA_DIR, "evolution");
const LESSONS_FILE = path.join(EVOLUTION_DIR, "lessons.jsonl");

async function ensureEvolutionDir() {
  await fs.mkdir(EVOLUTION_DIR, { recursive: true });
}

export async function saveEvolutionLesson({ sessionId, objective, lesson, failureType }) {
  await ensureEvolutionDir();
  const row = {
    id: crypto.randomBytes(4).toString("hex"),
    t: Date.now(),
    sessionId,
    objective: String(objective || "").slice(0, 200),
    lesson: String(lesson || "").slice(0, 500),
    failureType: failureType || "unknown",
    useCount: 0
  };
  await fs.appendFile(LESSONS_FILE, JSON.stringify(row) + "\n", "utf8");
  return row;
}

export async function loadEvolutionLessons(limit = 5) {
  await ensureEvolutionDir();
  let raw = "";
  try { raw = await fs.readFile(LESSONS_FILE, "utf8"); } catch { return []; }
  const lines = raw.trim().split("\n").filter(Boolean);
  // Devolver las más recientes (al final del archivo)
  return lines.slice(-limit).map(l => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean).reverse();
}

export async function ltmRecent(limit = 10) {
  await ensureDirs();
  let raw = "";
  try { raw = await fs.readFile(LTM_FILE, "utf8"); } catch { return []; }
  const lines = raw.trim().split("\n").filter(Boolean).slice(-limit);
  return lines.map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
