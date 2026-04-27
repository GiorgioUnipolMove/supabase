import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

import { downloadGcsFile, listGcsFiles } from "./gcs.ts";
import { extractRowsFromCsv, type ParsedRow } from "./csv.ts";

const sbUrl = Deno.env.get("SB_URL")!;
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY")!;
const gcsBucket = Deno.env.get("GCS_BUCKET")!;
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON")!;
const supabase = createClient(sbUrl, sbServiceRoleKey);

const JOB_TABLE = "frodi_backfill_jobs";
const TARGET_TABLE = "frodi_estrazioni";
const BATCH_SIZE = 500;

type SourceFilter = "web" | "app" | "daily" | "all";

interface FileEntry {
  name: string;
  canale: "web" | "app" | "daily";
  extraction_date: string;
}

interface BackfillJob {
  id: string;
  status: "running" | "completed" | "error";
  files: FileEntry[];
  total_files: number;
  current_index: number;
  total_rows_parsed: number;
  total_rows_upserted: number;
  days_window: number;
  source_filter: SourceFilter;
  last_file: string | null;
  last_error: string | null;
}

serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const action = body.action || "start";

  try {
    if (action === "status") return await handleStatus(body.job_id);
    if (action === "continue") return await handleContinue(body.job_id);
    return await handleStart(body.days, body.source);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.error("❌ Errore backfill:", msg);
    return jsonResponse({ status: "error", message: msg }, 500);
  }
});

// ============================================
// Start
// ============================================
async function handleStart(
  daysRaw: unknown,
  sourceRaw: unknown,
): Promise<Response> {
  const days = typeof daysRaw === "number" && daysRaw > 0 ? daysRaw : 30;
  const source = (typeof sourceRaw === "string"
    ? sourceRaw
    : "all") as SourceFilter;
  if (!["web", "app", "daily", "all"].includes(source)) {
    throw new Error(`source non valido: ${source}`);
  }

  console.log(`🚀 START backfill: days=${days}, source=${source}`);
  const allItems = await listGcsFiles(gcsBucket, gcsKeyJson);
  const files = filterFiles(allItems, source, days);
  console.log(`✓ File candidati: ${files.length}`);

  if (files.length === 0) {
    const { data: inserted, error } = await supabase
      .from(JOB_TABLE)
      .insert({
        status: "completed",
        files: [],
        total_files: 0,
        days_window: days,
        source_filter: source,
      })
      .select("id")
      .single();
    if (error) throw error;
    return jsonResponse({
      status: "success",
      job_id: inserted.id,
      phase: "done",
      total_files: 0,
      next_action: "done",
      message: "Nessun file da processare nella finestra richiesta",
    });
  }

  const { data: inserted, error } = await supabase
    .from(JOB_TABLE)
    .insert({
      status: "running",
      files,
      total_files: files.length,
      current_index: 0,
      days_window: days,
      source_filter: source,
    })
    .select("id")
    .single();
  if (error) throw error;

  return jsonResponse({
    status: "success",
    job_id: inserted.id,
    phase: "processing",
    total_files: files.length,
    current_index: 0,
    next_action: "continue",
  });
}

// ============================================
// Continue (1 file per invocazione)
// ============================================
async function handleContinue(jobId: string | undefined): Promise<Response> {
  if (!jobId) throw new Error("job_id richiesto per action=continue");

  const job = await loadJob(jobId);
  if (job.status === "completed") {
    return jsonResponse({
      status: "success",
      job_id: jobId,
      phase: "done",
      next_action: "done",
      total_rows_parsed: job.total_rows_parsed,
      total_rows_upserted: job.total_rows_upserted,
    });
  }
  if (job.status === "error") {
    return jsonResponse({
      status: "error",
      job_id: jobId,
      message: job.last_error || "Job in errore",
    }, 500);
  }

  if (job.current_index >= job.total_files) {
    await markJobCompleted(jobId);
    return jsonResponse({
      status: "success",
      job_id: jobId,
      phase: "done",
      next_action: "done",
      total_rows_parsed: job.total_rows_parsed,
      total_rows_upserted: job.total_rows_upserted,
    });
  }

  const file = job.files[job.current_index];
  console.log(
    `▶ [${job.current_index + 1}/${job.total_files}] ${file.name} (${file.canale}, ${file.extraction_date})`,
  );

  let parsedCount = 0;
  let upsertedCount = 0;
  try {
    const csv = await downloadGcsFile(gcsBucket, file.name, gcsKeyJson);
    const rows = extractRowsFromCsv(csv);
    parsedCount = rows.length;
    upsertedCount = await upsertRows(rows, file);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    await supabase
      .from(JOB_TABLE)
      .update({
        status: "error",
        last_file: file.name,
        last_error: msg,
        updated_at: new Date().toISOString(),
      })
      .eq("id", jobId);
    throw error;
  }

  const newIndex = job.current_index + 1;
  const allDone = newIndex >= job.total_files;
  await supabase
    .from(JOB_TABLE)
    .update({
      current_index: newIndex,
      total_rows_parsed: job.total_rows_parsed + parsedCount,
      total_rows_upserted: job.total_rows_upserted + upsertedCount,
      last_file: file.name,
      status: allDone ? "completed" : "running",
      updated_at: new Date().toISOString(),
    })
    .eq("id", jobId);

  return jsonResponse({
    status: "success",
    job_id: jobId,
    phase: allDone ? "done" : "processing",
    current_index: newIndex,
    total_files: job.total_files,
    next_action: allDone ? "done" : "continue",
    last_file: file.name,
    parsed_in_step: parsedCount,
    upserted_in_step: upsertedCount,
  });
}

// ============================================
// Status
// ============================================
async function handleStatus(jobId: string | undefined): Promise<Response> {
  if (!jobId) throw new Error("job_id richiesto per action=status");
  const job = await loadJob(jobId);
  return jsonResponse({
    status: "success",
    job: {
      id: job.id,
      status: job.status,
      phase: job.status === "completed" ? "done" : "processing",
      total_files: job.total_files,
      current_index: job.current_index,
      total_rows_parsed: job.total_rows_parsed,
      total_rows_upserted: job.total_rows_upserted,
      last_file: job.last_file,
      last_error: job.last_error,
      source_filter: job.source_filter,
      days_window: job.days_window,
    },
  });
}

// ============================================
// Helpers
// ============================================
function filterFiles(
  items: { name: string; updated: string }[],
  source: SourceFilter,
  days: number,
): FileEntry[] {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const out: FileEntry[] = [];
  for (const it of items) {
    const name = it.name;
    if (!name.toLowerCase().endsWith(".csv")) continue;
    if (name.startsWith("output_")) continue;
    if (name.startsWith("lookup_")) continue;
    if (name.toUpperCase().includes("STORICO")) continue;
    if (new Date(it.updated).getTime() < cutoff) continue;

    let canale: FileEntry["canale"];
    if (name.startsWith("input_7days_web_")) canale = "web";
    else if (name.startsWith("input_7days_app_")) canale = "app";
    else if (name.startsWith("input_")) canale = "daily";
    else continue;

    if (source !== "all" && source !== canale) continue;
    out.push({
      name,
      canale,
      extraction_date: extractionDateFromFilename(name, it.updated),
    });
  }
  return out.sort((a, b) => a.extraction_date.localeCompare(b.extraction_date));
}

function extractionDateFromFilename(name: string, updated: string): string {
  const range = name.match(/(\d{8})-(\d{8})/);
  if (range) {
    const end = range[2];
    return `${end.substring(0, 4)}-${end.substring(4, 6)}-${end.substring(6, 8)}`;
  }
  const single = name.match(/(\d{8})(?!-)/);
  if (single) {
    const d = single[1];
    return `${d.substring(0, 4)}-${d.substring(4, 6)}-${d.substring(6, 8)}`;
  }
  return new Date(updated).toISOString().split("T")[0];
}

async function loadJob(jobId: string): Promise<BackfillJob> {
  const { data, error } = await supabase
    .from(JOB_TABLE)
    .select("*")
    .eq("id", jobId)
    .single();
  if (error || !data) {
    throw new Error(`Job non trovato: ${jobId}`);
  }
  return data as BackfillJob;
}

async function markJobCompleted(jobId: string): Promise<void> {
  await supabase
    .from(JOB_TABLE)
    .update({ status: "completed", updated_at: new Date().toISOString() })
    .eq("id", jobId);
}

async function upsertRows(
  rows: ParsedRow[],
  file: FileEntry,
): Promise<number> {
  if (rows.length === 0) return 0;
  let sent = 0;
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const slice = rows.slice(i, i + BATCH_SIZE).map((r) => ({
      marketing_id: r.marketingId,
      contratto: r.contratto.toUpperCase(),
      cf: r.cf?.trim() || null,
      canale: file.canale,
      geo_countries: r.countries || null,
      geo_states: r.states || null,
      geo_cities: r.cities || null,
      extraction_date: file.extraction_date,
      source_file: file.name,
    }));
    const { error } = await supabase
      .from(TARGET_TABLE)
      .upsert(slice, {
        onConflict: "marketing_id,contratto,canale,extraction_date",
        ignoreDuplicates: true,
      });
    if (error) {
      console.warn(
        `⚠️ upsert batch ${i}/${rows.length}: ${error.message}`,
      );
      continue;
    }
    sent += slice.length;
  }
  return sent;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
