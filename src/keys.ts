// Prints the project API keys derived from BAUTA_JWT_SECRET.
import { Jwt } from './auth/jwt.js';

const secret = process.env.BAUTA_JWT_SECRET;
if (!secret) {
  console.error('Set BAUTA_JWT_SECRET first (openssl rand -base64 48).');
  process.exit(1);
}
const jwt = new Jwt(secret, 3600);
console.log(`BAUTA_ANON_KEY=${await jwt.anonKey}`);
console.log(`BAUTA_SERVICE_ROLE_KEY=${await jwt.serviceKey}`);
