// Prints a new VAPID key pair for Web Push. Put both in the server's settings
// (on Railway: the service → Variables) as VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY.
import { generateVapidKeys } from "../server/push.js";

const { publicKey, privateKey } = generateVapidKeys();
console.log(`VAPID_PUBLIC_KEY=${publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${privateKey}`);
