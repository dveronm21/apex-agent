#!/usr/bin/env node
// scripts/eval.js — Eval harness con golden tasks y scoring determinista.
// Uso: node scripts/eval.js [--filter g01,g07] [--timeout 120000] [--mode autonomous]
// Requiere que el servidor NO esté corriendo; llama al agente directamente.
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import crypto from "node:crypto";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

// Importar agente directamente (sin HTTP).
// En Windows, dynamic import requiere file:// URL — path.join() devuelve C:\... que no es válido.
const { runSystem } = await import(pathToFileURL(path.join(ROOT, "core/orchestrator.js")).href);
const { resetBreaker } = await import(pathToFileURL(path.join(ROOT, "core/llm.js")).href);

const WORK_DIR = path.resolve(process.env.APEX_WORKDIR || path.join(ROOT, "data/workspace"));
const GOLDEN_FILE = path.join(ROOT, "data/golden/tasks.json");
const RESULTS_DIR = path.join(ROOT, "data/golden/results");

// --- CLI args ---
const args = process.argv.slice(2);
const filterArg = args.find(a => a.startsWith("--filter="))?.split("=")[1];
const filter = filterArg ? filterArg.split(",") : null;
const globalTimeout = Number(args.find(a => a.startsWith("--timeout="))?.split("=")[1] || 120000);
const mode = args.find(a => a.startsWith("--mode="))?.split("=")[1] || "autonomous";
const onlyCategory = args.find(a => a.startsWith("--category="))?.split("=")[1];

// --- Checkers ---
async function runChecks(checks, finalText, steps) {
  const results = [];
  for (const c of checks) {
    let pass = false;
    let detail = "";
    try {
      if (c.type === "file_exists") {
        const p = path.join(WORK_DIR, c.path);
        try { await fs.access(p); pass = true; } catch { pass = false; }
        detail = c.path;

      } else if (c.type === "file_contains") {
        const p = path.join(WORK_DIR, c.path);
        try {
          const content = await fs.readFile(p, "utf8");
          pass = content.includes(c.text);
          detail = `"${c.text}" in ${c.path}`;
        } catch { pass = false; }

      } else if (c.type === "final_contains") {
        pass = typeof finalText === "string" && finalText.toLowerCase().includes(c.text.toLowerCase());
        detail = `"${c.text}"`;

      } else if (c.type === "final_contains_any") {
        pass = Array.isArray(c.texts) && c.texts.some(t =>
          typeof finalText === "string" && finalText.toLowerCase().includes(t.toLowerCase())
        );
        detail = c.texts.join(" | ");

      } else if (c.type === "final_not_empty") {
        pass = typeof finalText === "string" && finalText.trim().length > 10;
        detail = `len=${finalText?.length ?? 0}`;

      } else if (c.type === "final_contains_number") {
        const nums = (finalText || "").match(/\d+/g)?.map(Number) || [];
        pass = nums.some(n => n >= (c.min ?? 0) && n <= (c.max ?? Infinity));
        detail = `found: [${nums.slice(0, 5).join(",")}]`;

      } else if (c.type === "steps_below") {
        pass = steps <= c.max;
        detail = `${steps} <= ${c.max}`;

      } else {
        detail = `unknown check type: ${c.type}`;
      }
    } catch (e) {
      detail = `check error: ${e.message}`;
    }
    results.push({ type: c.type, pass, detail });
  }
  return results;
}

function score(checkResults) {
  if (!checkResults.length) return 100;
  const passed = checkResults.filter(c => c.pass).length;
  return Math.round((passed / checkResults.length) * 100);
}

// --- Runner ---
async function runTask(task) {
  // Workspace limpio por tarea (subcarpeta aislada)
  const taskWorkDir = path.join(WORK_DIR, `eval_${task.id}_${crypto.randomBytes(3).toString("hex")}`);
  await fs.mkdir(taskWorkDir, { recursive: true });

  process.env.APEX_WORKDIR = taskWorkDir;
  resetBreaker(); // circuit breaker fresco por tarea — evita que fallos previos contaminen tareas siguientes

  const started = Date.now();
  let result, error;

  try {
    const timeout = Math.min(task.timeout_ms || 60000, globalTimeout);
    result = await Promise.race([
      runSystem(task.objective, { mode }),
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error(`task timeout ${timeout}ms`)), timeout)
      )
    ]);
  } catch (e) {
    error = e.message;
  }

  const elapsed = Date.now() - started;
  const finalText = result?.final || result?.result || "";
  const steps = result?.steps || 0;

  const checkResults = await runChecks(task.checks || [], finalText, steps);
  const taskScore = score(checkResults);

  // Limpiar workspace de tarea
  try { await fs.rm(taskWorkDir, { recursive: true, force: true }); } catch {}

  return {
    id: task.id,
    category: task.category,
    objective: task.objective.slice(0, 80),
    score: taskScore,
    passed: taskScore === 100,
    checks: checkResults,
    steps,
    elapsed_ms: elapsed,
    final_preview: finalText.slice(0, 200),
    error: error || null
  };
}

// --- Main ---
async function main() {
  let tasks = JSON.parse(await fs.readFile(GOLDEN_FILE, "utf8"));

  if (filter) tasks = tasks.filter(t => filter.includes(t.id));
  if (onlyCategory) tasks = tasks.filter(t => t.category === onlyCategory);

  if (!tasks.length) { console.error("Sin tareas para correr."); process.exit(1); }

  await fs.mkdir(RESULTS_DIR, { recursive: true });
  const runId = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const resultFile = path.join(RESULTS_DIR, `run_${runId}.json`);

  console.log(`\nAPEX Eval Harness — ${tasks.length} tareas — modo: ${mode}`);
  console.log("=".repeat(60));

  const results = [];
  for (const task of tasks) {
    process.stdout.write(`[${task.id}] ${task.category.padEnd(10)} ${task.objective.slice(0, 50).padEnd(52)} `);
    const r = await runTask(task);
    results.push(r);
    const symbol = r.passed ? "✓" : r.score > 0 ? "~" : "✗";
    const color = r.passed ? "\x1b[32m" : r.score > 0 ? "\x1b[33m" : "\x1b[31m";
    console.log(`${color}${symbol} ${r.score}%\x1b[0m  ${r.elapsed_ms}ms  steps:${r.steps}`);
    if (r.error) console.log(`    ⚠ ${r.error}`);
    for (const c of r.checks.filter(c => !c.pass)) {
      console.log(`    ✗ ${c.type}: ${c.detail}`);
    }
  }

  // Resumen
  const total = results.length;
  const passed = results.filter(r => r.passed).length;
  const avgScore = Math.round(results.reduce((s, r) => s + r.score, 0) / total);
  const avgSteps = Math.round(results.reduce((s, r) => s + r.steps, 0) / total);
  const avgMs = Math.round(results.reduce((s, r) => s + r.elapsed_ms, 0) / total);

  console.log("\n" + "=".repeat(60));
  console.log(`Resultados: ${passed}/${total} pass  score_promedio: ${avgScore}%`);
  console.log(`steps_promedio: ${avgSteps}  tiempo_promedio: ${avgMs}ms`);

  // Por categoría
  const cats = {};
  for (const r of results) {
    if (!cats[r.category]) cats[r.category] = { pass: 0, total: 0 };
    cats[r.category].total++;
    if (r.passed) cats[r.category].pass++;
  }
  console.log("\nPor categoría:");
  for (const [cat, s] of Object.entries(cats)) {
    const pct = Math.round(s.pass / s.total * 100);
    console.log(`  ${cat.padEnd(14)} ${s.pass}/${s.total}  ${pct}%`);
  }

  const report = { runId, mode, timestamp: new Date().toISOString(), summary: { total, passed, avgScore, avgSteps, avgMs }, byCategory: cats, results };
  await fs.writeFile(resultFile, JSON.stringify(report, null, 2), "utf8");
  console.log(`\nReporte guardado: ${resultFile}`);

  process.exit(passed === total ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
