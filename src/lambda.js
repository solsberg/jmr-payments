// Lambda entry point when deployed by SST. Claudia uses app.js directly.
const { Resource } = require('sst'),
      api = require('../app'),
      settings = require('./settings.json');

api.env = {lambdaVersion: process.env.LAMBDA_VERSION};
for (const [name, secretName] of Object.entries(settings)) {
  api.env[name] = Resource[secretName].value;
}

module.exports.handler = api.proxyRouter;
