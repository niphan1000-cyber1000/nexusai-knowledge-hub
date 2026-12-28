import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

if (!process.env.NODE_ENV) {
  process.env.NODE_ENV = 'production';
}

const serverEntry = path.resolve(process.cwd(), 'server.js');
if (!fs.existsSync(serverEntry)) {
  console.error('Missing server.js build output. Run "npm run build" before "npm start".');
  process.exit(1);
}

await import(pathToFileURL(serverEntry).href);
