# 03 Give tasks a narrow identity

> Shared unit: AWS and Terraform · Time: ~4 h · Builds on: 02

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

## Check it

1. Which role does ECS use to pull the API's image, and which would the API's own code use to call S3?
2. The delivery task's policy allows receive and delete. What can it *not* do, that a broad `sqs:*` on `*` would allow?
3. A delivery handler crashes after receiving a message. What happens to the message, and after how long? What happens after the fifth time?
4. Deleting a received message and publishing a second copy of the same job both "handle" a message. How are they different?

<details>
<summary>Answers</summary>

1. ECS pulls the image with the **execution role**. The API's code has **no** task role, so its SDK calls to S3 would be refused. That's correct, because it has no need to call S3.
2. It can't send messages (so it can't inject work), can't purge or delete queues, can't change queue settings, and can't touch the dead-letter queue or any other queue in the account.
3. It reappears after the 60-second visibility timeout and is delivered again. When it has been received 5 times without being deleted, SQS moves it to the dead-letter queue, where it waits up to 14 days.
4. Deleting the receipt removes **that** message from the queue, so it won't be delivered again. Publishing a second copy adds **another** message, which will be delivered separately. A consumer must recognise it as the same job, by an ID, exactly as in the Messaging and Event streams units.

</details>

This proves the planned identities: two execution roles with only what ECS needs, and one task role with two actions on one queue. It doesn't prove the role works, or that AWS would allow it: IAM's evaluation runs in AWS, not in a mock.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `policy = (known after apply)` | The queue ARN isn't known during planning | Add the `override_resource` blocks for the queues |
| `Reference to undeclared resource ... aws_db_instance` | The secret policy from lesson 04 was added early | Add `execution_secret` in lesson 04, with the database |
| `override_resource ... target not found` | The override names a resource not in the configuration | Check the target matches `aws_sqs_queue.main["delivery"]` exactly |
| `Duplicate resource "aws_iam_role"` | A role was defined twice | Each `resource` type and name pair must be unique |

Read more: AWS documentation, [Task IAM roles](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task-iam-roles.html), [Task execution role](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html), and [SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html).
