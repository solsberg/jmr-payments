const test = require('node:test'),
      assert = require('node:assert/strict'),
      ClaudiaApiBuilder = require('claudia-api-builder'),
      ApiRouter = require('../src/router');

// Defines the same API on either builder
function defineApi(api) {
  api.corsOrigin(request => request.env.lambdaVersion === 'prod' ? 'https://example.com' : '*');
  api.corsMaxAge(300);
  api.post('/echo', request => ({
    body: request.body,
    rawBody: request.rawBody,
    queryString: request.queryString,
    signature: request.normalizedHeaders['stripe-signature'],
    env: request.env
  }));
  api.get('/echo', request => request.queryString);
  api.post('noSlash', () => 'OK');
  api.get('/undefined', () => undefined);
  api.get('/null', () => Promise.resolve(null));
  api.get('/empty', () => '');
  api.get('/throwString', () => { throw 'bad thing'; });
  api.get('/throwError', () => { throw new Error('bad error'); });
  api.get('/rejectObject', () => Promise.reject({userMessage: 'nope', expected: true}));
  api.get('/rejectNothing', () => Promise.reject());
  api.get('/forbidden', () => new api.ApiResponse({userMessage: 'nope'}, {'Content-Type': 'application/json'}, 403));
  api.get('/unauthorized', () => new api.ApiResponse('invalid', {'Content-Type': 'application/json'}, 401));
  return api;
}

function restEvent(method, path, overrides) {
  return Object.assign({
    headers: {'Content-Type': 'application/json', 'Stripe-Signature': 'sig'},
    queryStringParameters: null,
    stageVariables: {lambdaVersion: 'dev'},
    requestContext: {httpMethod: method, resourcePath: path, stage: 'dev'},
    body: null,
    isBase64Encoded: false
  }, overrides);
}

function callClaudia(event) {
  const api = defineApi(new ClaudiaApiBuilder({logger: () => {}}));
  return new Promise((resolve, reject) => {
    api.proxyRouter(event, {done: (err, result) => err ? reject(err) : resolve(result)});
  });
}

test.beforeEach(t => t.mock.method(console, 'log', () => {}));

const cases = {
  'json body': restEvent('POST', '/echo', {body: '{"a": 1,  "b": "é"}'}),
  'json body with charset': restEvent('POST', '/echo', {
    headers: {'content-type': 'application/json; charset=utf-8'}, body: '{"a":1}'
  }),
  'empty body': restEvent('POST', '/echo'),
  'non-json body': restEvent('POST', '/echo', {headers: {'Content-Type': 'text/plain'}, body: '{"a":1}'}),
  'invalid json': restEvent('POST', '/echo', {body: '{oops'}),
  'missing headers': restEvent('POST', '/echo', {headers: null, body: 'x'}),
  'query string': restEvent('GET', '/echo', {queryStringParameters: {a: '1'}}),
  'missing query string': restEvent('GET', '/echo'),
  'prod cors origin': restEvent('GET', '/echo', {stageVariables: {lambdaVersion: 'prod'}}),
  'preflight': restEvent('OPTIONS', '/echo'),
  'route without leading slash': restEvent('POST', '/noSlash'),
  ...Object.fromEntries([
    'undefined', 'null', 'empty', 'throwString', 'throwError', 'rejectObject', 'rejectNothing',
    'forbidden', 'unauthorized'
  ].map(name => [name, restEvent('GET', '/' + name)]))
};

for (const [name, event] of Object.entries(cases)) {
  test(`matches claudia-api-builder: ${name}`, async () => {
    const expected = await callClaudia(event);
    if (expected.headers['Access-Control-Max-Age']) {
      // Claudia returns this as a number, which is the same once sent
      expected.headers['Access-Control-Max-Age'] = String(expected.headers['Access-Control-Max-Age']);
    }
    assert.deepEqual(await defineApi(new ApiRouter()).proxyRouter(event), expected);
  });
}

test('describes the same API to the Claudia CLI', () => {
  assert.deepEqual(
    defineApi(new ApiRouter()).apiConfig(),
    defineApi(new ClaudiaApiBuilder()).apiConfig()
  );
});

function httpEvent(method, rawPath, overrides) {
  return Object.assign({
    version: '2.0',
    rawPath,
    headers: {'content-type': 'application/json', 'stripe-signature': 'sig'},
    requestContext: {http: {method, path: rawPath}, stage: '$default'},
    isBase64Encoded: false
  }, overrides);
}

test('handles HTTP API events, with settings from api.env', async () => {
  const api = defineApi(new ApiRouter());
  api.env = {lambdaVersion: 'prod'};
  const response = await api.proxyRouter(httpEvent('POST', '/echo', {
    body: '{"a": 1}', queryStringParameters: {q: '1'}
  }));
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['Access-Control-Allow-Origin'], 'https://example.com');
  assert.deepEqual(JSON.parse(response.body), {
    body: {a: 1}, rawBody: '{"a": 1}', queryString: {q: '1'}, signature: 'sig', env: {lambdaVersion: 'prod'}
  });
});

test('strips the stage name from HTTP API paths', async () => {
  const event = httpEvent('GET', '/dev/echo');
  event.requestContext.stage = 'dev';
  assert.equal((await defineApi(new ApiRouter()).proxyRouter(event)).statusCode, 200);
});

test('decodes base64 bodies', async () => {
  const response = await defineApi(new ApiRouter()).proxyRouter(httpEvent('POST', '/echo', {
    body: Buffer.from('{"a": "é"}').toString('base64'), isBase64Encoded: true
  }));
  assert.equal(JSON.parse(response.body).rawBody, '{"a": "é"}');
  assert.deepEqual(JSON.parse(response.body).body, {a: 'é'});
});

test('returns 404 for unknown routes and methods', async () => {
  const api = defineApi(new ApiRouter());
  assert.equal((await api.proxyRouter(httpEvent('GET', '/nope'))).statusCode, 404);
  assert.equal((await api.proxyRouter(httpEvent('GET', '/noSlash'))).statusCode, 404);
});
