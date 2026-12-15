// Passkeys: open a password room with Face ID, Touch ID, a fingerprint or a screen lock.
// The server side is server/webauthn.js. The private key stays on the device (or in the
// person's password manager); Flare's server only keeps the public key.

const fromB64url = (s: string) => {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
};
const toB64url = (buf: ArrayBuffer) => {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

/** True where this browser can use passkeys (https, or localhost while developing). */
export function passkeysSupported(): boolean {
  return typeof window !== "undefined" && window.isSecureContext && typeof PublicKeyCredential !== "undefined" && !!navigator.credentials;
}

async function post<T>(url: string, body: object): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin" });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || "Something went wrong. Try again.");
  return data as T;
}

/** Turns a browser error into a sentence for the person. */
export function passkeyErrorMessage(err: unknown): string {
  const name = err instanceof DOMException ? err.name : "";
  if (name === "NotAllowedError" || name === "AbortError") return "Face ID or fingerprint was cancelled.";
  if (name === "InvalidStateError") return "This device already has a passkey for this room.";
  if (name === "SecurityError") return "Passkeys don't work on this address.";
  return err instanceof Error && err.message ? err.message : "That didn't work. Try again.";
}

const base = (room: string) => `/api/rooms/${encodeURIComponent(room)}/passkeys`;

type RegisterOptions = {
  challenge: string;
  rp: { id: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: "public-key"; alg: number }[];
  timeout: number;
  attestation: AttestationConveyancePreference;
  authenticatorSelection: AuthenticatorSelectionCriteria;
  excludeCredentials: { type: "public-key"; id: string }[];
};

/** Adds a passkey for this room. Only works while this device is signed in to the room. */
export async function addPasskey(room: string, clientId: string): Promise<void> {
  const o = await post<RegisterOptions>(`${base(room)}/options`, { purpose: "register" });
  const cred = (await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: fromB64url(o.challenge),
      user: { ...o.user, id: fromB64url(o.user.id) },
      excludeCredentials: o.excludeCredentials.map((c) => ({ type: c.type, id: fromB64url(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("cancelled", "NotAllowedError");
  const response = cred.response as AuthenticatorAttestationResponse;
  await post(base(room), {
    clientId,
    credential: {
      id: cred.id, rawId: toB64url(cred.rawId), type: cred.type,
      response: { clientDataJSON: toB64url(response.clientDataJSON), attestationObject: toB64url(response.attestationObject) },
    },
  });
}

type UnlockOptions = { challenge: string; rpId: string; allowCredentials: { type: "public-key"; id: string }[]; userVerification: UserVerificationRequirement; timeout: number };

/**
 * Gets a challenge ahead of time. Safari only shows Face ID straight from a tap, so the
 * options have to be ready before the button is pressed.
 */
export const prepareUnlock = (room: string) => post<UnlockOptions>(`${base(room)}/options`, { purpose: "unlock" });

/** Asks for Face ID or a fingerprint, then signs this device in to the room. */
export async function unlockWithPasskey(room: string, o: UnlockOptions): Promise<void> {
  const cred = (await navigator.credentials.get({
    publicKey: {
      ...o,
      challenge: fromB64url(o.challenge),
      allowCredentials: o.allowCredentials.map((c) => ({ type: c.type, id: fromB64url(c.id) })),
    },
  })) as PublicKeyCredential | null;
  if (!cred) throw new DOMException("cancelled", "NotAllowedError");
  const response = cred.response as AuthenticatorAssertionResponse;
  await post(`${base(room)}/unlock`, {
    credential: {
      id: cred.id, rawId: toB64url(cred.rawId), type: cred.type,
      response: {
        clientDataJSON: toB64url(response.clientDataJSON),
        authenticatorData: toB64url(response.authenticatorData),
        signature: toB64url(response.signature),
      },
    },
  });
}
