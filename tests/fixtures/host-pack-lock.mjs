import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';

if (path.basename(process.argv[1] ?? '') === 'stage-host-assets.mjs') {
  const rename = fs.renameSync;
  let locked = true;
  fs.renameSync = (source, destination) => {
    if (path.basename(destination) === 'node_modules' && locked) {
      locked = false;
      fs.writeFileSync(process.env.KODAX_TEST_HOST_PACK_LOCK, 'EPERM');
      throw Object.assign(new Error('Simulated temporary Windows directory lock'), { code: 'EPERM' });
    }
    return rename(source, destination);
  };
  syncBuiltinESMExports();
}
