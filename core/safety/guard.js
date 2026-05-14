// core/safety/guard.js — Allowlist, permisos, stop signal, path-safety y SSRF-guard.
// Endurecido en T1: shell usa execFile (sin shell), path traversal con realpath,
// SSRF bloquea IPs internas/metadata.
import path from "node:path";
import { promises as fs } from "node:fs";
import net from "node:net";
import dns from "node:dns/promises";

// Allowlist MUY conservadora. No incluimos binarios que interpretan código arbitrario
// (node, python, powershell, bash, sh, perl, ruby, deno, bun) ni que hacen red
// (curl, wget) — para eso existen herramientas tipadas (code.generate, http.get).
// Si el usuario quiere extenderla, puede via APEX_ALLOWED_SHELL, bajo su riesgo.
const DEFAULT_ALLOWLIST =
  "echo,ls,dir,cat,type,pwd,whoami,date,hostname," +
  "mkdir,cp,mv,head,tail,grep,wc,test,find,where,which," +
  "zip,tar,unzip,gzip,7z";

const ALLOWED_SHELL = (process.env.APEX_ALLOWED_SHELL || DEFAULT_ALLOWLIST)
  .split(",").map(s => s.trim()).filter(Boolean);

// Metacaracteres de shell: si aparecen en el string literal, rechazamos antes de
// intentar tokenizar. Esto cubre concatenación (`&&`, `||`), pipes (`|`), redirs (`>`, `<`),
// subshells (`$( )`, backticks) y expansiones (`!`, `*`, `?`) que podrían habilitar bypass.
const SHELL_METACHARS = /[&|;`$<>(){}\n\r*?!\\]/;

const DANGEROUS_PATTERNS = [
  /\brm\s+-rf\b/i,
  /\bformat\s+[a-z]:/i,
  /\bdel\s+\/[sqf]/i,
  /\bshutdown\b/i,
  /\breboot\b/i,
  /:\(\)\{.*\|.*&\};:/i,
  />\s*\/dev\/sd[a-z]/i,
  /\bmkfs\./i,
  /\bdd\s+if=.*of=\/dev\//i
];

export const Stop = {
  flags: new Map(),
  request(sessionId, reason = "user") {
    this.flags.set(sessionId, { at: Date.now(), reason });
  },
  clear(sessionId) { this.flags.delete(sessionId); },
  isRequested(sessionId) { return this.flags.has(sessionId); },
  state(sessionId) { return this.flags.get(sessionId) || null; }
};

// Tokenizador simple: respeta comillas dobles/simples. No expande nada.
// Si encuentra metacaracter fuera de quotes, falla.
function tokenize(cmd) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      if (c === quote) { quote = null; continue; }
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === " " || c === "\t") {
      if (cur) { tokens.push(cur); cur = ""; }
      continue;
    }
    if (SHELL_METACHARS.test(c)) {
      const e = new Error(`blocked: shell metacharacter "${c}" not allowed`);
      e.code = "SHELL_METACHAR";
      throw e;
    }
    cur += c;
  }
  if (quote) throw new Error("blocked: unbalanced quote");
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Parsea y valida un comando de shell. No lo ejecuta.
 * @returns {{ok:true, bin:string, args:string[]} | {ok:false, reason:string}}
 */
export function parseShellCommand(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw) return { ok: false, reason: "empty command" };
  for (const re of DANGEROUS_PATTERNS) {
    if (re.test(raw)) return { ok: false, reason: "blocked: dangerous pattern" };
  }
  if (SHELL_METACHARS.test(raw)) {
    return { ok: false, reason: "blocked: shell metacharacters not allowed (use a typed tool)" };
  }
  let tokens;
  try { tokens = tokenize(raw); }
  catch (e) { return { ok: false, reason: e.message }; }
  if (!tokens.length) return { ok: false, reason: "empty command" };
  const first = tokens[0];
  const name = first.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i, "");
  if (!ALLOWED_SHELL.includes(name)) {
    return { ok: false, reason: `blocked: "${name}" not in allowlist` };
  }
  return { ok: true, bin: first, args: tokens.slice(1) };
}

// Compat: API vieja usada por react_loop.js u otros callers. Ahora delega.
export function shellCommandAllowed(cmd) {
  const r = parseShellCommand(cmd);
  return r.ok ? { ok: true } : { ok: false, reason: r.reason };
}

/**
 * Resuelve `rel` bajo `base` y garantiza que el resultado no escapa del base,
 * incluso a través de symlinks. Si el target no existe todavía, resolvemos el
 * ancestro más cercano que sí exista con realpath (para bloquear symlinks que
 * apunten fuera) y validamos ese prefijo.
 */
export async function safeResolve(base, rel) {
  const baseAbs = path.resolve(base);
  const target = path.resolve(baseAbs, rel || "");
  let baseReal;
  try { baseReal = await fs.realpath(baseAbs); }
  catch { baseReal = baseAbs; }
  const sep = path.sep;
  const baseWithSep = baseReal.endsWith(sep) ? baseReal : baseReal + sep;

  // Buscar ancestro existente para expandir symlinks intermedios.
  let probe = target;
  const segments = [];
  while (true) {
    try {
      const real = await fs.realpath(probe);
      const reconstructed = segments.length
        ? path.join(real, ...segments.reverse())
        : real;
      if (reconstructed !== baseReal && !reconstructed.startsWith(baseWithSep)) {
        throw new Error("path traversal denied");
      }
      return reconstructed;
    } catch (err) {
      if (err.message === "path traversal denied") throw err;
      const parent = path.dirname(probe);
      if (parent === probe) {
        // llegamos a la raíz sin resolver — validar contra target literal
        if (target !== baseReal && !target.startsWith(baseWithSep)) {
          throw new Error("path traversal denied");
        }
        return target;
      }
      segments.push(path.basename(probe));
      probe = parent;
    }
  }
}

// Legacy síncrono (solo string-prefix, conservado por compatibilidad).
// Preferir safeResolve para chequeos reales.
export function pathIsSafe(targetPath, baseDir) {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, targetPath);
  const withSep = base.endsWith(path.sep) ? base : base + path.sep;
  return resolved === base || resolved.startsWith(withSep);
}

export function requireConfirmation(action) {
  const sensitive = ["fs.write", "fs.delete", "shell.exec", "http.post", "http.put", "http.delete"];
  return sensitive.includes(action);
}

// ---------- SSRF guard --------------------------------------------------------

// Bloquea IPs peligrosas: loopback, link-local, privadas, broadcast, metadata de cloud.
function ipIsBlocked(ip) {
  if (!ip) return true;
  // IPv4
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    if (a === 0) return true;                           // 0.0.0.0/8
    if (a === 10) return true;                          // 10/8
    if (a === 127) return true;                         // loopback
    if (a === 169 && b === 254) return true;            // link-local + metadata (AWS/GCP/Azure: 169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16/12
    if (a === 192 && b === 168) return true;            // 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true;  // CGNAT 100.64/10
    if (a >= 224) return true;                          // multicast/reserved
    return false;
  }
  // IPv6
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    if (low === "::1" || low === "::") return true;
    if (low.startsWith("fe80")) return true;            // link-local
    if (low.startsWith("fc") || low.startsWith("fd")) return true; // ULA
    if (low.startsWith("ff")) return true;              // multicast
    // IPv4-mapped: ::ffff:a.b.c.d
    const m = low.match(/^::ffff:([0-9.]+)$/);
    if (m) return ipIsBlocked(m[1]);
    return false;
  }
  return true; // no es IP válida
}

/**
 * Verifica que la URL sea segura para egress: http(s), host público, puerto normal.
 * Resuelve DNS y valida TODAS las IPs devueltas.
 * @returns {Promise<{ok:true, url:URL, ip:string} | {ok:false, reason:string}>}
 */
export async function ssrfGuard(urlStr) {
  let u;
  try { u = new URL(urlStr); }
  catch { return { ok: false, reason: "invalid url" }; }
  if (!/^https?:$/.test(u.protocol)) {
    return { ok: false, reason: `blocked: protocol ${u.protocol}` };
  }
  // Puertos raros (SSH, SMTP, Redis, etc) bloqueados
  const port = u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80);
  const BLOCKED_PORTS = new Set([22, 23, 25, 110, 135, 139, 445, 587, 3306, 5432, 6379, 9200, 11211, 27017]);
  if (BLOCKED_PORTS.has(port)) return { ok: false, reason: `blocked: port ${port}` };

  const host = u.hostname;
  // Si es literal IP, validar directo
  if (net.isIP(host)) {
    if (ipIsBlocked(host)) return { ok: false, reason: `blocked: ip ${host}` };
    return { ok: true, url: u, ip: host };
  }
  // Resolver DNS y validar TODAS las IPs (A y AAAA)
  let addrs = [];
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); }
  catch (e) { return { ok: false, reason: `dns lookup failed: ${e.message}` }; }
  if (!addrs.length) return { ok: false, reason: "dns returned no addresses" };
  for (const a of addrs) {
    if (ipIsBlocked(a.address)) return { ok: false, reason: `blocked: resolved to ${a.address}` };
  }
  return { ok: true, url: u, ip: addrs[0].address };
}
