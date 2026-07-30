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
 */
async function scaricaFileBase64(fileUrl) {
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
 * Invia email via Resend con file allegato (o senza se nessun sospetto).
 * Se storicoOpts è presente, aggiunge una sezione storica nel corpo e un secondo allegato.
 *
 * @param destinatari - Array di email
 * @param stats - Statistiche elaborazione corrente (7 giorni)
 * @param fileOutput - Nome file corrente (o "nessun_sospetto")
 * @param fileUrl - URL file corrente in Supabase Storage
 * @param resendApiKey - API key Resend
 * @param emailSender - Email mittente
 * @param dateRange - Range date dal filename (es: "27 ottobre - 31 ottobre 2025")
 * @param nMinimo - Soglia minima contratti
 * @param storicoOpts - Opzionale: dati sospetti storici (rolling 30gg non presenti nell'estrazione corrente)
 */
export async function inviaEmailResend(
  destinatari,
  stats,
  fileOutput,
  fileUrl,
  resendApiKey,
  emailSender,
  dateRange = "",
  nMinimo = 2,
  storicoOpts = null,
) {
  try {
    console.log("📧 Invio email via Resend...");
    let corpo;
    let attachments = [];
    let subject;

    const periodoText = dateRange ? `\nPeriodo: ${dateRange}` : "";
    const sogliaText = `Soglia applicata: >= ${nMinimo + 1} contratti`;
    const cfSospetti = stats.cf?.cfSospetti || 0;
    const totaleSospetti = stats.idValidi + cfSospetti;

    const hasStorico = storicoOpts &&
      ((storicoOpts.deviceStats?.idValidi > 0) || (storicoOpts.cfStats?.cfSospetti > 0));

    if (totaleSospetti === 0 && !hasStorico) {
      // ✅ NESSUN SOSPETTO (né corrente né storico)
      console.log("✅ Nessun contratto fraudolento rilevato");
      corpo = `Ciao,

analisi completata${periodoText}
${sogliaText}
Nessun possibile contratto fraudolento rilevato ✅

Tutto procede regolarmente.

Cordiali saluti,
Team Digital Channels`;
      subject = dateRange
        ? `Analisi Contratti - Nessun Contratto Sospetto ✅ (${dateRange})`
        : `Analisi Contratti - Nessun Contratto Sospetto ✅`;

    } else {
      // ⚠️ SOSPETTI RILEVATI (corrente e/o storico)
      console.log(`⚠️ ${stats.idValidi} device sospetti, ${cfSospetti} CF sospetti (correnti)`);

      // --- Sezione corrente (7 giorni) ---
      let sezioneCorrente = "";
      if (totaleSospetti > 0) {
        let sezioneDevice = `\n📊 SOSPETTI PER DEVICE — estrazione corrente (7 giorni):
- ID Device sospetti: ${stats.idValidi}
- Contratti coinvolti: ${stats.righeElaborate}`;
        if (stats.web && (stats.web.idValidi > 0 || stats.web.righeElaborate > 0)) {
          sezioneDevice += `\n   🌐 WEB: ${stats.web.idValidi} ID, ${stats.web.righeElaborate} contratti`;
        }
        if (stats.app && (stats.app.idValidi > 0 || stats.app.righeElaborate > 0)) {
          sezioneDevice += `\n   📲 APP: ${stats.app.idValidi} ID, ${stats.app.righeElaborate} contratti`;
        }

        let sezioneCf = "";
        if (stats.cf && cfSospetti > 0) {
          const crossText = stats.cf.crossChannel > 0
            ? ` (di cui ${stats.cf.crossChannel} cross-canale web+app)`
            : "";
          sezioneCf = `\n\n📊 SOSPETTI PER CF — estrazione corrente (7 giorni):
- CF Hash sospetti: ${cfSospetti}${crossText}
- Contratti coinvolti: ${stats.cf.righeElaborate}`;
          if (stats.cf.web && (stats.cf.web.cfSospetti > 0 || stats.cf.web.righeElaborate > 0)) {
            sezioneCf += `\n   🌐 WEB: ${stats.cf.web.cfSospetti} CF, ${stats.cf.web.righeElaborate} contratti`;
          }
          if (stats.cf.app && (stats.cf.app.cfSospetti > 0 || stats.cf.app.righeElaborate > 0)) {
            sezioneCf += `\n   📲 APP: ${stats.cf.app.cfSospetti} CF, ${stats.cf.app.righeElaborate} contratti`;
          }
        }

        const notaFile = `\n\nFile allegato "${fileOutput}": sospetti correnti (7 giorni), colonna "Tipo Sospetto" (device | cf). Il "CF Hash" è la chiave di clustering.`;
        sezioneCorrente = `${sezioneDevice}${sezioneCf}${notaFile}`;
      } else {
        sezioneCorrente = `\nℹ️ Nessun sospetto nell'estrazione corrente (7 giorni).`;
      }

      // --- Sezione storica (rolling 30gg) ---
      let sezioneStorica = "";
      if (hasStorico) {
        const stDev = storicoOpts.deviceStats;
        const stCf = storicoOpts.cfStats;
        let storicoDevice = "";
        if (stDev && stDev.idValidi > 0) {
          storicoDevice = `\n📊 SOSPETTI PER DEVICE — analisi storica (30 giorni):
- ID Device sospetti aggiuntivi: ${stDev.idValidi}
- Contratti coinvolti: ${stDev.righeElaborate}`;
          if (stDev.web && (stDev.web.idValidi > 0)) {
            storicoDevice += `\n   🌐 WEB: ${stDev.web.idValidi} ID, ${stDev.web.righeElaborate} contratti`;
          }
          if (stDev.app && (stDev.app.idValidi > 0)) {
            storicoDevice += `\n   📲 APP: ${stDev.app.idValidi} ID, ${stDev.app.righeElaborate} contratti`;
          }
        }

        let storicoCf = "";
        if (stCf && stCf.cfSospetti > 0) {
          const crossText = stCf.crossChannel > 0
            ? ` (di cui ${stCf.crossChannel} cross-canale web+app)`
            : "";
          storicoCf = `\n\n📊 SOSPETTI PER CF — analisi storica (30 giorni):
- CF Hash sospetti aggiuntivi: ${stCf.cfSospetti}${crossText}
- Contratti coinvolti: ${stCf.righeElaborate}`;
          if (stCf.web && (stCf.web.cfSospetti > 0)) {
            storicoCf += `\n   🌐 WEB: ${stCf.web.cfSospetti} CF, ${stCf.web.righeElaborate} contratti`;
          }
          if (stCf.app && (stCf.app.cfSospetti > 0)) {
            storicoCf += `\n   📲 APP: ${stCf.app.cfSospetti} CF, ${stCf.app.righeElaborate} contratti`;
          }
        }

        const notaStorico = `\n\nFile allegato "${storicoOpts.fileOutput}": sospetti emersi dallo storico 30 giorni non presenti nell'estrazione corrente. Stessi contratti deduplicati cross-data.`;
        sezioneStorica = `\n\n---\n⚠️ ANALISI STORICA (ultimi 30 giorni):
Rilevati sospetti aggiuntivi che superano la soglia considerando l'intero periodo rolling.
${storicoDevice}${storicoCf}${notaStorico}`;
      }

      const introText = totaleSospetti > 0 && hasStorico
        ? "trovate in allegato i file con i sospetti rilevati (estrazione corrente + analisi storica)."
        : totaleSospetti > 0
        ? "trovate in allegato il file con l'estrazione degli ID e contratti sospetti rilevati."
        : "trovate in allegato il file con i sospetti emersi dall'analisi storica (ultimi 30 giorni).";

      corpo = `Ciao,

${introText}${periodoText}
${sogliaText}
${sezioneCorrente}${sezioneStorica}

Cordiali saluti,
Team Digital Channels`;

      subject = dateRange
        ? `Analisi Contratti Sospetti - ${dateRange}`
        : `Analisi Contratti Sospetti`;

      // Allegato corrente
      if (totaleSospetti > 0 && fileUrl) {
        const fileBase64 = await scaricaFileBase64(fileUrl);
        attachments.push({ filename: fileOutput, content: fileBase64 });
      }
      // Allegato storico (secondo allegato)
      if (hasStorico && storicoOpts.fileUrl) {
        const storicoBase64 = await scaricaFileBase64(storicoOpts.fileUrl);
        attachments.push({ filename: storicoOpts.fileOutput, content: storicoBase64 });
      }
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
