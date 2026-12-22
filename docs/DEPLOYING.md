# Deploying

Everything deploys from GitHub when a PR is merged into `main`
(`.github/workflows/deploy-pages.yml`, named **Deploy**):

1. **test**: typecheck, unit and integration tests.
2. **backend-changes**: has anything in `functions/`, `shared/`,
   `firestore.rules`, `firestore.indexes.json` or `firebase.json` changed since
   the commit tagged `backend-deployed`?
3. **backend** (only if it changed): waits for approval in the `production`
   environment, then runs `firebase deploy --only functions,firestore`, then
   moves the `backend-deployed` tag to this commit.
4. **build**: builds the website and publishes it to the `gh-pages` branch.
   It waits for step 3, so the site and backend go live together. If the backend
   deploy fails or is rejected, the website isn't deployed either.

On your phone: merge the PR → GitHub notifies you that **Deploy** is waiting for
review → **Review deployments** → tick `production` → **Approve and deploy**.
A website-only change needs no approval.

Comparing against the tag (not just the latest push) means a backend change is
never lost: if a deploy is cancelled or rejected, the next merge deploys it.
To skip a backend deploy for now, reject it; to get it out later, re-run the
**Deploy** workflow from the Actions tab (Run workflow) and approve.

`npm run deploy:backend` from a computer still works. It doesn't move the tag,
so the next merge redeploys the same code, which is harmless.

## One-time setup

### 1. A deploy key for GitHub (Google Cloud console, best on a computer)

1. https://console.cloud.google.com → choose the project **stock-game-57aca**.
2. **IAM & Admin → Service Accounts → Create service account**. Name:
   `github-deploy` → **Create and continue**.
3. Grant these roles:
   - Firebase Admin
   - Cloud Functions Admin
   - Service Account User
   - Cloud Scheduler Admin (for the scheduled functions)
   - API Keys Viewer

   → **Continue** → **Done**.
4. Open `github-deploy` → **Keys → Add key → Create new key → JSON → Create**.
   A file downloads. It's a password: don't email it or paste it into chat.

### 2. The `production` environment (GitHub, phone is fine)

1. Repo → **Settings → Environments → New environment** → name `production`
   → **Configure environment**.
2. Tick **Required reviewers**, add yourself, **Save protection rules**.
3. **Deployment branches and tags** → **Selected branches and tags** → add
   `main`.
4. **Environment secrets → Add environment secret** → name
   `FIREBASE_DEPLOY_KEY`, value: the **entire contents** of the JSON file →
   **Add secret**. Then delete the downloaded file.
5. Install the GitHub mobile app and allow notifications, so approval requests
   reach your phone.

Do this **before** merging the PR that adds this workflow. Otherwise the first
backend deploy fails for lack of the key, and website deploys wait until it's fixed.

### If a deploy fails

Open the failed **backend** job in the Actions tab. A message naming a missing
permission or role means: add that role to `github-deploy` (IAM & Admin → IAM →
edit the account), then **Re-run failed jobs**.
