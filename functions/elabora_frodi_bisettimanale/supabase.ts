/**
 * Helper Supabase: storage + log table elaborazioni_frodi.
 *
 * Pattern log: insert all'inizio (status=inizio) → ottieni run_id → update
 * a fine elaborazione con stats finali. Il run_id viene propagato a
 * frodi_estrazioni.run_id per tracciare quale run ha generato quali righe.
 */

export async function salvaInSupabaseStorage(supabase, bucketName, fileName, contenuto) {
  try {
    console.log(`💾 Salvataggio in Supabase Storage: ${fileName}`);
    const { data, error } = await supabase.storage.from(bucketName).upload(fileName, new TextEncoder().encode(contenuto), {
      contentType: "text/csv",
      upsert: true,
    });
    if (error) {
      throw new Error(`Supabase Storage error: ${error.message}`);
    }
    const { data: urlData } = supabase.storage.from(bucketName).getPublicUrl(fileName);
    const fileUrl = urlData.publicUrl;
    console.log(`✓ File salvato: ${fileUrl}`);
    return fileUrl;
  } catch (error) {
    console.error("❌ Errore salvataggio:", error);
    throw error;
  }
}

/**
 * INSERT iniziale del log con status="inizio". Ritorna l'id generato (run_id).
 * Se l'INSERT fallisce, ritorna null e l'esecuzione prosegue senza run_id
 * (degradazione graceful: i dati vengono comunque salvati con run_id NULL).
 */
export async function salvaLogDBStart(supabase, log): Promise<number | null> {
  try {
    const { data, error } = await supabase
      .from("elaborazioni_frodi")
      .insert({
        timestamp: log.timestamp,
        status: "inizio",
        file_input: log.file_input || "",
        file_output: log.file_output || "",
        id_validi: 0,
        righe_elaborate: 0,
      })
      .select("id")
      .single();

    if (error) throw error;
    const runId = data?.id ?? null;
    console.log(`✓ Log inizio salvato (run_id=${runId})`);
    return runId;
  } catch (error) {
    console.error("⚠️ Errore salvaLogDBStart (proseguo senza run_id):", error);
    return null;
  }
}

/**
 * UPDATE finale del log: status, stats, errore eventuale.
 * Se runId è null (start fallito), fa fallback a INSERT diretto.
 */
export async function salvaLogDBUpdate(supabase, runId: number | null, log) {
  if (runId == null) {
    return salvaLogDBLegacy(supabase, log);
  }
  try {
    const { error } = await supabase
      .from("elaborazioni_frodi")
      .update({
        status: log.status,
        file_input: log.file_input,
        file_output: log.file_output,
        id_validi: log.id_validi,
        righe_elaborate: log.righe_elaborate,
        errore: log.errore || null,
      })
      .eq("id", runId);
    if (error) throw error;
    console.log(`✓ Log aggiornato (run_id=${runId}, status=${log.status})`);
  } catch (error) {
    console.error("❌ Errore salvaLogDBUpdate:", error);
  }
}

/**
 * Fallback legacy: INSERT diretto a fine elaborazione.
 * Usato solo se salvaLogDBStart è fallito (start senza run_id).
 */
async function salvaLogDBLegacy(supabase, log) {
  try {
    const { error } = await supabase.from("elaborazioni_frodi").insert({
      timestamp: log.timestamp,
      status: log.status,
      file_input: log.file_input,
      file_output: log.file_output,
      id_validi: log.id_validi,
      righe_elaborate: log.righe_elaborate,
      errore: log.errore || null,
    });
    if (error) throw error;
    console.log("✓ Log salvato (fallback INSERT)");
  } catch (error) {
    console.error("❌ Errore salvaLogDBLegacy:", error);
  }
}

/**
 * @deprecated Usa salvaLogDBStart + salvaLogDBUpdate per propagare run_id.
 * Mantenuto per backward compatibility.
 */
export async function salvaLogDB(supabase, log) {
  return salvaLogDBLegacy(supabase, log);
}
