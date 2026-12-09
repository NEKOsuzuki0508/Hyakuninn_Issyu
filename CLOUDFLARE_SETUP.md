# Cloudflare Worker connection

The web app is hosted by GitHub Pages. Its save and load API is the Cloudflare
Worker configured in `wrangler.toml` (`hyakunin-isshu-save`).

The GitHub Actions workflow tests the Worker and its CORS responses whenever
Worker files change. It deploys only after both Cloudflare repository secrets
are configured; otherwise the tests still run and the deploy step is skipped.

## Connect the deployment

1. In the Cloudflare account that owns the `hyakunin-isshu-save` Worker, create
   an API token with the minimum Workers edit permission needed to deploy this
   existing Worker. Do not put the token in a source file or commit it.
2. In this GitHub repository, open **Settings → Secrets and variables → Actions**
   and add these repository secrets:
   - `CLOUDFLARE_API_TOKEN`: the token value
   - `CLOUDFLARE_ACCOUNT_ID`: the account ID that owns the Worker and KV namespace
3. Open **Actions → Test and deploy Cloudflare Worker** and choose **Run workflow**.
   The workflow runs the CORS tests before deploying.

The account must also contain the KV namespace ID already listed in
`wrangler.toml`. GitHub Pages hosting remains separate from this Worker deploy.

