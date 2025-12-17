/**
 * Salva file in Supabase Storage
 */ export async function salvaInSupabaseStorage(supabase, bucketName, fileName, contenuto) {
  try {
    console.log(`💾 Salvataggio in Supabase Storage: ${fileName}`);
    const { data, error } = await supabase.storage.from(bucketName).upload(fileName, new TextEncoder().encode(contenuto), {
      contentType: "text/csv",
      upsert: true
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
 * Salva log nel database
 */ export async function salvaLogDB(supabase, log) {
  try {
    const { error } = await supabase.from("elaborazioni_frodi").insert({
      timestamp: log.timestamp,
      status: log.status,
      file_input: log.file_input,
      file_output: log.file_output,
      id_validi: log.id_validi,
      righe_elaborate: log.righe_elaborate,
      errore: log.errore || null
    });
    if (error) throw error;
    console.log("✓ Log salvato nel database");
  } catch (error) {
    console.error("❌ Errore salvataggio log:", error);
  }
}
