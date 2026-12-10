# 03 Give tasks a narrow identity

> Shared unit: AWS and Terraform · Time: ~5 h · Builds on: 02

## The problem

The firewall decides which *connections* are allowed. AWS has a second gate that matters just as much: which *API calls* are allowed. Pulling a container image, reading a secret, receiving from a queue, writing to a bucket: each is an AWS API call, and each is checked against **IAM** (Identity and Access Management) policies.

The easy mistake is one broad identity for everything: "the containers can do anything with SQS". Then a bug, or an attacker, in any container can read every queue, delete every message, or send fake work to every consumer. The safe version gives each task exactly the calls it needs, on exactly the resources it needs them for.

ECS makes this subtle, because a task has **two** identities:

- The **execution role** is used by ECS itself, *before your code runs*: to pull the image, fetch secrets into environment variables, and send logs to CloudWatch.
- The **task role** is used *by your code*: the credentials the AWS SDK picks up inside the container.

A task that needs no AWS APIs gets no task role at all.

## The mental model

~~~text
                       execution role (ECS uses it)          task role (your code uses it)
api, migrate           pull image, write logs, read the DB secret     none
worker                 pull image, write logs                          none
delivery (one-shot)    pull image, write logs                          receive + delete on ONE queue
~~~

## The pattern

**One role per job, the fewest actions, and a named resource, never `*`.** Each permission names the principal that gets it (which role), the actions (`sqs:ReceiveMessage`), and the resource (that queue's ARN). Then read the policy in the plan, because that's the version that will exist.

## Build it

### Step 1: The roles

Create `infra/iam.tf`:

<!-- file: infra/iam.tf -->
~~~hcl
locals {
  ecs_tasks_trust = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role" "execution" {
  name               = "switchyard-execution"
  assume_role_policy = local.ecs_tasks_trust
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "delivery" {
  name               = "switchyard-delivery"
  assume_role_policy = local.ecs_tasks_trust
}
resource "aws_iam_role_policy" "delivery" {
  name = "delivery-queue-only"
  role = aws_iam_role.delivery.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage"]
      Resource = aws_sqs_queue.main["delivery"].arn
    }]
  })
}
resource "aws_iam_role" "delivery_execution" {
  name               = "switchyard-delivery-execution"
  assume_role_policy = local.ecs_tasks_trust
}
resource "aws_iam_role_policy_attachment" "delivery_execution" {
  role       = aws_iam_role.delivery_execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
~~~

- `ecs_tasks_trust` is a **trust policy**: who may *assume* (act as) a role. Here only the ECS tasks service. Every role in this file uses it.
- `execution` is the execution role for the API and the migration task. It gets AWS's managed policy `AmazonECSTaskExecutionRolePolicy`, which allows pulling images from ECR and writing logs. Lesson 04 adds permission to read the database secret.
- `delivery` is the delivery task's **task role**. Its one inline policy allows two actions, `sqs:ReceiveMessage` and `sqs:DeleteMessage`, on one resource: the delivery queue's ARN. It can't send messages, can't touch the dead-letter queue, and can't touch any other queue.
- `delivery_execution` is a separate execution role for the worker and the delivery task, with only the managed policy. They don't need the database secret, so they don't get it.

### Step 2: The queues

Create `infra/queues.tf`:

<!-- file: infra/queues.tf -->
~~~hcl
locals {
  queues = toset(["delivery"])
}

resource "aws_sqs_queue" "dead" {
  for_each                  = local.queues
  name                      = "switchyard-${each.key}-dead"
  message_retention_seconds = 1209600 # 14 days, the most SQS allows: time to look
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "main" {
  for_each = local.queues
  name     = "switchyard-${each.key}"
  # A received message is hidden for this long; deleted when handled, it
  # reappears for another try if not. Longer than a job may run.
  visibility_timeout_seconds = 60
  # Long polling: a receive waits up to 20 s for a message instead of
  # returning empty at once, which is cheaper and faster.
  receive_wait_time_seconds = 20
  sqs_managed_sse_enabled   = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dead[each.key].arn
    maxReceiveCount     = 5
  })
}
~~~

`for_each = local.queues` makes one main queue and one dead-letter queue per name in the set; today there's one name, `delivery`. On the main queue:

- **`visibility_timeout_seconds = 60`**: a received message is hidden from other consumers for 60 seconds. If the consumer deletes it in time, it's gone. If not, because the handler failed or the task died, it reappears for another try. That's SQS's version of the acknowledgement from the Messaging unit.
- **`receive_wait_time_seconds = 20`**: long polling. A receive waits up to 20 seconds for a message instead of returning empty at once, which means fewer, cheaper calls.
- **`redrive_policy`**: after 5 receives without a delete, SQS moves the message to the dead-letter queue, which keeps it for 14 days, the most SQS allows, so a person has time to look.
- **`sqs_managed_sse_enabled`**: messages are encrypted at rest, with keys SQS manages.

### Step 3: The bucket

Create `infra/storage.tf`:

<!-- file: infra/storage.tf -->
~~~hcl
resource "aws_s3_bucket" "artifacts" {
  bucket_prefix = "switchyard-artifacts-"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    id     = "expire"
    status = "Enabled"
    filter {}
    expiration {
      days = 30
    }
  }
}
~~~

- `bucket_prefix` lets AWS add a unique suffix: bucket names are global across all AWS accounts.
- The **public access block** sets all four switches, so no policy or ACL can make the bucket or its objects public, even by mistake later.
- Objects are encrypted at rest (`AES256`, keys S3 manages), and expire after 30 days.
- `force_destroy = true` lets `terraform destroy` delete a bucket that still has objects in it. That's convenient for a lab, and dangerous for real data.

~~~bash
terraform -chdir=infra fmt -check -recursive
~~~

<!-- run: terraform -chdir=infra fmt -check -recursive -->

### Step 4: Make the policy readable in the plan

Peek at the delivery policy now and it shows `policy = (known after apply)`. The policy is built from the queue's ARN, which AWS assigns when it creates the queue, so the mock doesn't know it, and the one thing you most need to review is hidden.

Tests can fix that with `override_resource`: "during planning, give this resource these values". Add two overrides to the end of `infra/tests/peek.tftest.hcl`:

<!-- edit: infra/tests/peek.tftest.hcl -->
~~~hcl
run "peek" {
  command = plan
}
~~~

Replace it with the same block, followed by the overrides:

~~~hcl
run "peek" {
  command = plan
}

# Lesson 03: give the queues fixed ARNs, so the plan can show the policy
# and redrive that refer to them. AWS would assign these on create.
override_resource {
  target          = aws_sqs_queue.main["delivery"]
  override_during = plan
  values          = { arn = "arn:aws:sqs:us-east-1:123456789012:switchyard-delivery" }
}

override_resource {
  target          = aws_sqs_queue.dead["delivery"]
  override_during = plan
  values          = { arn = "arn:aws:sqs:us-east-1:123456789012:switchyard-delivery-dead" }
}
~~~

### Step 5: Read the permissions

~~~bash
terraform -chdir=infra test -verbose | grep -E '^Plan:'
terraform -chdir=infra test -verbose | sed -n '/# aws_iam_role_policy.delivery will be created/,/^    }/p'
~~~

~~~text
Plan: 47 to add, 0 to change, 0 to destroy.
  # aws_iam_role_policy.delivery will be created
  + resource "aws_iam_role_policy" "delivery" {
      + id          = (known after apply)
      + name        = "delivery-queue-only"
      + name_prefix = (known after apply)
      + policy      = jsonencode(
            {
              + Statement = [
                  + {
                      + Action   = [
                          + "sqs:ReceiveMessage",
                          + "sqs:DeleteMessage",
                        ]
                      + Effect   = "Allow"
                      + Resource = "arn:aws:sqs:us-east-1:123456789012:switchyard-delivery"
                    },
                ]
              + Version   = "2012-10-17"
            }
        )
      + role        = (known after apply)
    }
~~~

Twelve more resources than lesson 02. The policy is exactly what was intended: two actions, one queue. Now the queue itself:

~~~bash
terraform -chdir=infra test -verbose | sed -n '/# aws_sqs_queue.main\["delivery"\] will be created/,/^    }/p' \
  | grep -E -A5 'name  |visibility|receive_wait|redrive_policy|sqs_managed'
~~~

~~~text
      + name                              = "switchyard-delivery"
      + name_prefix                       = "zxa8pbgh"
      + policy                            = "89ism5za"
      + receive_wait_time_seconds         = 20
      + redrive_allow_policy              = "v3vla9sv"
      + redrive_policy                    = jsonencode(
            {
              + deadLetterTargetArn = "arn:aws:sqs:us-east-1:123456789012:switchyard-delivery-dead"
              + maxReceiveCount     = 5
            }
        )
--
      + sqs_managed_sse_enabled           = true
      + tags_all                          = {}
      + url                               = "0nnkw1mt"
      + visibility_timeout_seconds        = 60
~~~

The redrive points at the dead-letter queue after 5 receives. Notice the nonsense values too: `name_prefix = "zxa8pbgh"`, `url = "0nnkw1mt"`. Those are the mock **inventing** values for attributes AWS would compute, because this resource is overridden during planning. Your strings will differ. Mock values prove the configuration is wired together; they say nothing about what AWS would really assign.

### Step 6: Let CI push images without a stored key

The tasks now have narrow identities. One identity is still missing: whatever **publishes** the images they run. The easy way is an IAM user with an access key pasted into your CI system's secrets. That key never expires, works from anywhere, and is one leaked log line or one compromised CI plugin away from being someone else's.

**OIDC federation** removes the key. When a GitHub Actions job runs, GitHub can sign a short-lived token (a JWT, like the tenant tokens in the Tenancy unit) that says exactly which repository, branch and workflow is running. AWS checks GitHub's signature, checks the token's claims against a role's trust policy, and hands the job credentials for that role that last an hour at most. Nothing long-lived is stored anywhere.

~~~text
GitHub Actions job ──"token for audience sts.amazonaws.com"──▶ GitHub's token service
       │◀── JWT, signed by GitHub: iss=token.actions.githubusercontent.com,
       │    aud=sts.amazonaws.com, sub=repo:OWNER/NAME:ref:refs/heads/main, exp=…
       └──AssumeRoleWithWebIdentity(role, JWT)──▶ AWS STS
                checks: signature (the OIDC provider), aud and sub (the role's trust policy)
          ◀── temporary credentials for switchyard-ci-push, ≤ 1 h
~~~

This is the account's CI identity, not part of the application stack: you set it up once, before any release, and it outlives every `terraform destroy` of the lab. So it gets its own small Terraform root module, `ci/`, next to `infra/`. Create `ci/versions.tf`, the same provider as `infra/`:

<!-- file: ci/versions.tf -->
~~~hcl
terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "6.66.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { project = "switchyard-lab", managed-by = "terraform" }
  }
}
~~~

Create `ci/main.tf`:

<!-- file: ci/main.tf -->
~~~hcl
# The account's CI identity: GitHub Actions may push release images, and do
# nothing else, from one repository's main branch. No access key exists.

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "github_repository" {
  description = "owner/name of the one repository whose main branch may push"
  type        = string
  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "Give one repository as owner/name, with no wildcards."
  }
}

locals {
  issuer  = "token.actions.githubusercontent.com"
  subject = "repo:${var.github_repository}:ref:refs/heads/main"
}

# AWS trusts tokens that GitHub signs for this audience.
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://${local.issuer}"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_ecr_repository" "release" {
  for_each             = toset(["switchyard", "switchyard-migrations"])
  name                 = each.key
  image_tag_mutability = "IMMUTABLE"
}

resource "aws_iam_role" "push" {
  name                 = "switchyard-ci-push"
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "${local.issuer}:aud" = "sts.amazonaws.com"
          "${local.issuer}:sub" = local.subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "push" {
  name = "push-release-images"
  role = aws_iam_role.push.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Logging in to a registry can't be limited to a repository.
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Effect = "Allow"
        Action = [
          "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:CompleteLayerUpload",
          "ecr:InitiateLayerUpload", "ecr:PutImage", "ecr:UploadLayerPart",
        ]
        Resource = [for r in aws_ecr_repository.release : r.arn]
      },
    ]
  })
}

output "push_role_arn" {
  value = aws_iam_role.push.arn
}

output "repositories" {
  value = { for name, r in aws_ecr_repository.release : name => r.repository_url }
}
~~~

- `github_repository` is the one repository allowed to push, and its validation refuses anything but `owner/name`: no `*`, no `owner/` on its own. It has no default on purpose. A default like `example/switchyard` would trust whoever owns that repository on GitHub.
- The **OIDC provider** tells IAM to trust tokens signed by GitHub's issuer, for the audience `sts.amazonaws.com`. AWS fetches GitHub's public signing keys from the issuer's published key set itself, the way the Tenancy unit's verifier used a JWKS.
- The **trust policy** says who may assume `switchyard-ci-push`: a token from that provider (`Federated`), through `AssumeRoleWithWebIdentity`, whose `aud` **equals** `sts.amazonaws.com` and whose `sub` **equals** `repo:OWNER/NAME:ref:refs/heads/main`. A pull request, another branch, a fork, or another repository gets a different `sub` and is refused. `StringEquals` matters: under it, `*` is just a character.
- The **permission policy** allows pushing to the two release repositories, by ARN, and nothing else: no ECS, no Terraform state, no other repository. `ecr:GetAuthorizationToken` is the one `Resource = "*"`, because AWS can't limit it to a repository: it only returns a login for the registry, and the second statement decides what that login may push.
- `IMMUTABLE` tags: a tag, once pushed, can't be moved to a different image. The Kubernetes unit deployed by digest for the same reason.

The trust policy is the part to prove offline. Create `ci/tests/trust.tftest.hcl`:

<!-- file: ci/tests/trust.tftest.hcl -->
~~~hcl
# The CI identity's trust and permissions, offline, against a mock provider.
mock_provider "aws" {
  override_during = plan
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:us-east-1:123456789012:repository/fixture" }
  }
}

variables {
  github_repository = "octo-org/switchyard"
}

run "trust" {
  command = plan
  assert {
    condition = jsondecode(aws_iam_role.push.assume_role_policy).Statement[0].Condition == {
      StringEquals = {
        "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub" = "repo:octo-org/switchyard:ref:refs/heads/main"
      }
    }
    error_message = "CI_TRUST: only octo-org/switchyard's main branch, for STS, may assume the push role"
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.push.policy).Statement :
      s.Resource != "*" || s.Action == "ecr:GetAuthorizationToken"
    ])
    error_message = "CI_SCOPE: only the registry login may name every resource"
  }
}

run "no_wildcard_repository" {
  command = plan
  variables {
    github_repository = "octo-org/*"
  }
  expect_failures = [var.github_repository]
}
~~~

- The mock gives the OIDC provider and the repositories fixed ARNs, so the policies are known at plan time, as in step 4.
- `trust` requires the condition to be **exactly** those two checks, with `StringEquals`. Anything added, removed or loosened fails it.
- It also requires every statement naming all resources (`*`) to be the registry login.
- `no_wildcard_repository` plans with `octo-org/*` and **expects** the variable's validation to fail. A test that expects a failure passes only if the failure happens.

<!-- run: cp infra/.terraform.lock.hcl infra/.gitignore ci/ && terraform -chdir=ci fmt -check -recursive -->

Use the same lock file and `.gitignore` as `infra/`, and the provider `infra/` already downloaded, so `init` doesn't fetch another 800 MB:

~~~text
$ cp infra/.terraform.lock.hcl infra/.gitignore ci/
$ terraform -chdir=ci init -plugin-dir="$PWD/infra/.terraform/providers"
Initializing the backend...

Initializing provider plugins...
- Reusing previous version of hashicorp/aws from the dependency lock file
- Installing hashicorp/aws v6.66.0...
- Installed hashicorp/aws v6.66.0 (unauthenticated)


Terraform has been successfully initialized!

You may now begin working with Terraform. Try running "terraform plan" to see
any changes that are required for your infrastructure. All Terraform commands
should now work.

If you ever set or change modules or backend configuration for Terraform,
rerun this command to reinitialize your working directory. If you forget, other
commands will detect it and remind you to do so if necessary.
~~~

`(unauthenticated)` means the provider came from a local directory rather than the registry, so there was no registry signature to check. The lock file's checksums were still checked: a different binary would have been refused. Now the tests:

~~~text
$ terraform -chdir=ci test -no-color
tests/trust.tftest.hcl... in progress
  run "trust"... pass
  run "no_wildcard_repository"... pass
tests/trust.tftest.hcl... tearing down
tests/trust.tftest.hcl... pass

Success! 2 passed, 0 failed.
~~~

And the trust policy as the plan shows it:

~~~text
$ terraform -chdir=ci test -verbose -no-color 2>&1 | sed -n '/# aws_iam_role.push will be created/,/^    }/p'
  # aws_iam_role.push will be created
  + resource "aws_iam_role" "push" {
      + arn                  = (known after apply)
      + assume_role_policy   = jsonencode(
            {
              + Statement = [
                  + {
                      + Action    = "sts:AssumeRoleWithWebIdentity"
                      + Condition = {
                          + StringEquals = {
                              + "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
                              + "token.actions.githubusercontent.com:sub" = "repo:octo-org/switchyard:ref:refs/heads/main"
                            }
                        }
                      + Effect    = "Allow"
                      + Principal = {
                          + Federated = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com"
                        }
                    },
                ]
              + Version   = "2012-10-17"
            }
        )
      + create_date          = (known after apply)
      + id                   = (known after apply)
      + managed_policy_arns  = (known after apply)
      + max_session_duration = 3600
      + name                 = "switchyard-ci-push"
      + name_prefix          = (known after apply)
      + tags_all             = (known after apply)
      + unique_id            = (known after apply)
    }
~~~

There's no access key anywhere in this configuration, and nothing for one to be stored in. Running this against a real account, and a real GitHub Actions job assuming the role, is in the [cloud exercise](../cloud-exercise.md#let-ci-push-without-a-stored-key). The gate (lesson 06) runs these tests too.

**Break it.** Loosen the trust the way people do when "it doesn't work from my branch": change `StringEquals` to `StringLike` in `ci/main.tf`, and `local.subject` to `"repo:${var.github_repository}:*"`. Under `StringLike`, `*` matches anything: every branch, every tag, every pull request, and every environment of the repository could now assume the role.

~~~text
$ terraform -chdir=ci test -no-color
tests/trust.tftest.hcl... in progress
  run "trust"... fail

Error: Test assertion failed

  on tests/trust.tftest.hcl line 19, in run "trust":
  19:     condition = jsondecode(aws_iam_role.push.assume_role_policy).Statement[0].Condition == {
  20:       StringEquals = {
  21:         "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
  22:         "token.actions.githubusercontent.com:sub" = "repo:octo-org/switchyard:ref:refs/heads/main"
  23:       }
  24:     }
    ├────────────────
    │ Warning: LHS and RHS values are of different types
    │ Diff:
    │ --- actual
    │ +++ expected
    │   {
    │ -   "StringLike": {
    │ +   "StringEquals": {
    │       "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
    │ -     "token.actions.githubusercontent.com:sub": "repo:octo-org/switchyard:*"
    │ +     "token.actions.githubusercontent.com:sub": "repo:octo-org/switchyard:ref:refs/heads/main"
    │     }
    │   }


CI_TRUST: only octo-org/switchyard's main branch, for STS, may assume the
push role
  run "no_wildcard_repository"... pass
tests/trust.tftest.hcl... tearing down
tests/trust.tftest.hcl... fail

Failure! 1 passed, 1 failed.
~~~

The test shows the exact difference and names the rule. Put both back.

## Check it

1. Which role does ECS use to pull the API's image, and which would the API's own code use to call S3?
2. The delivery task's policy allows receive and delete. What can it *not* do, that a broad `sqs:*` on `*` would allow?
3. A delivery handler crashes after receiving a message. What happens to the message, and after how long? What happens after the fifth time?
4. Deleting a received message and publishing a second copy of the same job both "handle" a message. How are they different?
5. Why does the CI role's trust policy check `sub` with `StringEquals`, and what would a pull request's token have in `sub`?

<details>
<summary>Answers</summary>

1. ECS pulls the image with the **execution role**. The API's code has **no** task role, so its SDK calls to S3 would be refused. That's correct, because it has no need to call S3.
2. It can't send messages (so it can't inject work), can't purge or delete queues, can't change queue settings, and can't touch the dead-letter queue or any other queue in the account.
3. It reappears after the 60-second visibility timeout and is delivered again. When it has been received 5 times without being deleted, SQS moves it to the dead-letter queue, where it waits up to 14 days.
4. Deleting the receipt removes **that** message from the queue, so it won't be delivered again. Publishing a second copy adds **another** message, which will be delivered separately. A consumer must recognise it as the same job, by an ID, exactly as in the Messaging and Event streams units.
5. So that only the exact string `repo:OWNER/NAME:ref:refs/heads/main` matches: a push to `main` of that one repository. A pull request's token says `repo:OWNER/NAME:pull_request`, so it's refused, and so is any other branch, tag or repository. With `StringLike` and a `*`, all of those would match.

</details>

This proves the planned identities: two execution roles with only what ECS needs, one task role with two actions on one queue, and a CI role that only one branch of one repository can assume, with no stored key. It doesn't prove the role works, or that AWS would allow it: IAM's evaluation runs in AWS, not in a mock.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `policy = (known after apply)` | The queue ARN isn't known during planning | Add the `override_resource` blocks for the queues |
| `Reference to undeclared resource ... aws_db_instance` | The secret policy from lesson 04 was added early | Add `execution_secret` in lesson 04, with the database |
| `override_resource ... target not found` | The override names a resource not in the configuration | Check the target matches `aws_sqs_queue.main["delivery"]` exactly |
| `Duplicate resource "aws_iam_role"` | A role was defined twice | Each `resource` type and name pair must be unique |
| `terraform -chdir=ci init` tries to download the provider, or fails offline | `-plugin-dir` doesn't point at `infra/`'s providers, or `infra/` was never initialised | Run lesson 01's `init` in `infra/` first; pass `-plugin-dir="$PWD/infra/.terraform/providers"` |
| `Unknown condition value` in `run "trust"` | The OIDC provider's ARN isn't known during planning | Keep the `mock_resource "aws_iam_openid_connect_provider"` default |

Read more: AWS documentation, [Task IAM roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html), [Task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html), and [SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html).
