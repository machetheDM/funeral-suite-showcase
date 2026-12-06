import QRCode from "qrcode";
import { newSecretFor } from "./second-step";
import { otpauthUri } from "./totp";

/**
 * A fresh secret for a person setting the step up, its seal to carry
 * through the form, and the QR an app scans. Nothing is saved until a code
 * from the app proves the app holds it (second-step.ts).
 */
export async function setUpFor(
  userId: string,
  parlour: string,
  email: string,
): Promise<{ sealed: string; secret: string; qrSvg: string }> {
  const made = newSecretFor(userId);
  const qrSvg = await QRCode.toString(otpauthUri(made.secret, parlour, email), {
    type: "svg",
    margin: 0,
    errorCorrectionLevel: "M",
  });
  return { ...made, qrSvg };
}
