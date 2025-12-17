/**
 * Genera hash SHA256 di una stringa
 * Input: "marketing_id|contratto"
 * Output: hex string 64 caratteri
 */ export async function generateContractHash(marketingId, contratto) {
  const combined = `${marketingId}|${contratto}`;
  const encoder = new TextEncoder();
  const data = encoder.encode(combined);
  const hashBuffer = await crypto.subtle.digest("SHA-256", data);
  // Converti in hex
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b)=>b.toString(16).padStart(2, "0")).join("");
}
/**
 * Leggi contratti già elaborati (ultimi 30 giorni)
 * Ritorna Set di contract_hash per facile lookup
 * 
 * ✅ CON PAGINAZIONE per caricare TUTTI i contratti
 * (Supabase ha limite di 1000 righe per query)
 */ export async function getProcessedContracts(supabase) {
  try {
    console.log("📚 Carico contratti elaborati (ultimi 30 giorni)...");
    const hashes = new Set();
    let offset = 0;
    const pageSize = 1000;
    let hasMore = true;
    let totalLoaded = 0;
    while(hasMore){
      const { data, error } = await supabase.from("processed_contracts").select("contract_hash").gte("elaboration_date", new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()).order('elaboration_date').range(offset, offset + pageSize - 1);
      if (error) throw error;
      if (!data || data.length === 0) {
        hasMore = false;
      } else {
        for (const row of data){
          hashes.add(row.contract_hash);
        }
        totalLoaded += data.length;
        offset += pageSize;
        console.log(`  📖 Pagina caricata: +${data.length} contratti (totale: ${totalLoaded})`);
      }
    }
    console.log(`✓ Caricati ${hashes.size} contratti totali`);
    return hashes;
  } catch (error) {
    console.error("❌ Errore getProcessedContracts:", error);
    throw error;
  }
}
/**
 * Salva i nuovi contratti elaborati
 */ export async function saveProcessedContracts(supabase, newContracts) {
  if (newContracts.length === 0) {
    console.log("ℹ️ Nessun nuovo contratto da salvare");
    return 0;
  }
  try {
    console.log(`💾 Salvo ${newContracts.length} nuovi contratti...`);
    const { error } = await supabase.from("processed_contracts").insert(newContracts.map((c)=>({
        marketing_id: c.marketingId,
        contratto: c.contratto,
        contract_hash: c.contractHash,
        elaboration_date: new Date().toISOString()
      })));
    if (error && error.code !== "23505") {
      // 23505 = unique violation (OK, è un duplicato)
      throw error;
    }
    console.log(`✓ ${newContracts.length} contratti salvati`);
    return newContracts.length;
  } catch (error) {
    console.error("❌ Errore saveProcessedContracts:", error);
    throw error;
  }
}
/**
 * Pulisci record > 30 giorni
 */ export async function cleanupOldContracts(supabase) {
  try {
    console.log("🧹 Pulizia contratti > 30 giorni...");
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const { error, count } = await supabase.from("processed_contracts").delete().lt("elaboration_date", thirtyDaysAgo);
    if (error) throw error;
    console.log(`✓ ${count || 0} contratti eliminati`);
    return count || 0;
  } catch (error) {
    console.warn("⚠️ Errore cleanup (continuo comunque):", error);
    return 0;
  }
}
/**
 * Filtra i contratti: ritorna SOLO quelli NON in processed_contracts
 */ export function filterNewContracts(allContractHashes, processedContractHashes) {
  const newContracts = new Set();
  for (const hash of allContractHashes){
    if (!processedContractHashes.has(hash)) {
      newContracts.add(hash);
    }
  }
  const excluded = allContractHashes.size - newContracts.size;
  console.log(`\n📊 DEDUPLICAZIONE RISULTATI:`);
  console.log(`   Contratti totali: ${allContractHashes.size}`);
  console.log(`   Già elaborati: ${excluded}`);
  console.log(`   NUOVI: ${newContracts.size}`);
  return newContracts;
}
