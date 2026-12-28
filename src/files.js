const fs = require('fs'),
      path = require('path');

// Files are read from the package root rather than with require(), so that they
// are found when the code has been bundled.
const rootDir = process.env.LAMBDA_TASK_ROOT || process.cwd();
const jsonCache = {};

function readText(relativePath) {
  return fs.promises.readFile(path.join(rootDir, relativePath), 'utf8');
}

function readJson(relativePath) {
  if (!jsonCache[relativePath]) {
    jsonCache[relativePath] = JSON.parse(fs.readFileSync(path.join(rootDir, relativePath), 'utf8'));
  }
  return jsonCache[relativePath];
}

module.exports = { readText, readJson };
