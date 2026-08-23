const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/** Short, sortable-ish, collision-resistant id. Prefixed so ids are self-describing in logs. */
export function newId(prefix: string): string {
  const t = Date.now().toString(36);
  let rand = "";
  const bytes = new Uint8Array(6);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  for (const b of bytes) rand += ALPHABET[b % ALPHABET.length];
  return `${prefix}_${t}${rand}`;
}
