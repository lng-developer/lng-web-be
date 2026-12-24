const { readdirSync } = require('node:fs');
const { join } = require('node:path');

function modulePaths(names) {
  const modules = readdirSync(join(__dirname, '../../src/modules'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name);
  if (!names.length || names.some(name => !modules.includes(name))) {
    throw new Error(`Choose one or more modules: ${modules.join(', ')}`);
  }
  return [...new Set(names)].flatMap(name => [`tests/${name}/`, `src/modules/${name}/`]);
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const paths = modulePaths(args.filter(arg => arg !== '--listTests'));
  if (args.includes('--listTests')) paths.push('--listTests');
  require('jest').run(['--maxWorkers=2', ...paths]);
}

module.exports = { modulePaths };
