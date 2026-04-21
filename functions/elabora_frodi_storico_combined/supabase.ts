/**
 * Salva file in Supabase Storage
 * Accetta string, Blob, o Uint8Array
 */ export async function salvaInSupabaseStorage(
  supabase,
  bucketName,
  fileName,
  contenuto,
) {
  try {
    console.log(`💾 Salvataggio in Supabase Storage: ${fileName}`);

    // Converti in formato adatto per upload
    let uploadData;
    if (typeof contenuto === "string") {
      uploadData = new TextEncoder().encode(contenuto);
    } else if (contenuto instanceof Blob) {
      uploadData = contenuto;
    } else {
      // Già Uint8Array
      uploadData = contenuto;
    }

    // Determine content type based on file extension
    const contentType = fileName.toLowerCase().endsWith(".zip")
      ? "application/zip"
      : "text/csv";

    const { data, error } = await supabase.storage.from(bucketName).upload(
      fileName,
      uploadData,
      {
        contentType: contentType,
        upsert: true,
      },
    );
    if (error) {
      throw new Error(`Supabase Storage error: ${error.message}`);
    }

    // Create signed URL that expires in 7 days (604800 seconds)
    const { data: signedUrlData, error: signedUrlError } = await supabase
      .storage
      .from(bucketName)
      .createSignedUrl(fileName, 604800);

    if (signedUrlError || !signedUrlData) {
      throw new Error(
        `Errore creazione signed URL: ${signedUrlError?.message}`,
      );
    }

    const fileUrl = signedUrlData.signedUrl;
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
      file_input: log.file_input || "combined_web+app",
      file_output: log.file_output || "nessuno",
      id_validi: log.id_validi ?? 0,
      righe_elaborate: log.righe_elaborate ?? 0,
      errore: log.errore || null,
    });
    if (error) throw error;
    console.log("✓ Log salvato nel database");
  } catch (error) {
    console.error("❌ Errore salvataggio log:", error);
  }
}
