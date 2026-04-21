#!/usr/bin/env node

const DEFAULT_URL =
  "http://127.0.0.1:54321/functions/v1/elabora_frodi_lookup";
const DEFAULT_POLL_MS = 1000;
const DEFAULT_MAX_STEPS = 1000;
const DEFAULT_ENV_FILE = ".env.frodi-lookup.local";

function stripWrappingQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function loadEnvFile(filePath) {
  try {
    const raw = requireNodeFs().readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const equalIndex = trimmed.indexOf("=");
      if (equalIndex <= 0) continue;
      const key = trimmed.slice(0, equalIndex).trim();
      const value = stripWrappingQuotes(trimmed.slice(equalIndex + 1).trim());
      if (key && process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function requireNodeFs() {
  return globalThis.process.getBuiltinModule
    ? globalThis.process.getBuiltinModule("node:fs")
    : Function("return require")()("node:fs");
}

function parseArgs(argv) {
  const args = {
    action: "auto",
    envFile: DEFAULT_ENV_FILE,
    url: "",
    key: "",
    skipEmail: false,
    pollMs: DEFAULT_POLL_MS,
    maxSteps: DEFAULT_MAX_STEPS,
    jobId: "",
    noAuth: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const next = argv[i + 1];

    if (!token.startsWith("--") && i === 0) {
      args.action = token;
      continue;
    }

    switch (token) {
      case "--env-file":
        args.envFile = next;
        i++;
        break;
      case "--url":
        args.url = next;
        i++;
        break;
      case "--key":
        args.key = next;
        i++;
        break;
      case "--job-id":
        args.jobId = next;
        i++;
        break;
      case "--skip-email":
        args.skipEmail = true;
        break;
      case "--send-email":
        args.skipEmail = false;
        break;
      case "--poll-ms":
        args.pollMs = Number(next);
        i++;
        break;
      case "--max-steps":
        args.maxSteps = Number(next);
        i++;
        break;
      case "--no-auth":
        args.noAuth = true;
        break;
      case "--help":
      case "-h":
        printHelp(0);
        break;
      default:
        throw new Error(`Argomento non riconosciuto: ${token}`);
    }
  }

  loadEnvFile(args.envFile);
  if (!args.url) {
    args.url = process.env.FRODI_LOOKUP_URL || DEFAULT_URL;
  }
  if (!args.key) {
    args.key = process.env.FRODI_LOOKUP_KEY ||
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_ANON_KEY || "";
  }

  if (!["auto", "start", "continue", "status"].includes(args.action)) {
    throw new Error(`Azione non supportata: ${args.action}`);
  }
  if (!args.noAuth && !args.key) {
    throw new Error(
      "Manca la chiave di accesso. Imposta FRODI_LOOKUP_KEY in .env.frodi-lookup.local oppure passa --key.",
    );
  }
  if (!Number.isInteger(args.pollMs) || args.pollMs < 0) {
    throw new Error("--poll-ms deve essere un intero >= 0");
  }
  if (!Number.isInteger(args.maxSteps) || args.maxSteps < 1) {
    throw new Error("--max-steps deve essere un intero >= 1");
  }
  if (["continue", "status"].includes(args.action) && !args.jobId) {
    throw new Error(`--job-id è obbligatorio per action=${args.action}`);
  }

  return args;
}

function printHelp(exitCode = 0) {
  console.log(`
Uso:
  node scripts/run-elabora-frodi-lookup.mjs [auto|start|continue|status] [opzioni]

Opzioni:
  --env-file <path>           Default: .env.frodi-lookup.local
  --url <url>                 Endpoint funzione
  --key <token>               Bearer token per la funzione
  --no-auth                   Non invia header Authorization/apikey
  --job-id <uuid>             Richiesto per continue/status
  --skip-email                Non invia la mail finale
  --send-email                Default
  --poll-ms <ms>              Default: 1000
  --max-steps <n>             Default: 1000

Env supportate:
  FRODI_LOOKUP_URL
  FRODI_LOOKUP_KEY
  SUPABASE_SERVICE_ROLE_KEY
  SUPABASE_ANON_KEY
`);
  process.exit(exitCode);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildHeaders(args) {
  const headers = { "content-type": "application/json" };
  if (!args.noAuth && args.key) {
    headers.authorization = `Bearer ${args.key}`;
    headers.apikey = args.key;
  }
  return headers;
}

async function invoke(args, payload) {
  const response = await fetch(args.url, {
    method: "POST",
    headers: buildHeaders(args),
    body: JSON.stringify(payload),
  });
  const rawText = await response.text();
  let json;
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch (_error) {
    json = { raw: rawText };
  }
  return {
    ok: response.ok,
    statusCode: response.status,
    body: json,
  };
}

function describe(result) {
  const body = result.body || {};
  const parts = [
    `HTTP ${result.statusCode}`,
    `status=${body.status ?? body.job?.status ?? "n/a"}`,
  ];
  if (body.job_id) parts.push(`job_id=${body.job_id}`);
  if (body.phase) parts.push(`phase=${body.phase}`);
  if (body.job?.phase) parts.push(`phase=${body.job.phase}`);
  if (body.current_chunk !== undefined) parts.push(`current_chunk=${body.current_chunk}`);
  if (body.job?.current_chunk !== undefined) {
    parts.push(`current_chunk=${body.job.current_chunk}`);
  }
  if (body.next_action) parts.push(`next_action=${body.next_action}`);
  if (body.message) parts.push(`message="${body.message}"`);
  return parts.join(" | ");
}

async function runSingleAction(args) {
  const payload = { action: args.action };
  if (args.action === "start") {
    payload.skip_email = args.skipEmail;
  }
  if (args.action === "continue" || args.action === "status") {
    payload.job_id = args.jobId;
  }

  const result = await invoke(args, payload);
  console.log(describe(result));
  console.log(JSON.stringify(result.body, null, 2));
  if (!result.ok || result.body?.status === "error") process.exit(1);
}

async function runAuto(args) {
  let jobId = args.jobId;
  let nextAction = "continue";
  let step = 0;

  if (!jobId) {
    const result = await invoke(args, {
      action: "start",
      skip_email: args.skipEmail,
    });
    console.log(describe(result));
    console.log(JSON.stringify(result.body, null, 2));
    if (!result.ok || result.body?.status === "error") process.exit(1);
    jobId = result.body?.job_id;
    if (!jobId) throw new Error("La risposta di start non contiene job_id");
    nextAction = result.body?.next_action;
    step = 1;
  } else {
    console.log(`Resume job lookup esistente: ${jobId}`);
  }

  while (nextAction === "continue") {
    if (step >= args.maxSteps) {
      throw new Error(`Raggiunto max-steps=${args.maxSteps} senza completare`);
    }
    if (args.pollMs > 0) await sleep(args.pollMs);

    const result = await invoke(args, { action: "continue", job_id: jobId });
    step++;
    console.log(describe(result));
    console.log(JSON.stringify(result.body, null, 2));
    if (!result.ok || result.body?.status === "error") process.exit(1);
    nextAction = result.body?.next_action;
  }

  const statusResult = await invoke(args, { action: "status", job_id: jobId });
  console.log(describe(statusResult));
  console.log(JSON.stringify(statusResult.body, null, 2));
  if (!statusResult.ok || statusResult.body?.job?.status !== "completed") {
    process.exit(1);
  }
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.action === "auto") {
      await runAuto(args);
      return;
    }
    await runSingleAction(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    printHelp(1);
  }
}

await main();
