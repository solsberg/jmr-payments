const test = require('node:test'),
      assert = require('node:assert/strict'),
      fs = require('fs'),
      settings = require('../src/settings.json');

test('every setting the app reads is mapped to a secret', () => {
  const source = fs.readFileSync(require.resolve('../app'), 'utf8');
  const used = new Set([...source.matchAll(/(?<!process\.)\benv\.(\w+)/g)].map(match => match[1]));
  used.delete('lambdaVersion');
  assert.deepEqual([...used].sort(), Object.keys(settings).sort());
});

// The sst package is ESM: bundled when deployed, but Node 20 can't require it here
test('the SST handler passes linked secrets to the app', {skip: !process.features.require_module}, async t => {
  t.mock.method(console, 'log', () => {});
  process.env.LAMBDA_VERSION = 'dev';
  process.env.SST_RESOURCE_App = '{}';
  for (const secretName of Object.values(settings)) {
    process.env['SST_RESOURCE_' + secretName] = JSON.stringify({value: `value of ${secretName}`});
  }
  const { handler } = require('../src/lambda');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url, options});
    return new Response('{}');
  });
  const response = await handler({
    rawPath: '/adminEmail',
    headers: {'content-type': 'application/json'},
    requestContext: {http: {method: 'POST'}, stage: '$default'},
    body: '{"subject": "Hello"}'
  });
  assert.equal(response.statusCode, 200);
  assert.equal(requests[0].url, 'value of MailgunBaseUrl/messages');
  assert.equal(requests[0].options.headers.Authorization, 'Basic ' + btoa('api:value of MailgunApiKey'));
  assert.equal(requests[0].options.body.get('subject'), '[TEST] Hello');
});
