const test = require('node:test'),
      assert = require('node:assert/strict'),
      crypto = require('crypto'),
      firebaseAdmin = require('firebase-admin');

// Uses the real library with a throwaway key: its token code depends on packages
// that have broken on new Node versions.
test('firebase-admin signs custom tokens and checks ID tokens', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
    publicKeyEncoding: {type: 'spki', format: 'pem'}
  });
  const app = firebaseAdmin.initializeApp({
    credential: firebaseAdmin.credential.cert({
      project_id: 'test', client_email: 'test@example.com', private_key: privateKey
    })
  }, 'auth-test');

  const [header, payload, signature] = (await app.auth().createCustomToken('user1')).split('.');
  assert.equal(JSON.parse(Buffer.from(payload, 'base64url')).uid, 'user1');
  assert.ok(crypto.verify('sha256', Buffer.from(`${header}.${payload}`), publicKey, Buffer.from(signature, 'base64url')));

  await assert.rejects(app.auth().verifyIdToken('not-a-token'), {code: 'auth/argument-error'});
});
