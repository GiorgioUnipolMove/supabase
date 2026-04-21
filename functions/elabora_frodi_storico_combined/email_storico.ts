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
function encodeBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000;
  let binary = "";

  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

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
  fileContent?: Uint8Array,
  contractRange: string = "1-2"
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

    const rangeLabel = (() => {
      if (contractRange.endsWith('plus')) {
        return `${contractRange.replace('plus', '')} o più contratti`;
      }
      const [min, max] = contractRange.split('-');
      if (min === max) return `esattamente ${min} contratt${min === '1' ? 'o' : 'i'}`;
      return `da ${min} a ${max} contratti`;
    })();

    if (stats.idValidi === 0) {
      corpo = `Ciao,

estrazione storica completata.
Periodo: ${periodoStorico}
Sorgente: ${sourceLabel}
Filtro applicato: ${rangeLabel} contratti per device

Nessun device trovato con ${rangeLabel} nel periodo analizzato ✅

Cordiali saluti,
Team Digital Channels`;

      subject = `Estrazione Storica ${sourceLabel} (${rangeLabel}) - Nessun Device Trovato ✅`;
    } else {
      const isZip = fileOutput.toLowerCase().endsWith('.zip');
      const fileType = isZip ? 'ZIP (contiene CSV)' : 'CSV';

      if (useAttachment) {
        corpo = `Ciao,

in allegato trovi l'estrazione storica dei device con ${rangeLabel}.

📊 STATISTICHE ESTRAZIONE:
- Periodo analizzato: ${periodoStorico}
- Sorgente: ${sourceLabel}
- Filtro contratti: ${rangeLabel} per device
- Device trovati: ${stats.idValidi.toLocaleString()}
- Righe totali (contratti): ${stats.righeElaborate.toLocaleString()}
- Dimensione file: ${fileSizeMB} MB

Colonne presenti nel file:
• Device ID (Marketing Cloud ID)
• Contratto
• Paese, Provincia, Città
• Canale (Web / App)

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      } else {
        corpo = `Ciao,

l'estrazione storica dei device con ${rangeLabel} è disponibile al seguente link:

📥 Download File (${fileType}):
${fileUrl}

📊 STATISTICHE ESTRAZIONE:
- Periodo analizzato: ${periodoStorico}
- Sorgente: ${sourceLabel}
- Filtro contratti: ${rangeLabel} per device
- Device trovati: ${stats.idValidi.toLocaleString()}
- Righe totali (contratti): ${stats.righeElaborate.toLocaleString()}
- Dimensione file: ${fileSizeMB} MB

Colonne presenti nel file:
• Device ID (Marketing Cloud ID)
• Contratto
• Paese, Provincia, Città
• Canale (Web / App)

Il link resterà valido per 7 giorni.

Per qualsiasi chiarimento resto a disposizione.

Cordiali saluti,
Team Digital Channels`;
      }

      subject = `Estrazione Storica ${sourceLabel} (${rangeLabel}) - ${periodoStorico}`;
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
