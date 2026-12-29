# Plan: convert jmr-payments from Claudia.js to SST

Status: Phase 1 on the Claudia dev stage; Phase 2 deployed to the SST dev stage, Phase 3 testing in progress (2026-12-28)

## Why

jmr-payments is a Node.js web API on AWS Lambda, built and deployed with [Claudia.js](https://github.com/claudiajs/claudia), which is discontinued. Claudia's API builder also finishes requests through `context.done`, which Lambda no longer supports from Node 24 onwards, so the app can't move to a current Node version until the builder is replaced.

## Approach

Keep the endpoint logic, replace Claudia's builder with a small router in this repo, and run the SST API beside the old one until cutover. Both can share Firebase, the DynamoDB token table and the S3 backup bucket, so no data needs to move.

| Now | With SST |
|---|---|
| API Gateway REST API with dev/prod stages | `ApiGatewayV2` with one `$default` route, separate dev/prod stacks |
| Stage variables | `sst.Secret` for every setting, mapped in `src/settings.json` |
| Firebase key files in the deployed package | One secret per stage |
| `claudia-api-builder` | `src/router.js` in this repo |
| Claudia-managed Lambda | Node 26 Lambda managed by SST |

## Open questions

- [x] Which AWS profile and account ID belong to JMR? The `claudia` profile, account 475581943575.
- [ ] Should the new API have a custom domain, and where is `menschwork.org` DNS hosted? The registration frontend calls the raw API Gateway URL today.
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

- [x] Deploy to the Claudia dev stage and run the Phase 3 checks there.
- [ ] Deploy to prod through Claudia.

Claudia ignores `yarn.lock`: a normal deploy resolves the latest matching packages, which now include `@firebase/*` versions that require Node 24.12 or later. The tests still pass with those on Node 20, but to deploy the locked versions instead, do a clean `yarn install --frozen-lockfile --production` and deploy with `--use-local-dependencies`.

The live Lambda must be on Node 20 or later, which the AWS SDK requires.

## Phase 2: Add SST

The code is in place: `sst.config.ts`, `src/lambda.js` (entry point) and `src/settings.json` (setting names). The config typechecks, and the function has been bundled with SST's build settings and run locally on Node 24 and 26. The dev stage is deployed at `https://f7xc0jgl56.execute-api.us-east-1.amazonaws.com`.

- [x] Pin the SST version and an AWS profile.
- [x] Map the settings to `request.env` in one place. All of them are secrets, so no values are kept in the repo.
- [x] Reference the existing table and bucket by ARN only, with access limited to what the code uses.
- [x] Keep the current CORS headers, by leaving CORS to the app's router rather than API Gateway.
- [x] Confirm that `firebase-admin` bundles cleanly.
- [x] Confirm the AWS profile and account.
- [x] Set the dev secrets, then deploy dev.
- [x] Add a Stripe test webhook for the new URL, set its signing secret, and redeploy.

### Deploying dev

`sst.config.ts` uses the `claudia` AWS profile, and only allows account 475581943575. If yours has another name, set `JMR_AWS_PROFILE`. The first command below shows which account it belongs to; **check that before going further**. The first SST command that connects to AWS also creates SST's own state bucket in that account.

```sh
export JMR_AWS_PROFILE=claudia
aws sts get-caller-identity --profile $JMR_AWS_PROFILE

# Copy the settings from the Claudia stage
umask 077
aws apigateway get-stage --rest-api-id jm43540w46 --stage-name dev \
  --region us-east-1 --profile $JMR_AWS_PROFILE | node scripts/stage-settings.js > /tmp/jmr-dev.env
yarn sst secret load /tmp/jmr-dev.env --stage dev
rm /tmp/jmr-dev.env
yarn sst secret set FirebaseServiceAccount --stage dev < config/firebaseAccountConfig-dev.json

yarn sst diff --stage dev
yarn sst deploy --stage dev
```

- The script reports any setting that has no stage variable. `firebase_service_account` is expected, and `admin_override_to_address` is optional. The deploy fails if any other secret is missing.
- After loading, compare `yarn sst secret list --stage dev` with the stage variables, in case a value contains characters the file format treats specially.
- The new URL needs its own Stripe test webhook endpoint. Set its signing secret as `StripePaymentsWebhookSecret` and deploy again, or signature checks will fail.
- Always pass `--stage`. Without it, SST uses a personal stage named after your user.
- Deploys need the git-ignored `data/` files to be present.

### Node version

Node 26, which matches `.nvmrc`. Lambda has deprecation scheduled for April 30, 2029. The dev stage runs on it.

- SST v4.17.2 doesn't list `nodejs26.x`, and its default AWS provider (7.20.0) rejects it, so `sst.config.ts` pins provider 7.58.0. Once SST supports it, drop that pin, the type cast and the `target` override.
- The app needs the `jwa` versions in `yarn.lock` (1.4.2 and 2.0.2). Older ones fail to load on Node 26 and take `firebase-admin` down with them.

## Phase 3: Test on dev

- [ ] Login, WordPress `/authenticate` and `/fetchToken`
- [ ] Checkout, with a signed Stripe test webhook
- [ ] The same webhook delivered twice records one payment
- [ ] Discount codes, external payments and cancellation
- [ ] Email templates, and Mailchimp for both new and existing members
- [ ] `/init` backup
- [ ] CORS from a browser (the headers already match the Claudia dev stage)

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
