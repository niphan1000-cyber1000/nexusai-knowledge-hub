import fs from 'node:fs';
import path from 'node:path';

for (const target of ['dist', 'server.js']) {
  const fullPath = path.resolve(process.cwd(), target);
  fs.rmSync(fullPath, { recursive: true, force: true });
}
