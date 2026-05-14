// core/tools/index.js — Registry de herramientas con JSON Schema, timeouts y sandbox.
// Endurecido en T1: execFile sin shell, safeResolve con realpath, SSRF guard,
// archive.zip nativo con zlib.
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import zlib from "node:zlib";
import { parseShellCommand, safeResolve, ssrfGuard } from "../safety/guard.js";
import { saveArtifact, ltmSearch } from "../memory/store.js";
import { ask, LLMError } from "../llm.js";

const WORK_DIR = path.resolve(process.env.APEX_WORKDIR || "./data/workspace");
const TOOL_TIMEOUT_MS = Number(process.env.APEX_TOOL_TIMEOUT_MS || 30000);
const LLM_TOOL_TIMEOUT_MS = Number(process.env.APEX_LLM_TIMEOUT_MS || 120000);
const HTTP_MAX_REDIRECTS = Number(process.env.APEX_HTTP_MAX_REDIRECTS || 3);
const HTTP_MAX_BYTES = Number(process.env.APEX_HTTP_MAX_BYTES || 2 * 1024 * 1024);
const SLOW_TOOLS = new Set(["code.generate", "project.scaffold"]);
const MAX_OUTPUT_CHARS = 6000;

async function ensureWorkdir() {
  await fs.mkdir(WORK_DIR, { recursive: true });
}

function clamp(text) {
  const s = String(text ?? "");
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  return s.slice(0, MAX_OUTPUT_CHARS) + `\n…[truncated ${s.length - MAX_OUTPUT_CHARS} chars]`;
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error(`${label} timeout ${ms}ms`)), ms))
  ]);
}

// ---------- ZIP nativo (zlib deflate, sin dependencias) ---------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

async function walkFiles(baseAbs, relDir = "") {
  const dir = path.join(baseAbs, relDir);
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const out = [];
  for (const e of entries) {
    const rel = path.posix.join(relDir.split(path.sep).join("/"), e.name);
    if (e.isDirectory()) {
      const sub = await walkFiles(baseAbs, path.join(relDir, e.name));
      out.push(...sub);
    } else if (e.isFile()) {
      out.push(rel);
    }
    // Symlinks: saltar para no exfiltrar fuera del dir
  }
  return out;
}

async function buildZip(sourceDir, outPath) {
  const files = await walkFiles(sourceDir);
  const localChunks = [];
  const central = [];
  let offset = 0;

  for (const rel of files) {
    const abs = path.join(sourceDir, ...rel.split("/"));
    const data = await fs.readFile(abs);
    const crc = crc32(data);
    const compressed = zlib.deflateRawSync(data);
    const method = compressed.length < data.length ? 8 : 0;
    const payload = method === 8 ? compressed : data;
    const nameBuf = Buffer.from(rel, "utf8");

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);         // version needed
    lfh.writeUInt16LE(0x0800, 6);     // flags (UTF-8 filename)
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10);         // modtime
    lfh.writeUInt16LE(0x21, 12);      // moddate (1980-01-01)
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localChunks.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);         // version made by
    cdh.writeUInt16LE(20, 6);         // version needed
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x21, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);         // extra len
    cdh.writeUInt16LE(0, 32);         // comment len
    cdh.writeUInt16LE(0, 34);         // disk
    cdh.writeUInt16LE(0, 36);         // internal attrs
    cdh.writeUInt32LE(0, 38);         // external attrs
    cdh.writeUInt32LE(offset, 42);
    central.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdStart = offset;
  const cdParts = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdParts.length, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20);

  const full = Buffer.concat([...localChunks, cdParts, eocd]);
  await fs.writeFile(outPath, full);
  return { files: files.length, bytes: full.length };
}

// ---------- Tools -----------------------------------------------------------

const tools = {
  "fs.read": {
    description: "Leer un archivo del workspace.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async run({ path: rel }) {
      await ensureWorkdir();
      const full = await safeResolve(WORK_DIR, rel || "");
      const content = await fs.readFile(full, "utf8");
      return { ok: true, content: clamp(content) };
    }
  },

  "fs.write": {
    description: "Escribir/crear archivo en el workspace.",
    schema: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"]
    },
    async run({ path: rel, content }) {
      await ensureWorkdir();
      const full = await safeResolve(WORK_DIR, rel || "");
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, String(content ?? ""), "utf8");
      return { ok: true, bytes: Buffer.byteLength(String(content ?? "")) };
    }
  },

  "fs.mkdir": {
    description: "Crear carpeta (y carpetas padres si no existen) en el workspace.",
    schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async run({ path: rel }) {
      await ensureWorkdir();
      const full = await safeResolve(WORK_DIR, rel || "");
      await fs.mkdir(full, { recursive: true });
      return { ok: true, path: rel };
    }
  },

  "fs.list": {
    description: "Listar archivos del workspace.",
    schema: { type: "object", properties: { dir: { type: "string" } } },
    async run({ dir = "." } = {}) {
      await ensureWorkdir();
      const full = await safeResolve(WORK_DIR, dir);
      const entries = await fs.readdir(full, { withFileTypes: true });
      return { ok: true, entries: entries.map(e => ({ name: e.name, dir: e.isDirectory() })) };
    }
  },

  "shell.exec": {
    description: "Ejecutar binario de la allowlist con argumentos. Sin shell ni metacaracteres.",
    schema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] },
    async run({ cmd }) {
      const parsed = parseShellCommand(cmd);
      if (!parsed.ok) throw new Error(parsed.reason);
      await ensureWorkdir();
      const out = await withTimeout(
        new Promise((resolve) => {
          execFile(parsed.bin, parsed.args, {
            cwd: WORK_DIR,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
            shell: false,
            timeout: TOOL_TIMEOUT_MS
          }, (err, stdout, stderr) => {
            resolve({ code: err?.code ?? 0, stdout: clamp(stdout), stderr: clamp(stderr) });
          });
        }),
        TOOL_TIMEOUT_MS + 500,
        "shell.exec"
      );
      return { ok: true, ...out };
    }
  },

  "http.get": {
    description: "HTTP GET a una URL http(s) pública (bloquea IPs internas y metadata cloud).",
    schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    async run({ url }) {
      let current = String(url || "");
      let redirects = 0;
      while (true) {
        const guard = await ssrfGuard(current);
        if (!guard.ok) throw new Error(`ssrf: ${guard.reason}`);
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), TOOL_TIMEOUT_MS);
        try {
          const res = await fetch(guard.url, {
            signal: ctl.signal,
            redirect: "manual",
            headers: { "user-agent": "apex-agent/2" }
          });
          if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers.get("location");
            if (!loc) throw new Error(`redirect without Location from ${res.status}`);
            if (++redirects > HTTP_MAX_REDIRECTS) throw new Error("too many redirects");
            current = new URL(loc, guard.url).toString();
            continue;
          }
          // Leer con tope de bytes
          const reader = res.body?.getReader?.();
          if (!reader) {
            const text = await res.text();
            return { ok: true, status: res.status, body: clamp(text.slice(0, HTTP_MAX_BYTES)) };
          }
          const chunks = [];
          let total = 0;
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > HTTP_MAX_BYTES) { await reader.cancel(); break; }
            chunks.push(value);
          }
          const buf = Buffer.concat(chunks.map(c => Buffer.from(c)));
          return { ok: true, status: res.status, body: clamp(buf.toString("utf8")) };
        } finally { clearTimeout(timer); }
      }
    }
  },

  "memory.search": {
    description: "Buscar en la memoria de largo plazo (sesiones anteriores).",
    schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    async run({ query }) {
      const rows = await ltmSearch(query, 5);
      return { ok: true, results: rows.map(r => ({ objective: r.objective, summary: r.summary, t: r.t })) };
    }
  },

  "artifact.save": {
    description: "Guardar un artefacto grande y devolver una referencia corta.",
    schema: {
      type: "object",
      properties: { label: { type: "string" }, content: { type: "string" } },
      required: ["label", "content"]
    },
    async run({ label, content }, ctx) {
      const ref = await saveArtifact(ctx?.sessionId || "nosession", label, content);
      return { ok: true, ...ref };
    }
  },

  "code.generate": {
    description: "Generar el contenido COMPLETO de un archivo de código. Devuelve string con el código.",
    schema: {
      type: "object",
      properties: {
        path: { type: "string" },
        language: { type: "string" },
        spec: { type: "string" }
      },
      required: ["path", "spec"]
    },
    async run({ path: rel, language, spec }) {
      const lang = language || (rel || "").split(".").pop() || "text";
      const prompt = `Eres un generador de código especialista.
Archivo destino: ${rel}
Lenguaje: ${lang}
Especificación: ${spec}

Devuelve SOLO el código final del archivo, SIN bloques de markdown, SIN explicaciones.
Código:`;
      let code;
      try {
        code = await ask(prompt, { temperature: 0.1 });
      } catch (e) {
        const why = e instanceof LLMError ? `LLM no disponible (${e.kind})` : e.message;
        throw new Error(`LLM falló generando ${rel}: ${why}`);
      }
      if (!code) throw new Error(`LLM devolvió vacío para ${rel}`);
      const cleaned = code
        .replace(/^```[a-zA-Z0-9_-]*\n?/, "")
        .replace(/\n?```\s*$/, "")
        .trim();
      if (!cleaned) throw new Error(`código vacío para ${rel}`);
      await ensureWorkdir();
      const full = await safeResolve(WORK_DIR, rel || "");
      await fs.mkdir(path.dirname(full), { recursive: true });
      await fs.writeFile(full, cleaned, "utf8");
      return { ok: true, path: rel, bytes: Buffer.byteLength(cleaned), preview: clamp(cleaned.slice(0, 400)) };
    }
  },

  "project.scaffold": {
    description: "Genera una estructura completa de proyecto: crea carpeta raíz y archivos con su contenido.",
    schema: {
      type: "object",
      properties: {
        root: { type: "string" },
        files: {
          type: "array",
          description: "Lista de {path, content} relativos a root"
        }
      },
      required: ["root", "files"]
    },
    async run({ root, files }) {
      await ensureWorkdir();
      const baseFull = await safeResolve(WORK_DIR, root || ".");
      await fs.mkdir(baseFull, { recursive: true });
      const written = [];
      for (const f of (files || [])) {
        const p = f.path || f.name;
        const c = f.content ?? "";
        if (!p) continue;
        let full;
        try { full = await safeResolve(baseFull, p); }
        catch { continue; }
        await fs.mkdir(path.dirname(full), { recursive: true });
        await fs.writeFile(full, String(c), "utf8");
        written.push({ path: path.join(root, p), bytes: Buffer.byteLength(String(c)) });
      }
      return { ok: true, root, written };
    }
  },

  "archive.zip": {
    description: "Empaqueta una carpeta del workspace en un ZIP (implementación nativa con zlib).",
    schema: {
      type: "object",
      properties: {
        source: { type: "string" },
        out: { type: "string" }
      },
      required: ["source", "out"]
    },
    async run({ source, out }) {
      await ensureWorkdir();
      const srcFull = await safeResolve(WORK_DIR, source);
      const outFull = await safeResolve(WORK_DIR, out);
      const stat = await fs.stat(srcFull);
      if (!stat.isDirectory()) throw new Error("source must be a directory");
      await fs.mkdir(path.dirname(outFull), { recursive: true });
      const result = await buildZip(srcFull, outFull);
      return { ok: true, out, ...result };
    }
  },

  "code.run": {
    description: "Ejecuta un archivo de código del workspace en un sandbox Docker efímero (--network none). Soporta node (.js/.mjs) y python (.py). Devuelve stdout, stderr y exit code.",
    schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Ruta relativa al archivo dentro del workspace" },
        runtime: { type: "string", description: "node | python (auto-detectado por extensión si se omite)" }
      },
      required: ["path"]
    },
    async run({ path: rel, runtime }) {
      await ensureWorkdir();
      const fileFull = await safeResolve(WORK_DIR, rel);
      const ext = path.extname(fileFull).toLowerCase();
      const rt = runtime || (ext === ".py" ? "python" : "node");
      const IMAGES = { node: "node:20-alpine", python: "python:3.12-alpine" };
      const BINS   = { node: "node",            python: "python3" };
      const image = IMAGES[rt];
      const bin   = BINS[rt];
      if (!image) throw new Error(`runtime no soportado: ${rt}. Usa node o python.`);

      // path dentro del contenedor (siempre forward-slash)
      const relPosix = rel.split(path.sep).join("/");
      const containerPath = `/workspace/${relPosix}`;
      // Montar WORK_DIR read-only. En Windows convertir a path tipo /host_mnt/...
      // docker Desktop en Windows acepta rutas Windows directamente como -v
      const hostMount = WORK_DIR.replace(/\\/g, "/");

      const dockerArgs = [
        "run", "--rm",
        "--network", "none",
        "--memory", "256m",
        "--cpus", "0.5",
        "--read-only",
        "-v", `${hostMount}:/workspace:ro`,
        image,
        bin, containerPath
      ];

      const out = await withTimeout(
        new Promise(resolve => {
          execFile("docker", dockerArgs, {
            windowsHide: true,
            maxBuffer: 1024 * 1024,
            shell: false,
            timeout: TOOL_TIMEOUT_MS
          }, (err, stdout, stderr) => {
            resolve({
              exit_code: err?.code ?? 0,
              stdout: clamp(stdout),
              stderr: clamp(stderr)
            });
          });
        }),
        TOOL_TIMEOUT_MS + 1000,
        "code.run"
      );
      const ok = out.exit_code === 0;
      return { ok, ...out };
    }
  },

  "test.run": {
    description: "Corre tests de un proyecto del workspace en sandbox Docker (--network none). node_modules no se montan — el código debe ser self-contained o usar Node built-ins. Soporta: 'node' (node --test *.test.js), 'python' (pytest archivo.py).",
    schema: {
      type: "object",
      properties: {
        dir: { type: "string", description: "Carpeta del proyecto (relativa al workspace)" },
        runtime: { type: "string", description: "node | python" },
        test_file: { type: "string", description: "Archivo de test específico (opcional)" }
      },
      required: ["dir", "runtime"]
    },
    async run({ dir, runtime, test_file }) {
      await ensureWorkdir();
      const dirFull = await safeResolve(WORK_DIR, dir);
      const stat = await fs.stat(dirFull).catch(() => null);
      if (!stat?.isDirectory()) throw new Error(`dir no existe o no es carpeta: ${dir}`);

      const rt = String(runtime).toLowerCase();
      const IMAGES = { node: "node:20-alpine", python: "python:3.12-alpine" };
      const image = IMAGES[rt];
      if (!image) throw new Error(`runtime no soportado: ${rt}`);

      const hostMount = WORK_DIR.replace(/\\/g, "/");
      const dirPosix = dir.split(path.sep).join("/");
      const containerDir = `/workspace/${dirPosix}`;

      let cmd;
      if (rt === "node") {
        const pattern = test_file ? `/workspace/${test_file.split(path.sep).join("/")}` : "*.test.js";
        cmd = ["sh", "-c", `cd ${containerDir} && node --test ${pattern} 2>&1`];
      } else {
        const pattern = test_file ? `/workspace/${test_file.split(path.sep).join("/")}` : containerDir;
        cmd = ["sh", "-c", `cd ${containerDir} && python3 -m pytest ${pattern} -v 2>&1 || true`];
      }

      const dockerArgs = [
        "run", "--rm",
        "--network", "none",
        "--memory", "256m",
        "--cpus", "0.5",
        "--read-only",
        "-v", `${hostMount}:/workspace:ro`,
        image,
        ...cmd
      ];

      const out = await withTimeout(
        new Promise(resolve => {
          execFile("docker", dockerArgs, {
            windowsHide: true,
            maxBuffer: 2 * 1024 * 1024,
            shell: false,
            timeout: TOOL_TIMEOUT_MS * 3
          }, (err, stdout, stderr) => {
            resolve({
              exit_code: err?.code ?? 0,
              output: clamp((stdout || "") + (stderr || ""))
            });
          });
        }),
        TOOL_TIMEOUT_MS * 3 + 1000,
        "test.run"
      );
      const ok = out.exit_code === 0;
      return { ok, ...out };
    }
  },

  "agent.finish": {
    description: "Señalar que el objetivo está completo. Pasa una respuesta final breve.",
    schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
    async run({ answer }) { return { ok: true, final: String(answer ?? "") }; }
  }
};

// Aliases comunes que los LLM inventan
const ALIASES = {
  "shell": "shell.exec",
  "exec": "shell.exec",
  "bash": "shell.exec",
  "cmd": "shell.exec",
  "http": "http.get",
  "get": "http.get",
  "fetch": "http.get",
  "fs": "fs.list",
  "ls": "fs.list",
  "dir": "fs.list",
  "read": "fs.read",
  "write": "fs.write",
  "save": "fs.write",
  "mkdir": "fs.mkdir",
  "fs.mkdir": "fs.mkdir",
  "shell.mkdir": "fs.mkdir",
  "createDirectory": "fs.mkdir",
  "create_dir": "fs.mkdir",
  "fs.create": "fs.write",
  "search": "memory.search",
  "recall": "memory.search",
  "finish": "agent.finish",
  "done": "agent.finish",
  "end": "agent.finish",
  "code": "code.generate",
  "generate": "code.generate",
  "gen": "code.generate",
  "scaffold": "project.scaffold",
  "project": "project.scaffold",
  "zip": "archive.zip",
  "archive": "archive.zip",
  "compress": "archive.zip",
  "run": "code.run",
  "execute": "code.run",
  "run_code": "code.run",
  "test": "test.run",
  "run_tests": "test.run",
  "pytest": "test.run",
  "npm_test": "test.run"
};

function resolveToolName(name) {
  if (!name) return null;
  const n = String(name).trim();
  if (tools[n]) return n;
  if (ALIASES[n]) return ALIASES[n];
  const byPrefix = Object.keys(tools).find(k => k.startsWith(n + "."));
  if (byPrefix) return byPrefix;
  return null;
}

function unwrapValue(v) {
  if (v == null) return v;
  if (typeof v === "object" && !Array.isArray(v)) {
    if ("value" in v && typeof v.value !== "object") return v.value;
    if ("default" in v && typeof v.default !== "object") return v.default;
  }
  return v;
}

function normalizeArgs(args, schema) {
  if (args == null) return {};
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { return { _raw: args }; }
  }
  if (typeof args !== "object") return {};
  const props = (schema && schema.properties) || {};
  const out = {};
  for (const [k, v] of Object.entries(args)) out[k] = unwrapValue(v);
  for (const [k, p] of Object.entries(props)) {
    if (out[k] == null) continue;
    if (p.type === "string" && typeof out[k] !== "string") out[k] = String(out[k]);
    if (p.type === "number" && typeof out[k] !== "number") {
      const n = Number(out[k]);
      if (!Number.isNaN(n)) out[k] = n;
    }
  }
  return out;
}

export function listTools() {
  return Object.entries(tools).map(([name, t]) => ({
    name, description: t.description, schema: t.schema
  }));
}

export function toolsPromptCatalog() {
  return listTools().map(t => {
    const params = Object.entries(t.schema.properties || {})
      .map(([k, v]) => `${k}: ${v.type}`).join(", ");
    return `- ${t.name}(${params}) — ${t.description}`;
  }).join("\n");
}

export async function runTool(name, args, ctx = {}) {
  const resolved = resolveToolName(name);
  if (!resolved) {
    return {
      ok: false,
      error: `unknown tool: "${name}". Use one of: ${Object.keys(tools).join(", ")}`
    };
  }
  const tool = tools[resolved];
  const cleanArgs = normalizeArgs(args, tool.schema);
  const timeout = SLOW_TOOLS.has(resolved) ? LLM_TOOL_TIMEOUT_MS : TOOL_TIMEOUT_MS;
  try {
    validateArgs(tool.schema, cleanArgs);
    const out = await withTimeout(tool.run(cleanArgs, ctx), timeout, resolved);
    return { ...out, _tool: resolved };
  } catch (err) {
    console.error(`[tool.${resolved}] ${err.message}`);
    return { ok: false, error: err.message || String(err), _tool: resolved };
  }
}

function validateArgs(schema, args) {
  if (!schema || schema.type !== "object") return;
  const props = schema.properties || {};
  const required = schema.required || [];
  for (const r of required) {
    if (args == null || args[r] === undefined) throw new Error(`missing arg: ${r}`);
  }
  for (const [k, v] of Object.entries(args || {})) {
    const p = props[k];
    if (!p) continue;
    if (p.type === "string" && typeof v !== "string") throw new Error(`arg ${k} must be string`);
    if (p.type === "number" && typeof v !== "number") throw new Error(`arg ${k} must be number`);
  }
}
