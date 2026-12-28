// Both functions resolve to {ok, status, body} for any HTTP status, and reject
// only if no response was received.

function sendJson(method, url, apiKey, payload) {
  return send(method, url, apiKey, JSON.stringify(payload), {'Content-Type': 'application/json'});
}

function postForm(url, apiKey, fields) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    for (const item of [].concat(value)) {
      if (item !== undefined && item !== null) {
        form.append(name, item);
      }
    }
  }
  return send('POST', url, apiKey, form);
}

async function send(method, url, apiKey, body, headers) {
  const response = await fetch(url, {
    method,
    headers: Object.assign({
      Authorization: 'Basic ' + Buffer.from('api:' + apiKey).toString('base64')
    }, headers),
    body
  });
  const text = await response.text();
  return {ok: response.ok, status: response.status, body: parseBody(text)};
}

function parseBody(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return text;
  }
}

module.exports = { sendJson, postForm };
