/**
 * email.ts - Email per risultati lookup Device ID → Contratti
 *
 * Invia email con allegato (file < 10 MB) o link download (file >= 10 MB).
 */

/**
 * Invia email con risultati del lookup Device ID → Contratti
 *
 * @param destinatari - Array di indirizzi email
 * @param stats - Statistiche elaborazione: deviceIds cercati, righe trovate
 * @param fileOutput - Nome del file di output (es: output_lookup_2024-01-15.csv)
 * @param fileUrl - URL firmato del file in Supabase Storage
 * @param fileSizeMB - Dimensione file in MB (stringa formattata)
 * @param resendApiKey - API key Resend
 * @param emailSender - Indirizzo mittente
 * @param fileContent - (opzionale) Contenuto binario del file per allegato diretto
 */
export async function inviaEmailLookup(
  destinatari: string[],
  stats: { deviceIds: number; righeElaborate: number },
  fileOutput: string,
  fileUrl: string,
  fileSizeMB: string,
  resendApiKey: string,
  emailSender: string,
  fileContent?: Uint8Array
): Promise<boolean> {
  try {
    const fileSizeNum = parseFloat(fileSizeMB);
    const useAttachment = fileContent !== undefined && fileSizeNum < 10;

    if (useAttachment) {
      console.log("📧 Invio email con allegato diretto (file < 10 MB)...");
    } else {
      console.log("📧 Invio email con link download (file >= 10 MB o contenuto non disponibile)...");
    }

    let corpo: string;
    let subject: string;

    const today = new Date().toLocaleDateString("it-IT", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });

    if (stats.righeElaborate === 0) {
      // Nessun contratto trovato
      console.log("ℹ️ Nessun contratto trovato per i Device ID forniti");

      subject = `Lookup Contratti per Device ID - Nessun Risultato (${today})`;
      corpo = `Ciao,

il lookup dei contratti per Device ID è stato completato in data ${today}.

📊 RIEPILOGO RICERCA:
- Device ID cercati: ${stats.deviceIds.toLocaleString()}
- Contratti trovati: 0

Nessun contratto trovato per i Device ID forniti.

Possibili cause:
• I Device ID non sono presenti nei dati storici
• I Device ID non hanno associazioni con contratti nel periodo analizzato

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
    } else {
      // Risultati trovati
      const isZip = fileOutput.toLowerCase().endsWith(".zip");
      const fileType = isZip ? "ZIP (contiene CSV)" : "CSV";

      subject = `Lookup Contratti per Device ID - ${stats.righeElaborate.toLocaleString()} risultati (${today})`;

      if (useAttachment) {
        // Email con allegato
        corpo = `Ciao,

il lookup dei contratti per Device ID è stato completato in data ${today}.

Trovate in allegato il file con i risultati.

📊 RIEPILOGO RICERCA:
- Device ID cercati: ${stats.deviceIds.toLocaleString()}
- Righe trovate: ${stats.righeElaborate.toLocaleString()}
- Dimensione file: ${fileSizeMB} MB
- Formato: ${fileType}

Il file include le seguenti informazioni per ogni corrispondenza trovata:
• Device ID
• Codice Contratto
• Paese, Regione, Città
• Canale (Web / Mobile App)

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      } else {
        // Email con link download
        corpo = `Ciao,

il lookup dei contratti per Device ID è stato completato in data ${today}.

📥 Download Risultati (${fileType}):
${fileUrl}

📊 RIEPILOGO RICERCA:
- Device ID cercati: ${stats.deviceIds.toLocaleString()}
- Righe trovate: ${stats.righeElaborate.toLocaleString()}
- Dimensione file: ${fileSizeMB} MB
- Formato: ${fileType}

Il file include le seguenti informazioni per ogni corrispondenza trovata:
• Device ID
• Codice Contratto
• Paese, Regione, Città
• Canale (Web / Mobile App)

Il link resterà valido per 7 giorni dal ricevimento di questa email.

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      }
    }

    // Prepara payload email
    const emailPayload: any = {
      from: emailSender,
      to: destinatari,
      subject: subject,
      text: corpo,
    };

    // Aggiungi allegato se applicabile
    if (useAttachment && fileContent) {
      const base64Content = btoa(String.fromCharCode(...fileContent));
      emailPayload.attachments = [
        {
          filename: fileOutput,
          content: base64Content,
        },
      ];
      console.log(`📎 Allegato aggiunto: ${fileOutput} (${fileSizeMB} MB)`);
    }

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${resendApiKey}`,
      },
      body: JSON.stringify(emailPayload),
    });

    if (!response.ok) {
      const errorText = await response.text();
      console.error(`❌ Resend error ${response.status}: ${errorText}`);
      throw new Error(`Resend error ${response.status}: ${errorText}`);
    }

    console.log("✓ Email lookup inviata con successo");
    return true;
  } catch (error) {
    console.error("❌ Errore invio email lookup:", error);
    throw error;
  }
}
