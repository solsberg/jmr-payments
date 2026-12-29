// Minimal router for API Gateway proxy events. Supports REST API (v1) events, as
// deployed by Claudia, and HTTP API (v2) events, as deployed by SST.

const DEFAULT_CORS_HEADERS = 'Content-Type,Authorization,X-Amz-Date,X-Api-Key,X-Amz-Security-Token';

// Only read by the Claudia CLI, which applies them to the REST API on deployment.
const BINARY_MEDIA_TYPES = [
  'image/webp',
  'image/*',
  'image/jpg',
  'image/jpeg',
  'image/gif',
  'image/png',
  'application/octet-stream',
  'application/pdf',
  'application/zip'
];

class ApiResponse {
  constructor(response, headers, code) {
    this.response = response;
    this.headers = headers;
    this.code = code;
  }
}

class ApiRouter {
  constructor() {
    this.ApiResponse = ApiResponse;
    // Settings exposed as request.env. REST API stage variables take precedence.
    this.env = {};
    this.routes = {};
    this.getCorsOrigin = () => '*';
    this.maxAge = undefined;
    // Lambda and the Claudia CLI call this without its instance.
    this.proxyRouter = this.proxyRouter.bind(this);
  }

  get(route, handler) {
    this.addRoute('GET', route, handler);
  }

  post(route, handler) {
    this.addRoute('POST', route, handler);
  }

  addRoute(method, route, handler) {
    const path = '/' + route.replace(/^\//, '');
    this.routes[path] = Object.assign({}, this.routes[path], {[method]: handler});
  }

  corsOrigin(handler) {
    this.getCorsOrigin = handler;
  }

  corsMaxAge(seconds) {
    this.maxAge = seconds;
  }

  // Describes the API to the Claudia CLI. Can be removed along with Claudia.
  apiConfig() {
    const routes = {};
    for (const [path, methods] of Object.entries(this.routes)) {
      routes[path.slice(1)] = Object.fromEntries(Object.keys(methods).map(method => [method, {}]));
    }
    return {
      version: 4,
      routes,
      corsHandlers: true,
      corsMaxAge: this.maxAge,
      binaryMediaTypes: BINARY_MEDIA_TYPES
    };
  }

  // The Lambda handler.
  async proxyRouter(event) {
    const {method, path} = getRoutingInfo(event);

    let request;
    try {
      request = createRequest(event, this.env);
    } catch (err) {
      return {
        statusCode: 500,
        headers: {'Content-Type': 'text/plain'},
        body: err.message
      };
    }

    const methods = this.routes[path] || {};
    const corsHeaders = this.corsHeaders(request, Object.keys(methods));

    if (method === 'OPTIONS') {
      return {statusCode: 200, headers: corsHeaders, body: ''};
    }

    const handler = methods[method];
    if (!handler) {
      return createResponse(404, corsHeaders, {errorMessage: `no handler for ${method} ${path}`});
    }

    try {
      const result = await handler(request);
      if (result instanceof ApiResponse) {
        return createResponse(result.code || 200, Object.assign({}, corsHeaders, result.headers), result.response);
      }
      return createResponse(200, corsHeaders, result);
    } catch (err) {
      console.log(err instanceof Error ? err.stack : err);
      return createResponse(500, corsHeaders, {errorMessage: getErrorMessage(err)});
    }
  }

  corsHeaders(request, methods) {
    return {
      'Access-Control-Allow-Origin': this.getCorsOrigin(request),
      'Access-Control-Allow-Headers': DEFAULT_CORS_HEADERS,
      'Access-Control-Allow-Methods': methods.sort().concat('OPTIONS').join(','),
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Max-Age': String(this.maxAge || 0)
    };
  }
}

function getRoutingInfo(event) {
  const context = (event && event.requestContext) || {};
  if (context.http) {
    // HTTP API paths include the stage name, unless it is the default stage
    const prefix = `/${context.stage}/`;
    const path = event.rawPath.startsWith(prefix) ? event.rawPath.slice(prefix.length - 1) : event.rawPath;
    return {method: context.http.method, path};
  }
  if (context.httpMethod && context.resourcePath) {
    return {method: context.httpMethod, path: context.resourcePath};
  }
  throw new Error('event does not contain routing information');
}

function createRequest(event, env) {
  const headers = event.headers || {};
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value])
  );
  const rawBody = event.isBase64Encoded ?
    Buffer.from(event.body || '', 'base64').toString('utf8') :
    event.body || '';

  let body = rawBody;
  if ((normalizedHeaders['content-type'] || '').split(';')[0] === 'application/json') {
    try {
      body = JSON.parse(rawBody || '{}');
    } catch (err) {
      throw new Error('The content does not match the supplied content type');
    }
  }

  return {
    body,
    rawBody,
    headers,
    normalizedHeaders,
    queryString: event.queryStringParameters || {},
    env: Object.assign({}, env, event.stageVariables)
  };
}

function createResponse(statusCode, headers, contents) {
  return {
    statusCode,
    headers: Object.assign({'Content-Type': 'application/json'}, headers),
    body: contents === undefined || contents === '' ? '{}' : JSON.stringify(contents)
  };
}

function getErrorMessage(err) {
  const contents = err instanceof Error && err.message ? err.message : err;
  if (!contents) {
    return '';
  }
  return typeof contents === 'object' ? JSON.stringify(contents) : String(contents);
}

module.exports = ApiRouter;
