/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    const prod = input?.stage === "prod";
    return {
      name: "jmr-payments",
      home: "aws",
      removal: prod ? "retain" : "remove",
      protect: prod,
      version: "4.17.2",
      providers: {
        aws: {
          // Newer than SST's default, which rejects the Node 26 runtime
          version: "7.58.0",
          region: "us-east-1",
          // Never fall back to the default credentials, which may be for another account
          profile: process.env.JMR_AWS_PROFILE ?? "claudia",
          allowedAccountIds: ["475581943575"],
        },
      },
    };
  },
  async run() {
    const prod = $app.stage === "prod";

    // Setting names used by the app, mapped to the SST secrets that hold them
    const { default: settings } = await import("./src/settings.json");
    const secrets = Object.entries(settings).map(([name, secretName]) =>
      // The email override is optional
      name === "admin_override_to_address" ? new sst.Secret(secretName, "") : new sst.Secret(secretName)
    );

    // These already exist and are shared with the Claudia deployment, so they are
    // only referenced by ARN and never managed by SST.
    const { accountId } = await aws.getCallerIdentity();
    const tokenTableArn = `arn:aws:dynamodb:us-east-1:${accountId}:table/jmr-payments-token-cache`;
    const backupBucketArn = "arn:aws:s3:::jmr-payments-backup";

    // The app's router sends the CORS headers and answers preflight requests. API
    // Gateway strips those headers if it has any CORS configuration, including the
    // empty one that SST sets for `cors: false`.
    const api = new sst.aws.ApiGatewayV2("Api", {
      cors: false,
      transform: {
        api: (args) => {
          args.corsConfiguration = undefined;
        },
      },
    });

    api.route("$default", {
      handler: "src/lambda.handler",
      // Not in SST's types as of v4.17.2, which also has no build target for it
      runtime: "nodejs26.x" as any,
      nodejs: { format: "cjs", esbuild: { target: "es2024" } },
      timeout: "29 seconds",
      link: secrets,
      environment: {
        LAMBDA_VERSION: prod ? "prod" : "dev",
        NODE_ENV: prod ? "production" : "development",
      },
      copyFiles: [{ from: "templates" }, { from: "data" }],
      permissions: [
        {
          actions: ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:DeleteItem"],
          resources: [tokenTableArn],
        },
        {
          actions: ["s3:GetObject", "s3:PutObject"],
          resources: [`${backupBucketArn}/*`],
        },
        {
          // Without this, S3 reports a missing backup as forbidden rather than not found
          actions: ["s3:ListBucket"],
          resources: [backupBucketArn],
        },
      ],
    });

    return { url: api.url };
  },
});
