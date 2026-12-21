# Managed setup: Cloudflare Access

Choose this path for a custom hostname or centrally managed, independently revocable client credentials. This project's managed preset uses a custom domain and Service Auth instead of the personal bearer credential. Existing Access installations need no migration.

## New proxy

1. Complete the [local tooling and login steps](../README.md#1-get-ready). A workers.dev address isn't needed. Confirm the intended account has an active [Cloudflare DNS zone](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/), a [Zero Trust team](https://developers.cloudflare.com/cloudflare-one/setup/) and permissions for Workers, custom domains and Access. If the user lacks these, offer personal setup instead. DNS migration and billing changes require separate approval.
2. Pick an unused hostname one level below that zone. Preview with the confirmed values:

   ```sh
   npm run setup -- --account-id ACCOUNT_ID --auth access --hostname otel.example.com
   ```

3. Confirm the preview checks the expected account and hostname. Use the same optional `--profile NAME` on preview and apply. Enable **Agent tracing** with Cloudflare storage at the printed settings link.
4. After approval repeat the exact command with `--apply`. Setup saves the one-year service token locally, creates an Access application restricted to that token, then deploys the Worker with workers.dev and preview URLs disabled. The Worker checks the signed Access assertion against the team issuer and application audience.
5. Continue with [verification](../README.md#3-verify-the-endpoint) and client installation.

## Existing endpoint

The owner should issue a separate service token for each client and include it in the application's Service Auth policy. Use the [Pi credential guide](../integrations/pi/README.md#credentials) or send `CF-Access-Client-Id` and `CF-Access-Client-Secret` at runtime. A personal token cannot authenticate to an Access deployment.

## Recovery

- Partial setup: inspect the application and token named `Agent traces: <hostname>`. If the secret could not be saved, revoke the newly created token. Inspect Worker and domain ownership before manual recovery. Don't rerun setup over partial resources.
- 403 or login redirect: check service token, expiration and policy. 401: check the Access team and audience.
- Rotation: add a replacement token to the policy, update the client securely and verify before revoking the old token. Retiring the proxy: remove the Worker and domain before deleting the Access application.
