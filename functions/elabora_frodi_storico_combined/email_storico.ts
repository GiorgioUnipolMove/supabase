/**
 * email_storico.ts - Email per estrazione storica COMBINED (Web + App) CON LINK DOWNLOAD
 *
 * Versione specifica per file storici combined grandi:
 * - NON usa allegati (file troppo grandi)
 * - Manda sempre link download da Supabase Storage
 */

/**
 * Invia email con ALLEGATO o LINK DOWNLOAD
 * - File < 10 MB: Allegato diretto
 * - File >= 10 MB: Link download
 */
export async function inviaEmailStoricoConLink(
  destinatari: string[],
  stats: { idValidi: number; righeElaborate: number },
  fileOutput: string,
  fileUrl: string,
  fileSizeMB: string,
  resendApiKey: string,
  emailSender: string,
  periodoStorico: string = "Gennaio 2024 - Dicembre 2024",
  sourceLabel: string = "Web + App",
  fileContent?: Uint8Array // Optional: file content for attachment
): Promise<boolean> {
  try {
    const fileSizeNum = parseFloat(fileSizeMB);
    const useAttachment = fileContent && fileSizeNum < 10; // Attach if < 10 MB and content provided

    if (useAttachment) {
      console.log("📧 Invio email con allegato diretto (file < 10 MB)...");
    } else {
      console.log("📧 Invio email con link download (file >= 10 MB o nessun contenuto)...");
    }

    let corpo: string;
    let subject: string;

    if (stats.idValidi === 0) {
      // Nessun device trovato
      corpo = `Ciao,

estrazione storica combined completata.${periodoStorico ? `\nPeriodo: ${periodoStorico}` : ""}
Sorgente: ${sourceLabel}

Nessun device con 1-2 contratti trovato nel periodo analizzato ✅

Tutti i device hanno 3 o più contratti.

Cordiali saluti,
Team Digital Channels`;

      subject = `Estrazione Storica 1-2 Contratti (${sourceLabel}) - Nessun Device Trovato ✅`;
    } else {
      // Device trovati
      const isZip = fileOutput.toLowerCase().endsWith('.zip');
      const fileType = isZip ? 'ZIP (contiene CSV)' : 'CSV';
      const fileIcon = isZip ? '📦' : '📄';

      if (useAttachment) {
        // Email with attachment
        corpo = `Ciao,

trovate l'estrazione storica combined dei device in allegato.

📊 STATISTICHE ESTRAZIONE:
- Sorgente: ${sourceLabel}
- Device trovati: ${stats.idValidi.toLocaleString()}
- Contratti totali: ${stats.righeElaborate.toLocaleString()}
- Dimensione file: ${fileSizeMB} MB
- Periodo: ${periodoStorico}

Il file include le seguenti informazioni:
• Marketing Cloud ID (Device)
• Codice Contratto
• Paese, Provincia, Città
• Canale (Web / App)

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      } else {
        // Email with download link
        corpo = `Ciao,

trovate l'estrazione storica combined dei device al seguente link:

📥 Download File (${fileType}):
${fileUrl}

📊 STATISTICHE ESTRAZIONE:
- Sorgente: ${sourceLabel}
- Device trovati: ${stats.idValidi.toLocaleString()}
- Contratti totali: ${stats.righeElaborate.toLocaleString()}
- Dimensione file: ${fileSizeMB} MB
- Periodo: ${periodoStorico}

Il file include le seguenti informazioni:
• Marketing Cloud ID (Device)
• Codice Contratto
• Paese, Provincia, Città
• Canale (Web / App)

Il link resterà valido per 7 giorni dal ricevimento di questa email.

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      }

      subject = `Estrazione Storica Combined Web + App - ${periodoStorico}`;
    }

    // Prepare email payload
    const emailPayload: any = {
      from: emailSender,
      to: destinatari,
      subject: subject,
      text: corpo,
    };

    // Add attachment if applicable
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
      const error = await response.text();
      console.error(`❌ Resend error ${response.status}: ${error}`);
      throw new Error(`Resend error ${response.status}`);
    }

    console.log("✓ Email inviata con successo (con link download)");
    return true;
  } catch (error) {
    console.error("❌ Errore email:", error);
    throw error;
  }
}
