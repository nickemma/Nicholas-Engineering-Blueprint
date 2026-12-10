# Optional · Run Switchyard in an AWS lab

Use a dedicated sandbox account and region. The local gate requires neither.

The Blueprint can't run these steps for you, so the "Expect" notes below are what to look for, not captured output. They follow from the plan the lessons reviewed (71 resources with an alert email set) and from AWS's documented behaviour. If what you see differs, stop and find out why before going on. Before provisioning, review the NAT, RDS, load balancer, and task costs for the chosen region. Budget notifications are alerts. Charges can continue until you remove the resources.

1. Build the two images with `bash ops/build-images.sh /path/to/core03 /path/to/rds-ca.pem switchyard:lab switchyard-migrations:lab`. Obtain the RDS CA bundle from AWS. Publish both images to your sandbox registry, record their digest references, and verify that they contain the expected application and migration files. [Amazon RDS certificates](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html)
2. Supply the image digests, a regional ACM certificate ARN, an approved client IPv4 CIDR, and the budget email in a local variable file. Point the certificate's DNS name to the resulting load balancer. Review the bootstrap plan with `services_enabled = false`, then apply the reviewed plan.

   **Expect:** the plan to end `Plan: 71 to add, 0 to change, 0 to destroy.`, the same resources as your lesson 05 peek with an email set, and the apply to take a while (the database and the NAT gateway are slow to create). It should end `Apply complete! Resources: 71 added, 0 changed, 0 destroyed.` and print the outputs. An email from AWS asks you to confirm the alarm subscription: click it, or alarms won't reach you.
3. Run the migration from the Terraform outputs. Inspect the task's stopped reason and migration container exit code. Enable services only after exit code zero.

~~~bash
cluster=$(terraform -chdir=infra output -raw cluster)
task=$(terraform -chdir=infra output -raw migration_task)
network=$(terraform -chdir=infra output -raw migration_network)
aws ecs run-task --cluster "$cluster" --task-definition "$task" \
  --launch-type FARGATE --network-configuration "$network"
~~~

   **Expect:** `run-task` to return JSON describing one task, with `lastStatus` `PROVISIONING`. Wait for it with `aws ecs wait tasks-stopped`, then `aws ecs describe-tasks` should show the container's `exitCode` as `0` and the task's `stoppedReason` as an essential container having exited. Any other exit code means the migration failed: read `/switchyard/migrate` in CloudWatch Logs before going on.

4. Review the next plan with `services_enabled = true`. **Expect** it to change only the two services' `desired_count`, from 0 to 1, with nothing added or destroyed. After applying it, check target health and submit a synthetic job through the certificate's HTTPS name. Poll the job until completion and inspect the logs and budget notification settings. Separately, submit the synthetic notice `switchyard-delivery-check` to the delivery queue and run the one-shot delivery task on the private task network. Confirm it handles the notice and deletes its receipt. Use the delivery task's own role to consume it.
5. If you're doing the [regional recovery drill](#recover-in-another-region), do it now with the source lab running. When finished, check the plan for destruction before removing the lab stack. Use the same backend and variables. Verify that the services, load balancer, NAT gateway, storage, and alarms are gone. **Expect** the destroy plan to list every resource from step 2 for destruction; afterwards, the VPC, NAT gateway and database consoles for the region should show none of them. Check the billing console the next day for anything still running. Remove images or registry resources created separately for the lab. Preserve any evidence or data you need before teardown.

The sample uses a single coordinator and a single NAT gateway. The coordinator replacement policy trades continuous availability for clear ownership of job recovery. The shared API/migration database user is a lab convenience. Split runtime and migration permissions before adapting the design to production.

## Recover in another region

Run this after step 4. Use synthetic jobs in a dedicated sandbox account. The targets are **RPO ≤ 60 s** and **RTO ≤ 15 min**, as in the [Kubernetes recovery drill](../kubernetes-and-delivery/lessons/11-lose-the-cluster-and-restore-it-in-another.md). Measure both even if the lab misses them. The second stack, backup copies, image storage and transfer incur charges while you run the drill.

### Before the game day

1. Choose a destination region that supports PostgreSQL 17, the instance class in `infra/database.tf`, and cross-region automated backups. Pick two of its availability zones and issue an ACM certificate there for a separate drill hostname you control. Keep the source hostname unchanged. Inspect the source region's ECR registry replication settings before applying the lab rule. Terraform manages the registry's whole replication configuration, so use a sandbox registry with no other rules. [Supported RDS regions and engines](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.RDS_Fea_Regions_DB-eng.Feature.CrossRegionAutomatedBackups.html)

   ~~~bash
   source_region=us-east-1
   recovery_region=us-west-2
   aws ecr describe-registry --region "$source_region" --query replicationConfiguration
   terraform -chdir=recovery init -lockfile=readonly
   terraform -chdir=recovery plan -var "region=$source_region" \
     -var "recovery_region=$recovery_region" -out copies.tfplan
   terraform -chdir=recovery apply copies.tfplan
   ~~~

   **Expect** a KMS key and RDS automated backup replication in the destination, and an ECR replication rule in the source. Allow time for the initial copy. Read the destination's backup ARN and restore window:

   ~~~bash
   source_id=$(aws rds describe-db-instances --region "$source_region" \
     --db-instance-identifier switchyard --query 'DBInstances[0].DbiResourceId' --output text)
   aws rds describe-db-instance-automated-backups --region "$recovery_region" \
     --dbi-resource-id "$source_id" \
     --query 'DBInstanceAutomatedBackups[].[DBInstanceAutomatedBackupsArn,Status,RestoreWindow]' \
     --output json
   ~~~

   Wait for a window whose latest time is after the source migration completed. Save the destination `auto-backup` ARN. The two endpoints of the window tell you what you can restore, and the latest time can lag the source. [Finding replicated RDS backups](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/AutomatedBackups.Replicating.Describe.html)

2. After the rule is active, publish a release of the same lab code and migrations to the source `switchyard` and `switchyard-migrations` repositories. Record both source digests as `app_digest` and `migration_digest`, including their `sha256:` prefixes. Check that both digests are present in the destination registry:

   ~~~bash
   aws ecr describe-images --region "$recovery_region" --repository-name switchyard \
     --image-ids "imageDigest=$app_digest" --query 'imageDetails[0].imageDigest' --output text
   aws ecr describe-images --region "$recovery_region" --repository-name switchyard-migrations \
     --image-ids "imageDigest=$migration_digest" --query 'imageDetails[0].imageDigest' --output text
   ~~~

   Each digest must match its source value. Replication is asynchronous, and setting up the rule alone leaves existing images in the source region. [ECR private image replication](https://docs.aws.amazon.com/AmazonECR/latest/userguide/replication.html)

3. Create a fresh `infra-drill/` directory and copy in the `infra/*.tf` files, `.gitignore` and `.terraform.lock.hcl`. Use local state for the drill, leaving the source state and plans in their original directory. In `infra-drill/`, prepare a local `terraform.tfvars`. Set `region`, `availability_zones`, `certificate_arn`, `client_cidr` and `alert_email`. Use the **destination** registry hostname in both `image` and `migration_image`, followed by the original repository and verified digest. Keep `services_enabled = false`. The recovery inputs will come from the drill. Run `terraform -chdir=infra-drill init -lockfile=readonly`. The IAM roles and budget get destination-specific names once `restore_from_backups` is set.

### Declare the loss and restore

1. Set `source_url` to the source HTTPS URL. Run this in Bash. It submits one marker every five seconds and records only successful acknowledgments. Each marker has a description specific to this run.

   ~~~bash
   set -euo pipefail
   run=$(date -u +%Y%m%dT%H%M%SZ)
   ledger="regional-$run.tsv"
   for n in $(seq 1 90); do
     description="regional-$run-$n"
     job=$(curl -fsS --max-time 5 -H 'Content-Type: application/json' \
       -d "$(jq -cn --arg d "$description" '{description:$d,duration_ms:50}')" \
       "$source_url/jobs")
     jq -er '[.id, .description, .created_at] | @tsv' <<<"$job" >> "$ledger"
     sleep 5
   done
   loss=$(date -u +%Y-%m-%dT%H:%M:%SZ)
   printf 'loss=%s ledger=%s\n' "$loss" "$ledger"
   ~~~

   The final line declares the simulated outage. Leave the source stack intact and stop sending it traffic for the drill. From here, use the destination's endpoints and your local evidence only.

2. Immediately read the latest restorable time from the destination. Save the first value you observe, so a newer log copy arriving during the rebuild cannot improve the result. Record when you read it. If no usable restore window is present, record the failed precondition.

   ~~~bash
   backup_arn=YOUR_DESTINATION_AUTO_BACKUP_ARN
   restore_at=$(aws rds describe-db-instance-automated-backups --region "$recovery_region" \
     --db-instance-automated-backups-arn "$backup_arn" \
     --query 'DBInstanceAutomatedBackups[0].RestoreWindow.LatestTime' --output text)
   printf 'observed=%s restore_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$restore_at"
   ~~~

   Put `restore_from_backups` and `restore_at` in `terraform.tfvars` using the values you recorded. Format the timestamp in UTC with `date -u -d "$restore_at" +%Y-%m-%dT%H:%M:%SZ`. If the reported time is later than the declared loss, use the loss timestamp as the restore point. Plan from `infra-drill/` with `-out drill.tfplan`. Confirm the plan creates a new stack in the destination, names the copied backup ARN and chosen time, and keeps both services at zero. Apply the saved plan.

3. Check RDS reports the restored instance available with a Secrets Manager secret in the recovery region. Reuse the migration task from step 3 with the `infra-drill/` outputs and add `--region "$recovery_region"` to every ECS CLI command. It should exit zero against the restored schema. Replan and apply with `services_enabled = true` in `terraform.tfvars`. Point the drill hostname at the new load balancer and wait for the target to become healthy. DNS and target readiness count toward the observed recovery time.

### Read the result

1. Before submitting new jobs, set `drill_url` to the destination HTTPS URL and check every ledger entry from the same Bash session. An HTTP 200 must have the original description. An HTTP 404 counts as missing. Any other response fails the check.

   ~~~bash
   (
     set -euo pipefail
     body=$(mktemp)
     trap 'rm -f "$body"' EXIT
     kept=0
     missing=0
     last=
     while IFS=$'\t' read -r id description created; do
       code=$(curl -sS --max-time 5 -o "$body" -w '%{http_code}' "$drill_url/jobs/$id")
       case "$code" in
         200)
           jq -e --arg d "$description" '.description == $d' "$body" >/dev/null
           if ((missing > 0)); then
             echo "Job $id survived after a missing marker" >&2
             exit 1
           fi
           kept=$((kept + 1))
           last=$created
           ;;
         404) missing=$((missing + 1)) ;;
         *) echo "Job $id returned HTTP $code" >&2; exit 1 ;;
       esac
     done < "$ledger"
     printf 'kept=%s missing=%s newest=%s\n' "$kept" "$missing" "${last:-none}"
   )
   ~~~

   If no markers survive, record that the workload RPO is at least the age of the oldest marker.
2. Submit a fresh job and wait for it to reach `completed` through the drill hostname. Record the UTC time. Report **RTO** as the seconds from declared loss to that check and **workload RPO** as the seconds from the newest marker in the recovered prefix to declared loss. Report the age of the frozen database restore point separately. The marker cadence limits the workload measurement's precision.
3. Write a short review using the [Kubernetes example](../kubernetes-and-delivery/evidence/recovery-review.md). Include the timeline, marker counts, chosen restore point, digest checks, both measured times against their targets, and the step that took longest. Note that AWS replication kept running during the simulated outage and that SQS queues and S3 artifacts were recreated empty.
4. Tear down the destination stack with the same state and variable file, then remove the drill DNS record. Review a destroy plan for `recovery/` with the same two region variables and apply it before tearing down the source. Verify replication has stopped and the lab KMS key is scheduled for deletion. Delete the copy for `backup_arn` from the **Retained** tab of the destination's RDS automated backups. Remove the destination ECR repositories and images created for this lab, which outlive the replication rule. Finish with step 5 for the source stack. [Stopping RDS backup replication](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/AutomatedBackups.StopReplicating.html) · [Removing ECR replication settings](https://docs.aws.amazon.com/AmazonECR/latest/userguide/registry-settings-remove.html)

## Let CI push without a stored key

Lesson 03, step 6, built `ci/`: an OIDC provider for GitHub, the two release repositories, and a role that only `main` of one repository can assume. Do this before step 1 above if you want CI to publish the images, or any time while you have the account. It doesn't depend on the lab stack, and the lab's `destroy` doesn't remove it.

1. Apply it, naming your own repository (`owner/name` on GitHub):

   ~~~bash
   terraform -chdir=ci init
   terraform -chdir=ci plan -var github_repository=OWNER/NAME -out ci.tfplan
   terraform -chdir=ci apply ci.tfplan
   ~~~

   **Expect** `Plan: 5 to add, 0 to change, 0 to destroy.`: the OIDC provider, two repositories, the role and its policy. The outputs print the role's ARN and the two repository URLs. If the apply fails with `EntityAlreadyExists` for the OIDC provider, your account already trusts GitHub (an account holds one provider per issuer). Import it instead of creating a second: `terraform -chdir=ci import -var github_repository=OWNER/NAME aws_iam_openid_connect_provider.github arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com`, then plan again.

2. In that repository, add `.github/workflows/ci-push-check.yml`, with your role ARN and the `switchyard` repository URL from the outputs:

   ~~~yaml
   name: ci-push-check
   on:
     push:
       branches: [main]
     workflow_dispatch:
   permissions:
     id-token: write   # lets this job ask GitHub for an OIDC token
     contents: read
   jobs:
     push:
       runs-on: ubuntu-latest
       env:
         ROLE: arn:aws:iam::ACCOUNT:role/switchyard-ci-push
         REPO: ACCOUNT.dkr.ecr.REGION.amazonaws.com/switchyard
         AWS_REGION: REGION
       steps:
         - name: Ask GitHub for a token, and show what it claims
           run: |
             token=$(curl -sS -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" \
               "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=sts.amazonaws.com" | jq -r .value)
             echo "::add-mask::$token"
             printf '%s' "$token" > "$RUNNER_TEMP/token"
             python3 -c 'import base64, json, sys
             p = sys.argv[1].split(".")[1]
             c = json.loads(base64.urlsafe_b64decode(p + "=" * (-len(p) % 4)))
             print(json.dumps({k: c[k] for k in ("iss", "aud", "sub", "ref", "exp")}, indent=2))' "$token"
         - name: Exchange it for AWS credentials
           run: |
             creds=$(aws sts assume-role-with-web-identity --role-arn "$ROLE" \
               --role-session-name "gh-$GITHUB_RUN_ID" --duration-seconds 900 \
               --web-identity-token "file://$RUNNER_TEMP/token" --query Credentials --output json)
             rm "$RUNNER_TEMP/token"
             for k in AccessKeyId SecretAccessKey SessionToken; do echo "::add-mask::$(jq -r ".$k" <<<"$creds")"; done
             {
               echo "AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"$creds")"
               echo "AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"$creds")"
               echo "AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"$creds")"
             } >> "$GITHUB_ENV"
             echo "expires $(jq -r .Expiration <<<"$creds")"
         - name: Who am I, and what may I do?
           run: |
             aws sts get-caller-identity
             aws ecr get-login-password | docker login --username AWS --password-stdin "${REPO%%/*}"
             docker pull busybox:1.37
             docker tag busybox:1.37 "$REPO:ci-check-$GITHUB_RUN_ID"
             docker push "$REPO:ci-check-$GITHUB_RUN_ID"
             aws ecr describe-repositories || echo "refused, as it should be"
   ~~~

   The job does by hand what credential actions do for you, so you can see each part. The first step asks GitHub's token service for a token with the audience AWS expects, masks it so it never appears in the log, and prints only its claims. The second sends it to STS, which checks GitHub's signature and the role's trust policy and returns credentials that last 15 minutes. Masking them, too, keeps them out of the log.

   Push to `main`. **Expect** the claims to show `"iss": "https://token.actions.githubusercontent.com"`, `"aud": "sts.amazonaws.com"` and `"sub": "repo:OWNER/NAME:ref:refs/heads/main"`, and `exp` (when the token stops being accepted) only minutes after it was issued. Then an expiry 15 minutes away, and `get-caller-identity` showing `"Arn": "arn:aws:sts::ACCOUNT:assumed-role/switchyard-ci-push/gh-…"`: an assumed role, not a user. The push should end with a `digest: sha256:…` line. And `describe-repositories` should fail with `AccessDeniedException` (`is not authorized to perform: ecr:DescribeRepositories`), because the role may push and nothing more.

3. **Break it.** Make a branch, `try-ci`, and run the workflow on it from the Actions tab (`workflow_dispatch` lets you choose the branch). **Expect** the claims to show `"sub": "repo:OWNER/NAME:ref:refs/heads/try-ci"`, and the exchange step to fail with `AccessDenied` and `Not authorized to perform sts:AssumeRoleWithWebIdentity`. Same repository, same workflow, same token service: a different branch, so a different `sub`, so no credentials.

4. Confirm there's no key to leak. The repository's **Settings → Secrets and variables → Actions** should hold no AWS credentials, and `aws iam list-users` should list no user this work created. The image tag the check pushed is yours to delete, with your own credentials: `aws ecr batch-delete-image --repository-name switchyard --image-ids imageTag=ci-check-RUN_ID`. The CI role can't delete it, by design.

## Review who can reach what

The Tenancy unit's lesson 10 reviews the Kubernetes lab. Do the same here, after step 4 above and **before** step 5's teardown, while the roles have something to show. IAM keeps the evidence: for each role, when it was last used, and for each AWS service it may call, when it last did.

~~~bash
roles=$(aws iam list-roles --query "Roles[?starts_with(RoleName, 'switchyard')].RoleName" --output text)
for role in $roles; do
  echo "== $role"
  aws iam get-role --role-name "$role" --query 'Role.RoleLastUsed' --output json
  arn=$(aws iam get-role --role-name "$role" --query Role.Arn --output text)
  job=$(aws iam generate-service-last-accessed-details --arn "$arn" --query JobId --output text)
  until [[ $(aws iam get-service-last-accessed-details --job-id "$job" --query JobStatus --output text) == COMPLETED ]]; do sleep 2; done
  aws iam get-service-last-accessed-details --job-id "$job" \
    --query 'ServicesLastAccessed[].[ServiceNamespace, LastAuthenticated]' --output text
done
~~~

**Expect** one section per role: `switchyard-execution`, `switchyard-delivery-execution`, `switchyard-delivery`, and `switchyard-ci-push` if you did the section above. `RoleLastUsed` shows a date and region for each role that was used, and nothing for one that wasn't. The service list shows every service the role's policies allow, with a date next to those it called and `None` next to those it never did: `ecr` and `logs` for the execution roles (`secretsmanager` too for `switchyard-execution`), `sqs` for `switchyard-delivery`, `ecr` for the CI role. IAM can take a few hours to record a use, so run it again later if a role you just used shows nothing.

Then act on it, the way lesson 10 did:

- A role never used, or a service granted and never called, is a candidate to remove, **after** you've read what would call it. A role that only runs on a schedule may simply not have run yet.
- Remove it in the Terraform (`infra/` or `ci/`), plan, and read the plan before applying. A grant removed by hand in the console comes back at the next apply.
- No IAM user should have an access key. `aws iam list-users` and, for any user, `aws iam list-access-keys --user-name NAME` show any that exist.
