# Plan: convert jmr-payments from Claudia.js to SST

Status: Phase 1 code complete on branch `sst-phase-1`, not yet deployed (2026-12-28)

## Why

jmr-payments is a Node.js web API on AWS Lambda, built and deployed with [Claudia.js](https://github.com/claudiajs/claudia), which is discontinued. Claudia's API builder also finishes requests through `context.done`, which Lambda no longer supports from Node 24 onwards, so the app can't move to a current Node version until the builder is replaced.

## Approach

Keep the endpoint logic, replace Claudia's builder with a small router in this repo, and run the SST API beside the old one until cutover. Both can share Firebase, the DynamoDB token table and the S3 backup bucket, so no data needs to move.

| Now | With SST |
|---|---|
| API Gateway REST API with dev/prod stages | `ApiGatewayV2` with one `$default` route, separate dev/prod stacks |
| Stage variables | `sst.Secret` for secrets, `environment` for other settings |
| Firebase key files in the deployed package | One secret per stage |
| `claudia-api-builder` | `src/router.js` in this repo |
| Claudia-managed Lambda | Node 26 Lambda managed by SST |

## Open questions

- [ ] Which AWS profile and account ID belong to JMR?
- [ ] Does the API already have a custom domain, and where is `menschwork.org` DNS hosted?
- [ ] What are the live Lambda settings? They have not been inspected yet (see Phase 0).

None of these block Phase 1.

## Fix first, separately from the migration

- [ ] **Secure `/templateEmail`.** It has no authentication and lets the caller choose the sender, recipient and content, so anyone with the URL could send email through the Mailgun account. Check `/adminEmail` too: its route has no authentication either.

## Phase 0: Preparation

- [ ] Create an AWS CLI profile for the JMR account. Never deploy with the default credentials, which may point to an unrelated account.
- [ ] Record the live Lambda timeout, memory, `NODE_ENV`, IAM permissions, stage variable names and any custom domain.
- [ ] List every API caller: registration frontend, WordPress, Stripe and any scheduled jobs.
- [x] Commit the pending `contact_email` change, with `getContactEmail` handling users who have no `profile`.

## Phase 1: Make the code portable

This phase can ship through the existing Claudia setup. Keep that deployment on its current Lambda runtime until the new router is live.

- [x] **Capture current behaviour in tests**, using sample API Gateway events against the existing builder.
- [x] **Add the router.** Keep `api.get`, `api.post`, `ApiResponse` and the `request` fields (`body`, `rawBody`, `queryString`, `normalizedHeaders`, `env`) so handlers barely change. It needs to accept both the current REST API events and the HTTP API events SST will send. Preserve:
  - the exact raw body, decoded if base64-encoded, for Stripe signature checks
  - thrown errors as a 500 with `{"errorMessage": ...}`
  - `undefined` results as `{}`
  - an empty object for a missing query string
  - routes declared with or without a leading slash
- [x] **Export an async handler** instead of using callbacks or `context.done`.
- [x] **Fix file loading for bundling.** `require('data/...')` and the dynamic Firebase config `require` won't bundle reliably. Load the Firebase key from a secret, and read `templates/` and `data/` as files copied into the package.
- [x] **Replace `request` with `fetch`** for Mailgun and Mailchimp. `fetch` does not reject on HTTP error statuses, so check them explicitly.
- [x] **Replace `aws-sdk` v2 with `@aws-sdk/client-s3`.** The `NotFound` check in `/init` changes from `err.code` to `err.name`.
- [x] **Make Stripe fulfilment idempotent**, keyed on the checkout session ID. Retries or overlapping webhooks could otherwise record a payment twice.

Remaining before Phase 2:

- [ ] Deploy to the Claudia dev stage and run the Phase 3 checks there.
- [ ] Deploy to prod through Claudia.

Claudia ignores `yarn.lock`: a normal deploy resolves the latest matching packages, which now include `@firebase/*` versions that require Node 24.12 or later. The tests still pass with those on Node 20, but to deploy the locked versions instead, do a clean `yarn install --frozen-lockfile --production` and deploy with `--use-local-dependencies`.

The live Lambda must be on Node 20 or later, which the AWS SDK requires.

## Phase 2: Add SST

Sketch only; not yet tested:

```ts
export default $config({
  app(input) {
    const prod = input?.stage === "prod";
    return {
      name: "jmr-payments",
      home: "aws",
      removal: prod ? "retain" : "remove",
      protect: prod,
      providers: { aws: { region: "us-east-1", profile: "<jmr-profile>" } },
    };
  },
  async run() {
    const prod = $app.stage === "prod";
    const secrets = [
      new sst.Secret("StripeSecretApiKey"),
      new sst.Secret("FirebaseServiceAccount"),
      // ...one per remaining secret
    ];
    const api = new sst.aws.ApiGatewayV2("Api", {
      cors: {
        allowOrigins: [prod ? "https://register.menschwork.org" : "*"],
        maxAge: "300 seconds",
      },
      // domain: "<api domain>",
    });
    api.route("$default", {
      handler: "src/lambda.handler",
      runtime: "nodejs26.x" as any, // not in SST's types as of v4.17.2
      nodejs: { esbuild: { target: "es2024" } },
      timeout: "29 seconds",
      link: secrets,
      environment: {
        LAMBDA_VERSION: prod ? "prod" : "dev",
        NODE_ENV: prod ? "production" : "development",
      },
      copyFiles: [{ from: "templates" }, { from: "data" }],
      // permissions: existing token table and backup bucket ARNs
    });
    return { url: api.url };
  },
});
```

- [ ] Pin the SST version, and restrict the AWS provider to the JMR account ID if the provider accepts that setting.
- [ ] Map secrets and environment settings to the current `request.env` names in one place, by assigning them to `api.env` before exporting `api.proxyRouter` as the handler. Names in use:
  - `lambdaVersion`
  - `stripe_secret_api_key`, `stripe_payments_webhook_secret`
  - `jmr_registration_stripe_product_id`, `menschwork_donation_stripe_product_id`
  - `firebase_database_url`
  - `firebase_service_account` (new: the key file's JSON; without it, the app reads `config/`)
  - `mailgun_api_key`, `mailgun_base_url`
  - `mailchimp_api_key`, `mailchimp_list_url`
  - `wordpress_api_token`
  - `admin_override_to_address`
- [ ] Reference the existing table (`jmr-payments-token-cache`) and bucket (`jmr-payments-backup`) by ARN only, so SST can't replace or delete them. Grant only the access the code uses.
- [ ] Check whether the frontend relies on `Access-Control-Allow-Credentials: true`, which Claudia currently sends.
- [ ] If `firebase-admin` doesn't bundle cleanly, add it to `nodejs.install`.
- [ ] Make the git-ignored `data/` files available wherever deploys run.

### Node version

Target Node 26, which matches the updated `.nvmrc`. Lambda supports `nodejs26.x`, with deprecation scheduled for April 30, 2029. SST v4.17.2 doesn't list it, but its source shows no check that rejects it. This has not been proven with a deployment, so verify it on dev. The test suite passes on Node 26, which needed newer `jwa` versions in `yarn.lock` (1.4.2 and 2.0.2): older ones fail to load there and take `firebase-admin` down with them. If it fails, use `nodejs24.x`, which SST supports officially, and drop the type cast and `target` override.

## Phase 3: Test on dev

- [ ] Login, WordPress `/authenticate` and `/fetchToken`
- [ ] Checkout, with a signed Stripe test webhook
- [ ] The same webhook delivered twice records one payment
- [ ] Discount codes, external payments and cancellation
- [ ] Email templates, and Mailchimp for both new and existing members
- [ ] `/init` backup
- [ ] CORS from a browser

## Phase 4: Production cutover

Schedule this outside a busy registration period.

1. Deploy prod and smoke-test the read-only endpoints.
2. Switch the frontend and WordPress to the new URL, ideally a custom domain.
3. Add the new Stripe webhook endpoint with its own signing secret, then disable the old one.
4. Watch logs, Stripe deliveries and recorded payments.

**Rollback:** restore the old URLs in the frontend and WordPress, re-enable the old Stripe endpoint, and disable the new one. The old API stays deployed until Phase 5.

## Phase 5: Clean up

- [ ] After a quiet period, remove the old API Gateway API, Lambda function and IAM role. **Keep the DynamoDB table and S3 bucket.**
- [ ] Remove `claudia.json` and the `claudia-api-builder` dependency.
- [ ] Update the README with SST setup, secrets and deploy steps.

## References

- [SST config](https://sst.dev/docs/reference/config/)
- [SST ApiGatewayV2](https://sst.dev/docs/component/aws/apigatewayv2/)
- [SST Function](https://sst.dev/docs/component/aws/function/)
- [SST Secret](https://sst.dev/docs/component/secret/)
- [Lambda runtimes](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html)
- [Lambda Node.js handlers](https://docs.aws.amazon.com/lambda/latest/dg/nodejs-handler.md)
