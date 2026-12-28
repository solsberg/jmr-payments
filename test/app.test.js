const test = require('node:test'),
      assert = require('node:assert/strict'),
      crypto = require('crypto'),
      Stripe = require('stripe'),
      firebaseAdmin = require('firebase-admin'),
      { S3Client } = require('@aws-sdk/client-s3');

// In-memory stand-in for the parts of the firebase database the app uses
let data;

function createRef(path) {
  const keys = path.split('/').filter(Boolean);
  return {
    key: keys[keys.length - 1],
    child: childPath => createRef(`${path}/${childPath}`),
    once: async () => {
      const value = keys.reduce((node, key) => node && node[key], data);
      return {val: () => value === undefined ? null : structuredClone(value)};
    },
    update: async values => {
      for (const [subPath, value] of Object.entries(values)) {
        const allKeys = keys.concat(subPath.split('/'));
        const parent = allKeys.slice(0, -1).reduce((node, key) => node[key] ||= {}, data);
        if (value === null) {
          delete parent[allKeys.at(-1)];
        } else {
          parent[allKeys.at(-1)] = structuredClone(value);
        }
      }
    }
  };
}

const database = Object.assign(() => ({ref: (path = '') => createRef(path)}), {
  ServerValue: {TIMESTAMP: 1000}
});
Object.defineProperty(firebaseAdmin, 'database', {value: database});
Object.defineProperty(firebaseAdmin, 'credential', {value: {cert: account => account}});
Object.defineProperty(firebaseAdmin, 'initializeApp', {value: () => ({database})});

// Use the real client, for its signature checks, but with the session lookup replaced
let session;
require.cache[require.resolve('stripe')].exports = apiKey => {
  const stripe = new Stripe(apiKey);
  stripe.checkout.sessions.retrieve = async () => session;
  return stripe;
};

const app = require('../app');

const env = {
  lambdaVersion: 'dev',
  firebase_service_account: '{}',
  stripe_secret_api_key: 'sk_test',
  stripe_payments_webhook_secret: 'whsec_test',
  mailgun_base_url: 'https://mailgun.test',
  mailgun_api_key: 'mailgun-key',
  mailchimp_list_url: 'https://mailchimp.test/lists/1',
  mailchimp_api_key: 'mailchimp-key'
};

function post(path, body, headers) {
  return app.proxyRouter({
    headers: Object.assign({'Content-Type': 'application/json'}, headers),
    stageVariables: env,
    requestContext: {httpMethod: 'POST', resourcePath: path, stage: 'dev'},
    body
  });
}

function deliverWebhook(secret = 'whsec_test') {
  const payload = JSON.stringify({id: 'evt_1', object: 'event', data: {object: {id: session.id}}}, null, 2);
  const signature = new Stripe('sk_test').webhooks.generateTestHeaderString({payload, secret});
  return post('/stripe_payments_webhook', payload, {'Stripe-Signature': signature});
}

let requests, mailchimpStatus, logs;

test.beforeEach(t => {
  logs = [];
  requests = [];
  mailchimpStatus = 200;
  t.mock.method(console, 'log', (...args) => logs.push(args));
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url, options});
    const status = options.method === 'PATCH' ? mailchimpStatus : 200;
    return new Response(JSON.stringify({status}), {status});
  });
  session = {
    id: 'cs_test_1',
    payment_status: 'paid',
    payment_intent: 'pi_1',
    amount_total: 15000,
    metadata: {eventid: 'event1', userid: 'user1'}
  };
  data = {
    events: {event1: {mailchimpGroupId: 'group1'}},
    users: {user1: {email: 'Login@example.com', profile: {first_name: 'A', contact_email: 'Contact@example.com'}}},
    'event-registrations': {event1: {user1: {cart: {roomChoice: 'basic', donation: 5000}}}}
  };
});

const registration = () => data['event-registrations'].event1.user1;

test('webhook records the payment, donation and order', async () => {
  assert.equal((await deliverWebhook()).statusCode, 200);
  assert.deepEqual(registration(), {
    created_at: 1000,
    order: {roomChoice: 'basic', created_at: 1000, applyDiscountCode: null},
    account: {
      payments: {cs_test_1: {
        status: 'paid', checkout_session_id: 'cs_test_1', payment_id: 'pi_1', amount: 15000, created_at: 1000
      }},
      donations: {cs_test_1: {amount: 5000, created_at: 1000}}
    }
  });
});

test('concurrent and repeated webhooks record one payment', async () => {
  await Promise.all([deliverWebhook(), deliverWebhook()]);
  await deliverWebhook();
  assert.deepEqual(Object.keys(registration().account.payments), ['cs_test_1']);
  assert.deepEqual(Object.keys(registration().account.donations), ['cs_test_1']);
});

test('a repeated webhook leaves a newer cart alone', async () => {
  await deliverWebhook();
  registration().cart = {roomChoice: 'premium', donation: 100};
  const before = structuredClone(registration());
  assert.equal((await deliverWebhook()).statusCode, 200);
  assert.deepEqual(registration(), before);
});

test('a pending payment is updated once paid, keeping its key', async () => {
  registration().account = {payments: {'-Nabc': {
    status: 'pending', checkout_session_id: 'cs_test_1', amount: 15000, created_at: 5
  }}};
  await deliverWebhook();
  assert.deepEqual(registration().account.payments, {'-Nabc': {
    status: 'paid', checkout_session_id: 'cs_test_1', payment_id: 'pi_1', amount: 15000, created_at: 5
  }});
});

test('an unpaid session keeps the donation on the order until it is paid', async () => {
  session.payment_status = 'unpaid';
  await deliverWebhook();
  assert.equal(registration().account.payments.cs_test_1.status, 'pending');
  assert.equal(registration().account.donations, undefined);
  assert.equal(registration().order.donation, 5000);

  session.payment_status = 'paid';
  await deliverWebhook();
  assert.equal(registration().account.payments.cs_test_1.status, 'paid');
  assert.equal(registration().account.donations.cs_test_1.amount, 5000);
  assert.equal(registration().order.donation, undefined);
});

test('webhook with a bad signature is rejected', async () => {
  assert.equal((await deliverWebhook('whsec_wrong')).statusCode, 500);
  assert.equal(registration().account, undefined);
});

test('new mailchimp members are created under their contact email', async () => {
  mailchimpStatus = 404;
  assert.equal((await deliverWebhook()).statusCode, 200);
  const hash = crypto.createHash('md5').update('contact@example.com').digest('hex');
  assert.deepEqual(requests.map(r => [r.options.method, r.url]), [
    ['PATCH', `https://mailchimp.test/lists/1/members/${hash}`],
    ['POST', 'https://mailchimp.test/lists/1/members?skip_merge_validation=true']
  ]);
  assert.equal(JSON.parse(requests[1].options.body).email_address, 'contact@example.com');
  assert.equal(requests[0].options.headers.Authorization, 'Basic ' + btoa('api:mailchimp-key'));
});

test('mailchimp being unreachable does not fail the webhook', async t => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  assert.equal((await deliverWebhook()).statusCode, 200);
  assert.equal(registration().account.payments.cs_test_1.status, 'paid');
});

test('templateEmail sends the text and html templates', async () => {
  const response = await post('/templateEmail', JSON.stringify({template: 'bambam_invite', to: 'to@example.com'}));
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, '{}');
  const form = requests[0].options.body;
  assert.equal(requests[0].url, 'https://mailgun.test/messages');
  assert.equal(form.get('to'), 'to@example.com');
  assert.match(form.get('text'), /TEST ENVIRONMENT/);
  assert.ok(form.get('html'));
});

test('templateEmail works without an html template', async () => {
  await post('/templateEmail', JSON.stringify({template: 'confirmation_paid'}));
  assert.equal(requests[0].options.body.has('html'), false);
});

for (const [name, exists, commands] of [
  ['stores a missing backup', false, ['HeadObjectCommand', 'PutObjectCommand']],
  ['keeps an existing backup', true, ['HeadObjectCommand']]
]) {
  test(`init ${name}`, async t => {
    const sent = [];
    t.mock.method(S3Client.prototype, 'send', async command => {
      sent.push(command);
      if (command.constructor.name === 'HeadObjectCommand' && !exists) {
        throw Object.assign(new Error(), {name: 'NotFound'});
      }
    });
    const response = await post('/init', '{}');
    assert.equal(typeof JSON.parse(response.body).timestamp, 'number');
    assert.deepEqual(sent.map(command => command.constructor.name), commands);
    if (!exists) {
      assert.match(sent[1].input.Key, /^DEV-\d{4}-\d\d-\d\d$/);
      assert.deepEqual(JSON.parse(sent[1].input.Body), data);
    }
  });
}
