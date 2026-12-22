# CI/CD branch handoff: `codex/fix-merchant-build`

This note summarizes the changes for the development team and explains how to bring them into `develop-copy` and use the GitHub Actions workflows.

## Current branch and changes

Source branch: [`codex/fix-merchant-build`](https://github.com/raghu-Alekya/pinaka-commerce-hub/tree/codex/fix-merchant-build)

Pull request: [#507](https://github.com/raghu-Alekya/pinaka-commerce-hub/pull/507)

The branch contains two commits:

- `6906217` — scopes service TypeScript builds and repairs compile errors across the service projects.
- `6913f37` — adds `environment: production` to the ECS workflow's `build` job so its GitHub OIDC token matches the AWS role trust policy.

The first change gives each service an appropriate build TypeScript configuration and corrects the TypeScript issues that prevented the service builds. The second addresses the failure in the manually triggered ECS run: AWS rejected `sts:AssumeRoleWithWebIdentity` because the build job did not request the `production` GitHub environment. The deploy job already requested it.

## Validation status

- GitHub CI passed after both commits: [run #51128555833](https://github.com/raghu-Alekya/pinaka-commerce-hub/actions/runs/51128555833). Its Nx report says all affected service build tasks succeeded.
- The original manual ECS run failed at AWS OIDC authentication: [run #51127455644](https://github.com/raghu-Alekya/pinaka-commerce-hub/actions/runs/51127455644).
- The OIDC configuration fix is now in the branch, but the ECS workflow has not yet been run again. Therefore, CI validation is confirmed; the corrected AWS authentication, ECR push, and ECS deployment still need a successful manual run to confirm end to end.

## Bring the changes into `develop-copy`

The existing PR #507 currently targets `codex/ecs-cicd-from-main`. For the team's requested destination, update its base branch to `develop-copy` if GitHub allows it and review the resulting diff and checks. Otherwise, open a new PR with:

- **Base:** `develop-copy`
- **Compare:** `codex/fix-merchant-build`

Ask the team to review and merge that PR. This lets GitHub run CI against the actual destination branch and preserves the review history. Resolve any conflicts in the PR branch, then wait for required checks before merging. Do not assume that merging to `develop-copy` triggers a production deploy: the workflow's automatic push trigger is currently configured for `main` only.

If the team intentionally uses direct pushes to `develop-copy` and has permission, they can merge the branch locally instead:

```bash
git fetch origin
git switch develop-copy
git pull --ff-only origin develop-copy
git merge --no-ff origin/codex/fix-merchant-build
git push origin develop-copy
```

Use the team's actual Git remote name if it is not `origin`. Prefer the PR path when branch protection or review is required.

## Run CI checks

For ordinary code changes, push a feature branch and open or update a PR. The `CI` workflow runs the affected-project validation for PR changes. The CI result is visible under **Actions → CI** and on the PR's **Checks** tab.

After the changes are merged into `develop-copy`, developers can also use the ECS workflow's manual dispatch to validate and deploy a selected service. A manual dispatch runs lint, tests, and build for the selected service before attempting deployment.

## Manually build and deploy an ECS service from GitHub

The **Build and deploy ECS services** workflow is a production deployment workflow. A successful manual run builds and pushes an ARM64 image to ECR, updates that service's ECS task definition, and waits for ECS to become stable.

1. Open the repository's **Actions** tab.
2. Select **Build and deploy ECS services**.
3. Select **Run workflow**.
4. In the branch dropdown, select the branch containing the workflow change. For the current handoff branch, select `codex/fix-merchant-build`. After the team merges the PR, select `develop-copy` to test that branch.
5. Select a service from the `service` input. Choose one service for a focused rollout; `all` builds and deploys every listed service.
6. Click **Run workflow** and open the new run to follow the `detect`, `validate`, `build`, and `deploy` jobs.
7. Confirm the run completes successfully and inspect the deploy summary for the ECS service's running and desired task counts.

The workflow uses AWS region `us-east-1`, ECS cluster `pinaka-commerce-hub`, and GitHub OIDC role `PinakaGitHubActionsDeployRole`. No AWS access key is needed in GitHub secrets. The build and deploy jobs must both use the GitHub `production` environment for the configured AWS trust policy. If that environment has required reviewers, approve the deployment in GitHub when prompted.

### Automatic deployment behavior

The workflow also deploys affected services when changes are pushed to `main` under the configured application, library, package, and build configuration paths. It is not configured to auto-deploy on pushes to `develop-copy`. Manual dispatch is available for branch testing, but it deploys to the configured production ECS cluster; select the service and branch carefully.

## Adding a service to manual deployments

The workflow's service choice list and service-to-port mapping are explicit. Before adding a service, confirm its Nx project name, Dockerfile/build arguments, container port, ECR repository, ECS service name, and matching container name in the ECS task definition. Then update the workflow's `workflow_dispatch.inputs.service.options`, the allowed services list in the `detect` job, and the `case` mapping in the image build step. Validate on a feature branch and run a single-service dispatch before adding the service to automatic production deployments.

