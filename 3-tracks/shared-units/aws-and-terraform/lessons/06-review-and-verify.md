# 06 Review the plan and prove the policy checks

> Shared unit: AWS and Terraform · Time: ~3 h · Builds on: 05

## The problem

For five lessons you've read plans by eye, and in lesson 02 you saw the limit of that: a database rule opened to `0.0.0.0/0` validated, planned, and looked perfectly ordinary. A reviewer who's tired, or new, or reading the 70th resource, misses it. So does everyone in a hurry.

The answer is to write down what must always be true as **tests that read the plan**: the entry point is HTTPS from one range; the database accepts only the API; the delivery role has two actions on one queue. Then every change, by anyone, is checked against them automatically. And, as with every gate in the Blueprint, prove the tests can fail: break the configuration on purpose and require the right test to catch it.

## The mental model

~~~text
plan.tftest.hcl
    mock provider + fixed identities  →  plan  →  asserts on planned values
    run "bootstrap_then_review"        services at 0; entry, database, tasks, roles, queues, alarms
    run "after_migration"              services at 1; replacement never overlaps; image pinned
    run "restore_in_another_region"    in us-west-2, the database restored from the copied backups
    run "restore_at_drill_cutoff"      freeze the recovery point and give account-wide resources unique names

gate: fmt → init → validate → test → queue tests → a copy with the database opened → must FAIL on DATABASE_INGRESS
~~~

## The pattern

**Turn every review rule into an assertion on the plan, give the mock fixed identities so relationships can be compared, and keep a negative control.** An assertion like "the database rule references the API's group" can only be checked if both IDs are known during planning, so the test fixes them with `override_resource`, as you did for the queues in lesson 03.

## Build it

### Step 1: Replace the peek with the real tests

The peek file has done its job. Remove it:

~~~bash
rm infra/tests/peek.tftest.hcl
~~~

<!-- run: rm infra/tests/peek.tftest.hcl -->

Create `infra/tests/plan.tftest.hcl`:

<!-- file: infra/tests/plan.tftest.hcl -->
~~~hcl
override_resource {
  target          = aws_security_group.api
  override_during = plan
  values          = { id = "sg-api" }
}
override_resource {
  target          = aws_security_group.db
  override_during = plan
  values          = { id = "sg-db" }
}

mock_provider "aws" {
  override_during = plan
  mock_resource "aws_db_instance" {
    defaults = {
      address = "switchyard.example.internal"
      master_user_secret = [{
        secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:fixture"
      }]
    }
  }
}
override_resource {
  target          = aws_subnet.tasks[0]
  override_during = plan
  values          = { id = "subnet-task1" }
}
override_resource {
  target          = aws_subnet.tasks[1]
  override_during = plan
  values          = { id = "subnet-task2" }
}
override_resource {
  target          = aws_iam_role.execution
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/execution" }
}
override_resource {
  target          = aws_iam_role.delivery_execution
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/delivery-execution" }
}
override_resource {
  target          = aws_iam_role.delivery
  override_during = plan
  values          = { arn = "arn:aws:iam::123456789012:role/delivery" }
}
override_resource {
  target          = aws_sqs_queue.main["delivery"]
  override_during = plan
  values          = { arn = "arn:aws:sqs:us-east-1:123456789012:main" }
}
override_resource {
  target          = aws_sqs_queue.dead["delivery"]
  override_during = plan
  values          = { arn = "arn:aws:sqs:us-east-1:123456789012:dead" }
}

variables {
  image           = "123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  migration_image = "123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard-migrations@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/fixture"
  client_cidr     = "198.51.100.10/32"
  alert_email     = "ops@example.invalid"
}
run "bootstrap_then_review" {
  command = plan
  assert {
    condition     = aws_ecs_service.api.desired_count == 0 && aws_ecs_service.worker.desired_count == 0
    error_message = "Run migrations before starting services."
  }
  assert {
    condition     = aws_lb_listener.https.protocol == "HTTPS" && aws_lb_listener.https.port == 443 && !aws_lb.main.internal && aws_vpc_security_group_ingress_rule.alb_https.cidr_ipv4 == var.client_cidr
    error_message = "The internet-facing entry must terminate TLS."
  }
  assert {
    condition = (
      !aws_db_instance.main.publicly_accessible &&
      aws_db_instance.main.storage_encrypted &&
      length(aws_route_table.database.route) == 0 &&
      aws_vpc_security_group_ingress_rule.db_from_api.cidr_ipv4 == null &&
      aws_vpc_security_group_ingress_rule.db_from_api.cidr_ipv6 == null &&
      aws_vpc_security_group_ingress_rule.db_from_api.referenced_security_group_id == aws_security_group.api.id &&
      aws_vpc_security_group_ingress_rule.db_from_api.security_group_id == aws_security_group.db.id &&
      aws_vpc_security_group_ingress_rule.db_from_api.from_port == 5432 &&
      aws_vpc_security_group_ingress_rule.db_from_api.to_port == 5432
    )
    error_message = "DATABASE_INGRESS: PostgreSQL must accept only the API security group."
  }
  assert {
    condition = (
      !one(aws_ecs_service.api.network_configuration).assign_public_ip &&
      !one(aws_ecs_service.worker.network_configuration).assign_public_ip &&
      toset(one(aws_ecs_service.api.network_configuration).subnets) == toset(aws_subnet.tasks[*].id)
    )
    error_message = "Tasks must stay in private application subnets."
  }
  assert {
    condition = (
      toset(jsondecode(aws_iam_role_policy.delivery.policy).Statement[0].Action) == toset(["sqs:ReceiveMessage", "sqs:DeleteMessage"]) &&
      jsondecode(aws_iam_role_policy.delivery.policy).Statement[0].Resource == aws_sqs_queue.main["delivery"].arn &&
      aws_ecs_task_definition.delivery.task_role_arn == aws_iam_role.delivery.arn &&
      aws_ecs_task_definition.delivery.execution_role_arn != aws_ecs_task_definition.api.execution_role_arn
    )
    error_message = "The one-shot delivery task needs a task role scoped to its source queue."
  }
  assert {
    condition = (
      jsondecode(aws_sqs_queue.main["delivery"].redrive_policy).maxReceiveCount == 5 &&
      jsondecode(aws_sqs_queue.main["delivery"].redrive_policy).deadLetterTargetArn == aws_sqs_queue.dead["delivery"].arn &&
      aws_s3_bucket_public_access_block.artifacts.block_public_policy &&
      aws_s3_bucket_public_access_block.artifacts.block_public_acls &&
      aws_s3_bucket_public_access_block.artifacts.restrict_public_buckets &&
      aws_s3_bucket_public_access_block.artifacts.ignore_public_acls
    )
    error_message = "Attach redrive and block public access to the artifact bucket."
  }
  assert {
    condition = (
      aws_cloudwatch_metric_alarm.dead_letters["delivery"].metric_name == "ApproximateNumberOfMessagesVisible" &&
      aws_cloudwatch_metric_alarm.api_errors.threshold == 0.0144 &&
      aws_budgets_budget.monthly[0].budget_type == "COST" &&
      length(aws_budgets_budget.monthly[0].notification) == 2
    )
    error_message = "Plan the operational alarms and spend notifications."
  }
}
run "after_migration" {
  command = plan
  variables {
    services_enabled = true
  }
  assert {
    condition = (
      aws_ecs_service.api.desired_count == 1 &&
      aws_ecs_service.worker.desired_count == 1 &&
      aws_ecs_service.api.deployment_minimum_healthy_percent == 0 &&
      aws_ecs_service.api.deployment_maximum_percent == 100 &&
      jsondecode(aws_ecs_task_definition.api.container_definitions)[0].image == var.image
    )
    error_message = "Start one coordinator, preserve the verified digest, and replace without overlapping coordinators."
  }
}
run "restore_in_another_region" {
  command = plan
  variables {
    region               = "us-west-2"
    availability_zones   = ["us-west-2a", "us-west-2b"]
    restore_from_backups = "arn:aws:rds:us-west-2:123456789012:auto-backup:ab-fixture"
  }
  assert {
    condition = (
      length(aws_db_instance.main.restore_to_point_in_time) == 1 &&
      aws_db_instance.main.restore_to_point_in_time[0].source_db_instance_automated_backups_arn == var.restore_from_backups &&
      aws_db_instance.main.restore_to_point_in_time[0].use_latest_restorable_time == true
    )
    error_message = "RESTORE: in recovery, start the database from the newest point in the replicated backups"
  }
}

run "restore_at_drill_cutoff" {
  command = plan
  variables {
    region               = "us-west-2"
    availability_zones   = ["us-west-2a", "us-west-2b"]
    restore_from_backups = "arn:aws:rds:us-west-2:123456789012:auto-backup:ab-fixture"
    restore_at           = "2026-12-10T12:34:00Z"
  }
  assert {
    condition = (
      aws_db_instance.main.restore_to_point_in_time[0].restore_time == var.restore_at &&
      aws_db_instance.main.restore_to_point_in_time[0].use_latest_restorable_time != true &&
      aws_iam_role.execution.name == "switchyard-execution-us-west-2" &&
      aws_iam_role.delivery.name == "switchyard-delivery-us-west-2" &&
      aws_iam_role.delivery_execution.name == "switchyard-delivery-execution-us-west-2" &&
      aws_budgets_budget.monthly[0].name == "switchyard-monthly-us-west-2"
    )
    error_message = "DRILL: restore at the chosen point and keep account-wide names distinct"
  }
}
~~~

The top of the file gives the mock **fixed identities**:

- The two security groups get IDs `sg-api` and `sg-db`, so the test can check the database rule names *the API's* group.
- The task subnets, the three roles and both queues get fixed IDs or ARNs too.
- The database gets its address and secret, as in the peek.

Without these, every ID would be invented or "known after apply", and "this rule references that group" couldn't be compared. The `variables` add an `alert_email`, so the budget is planned too.

Then four `run` blocks, each a plan with assertions. Each `assert` has a `condition` that must be true, and an `error_message` printed if it isn't. **`bootstrap_then_review`**, with the default inputs, checks:

1. **Services at zero** before the migration.
2. **The entry**: an HTTPS listener on 443, an internet-facing load balancer, and the ingress rule's range equal to `var.client_cidr`.
3. **`DATABASE_INGRESS`**:
   - The database is not public, encrypted, and its subnets have no routes.
   - Its one ingress rule has **no** address range (`cidr_ipv4` and `cidr_ipv6` are `null`).
   - That rule references the API's group, belongs to the database's group, and covers port 5432 only.

   The message starts with a fixed tag so the gate can look for it.
4. **Private tasks**: no public IPs, and the API in the task subnets.
5. **The delivery role**: exactly the two SQS actions, on the delivery queue's ARN, used as that task's task role. And its execution role is not the API's.
6. **Queues and bucket**: redrive after 5 receives to the right dead-letter queue, and all four public-access blocks on.
7. **Alarms and budget**: the dead-letter metric, the 0.0144 threshold, a cost budget with two notifications.

**`after_migration`** sets `services_enabled = true` and checks:

- one task each;
- the API's deployment at 0% minimum and 100% maximum, so releases never overlap coordinators;
- the API's image exactly equal to the digest you supplied.

**`restore_in_another_region`** plans the lab in `us-west-2` with lesson 04's restore option, and checks that the database is restored from exactly the backups named, at the newest restorable time. A run's `variables` override the file's, so the other inputs stay as they were. **`restore_at_drill_cutoff`** checks that the drill can pin the recovery point and create its own IAM roles and budget alongside the source stack.

`jsondecode(...)` turns the JSON that `jsonencode` produced back into values, so the test can check one field of a policy or a container definition.

### Step 2: Run the gate

~~~bash
bash "$blueprint/3-tracks/shared-units/aws-and-terraform/gate/run.sh" "$PWD"
~~~

<!-- run: bash "$BLUEPRINT_ROOT/3-tracks/shared-units/aws-and-terraform/gate/run.sh" "$PWD" -->

~~~text
Success! The configuration is valid.

tests/plan.tftest.hcl... in progress
  run "bootstrap_then_review"... pass
  run "after_migration"... pass
  run "restore_in_another_region"... pass
  run "restore_at_drill_cutoff"... pass
tests/plan.tftest.hcl... tearing down
tests/plan.tftest.hcl... pass

Success! 4 passed, 0 failed.
Success! The configuration is valid.

tests/trust.tftest.hcl... in progress
  run "trust"... pass
  run "no_wildcard_repository"... pass
tests/trust.tftest.hcl... tearing down
tests/trust.tftest.hcl... pass

Success! 2 passed, 0 failed.
Success! The configuration is valid.

tests/replication.tftest.hcl... in progress
  run "replicated"... pass
  run "same_region_refused"... pass
tests/replication.tftest.hcl... tearing down
tests/replication.tftest.hcl... pass

Success! 2 passed, 0 failed.
?   	switchyard/cloud/cmd/cloud-delivery	[no test files]
=== RUN   TestFailedHandlerKeepsMessage
    delivery_test.go:72: failed handler kept the message eligible for redelivery; success deleted the second receipt
--- PASS: TestFailedHandlerKeepsMessage (0.00s)
PASS
ok  	switchyard/cloud/internal/sqsprobe	1.043s
DATABASE_INGRESS: PostgreSQL must accept only the API security group.
negative control: rejected the widened PostgreSQL ingress
~~~

The gate:

1. Checks formatting and initialises, using the lock file read-only, so a provider that doesn't match the pinned checksums fails.
2. Validates, and runs the four test runs: every assertion holds.
3. Does the same for `ci/`, lesson 03's CI identity: the trust policy is exactly one branch of one repository, and a wildcard repository is refused. And for `recovery/`, lesson 04's copies: the backups and the images both go to the recovery region, and a recovery region equal to the lab's is refused.
4. Runs lesson 05's queue test.
5. Copies the configuration into a temporary directory and makes **lesson 02's "Break it"** change: the database rule gets `cidr_ipv4 = "0.0.0.0/0"` instead of the API's group.
6. Runs the tests on that copy. They must **fail**, and the failure must contain `DATABASE_INGRESS`, the assertion written to catch exactly this. It does.

Compare with lesson 02. The same broken configuration validated and planned without a word. Now the change can't pass the gate, whoever makes it.

### Step 3: What only AWS can tell you

The tests prove the configuration says what you intended. They can't prove AWS agrees:

- that your account's quotas allow it;
- that the certificate exists and matches;
- that the task can really pull its image through the NAT;
- that the migration succeeds;
- that the health check passes;
- that the alarm fires;
- that the budget email arrives;
- how much a restore in the second region loses, and how long it takes.

If you have a sandbox AWS account, the [optional cloud exercise](../cloud-exercise.md) walks through building the stack for real, checking each of those, and tearing it all down. Read its cost warning first.

## Check it

1. Why does the test override the security groups' IDs? What would the `DATABASE_INGRESS` assertion compare without them?
2. Why does the gate check that the failure mentions `DATABASE_INGRESS`, rather than just that the tests failed?
3. Name two facts about this stack that no plan test can establish.

<details>
<summary>Answers</summary>

1. So "references the API's group" is a comparison of two known values, `sg-api` with `sg-api`. Without the overrides, both IDs would be unknown during planning (or invented independently), and the comparison couldn't be made, or would compare meaningless values.
2. A copy could fail for an unrelated reason: a syntax error introduced by the change, or a different assertion. Requiring the specific tag proves the test written to catch an open database is the one that caught it.
3. Any two of: that AWS accepts the resources (quotas, names, the certificate); that the containers start and pass health checks; that the migration succeeds; that the NAT really carries traffic; that alarms fire and emails arrive; what it costs.

</details>

This proves the planned stack meets every rule in the tests, and that the database rule can't be opened without the gate failing. It doesn't prove anything about AWS's behaviour: that's the cloud exercise.

## If it goes wrong

| Symptom | Check |
|---|---|
| `Error: Test assertion failed` with one of the messages | Read the message: it names the rule your configuration breaks |
| `public database mutation passed the gate` | The `DATABASE_INGRESS` assertion no longer checks `cidr_ipv4` is null and the referenced group |
| `Error: Invalid value for variable` | A fixture value in the test fails a variable's validation |
| `init` fails with `-lockfile=readonly` | The provider doesn't match the lock file; don't edit the lock file by hand |
| The tests try to reach AWS and hang | The `mock_provider "aws"` block is missing from the test file |

The [evidence](../evidence/README.md) records a passing run, and the reference captures for every lesson.
