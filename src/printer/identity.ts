/**
 * Who is at the other end? Printers announce themselves over UDP, which anybody on the network can
 * fake, so an address found that way gets the access code only after the device there has proved,
 * with a certificate signed by Bambu Lab, that it is the printer with this serial number.
 *
 * A configured address can opt in to the same checks with strictTls.
 */
import tls, { type ConnectionOptions } from "node:tls";
import type { PrinterConfig } from "../printers.js";
import { BAMBU_CA } from "./bambu-ca.js";

/** The device could not prove its identity. The message never holds a secret. */
export class IdentityError extends Error {
  override name = "IdentityError";
}

/**
 * Did the certificate check of printerTls refuse the device? By the code of the TLS error, not its
 * text: an answer of the printer can hold any word, e.g. a file name.
 */
export function isIdentityFailure(error: unknown): boolean {
  if (error instanceof IdentityError) return true;
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /CERT|LEAF_SIGNATURE|INVALID_CA/.test(code);
}

/** Always strict for discovered addresses, optional for configured ones. */
export function printerTls(
  printer: Pick<PrinterConfig, "serial" | "strictTls">,
  ca: string[] = BAMBU_CA,
): Pick<ConnectionOptions, "rejectUnauthorized" | "ca" | "checkServerIdentity"> {
  if (!printer.strictTls) return { rejectUnauthorized: false };
  return {
    rejectUnauthorized: true,
    ca,
    checkServerIdentity: (_host, cert) =>
      cert.subject?.CN === printer.serial
        ? undefined
        : new IdentityError("the certificate belongs to another device"),
  };
}

/** Connects and checks the certificate without sending anything. Throws an IdentityError when it does not fit. */
export function verifyIdentity(
  host: string,
  serial: string,
  { port = 8883, timeoutMs = 4000, ca = BAMBU_CA } = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, ...printerTls({ serial, strictTls: true }, ca) }, () => {
      socket.destroy();
      resolve();
    });
    const fail = (error: Error) => {
      socket.destroy();
      reject(error);
    };
    // Covers the TCP connection and the handshake: nothing is written, so the socket is idle after them.
    socket.setTimeout(timeoutMs, () => fail(new Error("not reachable")));
    socket.on("error", (error: NodeJS.ErrnoException) => {
      const network = /^E(CONN|HOST|NET|TIMEDOUT|PIPE|ADDR|ACCES|PERM)/.test(error.code ?? "");
      fail(network || error instanceof IdentityError ? error : new IdentityError(error.message));
    });
  });
}
