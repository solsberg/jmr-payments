// Converts the stage variables of the Claudia deployment to SST secrets.
// Reads JSON from `aws apigateway get-stage` and prints a file for `sst secret load`.
const settings = require('../src/settings.json');

const { variables } = JSON.parse(require('fs').readFileSync(0, 'utf8'));
for (const [name, secretName] of Object.entries(settings)) {
  if (variables[name] !== undefined) {
    console.log(`${secretName}=${variables[name]}`);
  } else {
    console.error(`not set as a stage variable: ${name}`);
  }
}
for (const name of Object.keys(variables)) {
  if (!settings[name] && name !== 'lambdaVersion') {
    console.error(`stage variable not used by the app: ${name}`);
  }
}
