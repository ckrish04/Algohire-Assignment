import PDFDocument from "pdfkit";
import QRCode from "qrcode";

export type AdmitCardPdfData = {
  applicantId: string;
  candidateName: string;
  centreId: string;
  shift: number;
  version: number;
  verificationUrl: string;
  photoUrl?: string;
};

function photoFromDataUrl(photoUrl?: string) {
  if (!photoUrl) return undefined;
  const match = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)$/.exec(photoUrl);
  if (!match) return undefined;
  const photo = Buffer.from(match[1], "base64");
  if (photo.length > 2 * 1024 * 1024) throw new Error("candidate photo exceeds 2 MiB");
  return photo;
}

export async function generateAdmitCardPdf(data: AdmitCardPdfData) {
  const qrCode = await QRCode.toBuffer(data.verificationUrl, {
    type: "png",
    errorCorrectionLevel: "H",
    margin: 1,
    width: 240
  });
  const photo = photoFromDataUrl(data.photoUrl);
  const document = new PDFDocument({ size: "A4", margin: 48, info: { Title: `Admit card ${data.applicantId}` } });
  const chunks: Buffer[] = [];

  return new Promise<Buffer>((resolve, reject) => {
    document.on("data", chunk => chunks.push(Buffer.from(chunk)));
    document.on("error", reject);
    document.on("end", () => resolve(Buffer.concat(chunks)));

    document.fontSize(20).text("Saptagiri State Recruitment Board", { align: "center" });
    document.moveDown(0.3).fontSize(16).text("Written Examination - Admit Card", { align: "center" });
    document.moveDown(1.2);
    document.fontSize(12).text(`Candidate: ${data.candidateName}`);
    document.moveDown(0.4).text(`Application ID: ${data.applicantId}`);
    document.moveDown(0.4).text(`Examination centre: ${data.centreId}`);
    document.moveDown(0.4).text(`Shift: ${data.shift}`);
    document.moveDown(0.4).text(`Card version: ${data.version}`);
    document.moveDown(1);

    const photoX = 380;
    const photoY = 205;
    document.rect(photoX, photoY, 120, 140).stroke();
    if (photo) {
      document.image(photo, photoX + 5, photoY + 5, { fit: [110, 130], align: "center", valign: "center" });
    } else {
      document.fontSize(10).text("Candidate photo\nnot available", photoX + 10, photoY + 58, {
        width: 100,
        align: "center"
      });
    }

    document.fontSize(10).text("Scan to verify the current card status.", 48, 400, { width: 260 });
    document.image(qrCode, 48, 425, { fit: [130, 130] });
    document.fontSize(9).text(data.verificationUrl, 48, 565, { width: 500 });
    document.end();
  });
}
