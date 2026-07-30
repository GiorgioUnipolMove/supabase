import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { unzipSync, zipSync } from "https://esm.sh/fflate@0.8.1";

import {
  scaricaFileBinario,
  trovaFileLookup,
  trovaFileStorico,
} from "./gcs.ts";
import { parseCSVLine } from "./csv.ts";
import { salvaInSupabaseStorage, salvaLogDB } from "./supabase.ts";
import { inviaEmailLookup } from "./email.ts";
import { type DataSource, findColumnIndexes } from "./csv-harmonizer.ts";

const sbUrl = Deno.env.get("SB_URL")!;
const sbServiceRoleKey = Deno.env.get("SB_SERVICE_ROLE_KEY")!;
const gcsBucket = Deno.env.get("GCS_BUCKET")!;
const gcsKeyJson = Deno.env.get("GCS_KEY_JSON")!;
const resendApiKey = Deno.env.get("RESEND_API_KEY")!;
const emailSender = Deno.env.get("EMAIL_SENDER")!;
const emailRecipients = Deno.env.get("EMAIL_RECIPIENTS")!.split(",").map((
  e,
) => e.trim()).filter((e) => e);
const supabase = createClient(sbUrl, sbServiceRoleKey);

const CHUNK_SIZE = 2500;
const BATCH_SIZE = 500;
const TEMP_TABLE_NAME = "storico_temp";
const JOB_TABLE_NAME = "frodi_lookup_jobs";
const JOB_CHUNKS_TABLE_NAME = "frodi_lookup_job_chunks";
const STAGING_STATE_TABLE_NAME = "frodi_staging_state";
const STAGING_SCOPE = "historical_web_app";
const OUTPUT_HEADER = "Device ID,Contratto,Countries,States,Cities,Canale";

interface HistoricalInputFile {
  tipo: "csv" | "zip";
  file: string;
  updated: string | null;
  size: number | null;
  generation: string | null;
  etag: string | null;
}

interface StagingState {
  scope: string;
  status: "empty" | "importing" | "ready" | "invalid";
  web_fingerprint: string | null;
  app_fingerprint: string | null;
  web_gcs_file: string | null;
  app_gcs_file: string | null;
  web_storage_file: string | null;
  app_storage_file: string | null;
  web_total_rows: number | null;
  app_total_rows: number | null;
}

interface LookupJob {
  id: string;
  status: "running" | "completed" | "error";
  phase: "web" | "app" | "query" | "done";
  lookup_file: string;
  lookup_map_file: string;
  device_ids: string[];
  web_file: string;
  app_file: string;
  web_total_rows: number | null;
  app_total_rows: number | null;
  web_header_line: string | null;
  app_header_line: string | null;
  current_chunk: number;
  skip_email: boolean;
  last_error: string | null;
}

serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const {
    action = "start",
    job_id,
    skip_email = false,
    skip_import,
    deviceIds: directDeviceIds,
    input_file_hint,
  } = body;

  if (skip_import) {
    const deviceIds: string[] = directDeviceIds || [];

    if (deviceIds.length === 0) {
      return new Response(
        JSON.stringify({ status: "error", message: "deviceIds richiesti" }),
        { status: 400 },
      );
    }

    try {
      await runLookupQuery(
        deviceIds,
        new Map<string, string>(),
        skip_email || false,
        input_file_hint,
      );
      return new Response(
        JSON.stringify({
          status: "success",
          message: `Lookup completato per ${deviceIds.length} Device ID`,
        }),
        { status: 200 },
      );
    } catch (error) {
      return new Response(
        JSON.stringify({
          status: "error",
          message: error instanceof Error ? error.message : String(error),
        }),
        { status: 500 },
      );
    }
  }

  if (action === "status") {
    return await handleJobStatus(job_id);
  }

  if (action === "continue") {
    return await handleContinueJob(job_id);
  }

  return await handleStartJob(skip_email || false);
});

async function handleStartJob(skipEmail: boolean) {
  console.log("🚀 INIZIO LOOKUP CONTRATTI PER DEVICE ID (job mode)");
  if (skipEmail) console.log("ℹ️ Modalità TEST: Email disabilitata");

  try {
    console.log("\n[1/5] Ricerca e preparazione file lookup...");
    const lookupFile = await findOrPrepareLookupFile();
    const lookupPayload = await loadLookupPayload(lookupFile);
    if (lookupPayload.deviceIds.length === 0) {
      throw new Error("Nessun Device ID trovato nel file lookup");
    }
    console.log(`✓ File lookup pronto: ${lookupFile}`);
    console.log(`✓ Device ID univoci: ${lookupPayload.deviceIds.length}`);

    console.log("\n[2/5] Ricerca ultimo file Web su GCS...");
    const webInput = await trovaFileStorico(gcsBucket, gcsKeyJson, "web");
    const webFingerprint = buildHistoricalFingerprint(webInput);
    console.log(`✓ File Web trovato: ${webInput.file}`);

    console.log("\n[3/5] Ricerca ultimo file App su GCS...");
    const appInput = await trovaFileStorico(gcsBucket, gcsKeyJson, "mobile_app");
    const appFingerprint = buildHistoricalFingerprint(appInput);
    console.log(`✓ File App trovato: ${appInput.file}`);

    const stagingState = await getStagingState();
    const canReuseStaging = !!stagingState &&
      stagingState.status === "ready" &&
      stagingState.web_fingerprint === webFingerprint &&
      stagingState.app_fingerprint === appFingerprint;

    if (canReuseStaging) {
      console.log("♻️ Staging storico già allineato, lookup salta il reimport.");

      const lookupMapFile = await saveLookupMapFile(lookupPayload.deviceCanaleMap);
      const { data: createdJob, error: createJobError } = await supabase
        .from(JOB_TABLE_NAME)
        .insert({
          status: "running",
          phase: "query",
          lookup_file: lookupFile,
          lookup_map_file: lookupMapFile,
          device_ids: lookupPayload.deviceIds,
          web_file: webInput.file,
          app_file: appInput.file,
          web_total_rows: stagingState.web_total_rows,
          app_total_rows: stagingState.app_total_rows,
          web_header_line: null,
          app_header_line: null,
          current_chunk: 0,
          skip_email: skipEmail,
        })
        .select("*")
        .single();

      if (createJobError || !createdJob) {
        throw new Error(`Creazione job fallita: ${createJobError?.message}`);
      }

      const stepResult = await processJobChunk(createdJob as LookupJob);
      return new Response(
        JSON.stringify({
          status: stepResult.status,
          job_id: createdJob.id,
          phase: stepResult.phase,
          current_chunk: stepResult.currentChunk,
          next_action: stepResult.nextAction,
          chunk_size: CHUNK_SIZE,
          device_ids: lookupPayload.deviceIds.length,
          reused_staging: true,
          message: stepResult.message,
        }),
        { status: 202 },
      );
    }

    console.log("\n[4/5] Preparazione file aggiornati in Supabase Storage...");
    const webFile = await prepareStorageFile(webInput);
    const appFile = await prepareStorageFile(appInput);
    console.log(`✓ File Web pronto: ${webFile}`);
    console.log(`✓ File App pronto: ${appFile}`);

    console.log("\n[5/5] Pulizia tabella staging...");
    const { error: truncateError } = await supabase.rpc(
      "truncate_staging_tables",
    );
    if (truncateError) {
      throw new Error(
        `Impossibile pulire le tabelle staging: ${truncateError.message}`,
      );
    }

    console.log("\n[5/5] Creazione job...");
    const lookupMapFile = await saveLookupMapFile(lookupPayload.deviceCanaleMap);
    const { data: createdJob, error: createJobError } = await supabase
      .from(JOB_TABLE_NAME)
      .insert({
        status: "running",
        phase: "web",
        lookup_file: lookupFile,
        lookup_map_file: lookupMapFile,
        device_ids: lookupPayload.deviceIds,
        web_file: webFile,
        app_file: appFile,
        web_total_rows: null,
        app_total_rows: null,
        web_header_line: null,
        app_header_line: null,
        current_chunk: 0,
        skip_email: skipEmail,
      })
      .select("*")
      .single();

    if (createJobError || !createdJob) {
      throw new Error(`Creazione job fallita: ${createJobError?.message}`);
    }

    await upsertStagingState({
      scope: STAGING_SCOPE,
      status: "importing",
      web_fingerprint: webFingerprint,
      app_fingerprint: appFingerprint,
      web_gcs_file: webInput.file,
      app_gcs_file: appInput.file,
      web_storage_file: webFile,
      app_storage_file: appFile,
      loaded_by_function: "elabora_frodi_lookup",
      loaded_by_job_id: createdJob.id,
    });

    const stepResult = await processJobChunk(createdJob as LookupJob);

    return new Response(
      JSON.stringify({
        status: stepResult.status,
        job_id: createdJob.id,
        phase: stepResult.phase,
        current_chunk: stepResult.currentChunk,
        next_action: stepResult.nextAction,
        chunk_size: CHUNK_SIZE,
        device_ids: lookupPayload.deviceIds.length,
        message: stepResult.message,
      }),
      { status: 202 },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("❌ ERRORE avvio lookup job:", message);
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: "lookup",
      errore: `Avvio lookup job: ${message}`,
    });
    return new Response(JSON.stringify({ status: "error", message }), {
      status: 500,
    });
  }
}

async function handleContinueJob(jobId?: string) {
  if (!jobId) {
    return new Response(
      JSON.stringify({ status: "error", message: "job_id richiesto" }),
      { status: 400 },
    );
  }

  const job = await getJob(jobId);
  if (!job) {
    return new Response(
      JSON.stringify({ status: "error", message: "Job non trovato" }),
      { status: 404 },
    );
  }

  if (job.status === "completed") {
    return new Response(
      JSON.stringify({
        status: "success",
        job_id: job.id,
        phase: job.phase,
        current_chunk: job.current_chunk,
        next_action: "done",
        message: "Job già completato",
      }),
      { status: 200 },
    );
  }

  if (job.status === "error") {
    return new Response(
      JSON.stringify({
        status: "error",
        job_id: job.id,
        phase: job.phase,
        current_chunk: job.current_chunk,
        message: job.last_error || "Job in errore",
      }),
      { status: 409 },
    );
  }

  try {
    const stepResult = await processJobChunk(job);
    return new Response(
      JSON.stringify({
        status: stepResult.status,
        job_id: job.id,
        phase: stepResult.phase,
        current_chunk: stepResult.currentChunk,
        next_action: stepResult.nextAction,
        chunk_size: CHUNK_SIZE,
        device_ids: job.device_ids.length,
        message: stepResult.message,
      }),
      { status: 200 },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(
      JSON.stringify({ status: "error", message, job_id: job.id }),
      { status: 500 },
    );
  }
}

async function handleJobStatus(jobId?: string) {
  if (!jobId) {
    return new Response(
      JSON.stringify({ status: "error", message: "job_id richiesto" }),
      { status: 400 },
    );
  }

  const job = await getJob(jobId);
  if (!job) {
    return new Response(
      JSON.stringify({ status: "error", message: "Job non trovato" }),
      { status: 404 },
    );
  }

  const totalChunks = job.phase === "web" && job.web_total_rows
    ? Math.ceil(job.web_total_rows / CHUNK_SIZE)
    : job.phase === "app" && job.app_total_rows
    ? Math.ceil(job.app_total_rows / CHUNK_SIZE)
    : null;

  return new Response(
    JSON.stringify({
      status: "success",
      job: {
        id: job.id,
        status: job.status,
        phase: job.phase,
        current_chunk: job.current_chunk,
        total_chunks: totalChunks,
        device_ids: job.device_ids.length,
        web_total_rows: job.web_total_rows,
        app_total_rows: job.app_total_rows,
        skip_email: job.skip_email,
        last_error: job.last_error,
      },
    }),
    { status: 200 },
  );
}

async function getJob(jobId: string): Promise<LookupJob | null> {
  const { data, error } = await supabase
    .from(JOB_TABLE_NAME)
    .select("*")
    .eq("id", jobId)
    .maybeSingle();

  if (error) {
    throw new Error(`Lettura job fallita: ${error.message}`);
  }

  return (data as LookupJob | null) ?? null;
}

async function updateJob(jobId: string, patch: Record<string, unknown>) {
  const { data, error } = await supabase
    .from(JOB_TABLE_NAME)
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", jobId)
    .select("*")
    .single();

  if (error || !data) {
    throw new Error(`Update job fallito: ${error?.message}`);
  }

  return data as LookupJob;
}

function buildHistoricalFingerprint(file: HistoricalInputFile): string {
  return [
    file.tipo,
    file.file,
    file.updated ?? "no-updated",
    file.size ?? "no-size",
    file.generation ?? file.etag ?? "no-version",
  ].join("|");
}

async function getStagingState(): Promise<StagingState | null> {
  const { data, error } = await supabase
    .from(STAGING_STATE_TABLE_NAME)
    .select("*")
    .eq("scope", STAGING_SCOPE)
    .maybeSingle();

  if (error) {
    throw new Error(`Lettura staging state fallita: ${error.message}`);
  }

  return (data as StagingState | null) ?? null;
}

async function upsertStagingState(patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from(STAGING_STATE_TABLE_NAME).upsert(
    {
      ...patch,
      scope: STAGING_SCOPE,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "scope" },
  );

  if (error) {
    throw new Error(`Upsert staging state fallito: ${error.message}`);
  }
}

async function readChunkFromStorage(
  inputFile: string,
  chunkNumber: number,
  existingHeaderLine?: string | null,
): Promise<{
  headerLine: string;
  chunkRows: string[];
  isLastChunk: boolean;
  totalRows: number | null;
}> {
  const { data: csvData, error: downloadError } = await supabase.storage
    .from("frodi-input")
    .download(inputFile);

  if (downloadError || !csvData) {
    throw new Error(
      `Download fallito per ${inputFile}: ${downloadError?.message}`,
    );
  }

  const reader = csvData.stream().getReader();
  const decoder = new TextDecoder();
  const startDataRow = chunkNumber * CHUNK_SIZE + 1;
  const endDataRow = startDataRow + CHUNK_SIZE - 1;

  let buffer = "";
  let headerLine = existingHeaderLine ?? "";
  let headerSeen = !!existingHeaderLine;
  let dataRowIndex = 0;
  const chunkRows: string[] = [];
  let hasMoreRows = false;

  const processLine = (line: string): boolean => {
    if (!line.trim()) return false;

    if (!headerSeen) {
      headerLine = line;
      headerSeen = true;
      return false;
    }

    dataRowIndex++;

    if (dataRowIndex < startDataRow) return false;
    if (dataRowIndex <= endDataRow) {
      chunkRows.push(line);
      return false;
    }

    hasMoreRows = true;
    return true;
  };

  while (true) {
    const { done, value } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: !done });
    }

    const lines = buffer.split("\n");
    buffer = done ? "" : lines.pop() || "";

    for (const line of lines) {
      if (processLine(line)) {
        try {
          await reader.cancel();
        } catch (_cancelError) {
          // ignore
        }
        return {
          headerLine,
          chunkRows,
          isLastChunk: false,
          totalRows: null,
        };
      }
    }

    if (done) break;
  }

  if (buffer.trim()) {
    processLine(buffer.trim());
  }

  if (!headerLine) {
    throw new Error(`File ${inputFile} vuoto o senza header`);
  }

  return {
    headerLine,
    chunkRows,
    isLastChunk: !hasMoreRows,
    totalRows: dataRowIndex,
  };
}

async function isChunkCompleted(
  jobId: string,
  phase: "web" | "app",
  chunkNumber: number,
): Promise<boolean> {
  const { data, error } = await supabase
    .from(JOB_CHUNKS_TABLE_NAME)
    .select("id")
    .eq("job_id", jobId)
    .eq("phase", phase)
    .eq("chunk_number", chunkNumber)
    .maybeSingle();

  if (error) {
    throw new Error(`Verifica chunk completato fallita: ${error.message}`);
  }

  return !!data;
}

async function markChunkCompleted(
  jobId: string,
  phase: "web" | "app",
  chunkNumber: number,
) {
  const { error } = await supabase
    .from(JOB_CHUNKS_TABLE_NAME)
    .insert({ job_id: jobId, phase, chunk_number: chunkNumber });

  if (error) {
    throw new Error(`Marcatura chunk completato fallita: ${error.message}`);
  }
}

function inferIsLastChunkFromJob(job: LookupJob): boolean {
  const totalRows = job.phase === "web" ? job.web_total_rows : job.app_total_rows;
  if (!totalRows) return false;
  return job.current_chunk + 1 >= Math.ceil(totalRows / CHUNK_SIZE);
}

async function advanceJobAfterChunk(
  job: LookupJob,
  isLastChunk: boolean,
): Promise<{
  status: "running" | "completed";
  phase: string;
  currentChunk: number;
  nextAction: "continue" | "done";
  message: string;
}> {
  if (!isLastChunk) {
    const updatedJob = await updateJob(job.id, {
      current_chunk: job.current_chunk + 1,
      last_error: null,
    });
    return {
      status: "running",
      phase: updatedJob.phase,
      currentChunk: updatedJob.current_chunk,
      nextAction: "continue",
      message: `Chunk ${
        job.current_chunk + 1
      } completato. Richiama action=continue per proseguire.`,
    };
  }

  if (job.phase === "web") {
    const updatedJob = await updateJob(job.id, {
      phase: "app",
      current_chunk: 0,
      last_error: null,
    });
    return {
      status: "running",
      phase: updatedJob.phase,
      currentChunk: updatedJob.current_chunk,
      nextAction: "continue",
      message: "Fase WEB completata. Richiama action=continue per iniziare APP.",
    };
  }

  await upsertStagingState({
    status: "ready",
    web_total_rows: job.web_total_rows,
    app_total_rows: job.app_total_rows,
    loaded_by_function: "elabora_frodi_lookup",
    loaded_by_job_id: job.id,
    loaded_at: new Date().toISOString(),
  });

  await updateJob(job.id, { phase: "query", last_error: null });
  await runLookupQueryForJob(job.id);
  await updateJob(job.id, {
    status: "completed",
    phase: "done",
    last_error: null,
  });

  return {
    status: "completed",
    phase: "done",
    currentChunk: job.current_chunk,
    nextAction: "done",
    message: "Job lookup completato con successo",
  };
}

async function processJobChunk(job: LookupJob): Promise<{
  status: "running" | "completed";
  phase: string;
  currentChunk: number;
  nextAction: "continue" | "done";
  message: string;
}> {
  if (job.phase === "query") {
    await runLookupQueryForJob(job.id);
    await updateJob(job.id, {
      status: "completed",
      phase: "done",
      last_error: null,
    });
    return {
      status: "completed",
      phase: "done",
      currentChunk: job.current_chunk,
      nextAction: "done",
      message: "Query finale completata",
    };
  }

  const phase = job.phase;
  const inputFile = phase === "app" ? job.app_file : job.web_file;
  const headerLine = phase === "app" ? job.app_header_line : job.web_header_line;
  const source: DataSource = phase === "app" ? "mobile_app" : "web";

  console.log(
    `--- [JOB ${job.id}] [${phase.toUpperCase()}] Chunk ${
      job.current_chunk + 1
    } ---`,
  );

  try {
    if (
      await isChunkCompleted(job.id, phase as "web" | "app", job.current_chunk)
    ) {
      console.log(
        `↩️ Chunk ${
          job.current_chunk + 1
        } (${phase}) già completato, avanzo stato job.`,
      );
      return await advanceJobAfterChunk(job, inferIsLastChunkFromJob(job));
    }

    const chunkData = await readChunkFromStorage(
      inputFile,
      job.current_chunk,
      headerLine,
    );
    const header = parseCSVLine(chunkData.headerLine);
    const { idxMarketingId, idxContratto, idxCountries, idxStates, idxCities } =
      findColumnIndexes(header, source);

    for (let i = 0; i < chunkData.chunkRows.length; i += BATCH_SIZE) {
      const batchRows = chunkData.chunkRows.slice(
        i,
        Math.min(i + BATCH_SIZE, chunkData.chunkRows.length),
      );
      const batchToInsert = batchRows
        .filter((line) => line.trim())
        .map((line) => {
          const row = parseCSVLine(line);
          return {
            marketing_id: row[idxMarketingId] || "",
            contratto: (row[idxContratto] || "").toUpperCase(),
            geo_countries: idxCountries >= 0 ? row[idxCountries] : "",
            geo_states: idxStates >= 0 ? row[idxStates] : "",
            geo_cities: idxCities >= 0 ? row[idxCities] : "",
            raw_line: line,
            source,
          };
        });

      if (batchToInsert.length === 0) continue;

      const { error: insertError } = await supabase.from(TEMP_TABLE_NAME)
        .insert(batchToInsert);
      if (insertError) {
        throw new Error(
          `Errore inserimento chunk ${
            job.current_chunk + 1
          } (${phase}): ${insertError.message}`,
        );
      }
    }

    const jobPatch: Record<string, unknown> = { last_error: null };
    if (phase === "web") {
      jobPatch.web_header_line = chunkData.headerLine;
      if (chunkData.totalRows !== null) {
        jobPatch.web_total_rows = chunkData.totalRows;
      }
    } else {
      jobPatch.app_header_line = chunkData.headerLine;
      if (chunkData.totalRows !== null) {
        jobPatch.app_total_rows = chunkData.totalRows;
      }
    }
    const updatedJob = await updateJob(job.id, jobPatch);

    await markChunkCompleted(job.id, phase as "web" | "app", job.current_chunk);
    return await advanceJobAfterChunk(updatedJob, chunkData.isLastChunk);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await updateJob(job.id, { status: "error", last_error: message });
    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "errore",
      file_input: inputFile,
      errore: `Job ${job.id} chunk ${
        job.current_chunk + 1
      } (${phase}): ${message}`,
    });
    throw new Error(message);
  }
}

async function runLookupQueryForJob(jobId: string): Promise<void> {
  const currentJob = await getJob(jobId);
  if (!currentJob) {
    throw new Error(`Job ${jobId} non trovato per query finale`);
  }

  const deviceCanaleMap = await loadDeviceCanaleMap(currentJob.lookup_map_file);
  await runLookupQuery(
    currentJob.device_ids,
    deviceCanaleMap,
    currentJob.skip_email,
    `${currentJob.web_file}|${currentJob.app_file}`,
  );
}

async function runLookupQuery(
  deviceIds: string[],
  deviceCanaleMap: Map<string, string>,
  skipEmail: boolean,
  inputFileHint?: string,
): Promise<void> {
  console.log(`\n--- Query lookup per ${deviceIds.length.toLocaleString()} Device ID ---`);

  let periodoStorico = "Dati storici disponibili";
  if (inputFileHint) {
    const dateMatch = inputFileHint.match(/(\d{8})-(\d{8})/);
    if (dateMatch) {
      const s = new Date(
        dateMatch[1].replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"),
      );
      const e = new Date(
        dateMatch[2].replace(/(\d{4})(\d{2})(\d{2})/, "$1-$2-$3"),
      );
      periodoStorico = `${
        s.toLocaleDateString("it-IT", {
          day: "numeric",
          month: "long",
          year: "numeric",
        })
      } - ${
        e.toLocaleDateString("it-IT", {
          day: "numeric",
          month: "long",
          year: "numeric",
        })
      }`;
    }
  }

  const PAGE_SIZE = 1000;
  const allRows: Array<{
    marketing_id: string;
    contratto: string;
    geo_countries: string;
    geo_states: string;
    geo_cities: string;
    source: string;
  }> = [];

  for (let i = 0; i < deviceIds.length; i += PAGE_SIZE) {
    const page = deviceIds.slice(i, i + PAGE_SIZE);
    const { data, error } = await supabase
      .from(TEMP_TABLE_NAME)
      .select(
        "marketing_id, contratto, geo_countries, geo_states, geo_cities, source",
      )
      .in("marketing_id", page);

    if (error) {
      throw new Error(`Errore query storico_temp (offset ${i}): ${error.message}`);
    }

    if (data && data.length > 0) {
      allRows.push(...data);
    }
  }

  const deviceIdsFound = new Set(allRows.map((r) => r.marketing_id)).size;
  const outputFile = `output_lookup_${new Date().toISOString().split("T")[0]}.csv`;
  const csvLines = [
    OUTPUT_HEADER,
    ...allRows.map((row) => {
      const canale = deviceCanaleMap.get(row.marketing_id) ||
        (row.source === "mobile_app" ? "App" : "Web");
      const escapeCsv = (value: string) => {
        if (!value) return "";
        if (value.includes(",") || value.includes('"') || value.includes("\n")) {
          return `"${value.replace(/"/g, '""')}"`;
        }
        return value;
      };
      return [
        escapeCsv(row.marketing_id),
        escapeCsv(row.contratto),
        escapeCsv(row.geo_countries || ""),
        escapeCsv(row.geo_states || ""),
        escapeCsv(row.geo_cities || ""),
        escapeCsv(canale),
      ].join(",");
    }),
  ].join("\n") + "\n";

  const csvBytes = new TextEncoder().encode(csvLines);
  const shouldCompress = csvBytes.length > 5 * 1024 * 1024;

  let finalData: Uint8Array;
  let finalFileName: string;
  let finalSizeMB: string;

  if (shouldCompress) {
    const zipped = zipSync({ [outputFile]: csvBytes }, { level: 6 });
    finalData = zipped;
    finalFileName = outputFile.replace(".csv", ".zip");
    finalSizeMB = (zipped.length / 1024 / 1024).toFixed(2);
  } else {
    finalData = csvBytes;
    finalFileName = outputFile;
    finalSizeMB = (csvBytes.length / 1024 / 1024).toFixed(2);
  }

  const stats = {
    deviceIds: deviceIds.length,
    righeElaborate: allRows.length,
  };

  if (allRows.length === 0) {
    if (!skipEmail) {
      await inviaEmailLookup(
        emailRecipients,
        stats,
        outputFile,
        "",
        "0",
        resendApiKey,
        emailSender,
        undefined,
        periodoStorico,
      );
    }

    await salvaLogDB(supabase, {
      timestamp: new Date().toISOString(),
      status: "completato",
      file_input: "lookup",
      file_output: "nessuno",
      id_validi: 0,
      righe_elaborate: 0,
    });
    return;
  }

  const fileUrl = await salvaInSupabaseStorage(
    supabase,
    "frodi-output",
    finalFileName,
    finalData,
  );

  if (!skipEmail) {
    const fileContent = parseFloat(finalSizeMB) < 10 ? finalData : undefined;
    await inviaEmailLookup(
      emailRecipients,
      stats,
      finalFileName,
      fileUrl,
      finalSizeMB,
      resendApiKey,
      emailSender,
      fileContent,
      periodoStorico,
    );
  }

  await salvaLogDB(supabase, {
    timestamp: new Date().toISOString(),
    status: "completato",
    file_input: "lookup",
    file_output: finalFileName,
    id_validi: deviceIdsFound,
    righe_elaborate: allRows.length,
  });
}

async function findOrPrepareLookupFile(): Promise<string> {
  const { data: files, error: listError } = await supabase.storage
    .from("frodi-input")
    .list("", { sortBy: { column: "created_at", order: "desc" } });

  if (listError) {
    throw new Error(`Errore lettura Storage: ${listError.message}`);
  }

  const existingFile = files?.find((f) =>
    f.name.toLowerCase().startsWith("lookup_") &&
    f.name.toLowerCase().endsWith(".csv")
  );
  if (existingFile) {
    return existingFile.name;
  }

  const lookupFileName = await trovaFileLookup(gcsBucket, gcsKeyJson);
  const lookupContent = await scaricaFileBinario(
    gcsBucket,
    lookupFileName,
    gcsKeyJson,
  );
  const storedName = lookupFileName.includes("/")
    ? lookupFileName.split("/").pop()!
    : lookupFileName;

  const { error: uploadError } = await supabase.storage
    .from("frodi-input")
    .upload(storedName, lookupContent, {
      contentType: "text/csv",
      upsert: true,
    });

  if (uploadError) {
    throw new Error(`Errore upload file lookup: ${uploadError.message}`);
  }

  return storedName;
}

async function loadLookupPayload(fileName: string): Promise<{
  deviceIds: string[];
  deviceCanaleMap: Map<string, string>;
}> {
  const { data, error } = await supabase.storage.from("frodi-input").download(
    fileName,
  );

  if (error || !data) {
    throw new Error(`Download file lookup fallito: ${error?.message}`);
  }

  return parseLookupCSV(await data.text());
}

function parseLookupCSV(content: string): {
  deviceIds: string[];
  deviceCanaleMap: Map<string, string>;
} {
  const lines = content.trim().split("\n");
  if (lines.length < 2) {
    throw new Error("File lookup vuoto o senza righe dati");
  }

  const header = parseCSVLine(lines[0]);
  let idxDeviceId = -1;
  let idxCanale = -1;

  for (let i = 0; i < header.length; i++) {
    const col = header[i].toLowerCase().trim();
    if (
      col === "device id" || col === "device_id" || col === "deviceid" ||
      col === "marketing_id"
    ) {
      idxDeviceId = i;
    }
    if (col === "canale" || col === "channel" || col === "source") {
      idxCanale = i;
    }
  }

  if (idxDeviceId === -1) {
    throw new Error(
      `Colonna 'DEVICE ID' non trovata nel file lookup. Colonne disponibili: ${
        header.join(", ")
      }`,
    );
  }

  const deviceIds: string[] = [];
  const deviceCanaleMap = new Map<string, string>();
  const seen = new Set<string>();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    const row = parseCSVLine(line);
    const deviceId = row[idxDeviceId]?.trim() || "";
    if (!deviceId) continue;

    if (!seen.has(deviceId)) {
      seen.add(deviceId);
      deviceIds.push(deviceId);
    }

    if (idxCanale >= 0) {
      const canale = row[idxCanale]?.trim() || "";
      if (canale && !deviceCanaleMap.has(deviceId)) {
        deviceCanaleMap.set(deviceId, canale);
      }
    }
  }

  return { deviceIds, deviceCanaleMap };
}

async function saveLookupMapFile(deviceCanaleMap: Map<string, string>) {
  const fileName = `lookup_canale_map_${Date.now()}.json`;
  const payload = new TextEncoder().encode(
    JSON.stringify(Object.fromEntries(deviceCanaleMap)),
  );

  const { error } = await supabase.storage
    .from("frodi-input")
    .upload(fileName, payload, {
      contentType: "application/json",
      upsert: true,
    });

  if (error) {
    throw new Error(`Errore upload mappa canale lookup: ${error.message}`);
  }

  return fileName;
}

async function loadDeviceCanaleMap(fileName: string): Promise<Map<string, string>> {
  const { data, error } = await supabase.storage.from("frodi-input").download(
    fileName,
  );

  if (error || !data) {
    console.warn(`⚠️ Impossibile leggere mappa canale: ${error?.message}`);
    return new Map();
  }

  const json = await data.text();
  return new Map<string, string>(Object.entries(JSON.parse(json)));
}

async function findOrPrepareInputFile(
  source: "web" | "mobile_app",
): Promise<string> {
  const { data: files, error: listError } = await supabase.storage
    .from("frodi-input")
    .list("", { sortBy: { column: "created_at", order: "desc" } });

  if (listError) {
    throw new Error(`Errore lettura Storage: ${listError.message}`);
  }

  const matchesSource = (filename: string): boolean => {
    const hasApp = filename.toLowerCase().includes("app") ||
      filename.toLowerCase().includes("_app_");
    return source === "mobile_app" ? hasApp : !hasApp;
  };

  const csvFile = files?.find(
    (f) =>
      f.name.toLowerCase().includes("storico") &&
      f.name.toLowerCase().endsWith(".csv") &&
      matchesSource(f.name),
  );

  if (csvFile) {
    return csvFile.name;
  }

  const gcsFile = await trovaFileStorico(gcsBucket, gcsKeyJson, source);

  if (gcsFile.tipo === "csv") {
    const csvData = await scaricaFileBinario(
      gcsBucket,
      gcsFile.file,
      gcsKeyJson,
    );
    const csvFileName = gcsFile.file.includes("/")
      ? gcsFile.file.split("/").pop()!
      : gcsFile.file;
    const storedFileName = `storico_${csvFileName}`;
    const { error: uploadError } = await supabase.storage
      .from("frodi-input")
      .upload(storedFileName, csvData, {
        contentType: "text/csv",
        upsert: true,
      });
    if (uploadError) {
      throw new Error(`Errore upload CSV da GCS: ${uploadError.message}`);
    }
    return storedFileName;
  }

  const zipData = await scaricaFileBinario(gcsBucket, gcsFile.file, gcsKeyJson);
  const unzipped = unzipSync(zipData);
  let csvFileName: string | null = null;
  let csvContent: Uint8Array | null = null;

  for (const [fileName, fileData] of Object.entries(unzipped)) {
    if (fileName.toLowerCase().endsWith(".csv")) {
      csvFileName = fileName;
      csvContent = fileData as Uint8Array;
      break;
    }
  }

  if (!csvContent || !csvFileName) {
    throw new Error("Nessun CSV trovato nello ZIP");
  }

  const storedFileName = `storico_${csvFileName}`;
  const { error: uploadError } = await supabase.storage
    .from("frodi-input")
    .upload(storedFileName, csvContent, {
      contentType: "text/csv",
      upsert: true,
    });
  if (uploadError) {
    throw new Error(`Errore upload CSV estratto: ${uploadError.message}`);
  }

  return storedFileName;
}

async function prepareStorageFile(input: HistoricalInputFile): Promise<string> {
  if (input.tipo === "csv") {
    const csvData = await scaricaFileBinario(gcsBucket, input.file, gcsKeyJson);
    const csvFileName = input.file.includes("/")
      ? input.file.split("/").pop()!
      : input.file;
    const storedFileName = `storico_${csvFileName}`;
    const { error: uploadError } = await supabase.storage
      .from("frodi-input")
      .upload(storedFileName, csvData, {
        contentType: "text/csv",
        upsert: true,
      });
    if (uploadError) {
      throw new Error(`Errore upload CSV da GCS: ${uploadError.message}`);
    }
    return storedFileName;
  }

  const zipData = await scaricaFileBinario(gcsBucket, input.file, gcsKeyJson);
  const unzipped = unzipSync(zipData);
  let csvFileName: string | null = null;
  let csvContent: Uint8Array | null = null;

  for (const [fileName, fileData] of Object.entries(unzipped)) {
    if (fileName.toLowerCase().endsWith(".csv")) {
      csvFileName = fileName;
      csvContent = fileData as Uint8Array;
      break;
    }
  }

  if (!csvContent || !csvFileName) {
    throw new Error("Nessun CSV trovato nello ZIP");
  }

  const storedFileName = `storico_${csvFileName}`;
  const { error: uploadError } = await supabase.storage
    .from("frodi-input")
    .upload(storedFileName, csvContent, {
      contentType: "text/csv",
      upsert: true,
    });
  if (uploadError) {
    throw new Error(`Errore upload CSV estratto: ${uploadError.message}`);
  }

  return storedFileName;
}
