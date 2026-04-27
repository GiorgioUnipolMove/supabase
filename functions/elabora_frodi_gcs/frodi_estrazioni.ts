/**
 * frodi_estrazioni.ts
 *
 * Helper per scrittura storico rolling 30gg in public.frodi_estrazioni
 * dal canale daily (elabora_frodi_gcs).
 */

export interface RigaEstrazione {
  marketingId: string;
  contratto: string;
  cf?: string;
  countries?: string;
  states?: string;
  cities?: string;
}

/**
 * Estrae extraction_date (YYYY-MM-DD) dal filename.
 * - YYYYMMDD-YYYYMMDD -> usa la data FINE
 * - YYYYMMDD          -> usa la data
 * - fallback          -> oggi
 */
export function extractionDateFromFilename(filename: string): string {
  const rangeMatch = filename.match(/(\d{8})-(\d{8})/);
  if (rangeMatch) {
    const end = rangeMatch[2];
    return `${end.substring(0, 4)}-${end.substring(4, 6)}-${end.substring(6, 8)}`;
  }
  const singleMatch = filename.match(/(\d{8})(?!-)/);
  if (singleMatch) {
    const d = singleMatch[1];
    return `${d.substring(0, 4)}-${d.substring(4, 6)}-${d.substring(6, 8)}`;
  }
  return new Date().toISOString().split("T")[0];
}

export async function cleanupFrodiEstrazioni(supabase: any): Promise<number> {
  try {
    const { data, error } = await supabase.rpc("cleanup_old_estrazioni");
    if (error) throw error;
    const deleted = Array.isArray(data) && data.length > 0 ? data[0].deleted_count : 0;
    console.log(`🧹 cleanup_old_estrazioni: ${deleted} righe rimosse`);
    return deleted ?? 0;
  } catch (error) {
    console.warn("⚠️ Errore cleanup_old_estrazioni:", (error as Error).message);
    return 0;
  }
}

export async function saveFrodiEstrazioni(
  supabase: any,
  righe: RigaEstrazione[],
  canale: "web" | "app" | "daily",
  extractionDate: string,
  sourceFile: string,
): Promise<number> {
  if (!righe.length) {
    console.log("ℹ️ frodi_estrazioni: nessuna riga da salvare");
    return 0;
  }

  console.log(
    `💾 frodi_estrazioni: salvo ${righe.length} righe (canale=${canale}, date=${extractionDate})...`,
  );

  const BATCH = 1000;
  let sent = 0;

  for (let i = 0; i < righe.length; i += BATCH) {
    const slice = righe.slice(i, i + BATCH).map((r) => ({
      marketing_id: r.marketingId,
      contratto: r.contratto.toUpperCase(),
      cf: r.cf?.trim() || null,
      canale,
      geo_countries: r.countries || null,
      geo_states: r.states || null,
      geo_cities: r.cities || null,
      extraction_date: extractionDate,
      source_file: sourceFile || null,
    }));

    const { error } = await supabase
      .from("frodi_estrazioni")
      .upsert(slice, {
        onConflict: "marketing_id,contratto,canale,extraction_date",
        ignoreDuplicates: true,
      });

    if (error) {
      console.warn(
        `⚠️ frodi_estrazioni batch ${i}/${righe.length}: ${error.message}`,
      );
      continue;
    }
    sent += slice.length;
  }

  console.log(`✓ frodi_estrazioni: inviate ${sent}/${righe.length} righe`);
  return sent;
}
