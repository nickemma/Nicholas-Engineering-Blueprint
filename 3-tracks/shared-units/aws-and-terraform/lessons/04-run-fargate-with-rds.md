# 04 Run Switchyard on Fargate with RDS

> Shared unit: AWS and Terraform · Time: ~6 h · Builds on: 03

## The problem

The network and the permissions are ready; now the things that do the work. Three hard questions come with them:

1. **Where does the database password live?** Not in a `.tf` file, not in Terraform's state, and not in a task definition anyone can read. It should be created, stored and handed over without a person ever seeing it.
2. **What runs the database migration, and when?** The API can't start against a schema it doesn't know. The migration must run once, and succeed, before any service starts.
3. **How do you replace the API during a release?** Core 03's Switchyard has a **single coordinator**: one API process owns job recovery at startup. Two running at once would both try to recover the same jobs. So a release must never run the old and new API side by side, even briefly. That's the opposite of the usual "start the new one, then stop the old one".

## The mental model

~~~text
1. terraform apply  (services_enabled = false) → database, roles, cluster, services at 0 tasks
2. run the migrate task once                    → exit code 0?
3. terraform apply  (services_enabled = true)  → api: 1 task, worker: 1 task

release: stop the old API task → start the new one   (a short gap, never two coordinators)
password: RDS generates it → Secrets Manager → ECS injects it into PGPASSWORD at task start
~~~

## The pattern

**Let the platform own secrets, gate the services behind the migration, and choose the replacement order from the application's invariants.** The database's password is managed by RDS. The services start at zero until a person has seen the migration succeed. The API's deployment settings stop before they start.

## Build it

### Step 1: The database

Create `infra/database.tf`:

<!-- file: infra/database.tf -->
~~~hcl
resource "aws_db_subnet_group" "main" {
  name       = "switchyard"
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_parameter_group" "main" {
  name   = "switchyard-postgres17"
  family = "postgres17"

  # Refuse unencrypted connections.
  parameter {
    name  = "rds.force_ssl"
    value = "1"
  }
}

resource "aws_db_instance" "main" {
  identifier        = "switchyard"
  engine            = "postgres"
  engine_version    = "17"
  instance_class    = "db.t4g.micro"
  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  db_name  = "switchyard"
  username = "switchyard"
  # RDS makes the password, keeps it in Secrets Manager and can rotate it.
  # It never appears in Terraform's state or in a task definition.
  manage_master_user_password = true

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.db.id]
  parameter_group_name   = aws_db_parameter_group.main.name
  publicly_accessible    = false
  multi_az               = false

  backup_retention_period   = 7
  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = !var.deletion_protection
  final_snapshot_identifier = var.deletion_protection ? "switchyard-final" : null
}
~~~

- The **subnet group** places the database in the two private subnets, the ones with no route out.
- The **parameter group** sets `rds.force_ssl = 1`: PostgreSQL refuses any connection that isn't encrypted.
- The **instance** is PostgreSQL 17 on a small `db.t4g.micro`, with 20 GB of encrypted `gp3` storage:
  - **`manage_master_user_password = true`**: RDS generates the password, stores it in **Secrets Manager**, and can rotate it. Terraform never sees it, so it never lands in the state.
  - `publicly_accessible = false`: no public address, whatever the routes say.
  - `multi_az = false`: one copy, to keep the lab cheap. A real database would have a standby in the second zone.
  - Backups are kept 7 days. `deletion_protection` and the final snapshot follow the variable. In the lab, `terraform destroy` deletes the database without a snapshot; with protection on, it refuses.

### Step 2: Let the API read the secret

The API and the migration task need the password at startup, so their execution role needs permission to read that one secret. In `infra/iam.tf`, add a policy after the execution role's attachment:

<!-- edit: infra/iam.tf -->
~~~hcl
resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}
~~~

Replace it with the attachment followed by the new policy:

~~~hcl
resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secret" {
  name = "read-db-password"
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "secretsmanager:GetSecretValue"
      Resource = aws_db_instance.main.master_user_secret[0].secret_arn
    }]
  })
}
~~~

One action, `secretsmanager:GetSecretValue`, on one resource: the secret RDS created for this database. The worker's execution role, `delivery_execution`, doesn't get it.

### Step 3: The containers

Create `infra/ecs.tf`:

<!-- file: infra/ecs.tf -->
~~~hcl
# ECS runs containers; Fargate runs them without servers to manage. A task
# definition describes the containers; a service keeps a number of them running.
locals {
  image = var.image
  # The database URL has no password; PGPASSWORD, read from Secrets
  # Manager when the task starts, supplies it (the PostgreSQL driver reads
  # it from the environment).
  database_url = "postgres://switchyard@${aws_db_instance.main.address}:5432/switchyard?sslmode=verify-full&sslrootcert=/rds-ca.pem"
  db_password  = [{ name = "PGPASSWORD", valueFrom = "${aws_db_instance.main.master_user_secret[0].secret_arn}:password::" }]
  logs = {
    for name in ["api", "worker", "migrate", "delivery"] : name => {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.service[name].name
        awslogs-region        = var.region
        awslogs-stream-prefix = name
      }
    }
  }
}

resource "aws_ecs_cluster" "main" {
  name = "switchyard"
  setting {
    name  = "containerInsights" # per-task CPU and memory, and RunningTaskCount
    value = "enabled"
  }
}

resource "aws_cloudwatch_log_group" "service" {
  for_each          = toset(["api", "worker", "migrate", "delivery"])
  name              = "/switchyard/${each.key}"
  retention_in_days = 14
}

resource "aws_ecs_task_definition" "api" {
  family                   = "switchyard-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc" # each task gets its own network interface and private IP
  cpu                      = 256      # a quarter of a vCPU
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name         = "api"
    image        = local.image
    essential    = true
    portMappings = [{ containerPort = 8080 }]
    environment = [
      { name = "SWITCHYARD_DATABASE_URL", value = local.database_url },
      { name = "LISTEN_ADDR", value = "0.0.0.0:8080" },
      { name = "GRPC_ADDR", value = "0.0.0.0:9090" },
    ]
    secrets          = local.db_password
    stopTimeout      = 30 # SIGTERM, then this long before SIGKILL
    logConfiguration = local.logs["api"]
  }])
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "switchyard-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.delivery_execution.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name             = "worker"
    image            = local.image
    essential        = true
    entryPoint       = ["/worker"]
    environment      = [{ name = "CONTROL_PLANE", value = "api.${aws_service_discovery_private_dns_namespace.jobs.name}:9090" }]
    stopTimeout      = 30
    logConfiguration = local.logs["worker"]
  }])
}

# Run once per release, before enabling or updating the services. The
# migration_task and migration_network outputs are what `aws ecs run-task` needs.
resource "aws_ecs_task_definition" "migrate" {
  family                   = "switchyard-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.execution.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name       = "migrate"
    image      = var.migration_image
    essential  = true
    entryPoint = ["psql"]
    command    = ["-X", "-v", "ON_ERROR_STOP=1", "-f", "/db/migrate.sql"]
    environment = [
      { name = "PGHOST", value = aws_db_instance.main.address },
      { name = "PGUSER", value = "switchyard" },
      { name = "PGDATABASE", value = "switchyard" },
      { name = "PGSSLMODE", value = "verify-full" },
      { name = "PGSSLROOTCERT", value = "/rds-ca.pem" },
    ]
    secrets          = local.db_password
    logConfiguration = local.logs["migrate"]
  }])
}

resource "aws_ecs_service" "api" {
  name            = "api"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = var.services_enabled ? 1 : 0
  launch_type     = "FARGATE"

  # Stop the old task before starting its replacement, so there are never two
  # coordinators at once (Core 03's assumption), at the cost of a short gap...
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  # ...and if new tasks keep failing, stop and roll back to the last
  # working task definition.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  health_check_grace_period_seconds = 30

  network_configuration {
    subnets          = aws_subnet.tasks[*].id
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 8080
  }
  service_registries {
    registry_arn = aws_service_discovery_service.api.arn
  }
  depends_on = [aws_lb_listener.https, aws_route_table_association.tasks]
}

resource "aws_ecs_service" "worker" {
  name            = "worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = var.services_enabled ? 1 : 0
  launch_type     = "FARGATE"
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets          = aws_subnet.tasks[*].id
    security_groups  = [aws_security_group.worker.id]
    assign_public_ip = false
  }
  depends_on = [aws_route_table_association.tasks]
}

resource "aws_service_discovery_private_dns_namespace" "jobs" {
  name = "switchyard.internal"
  vpc  = aws_vpc.main.id
}
resource "aws_service_discovery_service" "api" {
  name = "api"
  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.jobs.id
    dns_records {
      ttl  = 5
      type = "A"
    }
  }
}
resource "aws_ecs_task_definition" "delivery" {
  family                   = "switchyard-delivery"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.delivery_execution.arn
  task_role_arn            = aws_iam_role.delivery.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name       = "delivery"
    image      = var.image
    essential  = true
    entryPoint = ["/cloud-delivery"]
    environment = [
      { name = "AWS_REGION", value = var.region },
      { name = "DELIVERY_QUEUE_URL", value = aws_sqs_queue.main["delivery"].url },
    ]
    logConfiguration = local.logs["delivery"]
  }])
}
~~~

ECS has two main ideas. A **task definition** describes one or more containers: image, CPU, memory, environment, logs. A **service** keeps a number of tasks from a definition running, replaces failed ones, and registers them with the load balancer. The file, in groups:

- **`locals`**:
  - `database_url` is the connection string **without a password**, with `sslmode=verify-full`: encrypted, and the server's certificate checked against `/rds-ca.pem`, the RDS certificate bundle baked into the image.
  - `db_password` tells ECS to fetch the `password` key from the RDS secret into `PGPASSWORD` when the task starts. The PostgreSQL driver reads that variable by itself.
  - `logs` sends each task's output to its own CloudWatch log group.
- **The cluster** has Container Insights on, for per-task CPU and memory. Each **log group** keeps 14 days of logs.
- **`api` task definition**: Fargate, `awsvpc` networking (each task gets its own network interface and private IP), a quarter of a vCPU and 512 MB, the execution role, and **no task role**. The image is your digest. `stopTimeout = 30` gives the API 30 seconds after `SIGTERM` to finish in-flight work before `SIGKILL`, the graceful shutdown from Core 01.
- **`worker`** uses the same image with a different entry point, `/worker`. It finds the API through a private DNS name, `api.switchyard.internal:9090`, from the service discovery resources at the end of the file.
- **`migrate`** runs `psql -f /db/migrate.sql` from the migration image, with `ON_ERROR_STOP` so any failing statement makes it exit non-zero. It has no service: you run it by hand, once per release.
- **The `api` service** is where question 3 is answered:
  - `desired_count` is 0 until `services_enabled` is true.
  - `deployment_minimum_healthy_percent = 0` and `deployment_maximum_percent = 100`: during a deployment, ECS may go down to **zero** running tasks and never above **one**. So it stops the old task before starting the new one. That's a short gap in service, and never two coordinators.
  - The **deployment circuit breaker** rolls back to the previous task definition if new tasks keep failing.
  - The service runs in the task subnets, with no public IP, behind the target group, and registered in service discovery.
- **The `worker` service** is the same shape, with no load balancer.
- **Service discovery** creates the private DNS zone `switchyard.internal` and an `api` name in it.
- **`delivery`** is the one-shot SQS consumer from lesson 05. It's the only task definition with a **task role**: lesson 03's `delivery` role.

### Step 4: Outputs, images and the build script

Create `infra/outputs.tf`:

<!-- file: infra/outputs.tf -->
~~~hcl

output "load_balancer_dns" {
  value = aws_lb.main.dns_name
}
output "cluster" {
  value = aws_ecs_cluster.main.name
}
output "migration_task" {
  value = aws_ecs_task_definition.migrate.arn
}
output "migration_network" {
  value = jsonencode({
    awsvpcConfiguration = {
      subnets        = aws_subnet.tasks[*].id
      securityGroups = [aws_security_group.api.id]
      assignPublicIp = "DISABLED"
    }
  })
}
output "delivery_queue_url" {
  value = aws_sqs_queue.main["delivery"].url
}
~~~

Outputs are values printed after `apply`, and readable with `terraform output`: the load balancer's DNS name, and everything `aws ecs run-task` needs to start the migration and to send the delivery task's message.

The images. Create `ops/app.Dockerfile`:

<!-- file: ops/app.Dockerfile -->
~~~text
FROM scratch
COPY switchyard worker cloud-delivery /
COPY rds-ca.pem /
USER 65532:65532
ENTRYPOINT ["/switchyard"]
~~~

`FROM scratch` is an empty image: just the three static Go binaries and the RDS certificate bundle, running as an unprivileged user. Nothing else is in it to attack. Create `ops/migrations.Dockerfile`:

<!-- file: ops/migrations.Dockerfile -->
~~~text
FROM postgres:17
COPY db /db
COPY rds-ca.pem /rds-ca.pem
USER 999:999
ENTRYPOINT ["psql"]
~~~

The official PostgreSQL image, for its `psql`, plus your migrations and the certificate bundle. Create `ops/build-images.sh`:

<!-- file: ops/build-images.sh -->
~~~bash
#!/usr/bin/env bash
set -euo pipefail
jobs=$(realpath "$1")
trust=$(realpath "$2")
app=$3
migrations=$4
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/app" "$work/migrate"
cp "$trust" "$work/app/rds-ca.pem"
cp "$trust" "$work/migrate/rds-ca.pem"
chmod 644 "$work/app/rds-ca.pem" "$work/migrate/rds-ca.pem"
for name in switchyard worker; do
  (cd "$jobs" && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -buildvcs=false -trimpath -o "$work/app/$name" "./cmd/$name")
done
(cd queue && GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -buildvcs=false -trimpath -o "$work/app/cloud-delivery" ./cmd/cloud-delivery)
cp -R "$jobs/db" "$work/migrate/db"
docker build --platform linux/amd64 -f ops/app.Dockerfile -t "$app" "$work/app"
docker build --platform linux/amd64 -f ops/migrations.Dockerfile -t "$migrations" "$work/migrate"
~~~

It takes your Core 03 jobs directory, the certificate bundle, and two image names. It builds static Linux binaries (`CGO_ENABLED=0`) for `switchyard` and `worker` from Core 03, plus `cloud-delivery` from lesson 05. Then it copies the migrations, and builds both images for `linux/amd64`. You only run it in the optional cloud exercise.

~~~bash
terraform -chdir=infra fmt -check -recursive && bash -n ops/build-images.sh
~~~

<!-- run: terraform -chdir=infra fmt -check -recursive && bash -n ops/build-images.sh -->

`bash -n` checks the script's syntax without running it.

### Step 5: Read the plan

The services first: with the default inputs, then as after a successful migration. `services_enabled` isn't set in the peek file, so `-var` can change it.

~~~bash
terraform -chdir=infra test -verbose | grep -E '^Plan:|desired_count'
terraform -chdir=infra test -verbose -var services_enabled=true | grep -E '^Plan:|desired_count'
~~~

~~~text
      + desired_count                      = 0
      + desired_count                 = 0
Plan: 64 to add, 0 to change, 0 to destroy.
      + desired_count                      = 1
      + desired_count                 = 1
Plan: 64 to add, 0 to change, 0 to destroy.
~~~

The same 64 resources either way; only the two services' task counts change, 0 for the first apply and 1 once the migration has passed. Now the database:

~~~bash
terraform -chdir=infra test -verbose | sed -n '/# aws_db_instance.main will be created/,/^    }/p' \
  | grep -E 'publicly_accessible|storage_encrypted|manage_master_user_password|password|multi_az|deletion_protection|skip_final'
~~~

~~~text
      + deletion_protection                   = false
      + manage_master_user_password           = true
      + multi_az                              = false
      + password_wo                           = (write-only attribute)
      + publicly_accessible                   = false
      + skip_final_snapshot                   = true
      + storage_encrypted                     = true
~~~

There's no password value anywhere in the plan. (`password_wo` is the provider's write-only password attribute, which this configuration doesn't use.) Now the API's container, as ECS will receive it:

~~~bash
terraform -chdir=infra test -verbose | sed -n '/# aws_ecs_task_definition.api will be created/,/^    }/p' \
  | sed -n '/container_definitions/,/)/p'
~~~

~~~text
      + container_definitions    = jsonencode(
            [
              + {
                  + environment      = [
                      + {
                          + name  = "SWITCHYARD_DATABASE_URL"
                          + value = "postgres://switchyard@switchyard.example.internal:5432/switchyard?sslmode=verify-full&sslrootcert=/rds-ca.pem"
                        },
                      + {
                          + name  = "LISTEN_ADDR"
                          + value = "0.0.0.0:8080"
                        },
                      + {
                          + name  = "GRPC_ADDR"
                          + value = "0.0.0.0:9090"
                        },
                    ]
                  + essential        = true
                  + image            = "123456789012.dkr.ecr.us-east-1.amazonaws.com/switchyard@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
                  + logConfiguration = {
                      + logDriver = "awslogs"
                      + options   = {
                          + awslogs-group         = "/switchyard/api"
                          + awslogs-region        = "us-east-1"
                          + awslogs-stream-prefix = "api"
                        }
                    }
                  + name             = "api"
                  + portMappings     = [
                      + {
                          + containerPort = 8080
                        },
                    ]
                  + secrets          = [
                      + {
                          + name      = "PGPASSWORD"
                          + valueFrom = "arn:aws:secretsmanager:us-east-1:123456789012:secret:fixture:password::"
                        },
                    ]
                  + stopTimeout      = 30
                },
            ]
        )
~~~

Everything the container gets, in one place. The database URL has the mock's address and no password. The image is pinned by digest. The secret arrives as `PGPASSWORD` from the secret's ARN, with `:password::` selecting the JSON key inside it. The logs go to `/switchyard/api`.

## Check it

1. Follow the database password from creation to the API's process. Which roles and services touch it, and where is it never written?
2. Why do the services start at zero tasks?
3. With `minimum_healthy_percent = 0` and `maximum_percent = 100`, what happens during a release, and what does it cost? Why not the usual 100 and 200?
4. Why does only the delivery task have a task role?

<details>
<summary>Answers</summary>

1. RDS generates it and stores it in Secrets Manager. At task start, ECS reads it using the execution role's `GetSecretValue` permission and injects it as `PGPASSWORD`; the driver reads it from the environment. It's never in the `.tf` files, the state, the plan, or the task definition, which only holds the secret's ARN.
2. Because the schema doesn't exist until the migration has run. Starting the API first would fail its health checks, or worse, run against the wrong schema. Zero tasks on the first apply, then a person runs the migration, checks its exit code, and flips `services_enabled`.
3. ECS stops the old API task, then starts the new one, so there's a short window with no API, and requests fail until the new task passes its health check. 100/200 would start the new task first, leaving two coordinators running at once and both recovering the same jobs, which Core 03's design forbids. The gap is the price of a single owner.
4. It's the only task whose own code calls an AWS API (SQS). The API and worker talk to PostgreSQL and to each other, which needs network rules, not IAM permissions. Giving them task roles would only add permissions nobody uses.

</details>

This proves the planned database is private, encrypted and password-free in Terraform's eyes, that the services wait for the migration, and that releases never overlap coordinators. It doesn't prove the images work, the migration succeeds, or the API passes its health check: those need a real account.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `Invalid index` on `master_user_secret[0]` in a test | The mock has no secret for the database | Keep the `aws_db_instance` mock defaults in the test file |
| `desired_count = 1` on the first plan | `services_enabled` defaults to true, or is set | Keep its default `false` |
| `bash -n` reports a syntax error | A line of `build-images.sh` was mistyped | Copy it again; `bash -n` points at the line |
| The plan shows two API tasks during a deployment | `deployment_maximum_percent` above 100 | Keep it at 100 with minimum 0 |

Read more: AWS documentation, [Password management with RDS and Secrets Manager](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-secrets-manager.html), [Passing secrets to ECS containers](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/specifying-sensitive-data-secrets.html), and [ECS rolling deployments](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-ecs.html).
