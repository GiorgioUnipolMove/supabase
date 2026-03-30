function extractDateRangeFromFilename(filename) {
  try {
    // Case 1: Range di date (20251027-20251031)
    const rangeMatch = filename.match(/(\d{8})-(\d{8})/);
    if (rangeMatch) {
      const startDate = rangeMatch[1]; // 20251027
      const endDate = rangeMatch[2]; // 20251031
      const parseDate = (dateStr)=>{
        const year = dateStr.substring(0, 4);
        const month = dateStr.substring(4, 6);
        const day = dateStr.substring(6, 8);
        try {
          const date = new Date(`${year}-${month}-${day}`);
          // Verifica che la data sia valida
          if (isNaN(date.getTime())) {
            return null;
          }
          const formatter = new Intl.DateTimeFormat("it-IT", {
            day: "numeric",
            month: "long",
            year: "numeric"
          });
          return formatter.format(date);
        } catch (e) {
          return null;
        }
      };
      const start = parseDate(startDate);
      const end = parseDate(endDate);
      if (start && end) {
        // Se è lo stesso giorno, ritorna solo una data
        if (startDate === endDate) {
          return start; // Es: "27 ottobre 2025"
        }
        return `${start} - ${end}`; // Es: "27 ottobre - 31 ottobre 2025"
      }
    }
    // Case 2: Solo una data (20251027)
    const singleMatch = filename.match(/(\d{8})(?!-)/);
    if (singleMatch) {
      const dateStr = singleMatch[1];
      const year = dateStr.substring(0, 4);
      const month = dateStr.substring(4, 6);
      const day = dateStr.substring(6, 8);
      try {
        const date = new Date(`${year}-${month}-${day}`);
        if (!isNaN(date.getTime())) {
          const formatter = new Intl.DateTimeFormat("it-IT", {
            day: "numeric",
            month: "long",
            year: "numeric"
          });
          return formatter.format(date);
        }
      } catch (e) {
        return "";
      }
    }
    // Case 3: Nessuna data trovata
    return "";
  } catch (error) {
    console.warn("⚠️ Errore estrazione date dal filename:", error);
    return "";
  }
}
/**
 * Scarica il file da Supabase e lo converte in base64
 */ async function scaricaFileBase64(fileUrl) {
  try {
    const response = await fetch(fileUrl);
    if (!response.ok) {
      throw new Error(`Errore download file: ${response.status}`);
    }
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for(let i = 0; i < bytes.byteLength; i++){
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  } catch (error) {
    console.error("❌ Errore scaricamento file:", error);
    throw error;
  }
}
/**
 * Invia email via Resend con file allegato (o senza se nessun sospetto)
 * 
 * @param destinatari - Array di email
 * @param stats - Statistiche elaborazione
 * @param fileOutput - Nome file (es: output_filtrato_2024-01-15.csv)
 * @param fileUrl - URL file in Supabase Storage
 * @param resendApiKey - API key Resend
 * @param emailSender - Email mittente
 * @param dateRange - Range date dal filename (es: "27 ottobre - 31 ottobre 2025")
 */ export async function inviaEmailResend(destinatari, stats, fileOutput, fileUrl, resendApiKey, emailSender, dateRange = "", nMinimo = 2) {
  try {
    console.log("📧 Invio email via Resend...");
    let corpo;
    let attachments = [];
    let subject;
    // Formatta il periodo se disponibile
    const periodoText = dateRange ? `\nPeriodo: ${dateRange}` : "";
    const sogliaText = `Soglia applicata: >= ${nMinimo + 1} contratti`;
    if (stats.idValidi === 0) {
      // ✅ NESSUN SOSPETTO
      console.log("✅ Nessun contratto fraudolento rilevato");
      corpo = `Ciao,

analisi completata${periodoText}
${sogliaText}
Nessun possibile contratto fraudolento rilevato ✅

Tutto procede regolarmente.

Cordiali saluti,
Team Digital Channels`;
      subject = dateRange ? `Analisi Contratti - Nessun Contratto Sospetto ✅ (${dateRange})` : `Analisi Contratti - Nessun Contratto Sospetto ✅`;
    } else {
      // ⚠️ SOSPETTI RILEVATI
      console.log(`⚠️ ${stats.idValidi} ID sospetti rilevati`);

      // Costruisci dettaglio per canale se disponibile
      let dettaglioCanali = "";
      if (stats.web || stats.app) {
        dettaglioCanali = "\n\nDETTAGLIO PER CANALE:";
        if (stats.web && (stats.web.idValidi > 0 || stats.web.righeElaborate > 0)) {
          dettaglioCanali += `\n🌐 WEB:
   - ID sospetti: ${stats.web.idValidi}
   - Contratti: ${stats.web.righeElaborate}`;
        }
        if (stats.app && (stats.app.idValidi > 0 || stats.app.righeElaborate > 0)) {
          dettaglioCanali += `\n📲 APP:
   - ID sospetti: ${stats.app.idValidi}
   - Contratti: ${stats.app.righeElaborate}`;
        }
      }

      corpo = `Ciao,

trovate allegato il file con l'estrazione degli ultimi ID e contratti sospetti rilevati.${periodoText}
${sogliaText}

📊 STATISTICHE ELABORAZIONE (TOTALE):
- ID sospetti rilevati: ${stats.idValidi}
- Possibili Contratti fraudolenti: ${stats.righeElaborate}
- File: ${fileOutput}${dettaglioCanali}

Cordiali saluti,
Team Digital Channels`;
      subject = dateRange ? `Analisi Contratti Sospetti - ${dateRange}` : `Analisi Contratti Sospetti`;
      // Scarica e allega il file
      const fileBase64 = await scaricaFileBase64(fileUrl);
      attachments = [
        {
          filename: fileOutput,
          content: fileBase64
        }
      ];
    }
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resendApiKey}`
      },
      body: JSON.stringify({
        from: emailSender,
        to: destinatari,
        subject: subject,
        text: corpo,
        attachments: attachments
      })
    });
    if (!response.ok) {
      const error = await response.text();
      console.error(`❌ Resend error ${response.status}: ${error}`);
      throw new Error(`Resend error ${response.status}`);
    }
    console.log("✓ Email inviata");
    return true;
  } catch (error) {
    console.error("❌ Errore email:", error);
    throw error;
  }
}
// Export anche la funzione di estrazione (per usarla in index.ts)
export { extractDateRangeFromFilename };
