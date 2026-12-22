# Kitestring

For installation, connection, verification or recovery follow [SKILL.md](SKILL.md).

- Authenticate before reading the body. Keep personal and Access credentials mutually exclusive; missing or ambiguous configuration fails closed. Only personal deployments enable workers.dev. Preview URLs stay off.
- Preview is read-only. Check collisions before provisioning. Upload the personal secret with the initial Worker version or verify the Access policy before deployment. Keep credentials out of logs, arguments, packages and source control.
- Keep integrations dependency-free, preserve the legacy Pi root export and test full traces across retries, history, tools and errors. The integrations are published separately, so apply credential and export changes to each.
- Run `npm ci`, `npm test`, `npm run build` and `npm run test:pack`. Tests use simulated services. Live provisioning, trace submission and publication require explicit approval.
