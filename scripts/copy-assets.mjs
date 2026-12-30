import fs from 'node:fs';
import path from 'node:path';

function copyFile(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(src, dest);
}

function copyDir(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDir(srcPath, destPath);
    } else {
      copyFile(srcPath, destPath);
    }
  }
}

copyFile('src/db/migrations.sql', 'dist/db/migrations.sql');
copyDir('src/ui/public', 'dist/ui/public');
copyDir('src/docs/public', 'dist/docs/public');
copyDir('src/lab/public', 'dist/lab/public');
copyDir('src/campaigns/public', 'dist/campaigns/public');
