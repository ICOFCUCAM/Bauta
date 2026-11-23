// Prints the project API keys derived from STOPALAVA_JWT_SECRET.
import { Jwt } from './auth/jwt.js';

const secret = process.env.STOPALAVA_JWT_SECRET;
if (!secret) {
  console.error('Set STOPALAVA_JWT_SECRET first (openssl rand -base64 48).');
  process.exit(1);
}
const jwt = new Jwt(secret, 3600);
console.log(`STOPALAVA_ANON_KEY=${await jwt.anonKey}`);
console.log(`STOPALAVA_SERVICE_ROLE_KEY=${await jwt.serviceKey}`);
