const { execFileSync } = require('node:child_process');

const postmanTests = /(?:^|[/\\])tests[/\\]tools[/\\]api-contract[/\\]build[^/\\]*PostmanCollections?\.test\.js$/;
const postmanGenerators = /^tools\/api-contract\/build[^/]*PostmanCollections?\.js$/;

function classify(changes) {
  if (!changes.length) return 'full';
  const systemChanges = changes.filter(([, file]) =>
    !file.startsWith('docs/') && !postmanTests.test(file) && !postmanGenerators.test(file));
  if (!systemChanges.length) return 'docs';
  return systemChanges.every(([status, file]) => ['A', 'M'].includes(status)
    && /^(src\/modules\/|tests\/)/.test(file) && /\.[cm]?js$/.test(file)) ? 'targeted' : 'full';
}

if (require.main === module && process.argv[2] === '--postman-ignore-pattern') {
  process.stdout.write(postmanTests.source);
} else if (require.main === module) {
  try {
    const base = process.argv[2];
    if (!/^[a-f0-9]{40}$/i.test(base || '')) throw new Error('Invalid base revision');
    const parts = execFileSync('git', ['diff', '--name-status', '-z', '--no-renames', base, 'HEAD'], { encoding: 'utf8' }).split('\0');
    const changes = [];
    for (let i = 0; i + 1 < parts.length; i += 2) changes.push([parts[i], parts[i + 1]]);
    process.stdout.write(classify(changes));
  } catch {
    process.stdout.write('full');
  }
}
module.exports = { classify, postmanTests };
