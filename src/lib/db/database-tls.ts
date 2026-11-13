/**
 * The ending of the live app's database string, which says how its
 * connection to Supabase is encrypted (docs/DEPLOY.md §0 and §6, step 5).
 *
 *   no-verify    encrypted, but whoever answers is believed to be Supabase
 *   verify-full  encrypted, and the server must show a certificate signed
 *                by Supabase's root, which the image carries
 *
 * Used by .github/workflows/database-tls.yml, which changes the secret on
 * Azure. Only the TLS part of the string is touched: the user, password,
 * host, port, database and any other parameter are carried over exactly as
 * written, byte for byte, because a string re-encoded by a URL parser can
 * come back with its password escaped differently and stop working.
 */

/** Where every image keeps Supabase's root certificate (Dockerfile). */
export const ROOT_CERT_IN_IMAGE = "/app/security/supabase-root-2021.crt";

export type TlsEnding = "verify-full" | "no-verify";

export type TlsReading = {
  /** sslmode as written, or "(none)". */
  sslmode: string;
  sslrootcert: string | null;
  /** host:port, for the run's log. Never the user or the password. */
  where: string;
  /** Names of the other parameters, carried over unchanged. */
  others: string[];
};

function split(url: string): { base: string; params: string[] } {
  const at = url.indexOf("?");
  if (at === -1) return { base: url, params: [] };
  return { base: url.slice(0, at), params: url.slice(at + 1).split("&").filter(Boolean) };
}

const nameOf = (param: string) => param.split("=")[0];
const valueOf = (param: string) => param.slice(param.indexOf("=") + 1);

export function readTls(url: string): TlsReading {
  if (!/^postgres(ql)?:\/\//.test(url)) throw new Error("That is not a postgres connection string.");
  const { base, params } = split(url);
  const sslmode = params.find((p) => nameOf(p) === "sslmode");
  const root = params.find((p) => nameOf(p) === "sslrootcert");
  // After the last @, up to the first /: host and port, nothing secret.
  const where = base.slice(base.lastIndexOf("@") + 1).split("/")[0];
  return {
    sslmode: sslmode ? valueOf(sslmode) : "(none)",
    sslrootcert: root ? valueOf(root) : null,
    where,
    others: params.map(nameOf).filter((name) => name !== "sslmode" && name !== "sslrootcert"),
  };
}

/** The same string with the given TLS ending, everything else as it was. */
export function withTls(url: string, ending: TlsEnding): string {
  readTls(url);
  const { base, params } = split(url);
  const kept = params.filter((p) => nameOf(p) !== "sslmode" && nameOf(p) !== "sslrootcert");
  const tls = ending === "verify-full" ? ["sslmode=verify-full", `sslrootcert=${ROOT_CERT_IN_IMAGE}`] : ["sslmode=no-verify"];
  return `${base}?${[...kept, ...tls].join("&")}`;
}

/** Whether the string already ends as asked: the precondition, checked again at the moment of writing. */
export function endsWith(url: string, ending: TlsEnding): boolean {
  const reading = readTls(url);
  return ending === "verify-full"
    ? reading.sslmode === "verify-full" && reading.sslrootcert === ROOT_CERT_IN_IMAGE
    : reading.sslmode === "no-verify" && reading.sslrootcert === null;
}
