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
function encodeBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";

  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

export async function inviaEmailLookup(
  destinatari: string[],
  stats: { deviceIds: number; righeElaborate: number },
  fileOutput: string,
  fileUrl: string,
  fileSizeMB: string,
  resendApiKey: string,
  emailSender: string,
  fileContent?: Uint8Array,
  periodoStorico: string = "Dati storici disponibili"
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
      console.log("ℹ️ Nessun contratto trovato per i Device ID forniti");

      subject = `Lookup Contratti per Device ID - Nessun Risultato (${today})`;
      corpo = `Ciao,

la ricerca dei contratti associati ai Device ID forniti è stata completata in data ${today}.

📋 DETTAGLIO RICERCA:
- Periodo dati analizzato: ${periodoStorico}
- Device ID ricercati: ${stats.deviceIds.toLocaleString()}
- Contratti trovati: 0
- Canali analizzati: Web + App

Nessun contratto trovato per i Device ID forniti nel periodo indicato.

Possibili cause:
• I Device ID non sono presenti nei dati storici del periodo analizzato
• I Device ID non hanno contratti associati nei canali Web o App

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
    } else {
      const isZip = fileOutput.toLowerCase().endsWith(".zip");
      const fileType = isZip ? "ZIP (contiene CSV)" : "CSV";

      subject = `Lookup Contratti per Device ID - ${stats.righeElaborate.toLocaleString()} contratti trovati (${today})`;

      if (useAttachment) {
        corpo = `Ciao,

la ricerca dei contratti associati ai Device ID forniti è stata completata in data ${today}.
Trovi in allegato il file con tutti i risultati.

📋 DETTAGLIO RICERCA:
- Periodo dati analizzato: ${periodoStorico}
- Device ID ricercati: ${stats.deviceIds.toLocaleString()}
- Contratti trovati: ${stats.righeElaborate.toLocaleString()}
- Canali analizzati: Web + App
- Dimensione file: ${fileSizeMB} MB

Colonne presenti nel file:
• Device ID
• Contratto
• Paese, Provincia, Città
• Canale (Web / App)

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      } else {
        corpo = `Ciao,

la ricerca dei contratti associati ai Device ID forniti è stata completata in data ${today}.
Il file con i risultati è disponibile al seguente link:

📥 Download File (${fileType}):
${fileUrl}

📋 DETTAGLIO RICERCA:
- Periodo dati analizzato: ${periodoStorico}
- Device ID ricercati: ${stats.deviceIds.toLocaleString()}
- Contratti trovati: ${stats.righeElaborate.toLocaleString()}
- Canali analizzati: Web + App
- Dimensione file: ${fileSizeMB} MB

Colonne presenti nel file:
• Device ID
• Contratto
• Paese, Provincia, Città
• Canale (Web / App)

Il link resterà valido per 7 giorni.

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
      const base64Content = encodeBase64(fileContent);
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
